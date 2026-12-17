import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import {setTimeout as delay} from "node:timers/promises";
import {ContractService,ContractState,ServiceEvidenceKind,WarrantyCoverageStatus,WarrantyStartKind,WarrantyDurationUnit} from "../../../../packages/client/gen/crm/contracts/v2/contract_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {CatalogService} from "../../../../packages/client/gen/crm/catalog/v2/catalog_pb.js";
import {OrderService} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {CasePriority,CaseService,SlaService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import type {CreateCaseResponse} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {SubscriptionService,SubscriptionState,SubscriptionTransition,EntitlementStatus} from "../../../../packages/client/gen/crm/contracts/v2/subscription_pb.js";
import type {Subscription} from "../../../../packages/client/gen/crm/contracts/v2/subscription_pb.js";
import {CustomerSuccessService,CommercialRenewalStatus,RenewalOpportunityKind,RenewalSourceKind,RenewalDecision,RenewalStage,RenewalRisk,RenewalReadinessStatus,SuccessPlanStatus,ChurnReasonCategory} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {DealService,DealStatus} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,fixtureRpcPath,collectFixturePages} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;accountId:string;base:string;sourceSha:string;
};
const key=()=>({idempotencyKey:"subscriptions-"+randomUUID()});
const pre=(expectedVersion:bigint)=>({...key(),expectedVersion});
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1_000_000});
// Connect returns a generated Timestamp message; the fixture input is a message initializer.
function assertTimestamp(actual:ReturnType<typeof ts>|undefined,expected:ReturnType<typeof ts>|undefined){
  assert.ok(actual,"Missing returned timestamp");
  assert.ok(expected,"Missing expected timestamp");
  assert.equal(actual.seconds,expected.seconds);
  assert.equal(actual.nanos,expected.nanos);
}

export async function verifySubscriptions(f:Fixture,contractId:string){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const rpc=SubscriptionService.method;
  const {body:{contract}}=await fixtureRpc(dispatch,ContractService.method.getContract,viewer,{contractId});
  assert.ok(contract?.execution?.recordedAt);
  const line=contract.source?.lines[0];
  assert.ok(line);
  const planId="plan-"+randomUUID(),subscriptionId="sub-"+randomUUID();
  const plan={planId,version:1n,label:"Contract support",catalogItemId:line.catalogItemId,
    catalogItemVersionId:line.catalogItemVersionId,priceBookVersionId:line.priceBookVersionId,
    grants:[{code:"support",unit:"ticket",limit:10n}]};
  const publish={plan,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishSubscriptionPlan,viewer,publish)).status,403);
  const published=await fixtureRpc(dispatch,rpc.publishSubscriptionPlan,admin,publish);
  assert.equal(published.body.plan?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishSubscriptionPlan,admin,publish)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.getSubscriptionPlan,tenantB,{planId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.getSubscriptionPlan,viewer,{planId,receiptIdempotencyKey:publish.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptionPlans,viewer,{page:{pageSize:20}})).body.plans.some(p=>p.planId===planId),true);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptionPlans,tenantB,{})).body.plans.length,0);

  // A short real UTC period followed by explicit renewal proves rollover
  // without changing the clock, injecting a fake timer or touching remote D1.
  const firstEnd=Date.now()+10_000;
  const create={subscriptionId,contractId,contractVersion:contract.version,planId,planVersion:1n,
    lineIndex:0,period:{start:contract.execution.recordedAt,end:ts(firstEnd)},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createSubscription,viewer,create)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.createSubscription,tenantB,create)).status,404);
  const created=await fixtureRpc(dispatch,rpc.createSubscription,admin,create);
  assert.equal(created.body.subscription?.state,SubscriptionState.DRAFT);
  assert.equal(created.body.subscription?.source?.quoteId,contract.source?.quoteId);
  assert.equal(created.body.subscription?.source?.netMinor,line.netMinor);
  assert.equal((await fixtureRpc(dispatch,rpc.createSubscription,admin,create)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createSubscription,admin,{...create,subscriptionId:"another-"+randomUUID(),precondition:key()})).status,409);
  const activate={subscriptionId,transition:SubscriptionTransition.ACTIVATE,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSubscription,viewer,activate)).status,403);
  const activated=await fixtureRpc(dispatch,rpc.transitionSubscription,admin,activate);
  assert.equal(activated.body.subscription?.state,SubscriptionState.ACTIVE);
  const grant={subscriptionId,grantCode:"support"};
  const eligible=await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant);
  assert.equal(eligible.body.status,EntitlementStatus.AVAILABLE);
  assert.equal(eligible.body.remaining,10n);
  const firstUsage={...grant,amount:2n,sourceReference:"first-"+randomUUID(),precondition:pre(2n)};
  const firstUsageSaved=await fixtureRpc(dispatch,rpc.recordSubscriptionUsage,admin,firstUsage);
  assert.equal(firstUsageSaved.body.subscription?.balances[0]?.used,2n);
  const firstUsageRequest=firstUsageSaved.body.receipt?.requestId;
  assert.ok(firstUsageRequest);
  // Leave enough time for the signed usage/browser checks and the future
  // contract termination boundary to remain inside the renewed period.
  const secondEnd=firstEnd+120_000;
  const renewal={subscriptionId,contractVersion:contract.version,planId,planVersion:1n,
    period:{start:ts(firstEnd),end:ts(secondEnd)},precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.renewSubscriptionPeriod,viewer,renewal)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.renewSubscriptionPeriod,admin,renewal)).status,409);
  await delay(Math.max(0,firstEnd-Date.now()+30));
  const renewed=await fixtureRpc(dispatch,rpc.renewSubscriptionPeriod,admin,renewal);
  assert.equal(renewed.body.subscription?.version,4n);
  assert.deepEqual(renewed.body.subscription?.balances,[]);
  const renewalReplay=(await fixtureRpc(dispatch,rpc.renewSubscriptionPeriod,admin,renewal)).body.receipt;
  const renewalRequestId=renewed.body.receipt?.requestId;
  assert.ok(renewalRequestId);
  assert.equal(renewalReplay?.replayed,true);
  assert.equal(renewalReplay?.originalRequestId,renewalRequestId);
  const renewalRead=(await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId,receiptIdempotencyKey:renewal.precondition.idempotencyKey})).body.confirmedMutation;
  assert.equal(renewalRead?.resourceVersion,4n);
  assert.equal(renewalRead?.originalRequestId,renewalRequestId);
  const cs=CustomerSuccessService.method;
  const adoptionInput={accountId,snapshotId:"adoption-zero-"+randomUUID(),rubricVersion:"cs-health-v1",precondition:key()};
  const zero=(await fixtureRpc(dispatch,cs.refreshHealth,admin,adoptionInput)).body.snapshot;
  const zeroSub=zero?.inputs?.adoption?.subscriptions.find(s=>s.subscriptionId===subscriptionId);
  assert.equal(zeroSub?.version,4n);
  assert.equal(zeroSub?.grants[0]?.used,0n);
  assert.equal(zeroSub?.usage.length,1,"previous-period usage remains evidence, not current usage");
  assert.equal(zeroSub?.usage[0]?.amount,2n);
  assert.equal(zeroSub?.historyComplete,true);
  // A delayed replay from the previous period must recover its original
  // receipt, not consume the renewed period or invent a new source ID.
  const lateUsage=await fixtureRpc(dispatch,rpc.recordSubscriptionUsage,admin,firstUsage);
  assert.equal(lateUsage.body.receipt?.replayed,true);
  assert.equal(lateUsage.body.receipt?.originalRequestId,firstUsageRequest);
  assert.equal(lateUsage.body.subscription?.version,3n);
  assert.equal(zeroSub?.usage[0]?.subscriptionVersion,3n);
  assert.equal(zeroSub?.usage[0]?.sourceReference,firstUsage.sourceReference);
  assert.equal(zeroSub?.usage[0]?.originalRequestId,firstUsageRequest);
  assertTimestamp(zeroSub?.usage[0]?.periodStart,activated.body.subscription?.period?.start);
  assert.equal((await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId})).body.subscription?.version,4n);
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant)).body.remaining,10n);
  const firstRetention=zero?.inputs?.adoption?.retention?.periods.find(p=>p.subscriptionId===subscriptionId&&p.outcome==="renewed");
  assert.equal(firstRetention?.subscriptionVersion,3n);
  assert.equal(firstRetention?.outcomeVersion,4n);
  assert.equal(firstRetention?.originalRequestId,renewalRequestId);
  assert.equal(firstRetention?.originalRequestId,renewalRead?.originalRequestId);
  assert.equal(zero?.inputs?.adoption?.retention?.confirmedRenewals,1);

  const candidates=["A","B"].map(label=>({...grant,amount:6n,sourceReference:"usage-"+label+"-"+randomUUID(),precondition:pre(4n)}));
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,viewer,candidates[0]!)).status,403);
  const race=await Promise.all(candidates.map(candidate=>fixtureRpcRace(dispatch,rpc.recordSubscriptionUsage,admin,candidate)));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=candidates[race.findIndex(r=>r.status===200)];
  assert.ok(winner);
  const checked=await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant);
  assert.equal(checked.body.remaining,4n);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...winner,precondition:pre(5n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...winner,sourceReference:"new-"+randomUUID(),amount:5n,precondition:pre(5n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...firstUsage,precondition:pre(5n)})).status,409,"no duplicate consumption across periods");

  const plan2={...plan,version:2n,grants:[{code:"support",unit:"ticket",limit:12n}]};
  await fixtureRpc(dispatch,rpc.publishSubscriptionPlan,admin,{plan:plan2,precondition:pre(1n)});
  assert.equal((await fixtureRpc(dispatch,rpc.getSubscriptionPlan,viewer,{planId,version:1n})).body.plan?.grants[0]?.limit,10n);
  const change={subscriptionId,contractVersion:contract.version,planId,planVersion:2n,precondition:pre(5n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.changeSubscriptionPlan,viewer,change)).status,403);
  const changed=await fixtureRpc(dispatch,rpc.changeSubscriptionPlan,admin,change);
  assert.equal(changed.body.subscription?.balances[0]?.used,6n);
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant)).body.remaining,6n);
  const replay=await fixtureRpc(dispatch,rpc.recordSubscriptionUsage,admin,winner);
  assert.equal(replay.body.receipt?.replayed,true);
  assert.equal(replay.body.subscription?.version,5n);
  const evidence=await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId,receiptIdempotencyKey:winner.precondition.idempotencyKey});
  assert.equal(evidence.body.subscription?.version,6n);
  assert.equal(evidence.body.confirmedMutation?.resourceVersion,5n);

  const suspend={subscriptionId,transition:SubscriptionTransition.SUSPEND,precondition:pre(6n)};
  await fixtureRpc(dispatch,rpc.transitionSubscription,admin,suspend);
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant)).body.status,EntitlementStatus.SUBSCRIPTION_INACTIVE);
  const resumed=await fixtureRpc(dispatch,rpc.transitionSubscription,admin,{subscriptionId,transition:SubscriptionTransition.RESUME,precondition:pre(7n)});
  assert.equal(resumed.body.subscription?.version,8n);
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant)).body.remaining,6n);
  const adoptionSnapshotId="adoption-observed-"+randomUUID();
  const measured=(await fixtureRpc(dispatch,cs.refreshHealth,admin,{...adoptionInput,snapshotId:adoptionSnapshotId,precondition:key()})).body.snapshot;
  const measuredSub=measured?.inputs?.adoption?.subscriptions.find(s=>s.subscriptionId===subscriptionId);
  assert.equal(measuredSub?.version,8n);
  assert.equal(measuredSub?.planVersion,2n);
  assert.equal(measuredSub?.grants[0]?.used,6n);
  assert.deepEqual(measuredSub?.usage.map(event=>event.amount),[2n,6n]);
  assert.equal(measuredSub?.usage[1]?.sourceReference,winner.sourceReference);
  assert.equal(measuredSub?.usage[1]?.originalRequestId,evidence.body.confirmedMutation?.originalRequestId);
  assert.deepEqual(measuredSub?.usage[0],zeroSub?.usage[0],"original previous-period usage is immutable");
  assert.equal(measuredSub?.usage[1]?.subscriptionVersion,5n);
  assertTimestamp(measuredSub?.usage[1]?.periodStart,renewed.body.subscription?.period?.start);
  assert.equal(new Set(measuredSub?.usage.map(event=>event.originalRequestId)).size,2);
  assert.equal((await fixtureRpc(dispatch,cs.refreshHealth,admin,adoptionInput)).body.snapshot?.inputs?.adoption?.subscriptions.find(s=>s.subscriptionId===subscriptionId)?.grants[0]?.used,0n);
  assert.deepEqual((await fixtureRpc(dispatch,cs.getHealthSnapshot,viewer,{snapshotId:adoptionSnapshotId})).body.snapshot,measured);
  assert.equal((await fixtureRpcError(dispatch,cs.getHealthSnapshot,tenantB,{snapshotId:adoptionSnapshotId})).status,404);
  console.log(JSON.stringify({event:"crm.customer-success.adoption.native",result:"PASS",rollover_zero:true,immutable_old_snapshot:true,original_usage_evidence:true,duplicate_not_counted:true,role_tenant:true}));

  // Force a real audit-trigger rollback, with no change to receipt or head.
  const faultKey=key();
  await sql("CREATE TRIGGER crm_subscription_test_fail_audit BEFORE INSERT ON crm_audit WHEN NEW.action='subscriptions.record_usage' BEGIN SELECT RAISE(ABORT,'subscription injected audit failure'); END");
  try{
    const fault=await fixtureRpcRace(dispatch,rpc.recordSubscriptionUsage,admin,{...grant,amount:1n,sourceReference:"fault-"+randomUUID(),precondition:{...faultKey,expectedVersion:8n}});
    assert.ok(fault.status>=400);
  }finally{await sql("DROP TRIGGER crm_subscription_test_fail_audit");}
  assert.equal((await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId,receiptIdempotencyKey:faultKey.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId})).body.subscription?.version,8n);
  assert.equal((await fixtureRpcError(dispatch,rpc.getSubscription,tenantB,{subscriptionId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkEntitlement,tenantB,grant)).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptions,tenantB,{})).body.subscriptions.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptions,viewer,{accountId:"unrelated"})).body.subscriptions.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptions,viewer,{accountId,contractId,page:{pageSize:1}})).body.subscriptions[0]?.subscriptionId,subscriptionId);
  assert.equal((await fixtureRpcError(dispatch,rpc.listSubscriptionHistory,tenantB,{subscriptionId})).status,404);
  const history=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{subscriptionId,page:{pageSize:2,pageToken}});
    return {items:body.events,nextPageToken:body.pageInfo?.nextPageToken};
  },2);
  const singlePageHistory=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{subscriptionId,page:{pageSize:1,pageToken}});
    return {items:body.events,nextPageToken:body.pageInfo?.nextPageToken};
  },1);
  assert.deepEqual(singlePageHistory,history,"history must be independent of page size");
  assert.deepEqual(history.map(e=>e.subscription?.version),[1n,2n,3n,4n,5n,6n,7n,8n]);
  assert.deepEqual(history.filter(e=>e.usage).map(e=>e.usage?.amount),[2n,6n]);
  const before=activated.body.subscription?.updatedAt;
  assert.ok(before);
  const historical=await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,{...grant,asOf:before});
  assert.equal(historical.body.remaining,10n);
  // A scheduled termination of the source contract revokes current rights
  // at its exact boundary while the recorded subscription/history survives.
  await verifySubscriptionBrowser(f,subscriptionId);
  assert.equal((await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId})).body.subscription?.version,9n);
  assert.ok(renewed.body.subscription);
  await verifyCaseUsage(f,subscriptionId,firstEnd-1,renewed.body.subscription);
  const contractVersion=await verifyContractualCase(f,contractId);
  const stop=Date.now()+30_000;
  assert.ok(stop<secondEnd,"contract revocation boundary must precede subscription expiry");
  await fixtureRpc(dispatch,ContractService.method.terminateContract,admin,{contractId,effectiveAt:ts(stop),reason:"Subscription fixture end",precondition:pre(contractVersion)});
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,{...grant,asOf:ts(stop)})).body.status,EntitlementStatus.CONTRACT_INELIGIBLE);
  await fixtureRpc(dispatch,rpc.transitionSubscription,admin,{subscriptionId,transition:SubscriptionTransition.TERMINATE,precondition:pre(10n)});
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant)).body.status,EntitlementStatus.SUBSCRIPTION_INACTIVE);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_subscription_events WHERE tenant=? AND subscription_id=?","tenant-a",subscriptionId),[{n:11}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_subscription_receipts WHERE tenant=? AND subscription_id=?","tenant-a",subscriptionId),[{n:11}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",subscriptionId),[{n:11}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  assert.ok(activated.body.subscription);
  assert.ok(renewed.body.subscription);
  const churn=await verifyCommercialRenewal(f,activated.body.subscription,renewed.body.subscription);
  // Wait only after all entitlement and termination checks. The reporting
  // window must be historical and the final snapshot must cover its end.
  await delay(Math.max(0,secondEnd+30-Date.now()));
  const finalRetention=(await fixtureRpc(dispatch,cs.refreshHealth,admin,{...adoptionInput,snapshotId:"retention-terminated-"+randomUUID(),precondition:key()})).body.snapshot?.inputs?.adoption?.retention;
  assert.equal(finalRetention?.periods.find(p=>p.subscriptionId===subscriptionId&&p.outcome==="terminated")?.outcomeVersion,11n);
  assert.equal(finalRetention?.periods.find(p=>p.subscriptionId===subscriptionId&&p.outcome==="renewed")?.originalRequestId,firstRetention?.originalRequestId);
  assert.equal(finalRetention?.confirmedRenewals,1);
  assert.equal(finalRetention?.confirmedTerminations,1);
  assert.equal(finalRetention?.knownOutcomeRetentionPercent,50);
  // C179: one confirmed termination in the period ledger, with exactly
  // one explicitly recorded classified churn signal for that obligation.
  // The operator signal must not increment the subscription outcome count.
  const churnSignals=finalRetention?.churnSignals.filter(signal=>signal.recordId===churn.recordId)??[];
  assert.equal(churnSignals.length,1);
  assert.equal(churnSignals[0]?.churnCategory,ChurnReasonCategory.BUDGET);
  assert.equal(churnSignals[0]?.reason,churn.reason);
  assert.equal(churnSignals[0]?.evidence,churn.evidence);
  assert.equal(churnSignals[0]?.originalRequestId,churn.requestId);
  assert.equal(churnSignals[0]?.commercialPeriod?.subscriptionId,subscriptionId);
  assertTimestamp(churnSignals[0]?.commercialPeriod?.start,renewed.body.subscription?.period?.start);
  assertTimestamp(churnSignals[0]?.commercialPeriod?.end,renewed.body.subscription?.period?.end);
  assert.equal(finalRetention?.periods.filter(p=>p.subscriptionId===subscriptionId&&p.outcome==="terminated").length,1);
  console.log(JSON.stringify({event:"crm.wave11.usage-retention-lineage",result:"PASS",source_sha:f.sourceSha,
    late_previous_period_receipt:true,original_usage_ids:true,one_termination:true,one_classified_churn_signal:true,cohort_rate_unchanged:true}));
  // The same exact half-open cohort contains the confirmed renewal and the
  // later confirmed termination. This checks both numerator and denominator
  // composition against the original subscription events.
  const portfolioInput={periodStart:ts(firstEnd),periodEndExclusive:ts(secondEnd+1)};
  const portfolio=(await fixtureRpc(dispatch,cs.getRetentionPortfolio,viewer,portfolioInput)).body;
  const source=portfolio.sources.find(s=>s.accountId===accountId);
  assert.ok(portfolio.accountScopeComplete || !portfolio.complete);
  assert.ok(source?.complete,"known account retention source must be complete at the captured cutoff");
  assert.equal(source.confirmedRenewals,1n);
  assert.equal(source.confirmedTerminations,1n,"confirmed churn numerator comes from the terminated subscription period");
  assert.equal(source.endedUnconfirmed,0n);
  assert.equal(source.notDue,0n);
  assert.equal(source.unactivated,0n);
  const completeSources=portfolio.sources.filter(s=>s.complete);
  assert.equal(portfolio.confirmedRenewals,completeSources.reduce((sum,s)=>sum+s.confirmedRenewals,0n));
  assert.equal(portfolio.confirmedTerminations,completeSources.reduce((sum,s)=>sum+s.confirmedTerminations,0n));
  assert.ok(portfolio.confirmedTerminations>=1n);
  if(portfolio.complete) assert.equal(portfolio.knownOutcomeRetentionPercent,
    Number(portfolio.confirmedRenewals*100n/(portfolio.confirmedRenewals+portfolio.confirmedTerminations)));
  else assert.equal(portfolio.knownOutcomeRetentionPercent,undefined,"incomplete tenant coverage must suppress the portfolio rate");
  const terminationBoundary=(await fixtureRpc(dispatch,cs.getRetentionPortfolio,viewer,{
    periodStart:ts(secondEnd),periodEndExclusive:ts(secondEnd+1)
  })).body.sources.find(s=>s.accountId===accountId);
  assert.ok(terminationBoundary?.complete);
  assert.equal(terminationBoundary.confirmedTerminations,1n);
  const outside=(await fixtureRpc(dispatch,cs.getRetentionPortfolio,viewer,{
    periodStart:ts(firstEnd-1),periodEndExclusive:ts(firstEnd)
  })).body.sources.find(s=>s.accountId===accountId);
  assert.ok(outside?.complete);
  assert.equal(outside.confirmedRenewals,0n);
  assert.equal(outside.confirmedTerminations,0n);
  console.log(JSON.stringify({event:"crm.subscriptions.native",result:"PASS",source_sha:f.sourceSha,
    all_rpc:true,period_rollover:true,concurrent_usage:true,receipt_recovery:true,source_termination:true,rollback:true,role_and_tenant:true,browser_reload_recovery:true}));
}

// Reuse the real subscription lifecycle above; no extra clock waits, no
// synthetic owner events or business SQL writes. The first period was
// actually renewed; the second has usage, plan change, suspension, resume
// and termination, but no explicit renewal.
async function verifyCommercialRenewal(f:Fixture,previous:Subscription,successor:Subscription){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const cs=CustomerSuccessService.method;
  const successPlanId="cs-commercial-"+randomUUID();
  const ownerIdentity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
  assert.ok(ownerIdentity);
  const planInput={planId:successPlanId,accountId,name:"Commercial renewal evidence",
    desiredOutcome:"Continue contracted service",ownerIdentity,
    renewalStage:RenewalStage.REVIEW,renewalRisk:RenewalRisk.NONE,
    renewalNextAction:"Confirm service continuity",precondition:key()};
  await fixtureRpc(dispatch,cs.createSuccessPlan,admin,planInput);
  const activeInput={...planInput,expectedVersion:1n,status:SuccessPlanStatus.ACTIVE,precondition:pre(1n)};
  assert.equal((await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,activeInput)).body.plan?.version,2n);
  const bindPeriod=(subscription:Subscription)=>{
    assert.ok(subscription.source);
    assert.ok(subscription.period?.start);
    assert.ok(subscription.period.end);
    return {subscriptionId:subscription.subscriptionId,subscriptionVersion:subscription.version,
      contractId:subscription.source.contractId,contractVersion:subscription.source.contractVersion,
      contractRevision:subscription.source.contractRevision,lineIndex:subscription.source.lineIndex,
      start:subscription.period.start,end:subscription.period.end};
  };
  const oldPeriod=bindPeriod(previous),newPeriod=bindPeriod(successor);
  const day=(value:{seconds:bigint})=>Number(value.seconds/86400n);
  const sourceId="commercial-source-"+randomUUID();
  const request=(commercialPeriod:ReturnType<typeof bindPeriod>)=>({
    planId:successPlanId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId,sourceVersion:1n,
    periodStartEpochDay:day(commercialPeriod.start),periodEndEpochDay:day(commercialPeriod.end),
    dueDateEpochDay:day(commercialPeriod.end),ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Confirm service continuity",commercialPeriod,precondition:key(),
  });
  const first=request(oldPeriod);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,viewer,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,tenantB,first)).status,404);
  const bad={...first,commercialPeriod:{...oldPeriod,contractId:"wrong-"+randomUUID()},precondition:key()};
  assert.ok((await fixtureRpcRace(dispatch,cs.createRenewalCoordination,admin,bad)).status>=400);
  const created=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,first);
  const record=created.body.item?.coordination;
  assert.ok(record?.recordId);
  assert.equal(record.decision,RenewalDecision.OPEN);
  assert.equal(created.body.item?.subscriptionRenewal?.status,CommercialRenewalStatus.CONFIRMED);
  assert.equal(created.body.item?.readiness?.status,RenewalReadinessStatus.RENEWED);
  assert.equal(created.body.item?.subscriptionRenewal?.previousSubscriptionVersion,3n);
  assert.equal(created.body.item?.subscriptionRenewal?.renewedPeriod?.subscriptionVersion,4n);
  assertTimestamp(created.body.item?.subscriptionRenewal?.renewedPeriod?.start,newPeriod.start);
  assertTimestamp(created.body.item?.subscriptionRenewal?.renewedPeriod?.end,newPeriod.end);
  const exactProof=(await sql("SELECT request_id FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND action='renew_period'",
    "tenant-a",previous.subscriptionId))[0]?.request_id;
  assert.equal(created.body.item?.subscriptionRenewal?.originalRequestId,exactProof);
  const alias=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    ...first,sourceId:sourceId+"-repeat",sourceVersion:2n,precondition:key(),
  });
  assert.equal(alias.body.item?.coordination?.recordId,record.recordId);
  assert.equal(alias.body.receipt?.replayed,true);
  assert.equal(alias.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  const sameKey=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,first);
  assert.equal(sameKey.body.receipt?.replayed,true);
  assert.equal(sameKey.body.item?.coordination?.recordId,record.recordId);
  const conflict={...first,sourceId:sourceId+"-changed",nextAction:"Different action",precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,conflict)).status,409);

  const dealId="cs-commercial-deal-"+randomUUID();
  const deal=await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId,name:"Commercial renewal opportunity",accountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},precondition:key(),
  });
  assert.equal(deal.body.deal?.version,1n);
  const secondInput={...request(newPeriod),linkedDealId:dealId,expectedDealVersion:1n};
  const second=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,secondInput);
  const secondId=second.body.item?.coordination?.recordId;
  assert.ok(secondId);
  assert.notEqual(secondId,record.recordId);
  assert.notEqual(second.body.item?.subscriptionRenewal?.status,CommercialRenewalStatus.CONFIRMED);
  await fixtureRpc(dispatch,DealService.method.closeDeal,admin,{
    dealId,outcome:DealStatus.WON,reasonCode:"CS_COMMERCIAL_RENEWAL_TEST",precondition:pre(1n),
  });
  const read=(await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:secondId})).body;
  assert.equal(read.currentDeal?.status,DealStatus.WON);
  assert.equal(read.item?.coordination?.decision,RenewalDecision.OPEN);
  assert.notEqual(read.item?.subscriptionRenewal?.status,CommercialRenewalStatus.CONFIRMED);
  assert.equal(read.item?.subscriptionRenewal?.renewedPeriod,undefined);
  assert.equal(read.linkedSubscription?.version,4n);
  assert.equal(read.linkedSubscription?.plan?.version,1n);
  assert.equal(read.currentSubscription?.version,11n);
  assert.equal(read.currentSubscription?.state,SubscriptionState.TERMINATED);
  assert.notEqual(read.item?.readiness?.status,RenewalReadinessStatus.RENEWED);
  assert.deepEqual((await fixtureRpc(dispatch,cs.getRenewalCoordination,admin,{recordId:secondId})).body,read);
  assert.equal((await fixtureRpcError(dispatch,cs.getRenewalCoordination,tenantB,{recordId:secondId})).status,404);

  // The actual commercial period is stable across a plan revision.
  await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,{
    ...activeInput,expectedVersion:2n,renewalStage:RenewalStage.RENEWED,precondition:pre(2n),
  });
  const updated=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:secondId,expectedVersion:1n,dueDateEpochDay:day(newPeriod.end),ownerIdentity,
    decision:RenewalDecision.PROCEED,nextAction:"Review current obligation",precondition:pre(1n),
  });
  assert.equal(updated.body.item?.coordination?.recordId,secondId);
  assert.equal(updated.body.item?.coordination?.planVersion,3n);
  assert.equal(updated.body.item?.coordination?.version,2n);
  assert.notEqual(updated.body.item?.readiness?.status,RenewalReadinessStatus.RENEWED);
  assert.notEqual(updated.body.item?.subscriptionRenewal?.status,CommercialRenewalStatus.CONFIRMED);
  const history=await fixtureRpc(dispatch,cs.listRenewalCoordinationHistory,viewer,{recordId:secondId});
  assert.deepEqual(history.body.versions.map(v=>v.coordination?.planVersion),[3n,2n]);

  // W11A C71/P365: a new signal identity for the same commercial obligation
  // must reuse the original coordination and immutable Deal snapshot even
  // after the Deal is won and the plan/current coordination are revised.
  const repeatLinked=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    ...secondInput,sourceId:sourceId+"-linked-repeat",sourceVersion:2n,precondition:key(),
  });
  const original=repeatLinked.body.item?.coordination;
  assert.equal(original?.recordId,secondId);
  assert.equal(original?.version,1n);
  assert.equal(original?.planVersion,2n);
  assert.equal(original?.sourceId,secondInput.sourceId);
  assert.equal(original?.linkedDealSnapshot?.dealId,dealId);
  assert.equal(original?.linkedDealSnapshot?.version,1n);
  assert.equal(original?.commercialPeriod?.subscriptionId,newPeriod.subscriptionId);
  assert.equal(original?.commercialPeriod?.contractId,newPeriod.contractId);
  assertTimestamp(original?.commercialPeriod?.start,newPeriod.start);
  assertTimestamp(original?.commercialPeriod?.end,newPeriod.end);
  assert.equal(repeatLinked.body.receipt?.replayed,true);
  assert.equal(repeatLinked.body.receipt?.originalRequestId,second.body.receipt?.requestId);
  const stillLinked=(await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:secondId})).body;
  assert.equal(stillLinked.item?.coordination?.version,2n);
  assert.equal(stillLinked.item?.coordination?.linkedDealSnapshot?.dealId,dealId);
  assert.equal(stillLinked.currentDeal?.status,DealStatus.WON);
  assert.equal(stillLinked.currentDeal?.version,2n);
  assert.notEqual(stillLinked.item?.subscriptionRenewal?.status,CommercialRenewalStatus.CONFIRMED);
  assert.deepEqual((await fixtureRpc(dispatch,cs.listRenewalCoordinationHistory,viewer,{recordId:secondId})).body.versions,history.body.versions);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_success.renewal.create'",
    "tenant-a",secondId),[{n:1}]);
  console.log(JSON.stringify({event:"crm.wave11.commercial-renewal-signal-lineage",result:"PASS",source_sha:f.sourceSha,
    one_obligation:true,one_opportunity:true,original_receipt:true,linked_deal_preserved:true,won_not_renewed:true}));
  const queue=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
      accountId,subscriptionId:previous.subscriptionId,contractId:oldPeriod.contractId,page:{pageSize:1,pageToken},
    });
    return {items:body.items,nextPageToken:body.pageInfo?.nextPageToken};
  },1);
  assert.deepEqual(queue.map(item=>item.coordination?.recordId).sort(),[record.recordId,secondId].sort());
  const exact=(await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId,subscriptionId:previous.subscriptionId,commercialPeriodStart:newPeriod.start,
    commercialPeriodEnd:newPeriod.end,page:{pageSize:1},
  })).body;
  assert.deepEqual(exact.items.map(item=>item.coordination?.recordId),[secondId]);
  assert.ok(!exact.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId,subscriptionId:"unrelated-"+randomUUID(),page:{pageSize:1},
  })).body.items.length,0);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant=? AND plan_id=?",
    "tenant-a",successPlanId),[{n:2}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_success.renewal.create'",
    "tenant-a",record.recordId),[{n:1}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  await verifyCommercialRenewalBrowser(f,successPlanId,previous.subscriptionId);
  console.log(JSON.stringify({event:"crm.customer-success.commercial-renewal.native",result:"PASS",
    source_sha:f.sourceSha,explicit_period_evidence:true,won_not_renewed:true,cross_signal_dedup:true,
    plan_revision_in_place:true,server_paging:true,role_and_tenant:true,receipt:true,browser_reload:true}));

  // Record the operator's classified cause against the real second
  // commercial period after existing queue/browser assertions.
  const churnInput={...request(newPeriod),opportunityKind:RenewalOpportunityKind.CHURN,
    sourceId:sourceId+"-churn",decision:RenewalDecision.CHURNED,
    nextAction:"Review the confirmed termination",reason:"Budget no longer available",
    evidence:"Customer confirmed budget termination",churnCategory:ChurnReasonCategory.BUDGET,precondition:key()};
  const churned=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,churnInput);
  const churnId=churned.body.item?.coordination?.recordId;
  const churnRequest=churned.body.receipt?.requestId;
  assert.ok(churnId&&churnRequest);
  const duplicate=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{...churnInput,precondition:key()});
  assert.equal(duplicate.body.item?.coordination?.recordId,churnId);
  assert.equal(duplicate.body.receipt?.originalRequestId,churnRequest);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,
    {...churnInput,churnCategory:ChurnReasonCategory.COMPETITOR,precondition:key()})).status,409);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_success.renewal.create'",
    "tenant-a",churnId),[{n:1}]);
  return {recordId:churnId,requestId:churnRequest,reason:churnInput.reason,evidence:churnInput.evidence};
}

// Read and select through the existing React route with real Connect requests.
async function verifyCommercialRenewalBrowser(f:Fixture,planId:string,subscriptionId:string){
  const browser=await chromium.launch({headless:true});
  const route=f.base+"/#customer-success?accountId="+encodeURIComponent(f.accountId);
  try{
    for(const [role,jwt] of [["admin",f.admin],["viewer",f.viewer]] as const){
      const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":jwt},timezoneId:"UTC"});
      try{
        const page=await context.newPage();
        await page.goto(route);
        const queue=page.locator(".crm-renewal-queue");
        const confirmed=queue.getByRole("listitem").filter({hasText:"Фактическое продление подтверждено"});
        await confirmed.waitFor();
        await confirmed.getByRole("button").click();
        const detail=page.locator(".crm-renewal-detail");
        await detail.getByText("Фактическое состояние: Фактическое продление подтверждено",{exact:true}).waitFor();
        await detail.getByText(/Новый период:/).waitFor();
        await detail.getByRole("link",{name:"Открыть исходный договор и подписки",exact:true}).waitFor();
        await page.reload();
        await confirmed.getByRole("button").click();
        await detail.getByText("Фактическое состояние: Фактическое продление подтверждено",{exact:true}).waitFor();
        // Awaiting and ended both have an explicit independent fact label.
        const unconfirmed=queue.getByRole("listitem").filter({hasText:/Продление пока не подтверждено|Период завершён, продление не подтверждено/});
        await unconfirmed.getByRole("button").click();
        await detail.getByText(/Текущее состояние Sales: Выиграна/).waitFor();
        if(role==="viewer"){
          assert.equal(await page.getByLabel("Подписка клиента",{exact:true}).count(),0);
          assert.equal(await page.getByRole("button",{name:"Сохранить изменения",exact:true}).count(),0);
        }else{
          await page.getByLabel("План успеха",{exact:true}).selectOption(planId);
          await page.getByRole("button",{name:"Новая координация",exact:true}).click();
          await page.getByLabel("Подписка клиента",{exact:true}).selectOption(subscriptionId);
          await page.getByText(/Период из договора:/).waitFor();
          assert.equal(await page.getByLabel("Период с (UTC)",{exact:true}).count(),0);
          await page.getByRole("button",{name:"Найти координации этого периода",exact:true}).click();
          await unconfirmed.waitFor();
          await confirmed.waitFor({state:"detached"});
        }
      }finally{await context.close();}
    }
  }finally{await browser.close();}
}

// Independent contractual SLA fixture after existing usage assertions. The
// previous lifecycle is unchanged; only the real Contract owner may amend.
async function verifyContractualCase(f:Fixture,contractId:string){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const c=CaseService.method,s=SlaService.method,k=ContractService.method;
  const current=(await fixtureRpc(dispatch,k.getContract,viewer,{contractId})).body.contract;
  assert.ok(current&&current.effectiveState===ContractState.ACTIVE);
  const line=current.source?.lines[0],terms=current.revisions.at(-1)?.terms;
  assert.ok(line&&terms?.expiresAt);
  const identity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
  assert.ok(identity);
  const teamId=randomUUID(),queueId=randomUUID(),nextQueue=randomUUID(),calendarId=randomUUID();
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{
    teamId,name:"Contract service "+teamId,description:"Contractual policy test",roster:{memberEmails:[identity]},precondition:key(),
  });
  for(const id of [queueId,nextQueue])await fixtureRpc(dispatch,c.createQueue,admin,{queueId:id,teamId,name:"Contract service "+id,precondition:key()});
  await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,{
    calendarId,active:true,timezone:"UTC",weekly:Array.from({length:7},(_,i)=>({weekday:i+1,windows:[{startMinute:0,endMinute:1440}]})),precondition:key(),
  });
  const base={active:true,queueId,calendarId,calendarVersion:1n};
  const normalDefault=randomUUID();
  await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{...base,policyId:normalDefault,priority:CasePriority.NORMAL,
    firstResponseSeconds:1n,resolutionSeconds:2n,precondition:key()});
  const savePolicies=async(seconds:bigint)=>{
    const result=[];
    for(const priority of [CasePriority.LOW,CasePriority.NORMAL,CasePriority.HIGH,CasePriority.URGENT]){
      const policyId=randomUUID();
      const saved=(await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{...base,policyId,priority,contractualOnly:true,
        firstResponseSeconds:seconds,resolutionSeconds:seconds*4n,precondition:key()})).body.policy;
      assert.ok(saved?.contractualOnly);
      result.push({policyId,version:saved.version});
    }
    const [low,normal,high,urgent]=result;
    assert.ok(low&&normal&&high&&urgent);
    return {low,normal,high,urgent};
  };
  const defaults=await savePolicies(1800n),specific=await savePolicies(900n);
  const warranty={startKind:WarrantyStartKind.INSTALLATION,durationUnit:WarrantyDurationUnit.CALENDAR_MONTHS,duration:12,
    timezone:"UTC",coveredServiceCodes:["support"],excludedServiceCodes:["accidental-damage"],survivesContractEnd:true};
  const effectiveAt=Date.now()+1800;
  const amendment={contractId,terms:{terms:terms.terms,obligations:terms.obligations,renewalReference:terms.renewalReference,expiresAt:terms.expiresAt,effectiveFrom:ts(effectiveAt),serviceTerms:{
    defaults:{sla:defaults},lines:[{line:{lineIndex:0,catalogItemId:line.catalogItemId,
      catalogItemVersionId:line.catalogItemVersionId,priceBookVersionId:line.priceBookVersionId},terms:{sla:specific,warranty}}]
  }},reason:"Contractual service fixture",precondition:pre(current.version)};
  const amended=(await fixtureRpc(dispatch,k.amendContract,admin,amendment)).body.contract;
  assert.ok(amended);
  assert.equal(amended.revisions.at(-1)?.terms?.serviceTerms?.lines[0]?.terms?.sla?.normal?.policyId,specific.normal.policyId);
  assert.equal((await fixtureRpc(dispatch,k.amendContract,admin,amendment)).body.receipt?.replayed,true);
  await delay(Math.max(0,effectiveAt-Date.now()+30));
  const instanceId=randomUUID(),serial="fixture-"+randomUUID();
  const register={instanceId,contractId,contractVersion:amended.version,lineIndex:0,serial,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,k.registerServiceInstance,viewer,register)).status,403);
  assert.equal((await fixtureRpcError(dispatch,k.registerServiceInstance,tenantB,register)).status,404);
  assert.equal((await fixtureRpcError(dispatch,k.registerServiceInstance,admin,{...register,contractVersion:current.version})).status,409);
  const registered=(await fixtureRpc(dispatch,k.registerServiceInstance,admin,register)).body;
  assert.equal(registered.instance?.version,1n);
  assert.equal(registered.instance?.warranty?.duration,12);
  assert.equal((await fixtureRpc(dispatch,k.registerServiceInstance,admin,register)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,k.registerServiceInstance,admin,{...register,instanceId:randomUUID(),precondition:key()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,k.getServiceInstance,tenantB,{instanceId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,k.listServiceInstances,tenantB,{contractId})).status,404);
  assert.equal((await fixtureRpc(dispatch,k.getServiceInstance,viewer,{instanceId,receiptIdempotencyKey:register.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
  assert.ok((await fixtureRpc(dispatch,k.listServiceInstances,viewer,{contractId,lineIndex:0,page:{pageSize:25}})).body.instances.some(i=>i.instanceId===instanceId));
  const pendingId=randomUUID();
  const baseScope={contractId,contractVersion:amended.version,lineIndex:0,serviceCode:"support"};
  const pendingScope={...baseScope,instance:{instanceId,version:1n}};
  const pending=(await fixtureRpc(dispatch,c.createCase,admin,{caseId:pendingId,accountId,subject:"Pending warranty "+pendingId,
    description:"No installation evidence",priority:CasePriority.NORMAL,queueId,commercialScope:pendingScope,precondition:key()})).body.case;
  assert.equal(pending?.commercialScope?.instanceWarranty?.status,WarrantyCoverageStatus.AWAITING_EVIDENCE);
  // This contract line permits exactly one unit. Record historical evidence
  // for that original unit: 12 months expired, a later 24-month extension active.
  const at=Date.now()-400*86400000;
  const delivery={instanceId,kind:ServiceEvidenceKind.DELIVERY,occurredAt:ts(at),reference:"delivery-"+randomUUID(),precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,k.recordServiceInstanceEvidence,viewer,delivery)).status,403);
  assert.equal((await fixtureRpc(dispatch,k.recordServiceInstanceEvidence,admin,delivery)).body.instance?.version,2n);
  assert.equal((await fixtureRpc(dispatch,k.recordServiceInstanceEvidence,admin,delivery)).body.receipt?.replayed,true);
  const installation={instanceId,kind:ServiceEvidenceKind.INSTALLATION,occurredAt:ts(at+1000),reference:"installation-"+randomUUID(),precondition:pre(2n)};
  assert.equal((await fixtureRpcError(dispatch,k.recordServiceInstanceEvidence,admin,{...installation,occurredAt:ts(at-1000)})).status,400);
  const installed=(await fixtureRpc(dispatch,k.recordServiceInstanceEvidence,admin,installation)).body;
  assert.equal(installed.instance?.version,3n);
  assert.equal((await fixtureRpcError(dispatch,k.recordServiceInstanceEvidence,admin,{...installation,precondition:pre(3n)})).status,409);
  const acceptance={instanceId,kind:ServiceEvidenceKind.ACCEPTANCE,occurredAt:ts(at+2000),reference:"acceptance-"+randomUUID(),precondition:pre(3n)};
  const accepted=(await fixtureRpc(dispatch,k.recordServiceInstanceEvidence,admin,acceptance)).body;
  assert.equal(accepted.instance?.version,4n);
  assert.equal((await fixtureRpc(dispatch,k.getServiceInstance,viewer,{instanceId,version:1n})).body.instance?.installation,undefined);
  assertTimestamp((await fixtureRpc(dispatch,k.getServiceInstance,viewer,{instanceId})).body.instance?.installation?.occurredAt,installation.occurredAt);
  const caseId=randomUUID();
  const scope={...baseScope,instance:{instanceId,version:4n}};
  const request={caseId,accountId,subject:"Contract SLA "+caseId,description:"Synthetic contractual service",priority:CasePriority.NORMAL,queueId,commercialScope:scope,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,c.createCase,viewer,request)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{...request,commercialScope:{...scope,contractVersion:current.version}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{...request,commercialScope:{...scope,lineIndex:999999}})).status,400);
  const created=(await fixtureRpc(dispatch,c.createCase,admin,request)).body;
  assert.equal(created.case?.commercialScope?.contractVersion,amended.version);
  assert.equal(created.case?.commercialScope?.contractRevision,amended.revisions.at(-1)?.version);
  assert.equal(created.case?.commercialScope?.sla?.normal?.policyId,specific.normal.policyId);
  assert.equal(created.case?.commercialScope?.contractState,ContractState.ACTIVE);
  assert.equal(created.case?.commercialScope?.instanceWarranty?.status,WarrantyCoverageStatus.EXPIRED);
  assertTimestamp(created.case?.commercialScope?.instanceWarranty?.startsAt,installation.occurredAt);
  assert.ok(created.case?.commercialScope?.instanceWarranty?.expiresAt&&created.case.commercialScope.asOf);
  assert.ok(created.case.commercialScope.instanceWarranty.expiresAt.seconds<created.case.commercialScope.asOf.seconds);
  assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{...request,caseId:randomUUID(),commercialScope:pendingScope,precondition:key()})).status,409);
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,request)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.getCase,tenantB,{caseId})).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.commercialScope,created.case?.commercialScope);
  const read=async()=>(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId})).body.snapshot;
  const initial=await read();
  assert.ok(initial?.policy?.contractualOnly);
  assert.equal(initial.policy.policyId,specific.normal.policyId);
  assert.equal(initial.firstResponse?.targetSeconds,900n);
  assert.equal(initial.resolution?.targetSeconds,3600n);
  const unscopedId=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{...request,caseId:unscopedId,subject:"Unscoped "+unscopedId,commercialScope:undefined,precondition:key()});
  const beforeCorrection=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:unscopedId})).body.snapshot;
  assert.equal(beforeCorrection?.policy?.policyId,normalDefault);
  const correction={caseId:unscopedId,selection:scope,reason:"Correct selected commercial line",precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,c.correctCaseCommercialScope,viewer,correction)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.correctCaseCommercialScope,admin,{...correction,clearScope:true})).status,400);
  assert.equal((await fixtureRpcError(dispatch,c.correctCaseCommercialScope,admin,{...correction,precondition:pre(999n)})).status,409);
  await delay(3200);
  const corrected=(await fixtureRpc(dispatch,c.correctCaseCommercialScope,admin,correction)).body;
  assert.equal(corrected.case?.version,2n);
  assert.equal(corrected.case?.commercialScope?.contractId,contractId);
  assert.equal((await fixtureRpc(dispatch,c.correctCaseCommercialScope,admin,correction)).body.receipt?.replayed,true);
  const correctionSla=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:unscopedId})).body.snapshot;
  assert.equal(correctionSla?.policy?.policyId,specific.normal.policyId);
  assert.ok(correctionSla?.resolution&&correctionSla.resolution.consumedSeconds>0n);
  assert.equal(correctionSla.resolution.breached,true);
  assert.ok(correctionSla.resolution.remainingSeconds>0n);
  assertTimestamp(correctionSla.resolution.firstBreachedDeadline,beforeCorrection?.resolution?.dueAt);
  const correctionHistory=(await fixtureRpc(dispatch,c.listCaseEvents,viewer,{caseId:unscopedId,page:{pageSize:25}})).body.events;
  assert.equal(correctionHistory.length,2);
  assert.equal(correctionHistory[0]?.snapshot?.commercialScope,undefined);
  assert.equal(correctionHistory[1]?.kind,"commercial_correction");
  assert.equal(correctionHistory[1]?.reason,correction.reason);
  assert.deepEqual(correctionHistory[1]?.snapshot?.commercialScope,corrected.case?.commercialScope);
  const cleared=(await fixtureRpc(dispatch,c.correctCaseCommercialScope,admin,{caseId:unscopedId,clearScope:true,reason:"Remove incorrect agreement",precondition:pre(2n)})).body;
  assert.equal(cleared.case?.commercialScope,undefined);
  const clearedSla=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:unscopedId})).body.snapshot;
  assert.equal(clearedSla?.policy?.policyId,normalDefault);
  assert.ok(clearedSla?.resolution&&clearedSla.resolution.consumedSeconds>=correctionSla.resolution.consumedSeconds);
  assert.deepEqual((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:unscopedId})).body.case,cleared.case);
  // New policy revisions and queue moves cannot rewrite the pinned agreement.
  await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{...base,policyId:specific.normal.policyId,priority:CasePriority.NORMAL,
    contractualOnly:true,firstResponseSeconds:300n,resolutionSeconds:1200n,precondition:pre(1n)});
  await fixtureRpc(dispatch,c.assignCase,admin,{caseId,queueId:nextQueue,precondition:pre(1n)});
  const moved=await read();
  assert.equal(moved?.policy?.version,1n);
  assert.equal(moved?.policy?.policyId,specific.normal.policyId);
  assertTimestamp(moved?.resolution?.dueAt,initial.resolution?.dueAt);
  await fixtureRpc(dispatch,c.changeCasePriority,admin,{caseId,priority:CasePriority.URGENT,precondition:pre(2n)});
  assert.equal((await read())?.policy?.policyId,specific.urgent.policyId);
  await fixtureRpc(dispatch,c.startCase,admin,{caseId,precondition:pre(3n)});
  await fixtureRpc(dispatch,c.resolveCase,admin,{caseId,resolutionReason:"Contract service delivered",precondition:pre(4n)});
  assert.ok((await read())?.resolution?.completedAt);
  const expiredRead=(await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case;
  assert.equal(expiredRead?.version,5n);
  assert.deepEqual(expiredRead?.commercialScope,created.case?.commercialScope);
  const history=(await fixtureRpc(dispatch,c.listCaseEvents,viewer,{caseId,page:{pageSize:25}})).body.events;
  assert.equal(history.length,5);
  for(const event of history)assert.deepEqual(event.snapshot?.commercialScope,created.case?.commercialScope);
  const rows=await sql("SELECT commercial_scope FROM crm_support_cases WHERE tenant=? AND id=?","tenant-a",caseId);
  assert.equal(rows.length,1);
  const stored=JSON.parse(String(rows[0]?.commercial_scope)) as {contract_id:string;line:{line_index:number};sla:{normal:{policy_id:string}}};
  assert.equal(stored.contract_id,contractId);
  assert.equal(stored.line.line_index,0);
  assert.equal(stored.sla.normal.policy_id,specific.normal.policyId);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  // A later effective amendment can extend one registered instance, but
  // cannot rewrite its original warranty or any existing Case decision.
  const extensionAt=Date.now()+1800;
  const extensionAmendment={...amendment,terms:{...amendment.terms,effectiveFrom:ts(extensionAt),serviceTerms:{
    ...amendment.terms.serviceTerms,lines:[{...amendment.terms.serviceTerms.lines[0]!,terms:{sla:specific,warranty:{...warranty,duration:24}}}]
  }},reason:"Extend individual warranty",precondition:pre(amended.version)};
  const extendedContract=(await fixtureRpc(dispatch,k.amendContract,admin,extensionAmendment)).body.contract;
  assert.ok(extendedContract);
  await delay(Math.max(0,extensionAt-Date.now()+30));
  const extension={instanceId,contractVersion:extendedContract.version,reason:"Recorded additional agreement",precondition:pre(4n)};
  assert.equal((await fixtureRpcError(dispatch,k.extendServiceInstanceWarranty,viewer,extension)).status,403);
  assert.equal((await fixtureRpcError(dispatch,k.extendServiceInstanceWarranty,admin,{...extension,contractVersion:amended.version})).status,409);
  const extended=(await fixtureRpc(dispatch,k.extendServiceInstanceWarranty,admin,extension)).body;
  assert.equal(extended.instance?.version,5n);
  assert.equal(extended.instance?.warranty?.duration,12);
  assert.equal(extended.instance?.extensions[0]?.terms?.duration,24);
  assert.equal((await fixtureRpc(dispatch,k.extendServiceInstanceWarranty,admin,extension)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,k.extendServiceInstanceWarranty,admin,{...extension,precondition:pre(5n)})).status,409);
  assert.equal((await fixtureRpc(dispatch,k.getServiceInstance,viewer,{instanceId,version:4n})).body.instance?.extensions.length,0);
  const extendedCaseId=randomUUID();
  const extendedCase=(await fixtureRpc(dispatch,c.createCase,admin,{...request,caseId:extendedCaseId,subject:"Extended warranty "+extendedCaseId,
    commercialScope:{...scope,contractVersion:extendedContract.version,instance:{instanceId,version:5n}},precondition:key()})).body.case;
  assert.equal(extendedCase?.commercialScope?.instanceWarranty?.status,WarrantyCoverageStatus.ACTIVE);
  assert.equal(extendedCase?.commercialScope?.instanceWarranty?.extension?.terms?.duration,24);
  assert.equal(extendedCase?.accountId,accountId);
  assertTimestamp(extendedCase?.commercialScope?.instanceWarranty?.startsAt,installation.occurredAt);
  assert.ok(extendedCase?.commercialScope?.instanceWarranty?.expiresAt&&extendedCase.commercialScope.asOf);
  assert.ok(extendedCase.commercialScope.instanceWarranty.expiresAt.seconds>extendedCase.commercialScope.asOf.seconds);
  assert.deepEqual((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.commercialScope,created.case?.commercialScope);
  assert.equal((await fixtureRpc(dispatch,k.listServiceInstances,viewer,{contractId,lineIndex:0,page:{pageSize:25}})).body.instances.length,1);
  console.log(JSON.stringify({event:"crm.native-w10c-warranty-expired-service",result:"PASS",same_account:true,
    same_instance:true,expired_original_active_extension:true,expired_service_processed:true,immutable_decisions:true,tenant_denial:true,capacity_preserved:true}));
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:pendingId})).body.case?.commercialScope?.instanceWarranty?.status,WarrantyCoverageStatus.AWAITING_EVIDENCE);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_service_instance_events WHERE tenant=? AND instance_id=?","tenant-a",instanceId),[{n:5}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_service_instance_receipts WHERE tenant=? AND instance_id=?","tenant-a",instanceId),[{n:5}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  // C109: navigate from the original support scope to its exact catalog
  // version, source order and Account using signed Viewer reads.
  const orderId=current.source?.orderId;
  assert.ok(orderId&&line.catalogItemId&&line.catalogItemVersionId);
  const product=(await fixtureRpc(dispatch,CatalogService.method.getCatalogItem,viewer,{
    itemId:line.catalogItemId,versionId:line.catalogItemVersionId
  })).body.item;
  assert.ok(product&&product.versionId===line.catalogItemVersionId);
  // Earlier portability fixtures deliberately import and publish the same
  // item/version IDs in tenant B. A local copy is not access to tenant A.
  const itemKey={itemId:line.catalogItemId,versionId:line.catalogItemVersionId};
  const itemRows=await sql("SELECT tenant,version_number,name FROM crm_catalog_item_versions WHERE item_id=? AND version_id=? ORDER BY tenant",
    itemKey.itemId,itemKey.versionId);
  const ownRow=itemRows.find(row=>row.tenant==="tenant-a");
  assert.ok(ownRow);
  assert.equal(product.versionNumber.toString(),String(ownRow.version_number));
  assert.equal(product.name,ownRow.name);
  const foreignRow=itemRows.find(row=>row.tenant==="tenant-b");
  if(foreignRow){
    const foreignItem=(await fixtureRpc(dispatch,CatalogService.method.getCatalogItem,tenantB,itemKey)).body.item;
    assert.ok(foreignItem);
    assert.equal(foreignItem.versionId,itemKey.versionId);
    assert.equal(foreignItem.versionNumber.toString(),String(foreignRow.version_number));
    assert.equal(foreignItem.name,foreignRow.name);
  }else{
    assert.equal((await fixtureRpcError(dispatch,CatalogService.method.getCatalogItem,tenantB,itemKey)).status,404);
  }
  // An actual A-only version must still be denied, even when portable IDs
  // collide. Assert the canonical Case, Contract, Order and Account fence too.
  const exclusive=(await sql("SELECT a.item_id,a.version_id FROM crm_catalog_item_versions a WHERE a.tenant=? AND NOT EXISTS (SELECT 1 FROM crm_catalog_item_versions b WHERE b.tenant=? AND b.item_id=a.item_id AND b.version_id=a.version_id) ORDER BY a.item_id,a.version_id LIMIT 1","tenant-a","tenant-b"))[0];
  assert.ok(typeof exclusive?.item_id==="string"&&typeof exclusive.version_id==="string");
  const exclusiveKey={itemId:exclusive.item_id,versionId:exclusive.version_id};
  assert.equal((await fixtureRpc(dispatch,CatalogService.method.getCatalogItem,viewer,exclusiveKey)).body.item?.versionId,exclusiveKey.versionId);
  assert.equal((await fixtureRpcError(dispatch,CatalogService.method.getCatalogItem,tenantB,exclusiveKey)).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.getCase,tenantB,{caseId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,k.getContract,tenantB,{contractId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,OrderService.method.getOrder,tenantB,{orderId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,AccountService.method.getAccount,tenantB,{accountId})).status,404);
  const beforeSourceRead=await sql("SELECT COUNT(*) AS n FROM crm_audit");
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:390,height:844},isMobile:true});
    try{
      const page=await context.newPage();
      const caseRoute=f.base+"/#service?caseId="+encodeURIComponent(caseId);
      await page.goto(caseRoute);
      const sources=page.getByRole("region",{name:"Исходные записи обслуживания",exact:true});
      const productLink=sources.getByRole("link",{name:"Открыть версию продукта или услуги",exact:true});
      await productLink.waitFor();
      await productLink.click();
      await page.getByRole("heading",{name:product.name,exact:true}).waitFor();
      await page.getByText("Версия: "+product.versionId,{exact:true}).waitFor();
      await page.reload();
      await page.getByText("Версия: "+product.versionId,{exact:true}).waitFor();
      await page.goBack();
      await sources.getByRole("link",{name:"Открыть исходный заказ",exact:true}).click();
      await page.getByRole("heading",{name:"Заказ "+orderId,exact:true}).waitFor();
      await page.goBack();
      const account=(await fixtureRpc(dispatch,AccountService.method.getAccount,viewer,{accountId})).body.account;
      assert.ok(account);
      await sources.getByRole("link",{name:"Открыть клиента",exact:true}).click();
      await page.getByRole("heading",{name:account.name,exact:true}).waitFor();
      await page.goBack();
      await productLink.waitFor();
      assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),beforeSourceRead);
      await page.getByRole("region",{name:"Гарантийное покрытие",exact:true}).getByText(/Гарантия истекла/).waitFor();
    }finally{await context.close();}
  }finally{await browser.close();}
  console.log(JSON.stringify({event:"crm.browser-w10c-service-source-links",result:"PASS",source_sha:f.sourceSha,
    exact_catalog_version:true,original_order:true,account:true,viewer:true,tenant_denial:true,local_portable_copy:!!foreignRow,exclusive_version_denied:true,mobile_reload_back:true,no_read_audit:true}));
  console.log(JSON.stringify({event:"crm.service.contractual-sla",result:"PASS",source_sha:f.sourceSha,
    owner_line_precedence:true,immutable_case_scope:true,queue_move:true,priority_change:true,ordinary_fallback:true,
    historical_breach:true,instance_evidence:true,warranty_extension:true}));
  return extendedContract.version;
}

async function verifySubscriptionBrowser(f:Fixture,subscriptionId:string){
  const browser=await chromium.launch({headless:true});
  try{
    const admin=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.admin},timezoneId:"UTC"});
    try{
      const page=await admin.newPage();
      await page.goto(f.base+"/#contracts");
      await page.getByRole("button",{name:"Открыть подписку "+subscriptionId,exact:true}).click();
      await page.getByRole("heading",{name:"Подписка "+subscriptionId,exact:true}).waitFor();
      await page.getByLabel("Количество использованных единиц",{exact:true}).fill("1");
      await page.getByLabel("Уникальная ссылка использования",{exact:true}).fill("browser-"+randomUUID());
      const path="**"+fixtureRpcPath(SubscriptionService.method.recordSubscriptionUsage);
      const requests:string[]=[];
      await page.route(path,async route=>{
        const reply=await route.fetch();
        assert.equal(reply.status(),200);
        assert.equal(reply.headers()["x-crm-source-sha"],f.sourceSha);
        requests.push(reply.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Записать использование",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено/}).waitFor();
      await page.getByText("support: использовано 7 из 12 ticket",{exact:true}).waitFor();
      assert.equal(requests.length,1,"recovery must not resend usage");
      assert.ok(requests[0]);
      await page.unroute(path);
    }finally{await admin.close();}
    const viewer=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.viewer},timezoneId:"UTC"});
    try{
      const page=await viewer.newPage();
      await page.goto(f.base+"/#contracts");
      await page.getByRole("button",{name:"Открыть подписку "+subscriptionId,exact:true}).click();
      await page.getByText("support: использовано 7 из 12 ticket",{exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Записать использование",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Опубликовать версию тарифа",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Прекратить подписку",exact:true}).count(),0);
    }finally{await viewer.close();}
  }finally{await browser.close();}
}

async function verifyCaseUsage(f:Fixture,subscriptionId:string,historicalMs:number,renewed:Subscription){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const rpc=SubscriptionService.method,c=CaseService.method,s=SlaService.method;
  const identity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
  const partyId=(await sql("SELECT primary_party FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",accountId))[0]?.primary_party;
  assert.ok(identity&&typeof partyId==="string");
  const teamId=randomUUID(),queueId=randomUUID(),calendarId=randomUUID(),policyId=randomUUID();
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{
    teamId,name:"Service usage "+teamId,description:"Isolated service coverage fixture",
    roster:{memberEmails:[identity]},precondition:key(),
  });
  await fixtureRpc(dispatch,c.createQueue,admin,{queueId,teamId,name:"Service usage "+queueId,precondition:key()});
  await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,{
    calendarId,active:true,timezone:"UTC",weekly:Array.from({length:7},(_,i)=>({weekday:i+1,windows:[{startMinute:0,endMinute:1440}]})),
    precondition:key(),
  });
  await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{
    policyId,active:true,queueId,priority:CasePriority.NORMAL,calendarId,calendarVersion:1n,
    firstResponseSeconds:3600n,resolutionSeconds:7200n,precondition:key(),
  });
  const otherAccount=randomUUID(),otherParty=randomUUID();
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
    partyId:otherParty,displayName:"No coverage "+otherParty,kind:PartyKind.ORGANIZATION,precondition:key(),
  });
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{
    accountId:otherAccount,primaryPartyId:otherParty,name:"No coverage "+otherAccount,precondition:key(),
  });
  const caseId=randomUUID(),otherCase=randomUUID(),partyOnly=randomUUID();
  for(const [id,account] of [[caseId,accountId],[otherCase,otherAccount],[partyOnly,undefined]] as const){
    const createCase:{caseId:string;partyId:string;accountId?:string;queueId:string;priority:CasePriority;subject:string;description:string;precondition:ReturnType<typeof key>}={caseId:id,partyId:id===otherCase?otherParty:partyId,...(account?{accountId:account}:{}),queueId,priority:CasePriority.NORMAL,
      subject:"Service coverage "+id,description:"Synthetic usage fixture",precondition:key()};
    const made: {body:CreateCaseResponse}=await fixtureRpc(dispatch,c.createCase,admin,createCase);
    assert.equal(made.body.case?.version,1n);
    assert.equal((await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:id})).body.snapshot?.policy?.policyId,policyId);
    if(id===caseId){
      assert.ok(made.body.receipt?.requestId);
      const replay:CreateCaseResponse=(await fixtureRpc(dispatch,c.createCase,admin,createCase)).body;
      assert.equal(replay.receipt?.replayed,true);
      assert.equal(replay.receipt?.originalRequestId,made.body.receipt.requestId);
      const read=(await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id,receiptIdempotencyKey:createCase.precondition.idempotencyKey})).body;
      assert.deepEqual(read.case,made.body.case);
      assert.equal(read.case?.accountId,accountId);
      assert.equal(read.case?.partyId,partyId);
      assert.equal(read.confirmedMutation?.originalRequestId,made.body.receipt.requestId);
      assert.equal(read.confirmedMutation?.resourceVersion,1n);
      assert.equal((await fixtureRpcError(dispatch,c.getCase,tenantB,{caseId:id})).status,404);
    }
  }
  // C181: follow the actual renewed subscription through the original Case
  // and Commercial owners, not just a historical entitlement in isolation.
  const current=(await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,{subscriptionId,grantCode:"support"})).body;
  assert.equal(current.status,EntitlementStatus.AVAILABLE);
  assert.equal(current.remaining,5n);
  assert.equal(current.subscription?.version,9n);
  assert.equal(current.subscription?.state,SubscriptionState.ACTIVE);
  assert.equal(current.subscription?.plan?.version,2n);
  assert.ok(renewed.period&&renewed.source&&current.subscription?.source);
  assert.deepEqual(current.subscription.period,renewed.period);
  assert.equal(current.subscription.source.contractId,renewed.source.contractId);
  assert.equal(current.subscription.source.accountId,accountId);
  assert.equal(current.subscription.source.lineIndex,renewed.source.lineIndex);
  const source=current.subscription.source;
  const original=(await fixtureRpc(dispatch,ContractService.method.getContract,viewer,{contractId:source.contractId})).body.contract;
  assert.ok(original?.source);
  assert.equal(current.observedContractVersion,original.version);
  assert.equal(source.contractVersion,original.version);
  assert.equal(source.accountId,original.source.accountId);
  assert.equal(source.orderId,original.source.orderId);
  assert.equal(source.orderVersion,original.source.orderVersion);
  assert.equal(source.quoteId,original.source.quoteId);
  assert.equal(source.quoteRevision,original.source.quoteRevision);
  const originalLine=original.source.lines[source.lineIndex];
  assert.ok(originalLine);
  assert.equal(source.catalogItemId,originalLine.catalogItemId);
  assert.equal(source.catalogItemVersionId,originalLine.catalogItemVersionId);
  assert.equal(source.priceBookVersionId,originalLine.priceBookVersionId);
  assert.equal(source.netMinor,originalLine.netMinor);
  assert.equal(source.grossMinor,originalLine.grossMinor);
  assert.equal(source.currencyCode,original.source.currencyCode);
  assert.equal(source.currencyPrecision,original.source.currencyPrecision);
  const auditBefore=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",subscriptionId))[0]?.n;
  const historicalInput={subscriptionId,grantCode:"support",asOf:ts(historicalMs)};
  const historical=(await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,historicalInput)).body;
  assert.equal(historical.status,EntitlementStatus.AVAILABLE);assert.equal(historical.remaining,8n);
  assert.equal(historical.subscription?.version,3n);assert.equal(historical.subscription?.plan?.version,1n);
  assertTimestamp(historical.asOf,historicalInput.asOf);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.checkEntitlement,admin,historicalInput)).body,historical);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkEntitlement,tenantB,historicalInput)).status,404);
  const historicalDate=new Date(historicalMs).toISOString().slice(0,23);
  const usage={subscriptionId,grantCode:"support",amount:1n,sourceReference:caseId,caseId,precondition:pre(9n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,viewer,usage)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,tenantB,usage)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...usage,sourceReference:randomUUID()})).status,400);
  for(const id of [otherCase,partyOnly]){
    assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...usage,caseId:id,sourceReference:id})).status,400);
  }
  const missing=randomUUID();
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...usage,caseId:missing,sourceReference:missing})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{subscriptionId,caseId})).body.events.length,0);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",subscriptionId))[0]?.n,auditBefore);
  const browser=await chromium.launch({headless:true});
  const route=f.base+"/#service?caseId="+encodeURIComponent(caseId)+"&accountId="+encodeURIComponent(accountId);
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},timezoneId:"UTC"});
    try{
      const page=await context.newPage();
      await page.goto(route);
      await page.getByRole("button",{name:"Проверить подписку "+subscriptionId,exact:true}).click();
      await page.getByText(/Право: Доступно · остаток 5/).waitFor();
      const historic=page.getByRole("region",{name:"Право на выбранную дату",exact:true});
      const write=page.getByRole("button",{name:"Записать использование по обращению",exact:true});
      const allAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
      await expect(write).toBeEnabled();
      await historic.getByLabel("Дата и время проверки права",{exact:true}).fill(historicalDate);
      await expect(write).toBeDisabled();
      const checkPath="**"+fixtureRpcPath(rpc.checkEntitlement);
      await page.route(checkPath,route=>route.abort("failed"));
      try{
        await historic.getByRole("button",{name:"Проверить право на дату",exact:true}).click();
        await expect(historic.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
        await expect(historic.getByText(/^Историческое право:/)).toHaveCount(0);
        await expect(write).toBeDisabled();
      }finally{await page.unroute(checkPath);}
      await historic.getByRole("button",{name:"Повторить чтение",exact:true}).click();
      await expect(historic.getByText(/^Историческое право: Доступно · остаток 8 ·/)).toBeVisible();
      await expect(historic.getByText("Исторический тариф Contract support / v1 · подписка v3",{exact:true})).toBeVisible();
      await expect(write).toBeDisabled();
      await historic.getByRole("button",{name:"Вернуться к текущему праву",exact:true}).click();
      await expect(historic.getByText(/^Историческое право:/)).toHaveCount(0);
      await expect(write).toBeEnabled();
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),allAudit);
      const path="**"+fixtureRpcPath(rpc.recordSubscriptionUsage);
      const requests:string[]=[];
      await page.route(path,async route=>{
        const reply=await route.fetch();
        assert.equal(reply.status(),200);
        requests.push(reply.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Записать использование по обращению",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено/}).waitFor();
      await page.getByText(/support: 1 ticket · v10/).waitFor();
      assert.equal(requests.length,1,"Case usage recovery must not resend");
      assert.ok(requests[0]);
      await page.unroute(path);
      // The adjacent Coverage and Depth panels must have different React keys.
      // Exercise same-document navigation across Case IDs and back to the
      // original receipt, not just a fresh browser load.
      const coverageHeading=page.getByRole("heading",{name:"Договоры и права на обслуживание",exact:true});
      await page.goto(f.base+"/#service?caseId="+encodeURIComponent(otherCase)+"&accountId="+encodeURIComponent(otherAccount));
      await page.getByRole("heading",{name:"Service coverage "+otherCase,level:3,exact:true}).waitFor();
      await page.getByText("Подписок нет. Обычная обработка обращения доступна.",{exact:true}).waitFor();
      assert.equal(await coverageHeading.count(),1);
      await page.goto(route);
      await page.getByRole("heading",{name:"Service coverage "+caseId,level:3,exact:true}).waitFor();
      await page.getByText(/support: 1 ticket · v10/).waitFor();
      assert.equal(await coverageHeading.count(),1);
      await page.getByRole("button",{name:"Проверить подписку "+subscriptionId,exact:true}).click();
      await page.getByText(/Право: Доступно · остаток 4/).waitFor();
      assert.equal(await page.getByRole("button",{name:"Записать использование по обращению",exact:true}).isEnabled(),false);
      await page.getByRole("link",{name:"Договор",exact:true}).click();
      await page.getByRole("button",{name:"Открыть подписку "+subscriptionId,exact:true}).click();
      await page.getByRole("link",{name:"Обращение",exact:true}).click();
      await page.getByRole("heading",{name:"Service coverage "+caseId,level:3,exact:true}).waitFor();
      await page.getByText(/support: 1 ticket · v10/).waitFor();
      assert.equal(await coverageHeading.count(),1);
    }finally{await context.close();}
    const contextViewer=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},timezoneId:"UTC"});
    try{
      const page=await contextViewer.newPage();
      await page.goto(route);
      await page.getByRole("button",{name:"Проверить подписку "+subscriptionId,exact:true}).click();
      await page.getByText(/support: 1 ticket · v10/).waitFor();
      const historic=page.getByRole("region",{name:"Право на выбранную дату",exact:true});
      const allAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
      await historic.getByLabel("Дата и время проверки права",{exact:true}).fill(historicalDate);
      await historic.getByRole("button",{name:"Проверить право на дату",exact:true}).click();
      await expect(historic.getByText(/^Историческое право: Доступно · остаток 8 ·/)).toBeVisible();
      await expect(historic.getByText("Исторический тариф Contract support / v1 · подписка v3",{exact:true})).toBeVisible();
      assert.equal(await page.getByRole("button",{name:"Записать использование по обращению",exact:true}).count(),0);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),allAudit);
      console.log(JSON.stringify({event:"crm.browser-w10c-case-entitlement-as-of",result:"PASS",source_sha:f.sourceSha,
        original_period:true,exact_time:true,old_plan_and_balance:true,current_write_blocked:true,read_failure_retry:true,
        viewer_parity:true,tenant_denial:true,no_read_audit:true}));
    }finally{await contextViewer.close();}
  }finally{await browser.close();}
  const {body}=await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{subscriptionId,caseId});
  assert.equal(body.events.length,1);
  assert.equal(body.events[0]?.usage?.caseId,caseId);
  assert.equal(body.events[0]?.usage?.sourceReference,caseId);
  assert.equal(body.events[0]?.subscription?.version,10n);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{caseId,page:{pageSize:1}})).body.events,body.events);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listSubscriptionHistory,admin,{caseId})).body.events,body.events);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{caseId:otherCase})).body.events.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.listSubscriptionHistory,viewer,{caseId:partyOnly})).body.events.length,0);
  assert.equal((await fixtureRpcError(dispatch,rpc.listSubscriptionHistory,tenantB,{caseId})).status,404);
  const eventKey=(await sql("SELECT idempotency_key FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND usage_case_id=?","tenant-a",subscriptionId,caseId))[0]?.idempotency_key;
  assert.ok(typeof eventKey==="string");
  const replay=await fixtureRpc(dispatch,rpc.recordSubscriptionUsage,admin,{...usage,precondition:{idempotencyKey:eventKey,expectedVersion:9n}});
  assert.equal(replay.body.receipt?.replayed,true);
  assert.equal(replay.body.subscription?.version,10n);
  const usageRead=(await fixtureRpc(dispatch,rpc.getSubscription,viewer,{subscriptionId,receiptIdempotencyKey:eventKey})).body;
  assert.equal(usageRead.confirmedMutation?.originalRequestId,body.events[0]?.requestId);
  assert.equal(usageRead.confirmedMutation?.resourceVersion,10n);
  assert.equal(replay.body.receipt?.originalRequestId,body.events[0]?.requestId);
  assert.deepEqual(usageRead.subscription,body.events[0]?.subscription);
  assert.deepEqual(usageRead.subscription?.period,renewed.period);
  assert.deepEqual(usageRead.subscription?.source,source);
  assert.equal(usageRead.subscription?.balances.find(b=>b.grantCode==="support")?.used,8n);
  assert.deepEqual(await sql("SELECT version,original_request_id FROM crm_subscription_receipts WHERE tenant=? AND subscription_id=? AND key=?","tenant-a",subscriptionId,eventKey),[{version:10,original_request_id:body.events[0]?.requestId}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=? AND action='subscriptions.record_usage'","tenant-a",subscriptionId,body.events[0]!.requestId),[{n:1}]);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordSubscriptionUsage,admin,{...usage,precondition:pre(10n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.listSubscriptionHistory,tenantB,{subscriptionId,caseId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.listSubscriptionHistory,viewer,{subscriptionId,caseId:otherCase})).status,400);
  assert.deepEqual(await sql("SELECT version,usage_case_id,usage_amount FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND usage_case_id=?","tenant-a",subscriptionId,caseId),[{version:10,usage_case_id:caseId,usage_amount:1}]);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.version,1n);
  assert.equal((await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId})).body.snapshot?.version,1n);
  await fixtureRpc(dispatch,c.startCase,admin,{caseId:otherCase,precondition:pre(1n)});
  await fixtureRpc(dispatch,c.resolveCase,admin,{caseId:otherCase,resolutionReason:"Handled without paid coverage",precondition:pre(2n)});
  assert.equal((await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:otherCase})).body.snapshot?.resolution?.completedAt!==undefined,true);
  console.log(JSON.stringify({event:"crm.wave10.c181-renewed-case",result:"PASS",source_sha:f.sourceSha,
    exact_period:true,commercial_lineage:true,case_receipt:true,usage_receipt:true,audit_once:true,tenant_denial:true}));
  console.log(JSON.stringify({event:"crm.service.case-usage",result:"PASS",case_scope:true,role_tenant:true,usage_history:true,duplicate_rejected:true,case_wide_history:true,receipt_recovery:true,ui_reload:true,unique_case_panels_after_navigation:true,no_paid_intake_gate:true,sla_independent:true}));
}
