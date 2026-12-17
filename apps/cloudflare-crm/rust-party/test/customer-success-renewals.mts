// Gate A coverage: typed owner RPCs, immutable D1 receipts/history, current-vs-snapshot
// Sales state, explicit supersession/link transfer, queue filters, Activities follow-up,
// role/tenant isolation, and retry-safe mutation recovery.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {
  CustomerSuccessService,
  HealthSnapshotStatus,
  RenewalReadinessStatus,
  RiskDecision,
  RenewalOpportunityKind,
  RenewalSourceKind,
  RenewalDecision,
  ChurnReasonCategory,
  RenewalQueueSort,
  RenewalLinkFilter,
  CommercialRenewalStatus,
  SuccessPlanStatus,
  RenewalStage,
  RenewalRisk,
} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import type {GetRenewalMutationResponse} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {DealService,DealStatus} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {TaskPriority,TaskService} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {SalesCadenceService,CadenceActionKind,CadenceConditionKind} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import {CadenceEnrollmentService,CadenceEnrollmentStatus} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,decodeFixtureDetail} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {DomainErrorDetailSchema} from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import {record as jsonRecord,records} from "../../scripts/json-boundary.mts";

type Sql=(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
type Fixture={
  dispatch:RpcDispatch;sql:Sql;accountId:string;dealId:string;admin:string;viewer:string;tenantB:string;
  customerSuccessAccountId:string;planId:string;snapshotId:string;latestSnapshotId:string;reviewId:string;playbookId:string;
  inactivePlanId:string;renewalDateEpochDays:number;ownerIdentity:string;
};
const pre=(label:string,expectedVersion?:bigint)=>({
  idempotencyKey:"customer-success-renewal-"+label+"-"+randomUUID(),
  ...(expectedVersion===undefined?{}:{expectedVersion}),
});
const count=async(sql:Sql,statement:string,...bindings:(string|number)[])=>{
  const rows=await sql(statement,...bindings);
  return Number(rows[0]?.n??0);
};

export async function verifyCustomerSuccessRenewals({
  dispatch,sql,dealId,admin,viewer,tenantB,customerSuccessAccountId,planId,
  snapshotId,latestSnapshotId,reviewId,playbookId,inactivePlanId,renewalDateEpochDays,ownerIdentity,
}:Fixture){
  const cs=CustomerSuccessService.method;
  const suffix=randomUUID().replace(/-/g,"");
  const renewalDealId="cs-renewal-deal-"+suffix;
  const renewalDeal=await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId:renewalDealId,name:"Customer Success Renewal Deal "+suffix,
    accountId:customerSuccessAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},
    precondition:pre("deal-create"),
  });
  assert.equal(renewalDeal.body.deal?.status,DealStatus.OPEN);
  assert.equal(renewalDeal.body.deal?.version,1n);

  const salesReceiptsBefore=await count(sql,
    "SELECT COUNT(*) AS n FROM crm_sales_deal_receipts WHERE tenant='tenant-a'");
  const tasksBefore=await count(sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    customerSuccessAccountId);
  const periodStart=renewalDateEpochDays-365;
  const periodEnd=renewalDateEpochDays-300;
  const renewalInput={
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.HEALTH_SNAPSHOT,sourceId:snapshotId,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.OPEN,nextAction:"Confirm the renewal decision with the customer",
    linkedDealId:renewalDealId,expectedDealVersion:1n,precondition:pre("renewal-create"),
  };
  const created=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,renewalInput);
  const record=created.body.item?.coordination;
  assert.ok(record?.recordId);
  const recordId=record.recordId;
  assert.equal(record.version,1n);
  assert.equal(record.planVersion,2n);
  assert.equal(record.accountVersion,1n);
  assert.equal(record.sourceKind,RenewalSourceKind.HEALTH_SNAPSHOT);
  assert.equal(record.linkedDealSnapshot?.status,DealStatus.OPEN);
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",
    recordId),1);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_sales_deal_receipts WHERE tenant='tenant-a'"),salesReceiptsBefore,
    "renewal coordination must not create or mutate a Sales Deal");
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    customerSuccessAccountId),tasksBefore,
    "renewal coordination must not create an Activities task implicitly");

  const firstRead=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(firstRead.body.item?.coordination?.decision,RenewalDecision.OPEN);
  assert.equal(firstRead.body.currentDeal?.status,DealStatus.OPEN);
  assert.equal(firstRead.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN);

  // The same plan/kind/source-version/period is one opportunity, even with a
  // new idempotency key. A late duplicate still returns its original snapshot.
  const repeatedInput={...renewalInput,precondition:pre("renewal-repeat")};
  const repeated=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,repeatedInput);
  assert.equal(repeated.body.item?.coordination?.recordId,recordId);
  assert.equal(repeated.body.receipt?.replayed,true);
  assert.equal(repeated.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND plan_id=?",
    planId),1);

  const closedDeal=await fixtureRpc(dispatch,DealService.method.closeDeal,admin,{
    dealId:renewalDealId,outcome:DealStatus.WON,reasonCode:"CUSTOMER_SUCCESS_RENEWAL_TEST",
    precondition:pre("deal-close",1n),
  });
  assert.equal(closedDeal.body.deal?.version,2n);
  assert.equal(closedDeal.body.deal?.status,DealStatus.WON);
  const afterClose=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(afterClose.body.item?.coordination?.decision,RenewalDecision.OPEN,
    "Sales Won must not infer the Customer Success renewal outcome");
  assert.equal(afterClose.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN,
    "the original Sales snapshot must remain immutable");
  assert.equal(afterClose.body.currentDeal?.status,DealStatus.WON);
  assert.equal(afterClose.body.item?.subscriptionRenewal?.status,CommercialRenewalStatus.UNLINKED,
    "manual coordination and Sales Won are not commercial proof");
  assert.equal(afterClose.body.currentDeal?.version,2n);

  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    ...renewalInput,expectedDealVersion:2n,precondition:pre("renewal-different-deal-version"),
  })).status,409,"a new key must not hide a changed Deal snapshot version");
  const lateInput={...renewalInput,precondition:pre("renewal-late-signal")};
  const late=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,lateInput);
  assert.equal(late.body.item?.coordination?.recordId,recordId);
  assert.equal(late.body.item?.coordination?.version,1n);
  assert.equal(late.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN);
  assert.equal(late.body.receipt?.replayed,true);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND plan_id=?",
    planId),1);
  const auditBefore=await count(sql,
    "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=?",recordId);
  const proof=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:"",receiptIdempotencyKey:lateInput.precondition.idempotencyKey,
  });
  assert.equal(proof.body.confirmedMutation?.resourceVersion,1n);
  assert.equal(proof.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=?",recordId),auditBefore,
    "mutation recovery is read-only");

  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Record the completed renewal",
    reason:"Customer signed the renewal",precondition:pre("renewal-no-evidence",1n),
  })).status,400,"terminal outcomes require explicit evidence");
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.EXPANDED,nextAction:"Wrong opportunity kind",
    reason:"Wrong kind",evidence:"Must not be accepted",precondition:pre("renewal-wrong-kind",1n),
  })).status,400);

  const updated=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Archive the signed renewal and schedule onboarding",
    reason:"Customer signed the renewal",evidence:"Signed renewal order "+suffix,
    precondition:pre("renewal-update",1n),
  });
  assert.equal(updated.body.item?.coordination?.version,2n);
  assert.equal(updated.body.item?.coordination?.decision,RenewalDecision.RENEWED);
  assert.equal(updated.body.item?.coordination?.evidence,"Signed renewal order "+suffix);
  assert.equal(updated.body.item?.coordination?.linkedDealSnapshot?.status,DealStatus.OPEN);
  assert.equal((await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId}))
    .body.currentDeal?.status,DealStatus.WON);
  const originalReplay=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,renewalInput);
  assert.equal(originalReplay.body.item?.coordination?.version,1n,
    "create replay returns the original committed snapshot, not the current head");
  assert.equal(originalReplay.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId}))
    .body.item?.coordination?.version,2n);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.PROCEED,nextAction:"Stale update",
    precondition:pre("renewal-stale-version",1n),
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.PROCEED,nextAction:"Reopen terminal decision",
    precondition:pre("renewal-final-decision",2n),
  })).status,409);

  // Typed source versions from the existing Review and Risk owners are
  // referenced, not copied or re-scored by renewal coordination.
  const riskRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.RISK_EVALUATION,sourceId:playbookId+":"+snapshotId,
    sourceVersion:1n,periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+2,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review the current risk playbook evidence",precondition:pre("renewal-risk-source"),
  });
  assert.equal(riskRecord.body.item?.coordination?.sourceKind,RenewalSourceKind.RISK_EVALUATION);
  const reviewRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.CUSTOMER_REVIEW,sourceId:reviewId,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+3,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review customer review commitments",precondition:pre("renewal-review-source"),
  });
  assert.equal(reviewRecord.body.item?.coordination?.sourceKind,RenewalSourceKind.CUSTOMER_REVIEW);
  const churnIntent={
    planId,opportunityKind:RenewalOpportunityKind.CHURN,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-churn-signal-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+1,ownerIdentity,decision:RenewalDecision.CHURNED,
    nextAction:"Record the retention review and close the churn case",
    reason:"Customer confirmed departure",evidence:"Customer termination notice "+suffix,
    churnCategory:ChurnReasonCategory.BUDGET,
    precondition:pre("renewal-churn"),
  };
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    ...churnIntent,churnCategory:ChurnReasonCategory.UNSPECIFIED,precondition:pre("churn-category-missing"),
  })).status,400);
  const churnRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,churnIntent);
  assert.equal(churnRecord.body.item?.coordination?.opportunityKind,RenewalOpportunityKind.CHURN);
  assert.equal(churnRecord.body.item?.coordination?.decision,RenewalDecision.CHURNED);
  assert.equal(churnRecord.body.item?.coordination?.churnCategory,ChurnReasonCategory.BUDGET);
  const churnId=churnRecord.body.item?.coordination?.recordId;
  assert.ok(churnId);
  assert.equal((await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:churnId})).body.item?.coordination?.churnCategory,ChurnReasonCategory.BUDGET);
  assert.equal((await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,churnIntent)).body.receipt?.originalRequestId,churnRecord.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    ...churnIntent,churnCategory:ChurnReasonCategory.COMPETITOR,
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.getRenewalCoordination,tenantB,{recordId:churnId})).status,404);

  const queueRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-queue-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart-1,periodEndEpochDay:periodEnd-1,
    dueDateEpochDay:renewalDateEpochDays-5,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review the upcoming renewal",precondition:pre("renewal-queue"),
  });
  const queue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sort:RenewalQueueSort.DUE_DATE_ASC,linkFilter:RenewalLinkFilter.UNLINKED,
    page:{pageSize:1,pageToken:""},
  });
  assert.equal(queue.body.canWrite,false);
  assert.equal(queue.body.items[0]?.coordination?.recordId,queueRecord.body.item?.coordination?.recordId,
    "server-side due-date sort/filter must precede pagination");
  assert.ok(queue.body.pageInfo?.nextPageToken);
  assert.ok(queue.body.items[0]?.readiness);
  assert.equal(queue.body.items[0]?.latestHealthSnapshotId,latestSnapshotId);
  assert.notEqual(latestSnapshotId,snapshotId,"the queue must use current health, not the original signal snapshot");
  const nextQueuePage=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sort:RenewalQueueSort.DUE_DATE_ASC,linkFilter:RenewalLinkFilter.UNLINKED,
    page:{pageSize:1,pageToken:queue.body.pageInfo.nextPageToken},
  });
  assert.equal(nextQueuePage.body.items.length,1);
  assert.notEqual(nextQueuePage.body.items[0]?.coordination?.recordId,
    queue.body.items[0]?.coordination?.recordId);
  const dueRange=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,dueFromEpochDay:renewalDateEpochDays-5,
    dueToEpochDay:renewalDateEpochDays-5,linkFilter:RenewalLinkFilter.UNLINKED,
    page:{pageSize:25,pageToken:""},
  });
  assert.equal(dueRange.body.items.length,1);
  assert.equal(dueRange.body.items[0]?.coordination?.recordId,
    queueRecord.body.item?.coordination?.recordId);
  const terminalQueue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,decision:RenewalDecision.RENEWED,
    page:{pageSize:25,pageToken:""},
  });
  assert.ok(terminalQueue.body.items.some(item=>item.coordination?.recordId===recordId));
  const linkableDealId="cs-renewal-update-link-deal-"+suffix;
  await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId:linkableDealId,name:"Renewal update link Deal "+suffix,
    accountId:customerSuccessAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},
    precondition:pre("renewal-update-link-deal"),
  });
  const expansionInput={
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-update-link-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+6,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Link the Sales Deal after initial coordination",
    precondition:pre("renewal-update-link-record"),
  };
  const linkableRecord=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,expansionInput);
  const linkableRecordId=linkableRecord.body.item?.coordination?.recordId;
  assert.ok(linkableRecordId);
  const linkedByUpdate=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:linkableRecordId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+6,
    ownerIdentity,decision:RenewalDecision.OPEN,nextAction:"Sales Deal linked explicitly",
    linkedDealId:linkableDealId,expectedDealVersion:1n,
    precondition:pre("renewal-link-update",1n),
  });
  assert.equal(linkedByUpdate.body.item?.coordination?.version,2n);
  assert.equal(linkedByUpdate.body.item?.coordination?.linkedDealSnapshot?.dealId,linkableDealId);

  // W11A C71/P365: a late repeat of the original expansion signal must
  // recover its original receipt, not create another opportunity or erase
  // the subsequently established Deal link. Different keys are intentional.
  const expansionState=async()=>({
    records:await sql("SELECT id,version,state,linked_deal_id FROM crm_customer_success_renewal_records WHERE tenant=? AND plan_id=? AND opportunity_kind='expansion' AND source_kind='manual' AND source_id=?","tenant-a",planId,expansionInput.sourceId),
    audit:await sql("SELECT action,request_id,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY action,request_id","tenant-a",linkableRecordId),
    deal:await sql("SELECT id,version,state FROM crm_sales_deal_records WHERE tenant=? AND id=?","tenant-a",linkableDealId),
    salesReceipts:await count(sql,"SELECT COUNT(*) n FROM crm_sales_deal_receipts WHERE tenant='tenant-a'"),
    tasks:await count(sql,"SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",customerSuccessAccountId),
  });
  const expansionBefore=await expansionState();
  assert.equal(expansionBefore.records.length,1);
  assert.equal(expansionBefore.records[0]?.linked_deal_id,linkableDealId);
  const expansionRepeats=[{...expansionInput,precondition:pre("expansion-repeat-a")},
    {...expansionInput,precondition:pre("expansion-repeat-b")}];
  for(const input of expansionRepeats){
    const repeat=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,input);
    assert.equal(repeat.body.item?.coordination?.recordId,linkableRecordId);
    assert.equal(repeat.body.item?.coordination?.version,1n,"repeat returns the immutable original creation");
    assert.equal(repeat.body.item?.coordination?.sourceId,expansionInput.sourceId);
    assert.equal(repeat.body.item?.coordination?.sourceVersion,1n);
    assert.equal(repeat.body.receipt?.replayed,true);
    assert.equal(repeat.body.receipt?.originalRequestId,linkableRecord.body.receipt?.requestId);
    const confirmed: GetRenewalMutationResponse = (await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
      recordId:linkableRecordId,receiptIdempotencyKey:input.precondition.idempotencyKey
    })).body;
    assert.equal(confirmed.confirmedMutation?.resourceVersion,1n);
    assert.equal(confirmed.confirmedMutation?.originalRequestId,linkableRecord.body.receipt?.requestId);
  }
  const expansionHead=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:linkableRecordId});
  assert.equal(expansionHead.body.item?.coordination?.version,2n);
  assert.equal(expansionHead.body.item?.coordination?.linkedDealSnapshot?.dealId,linkableDealId);
  assert.equal(expansionHead.body.currentDeal?.dealId,linkableDealId);
  assert.equal((await fixtureRpcError(dispatch,cs.getRenewalCoordination,tenantB,{recordId:linkableRecordId})).status,404);
  assert.deepEqual(await expansionState(),expansionBefore,"signal replay must preserve opportunity, original link, Sales/Tasks and audit");
  console.log(JSON.stringify({event:"crm.wave11.expansion-signal-lineage",result:"PASS",original_record:linkableRecordId,source_version:1,original_receipt:true,current_link_preserved:true,one_opportunity:true,no_sales_or_task_mutation:true,tenant_isolation:true}));
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:queueRecord.body.item?.coordination?.recordId??"",expectedVersion:1n,
    dueDateEpochDay:renewalDateEpochDays-5,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject an already linked Deal",linkedDealId:renewalDealId,
    expectedDealVersion:2n,precondition:pre("renewal-update-link-conflict",1n),
  })).status,409);

  const linkedQueue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,linkFilter:RenewalLinkFilter.LINKED,
    page:{pageSize:25,pageToken:""},
  });
  assert.ok(linkedQueue.body.items.some(item=>item.coordination?.recordId===recordId));
  assert.ok(linkedQueue.body.items.every(item=>item.coordination?.linkedDealSnapshot));
  const ownerFiltered=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,ownerIdentity:"nobody@example.test",
    page:{pageSize:25,pageToken:""},
  });
  assert.equal(ownerFiltered.body.items.length,0);

  const oldSignal=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-superseded-old-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart-2,periodEndEpochDay:periodEnd-2,
    dueDateEpochDay:renewalDateEpochDays+4,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review superseded signal",precondition:pre("renewal-superseded-old"),
  });
  const oldId=oldSignal.body.item?.coordination?.recordId;
  assert.ok(oldId);
  const newSignal=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-superseded-new-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart-1,periodEndEpochDay:periodEnd-1,
    dueDateEpochDay:renewalDateEpochDays+5,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Use the corrected source signal",supersedesRecordId:oldId,
    precondition:pre("renewal-superseded-new"),
  });
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:oldId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+4,
    ownerIdentity,decision:RenewalDecision.OPEN,nextAction:"Must not update superseded record",
    precondition:pre("renewal-superseded-update",1n),
  })).status,409);
  const defaultQueue=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    page:{pageSize:100,pageToken:""},
  });
  assert.ok(!defaultQueue.body.items.some(item=>item.coordination?.recordId===oldId));
  const allHistory=await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,{
    accountId:customerSuccessAccountId,includeSuperseded:true,page:{pageSize:100,pageToken:""},
  });
  const oldItem=allHistory.body.items.find(item=>item.coordination?.recordId===oldId);
  assert.equal(oldItem?.supersededByRecordId,newSignal.body.item?.coordination?.recordId);
  const history=await fixtureRpc(dispatch,cs.listRenewalCoordinationHistory,viewer,{
    recordId,page:{pageSize:25,pageToken:""},
  });
  assert.equal(history.body.versions.length,2);
  assert.deepEqual(history.body.versions.map(value=>value.coordination?.version),[2n,1n]);

  // A corrected source may explicitly supersede an active linked coordination
  // and carry forward the same Sales Deal without mutating Sales.
  const transferDealId="cs-renewal-transfer-deal-"+suffix;
  await fixtureRpc(dispatch,DealService.method.createDeal,admin,{
    dealId:transferDealId,name:"Renewal transfer Deal "+suffix,
    accountId:customerSuccessAccountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},
    precondition:pre("renewal-transfer-deal"),
  });
  const transferOld=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-transfer-old-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+10,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Review source correction",linkedDealId:transferDealId,expectedDealVersion:1n,
    precondition:pre("renewal-transfer-old"),
  });
  const transferOldId=transferOld.body.item?.coordination?.recordId;
  assert.ok(transferOldId);
  const transferNew=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-transfer-new-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+11,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Use corrected source version",linkedDealId:transferDealId,expectedDealVersion:1n,
    supersedesRecordId:transferOldId,precondition:pre("renewal-transfer-new"),
  });
  assert.equal(transferNew.body.item?.coordination?.linkedDealSnapshot?.dealId,transferDealId);
  const transferRead=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:transferOldId});
  assert.equal(transferRead.body.item?.supersededByRecordId,transferNew.body.item?.coordination?.recordId);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId:transferOldId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+10,
    ownerIdentity,decision:RenewalDecision.OPEN,nextAction:"Must not update transferred Deal link",
    precondition:pre("renewal-transfer-old-update",1n),
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-transfer-conflict-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+12,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject active Deal link",linkedDealId:transferDealId,expectedDealVersion:1n,
    precondition:pre("renewal-transfer-conflict"),
  })).status,409);

  const followupTaskId="cs-renewal-followup-"+suffix;
  const followupInput={
    planId,taskId:followupTaskId,subject:"Renewal follow-up "+suffix,
    description:"Follow-up for renewal coordination "+recordId,priority:TaskPriority.NORMAL,
    dueAt:{seconds:BigInt(Math.floor(Date.now()/1000)+86_400),nanos:0},
    precondition:pre("renewal-followup"),
  };
  const followup=await fixtureRpc(dispatch,cs.createFollowUpTask,admin,followupInput);
  assert.equal(followup.body.task?.accountId,customerSuccessAccountId);
  assert.match(followup.body.task?.description??"",new RegExp(recordId));
  assert.equal((await fixtureRpc(dispatch,cs.createFollowUpTask,admin,followupInput))
    .body.receipt?.replayed,true);
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    customerSuccessAccountId),tasksBefore+1);

  const wrongAccountDeal=await fixtureRpc(dispatch,DealService.method.getDeal,admin,{dealId});
  const wrongAccountLink=await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-wrong-account-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+13,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject another Account Deal",linkedDealId:dealId,
    expectedDealVersion:wrongAccountDeal.body.deal?.version??1n,
    precondition:pre("renewal-wrong-account"),
  });
  assert.equal(wrongAccountLink.status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-stale-deal-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+14,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject stale Deal version",linkedDealId:renewalDealId,
    expectedDealVersion:1n,precondition:pre("renewal-stale-deal"),
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.EXPANSION,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-conflicting-deal-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+15,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject Deal already linked",linkedDealId:renewalDealId,
    expectedDealVersion:2n,precondition:pre("renewal-conflicting-deal"),
  })).status,409);

  const foreignPartyId="cs-foreign-party-"+suffix;
  const foreignAccountId="cs-foreign-account-"+suffix;
  const foreignDealId="cs-foreign-deal-"+suffix;
  const foreignPipelineId="cs-foreign-pipeline-"+suffix;
  await fixtureRpc(dispatch,DealService.method.createPipeline,tenantB,{
    pipelineId:foreignPipelineId,name:"Foreign renewal pipeline "+suffix,
    stages:[{stageId:"lead",name:"Lead",probabilityBasisPoints:1000}],
    precondition:pre("renewal-foreign-pipeline"),
  });
  await fixtureRpc(dispatch,PartyService.method.createParty,tenantB,{
    partyId:foreignPartyId,kind:2,displayName:"Foreign Customer Success "+suffix,
    precondition:pre("renewal-foreign-party"),
  });
  await fixtureRpc(dispatch,AccountService.method.createAccount,tenantB,{
    accountId:foreignAccountId,name:"Foreign Customer Success Account "+suffix,
    primaryPartyId:foreignPartyId,precondition:pre("renewal-foreign-account"),
  });
  const foreignDeal=await fixtureRpc(dispatch,DealService.method.createDeal,tenantB,{
    dealId:foreignDealId,name:"Foreign renewal Deal "+suffix,accountId:foreignAccountId,
    stage:{pipelineId:foreignPipelineId,stageId:"lead"},
    owner:{owner:{case:"assigneeIdentity",value:"native-b@example.test"}},
    precondition:pre("renewal-foreign-deal"),
  });
  assert.equal(foreignDeal.body.deal?.dealId,foreignDealId);
  assert.equal(foreignDeal.body.deal?.accountId,foreignAccountId);
  assert.equal(foreignDeal.body.deal?.version,1n);
  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-foreign-deal-link-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+16,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must reject foreign tenant Deal",linkedDealId:foreignDealId,
    expectedDealVersion:1n,precondition:pre("renewal-foreign-deal-link"),
  })).status,404);

  assert.equal((await fixtureRpcError(dispatch,cs.createRenewalCoordination,viewer,{
    ...renewalInput,sourceId:"cs-viewer-create-"+suffix,precondition:pre("renewal-viewer-create"),
  })).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,viewer,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Viewer must not update",
    reason:"Forbidden",evidence:"Forbidden",precondition:pre("renewal-viewer-update",2n),
  })).status,403);
  // Explicit supervisor scope retains the existing owner and tenant boundary.
  const globalInput={acrossAccounts:true,opportunityKind:RenewalOpportunityKind.RENEWAL,
    page:{pageSize:100,pageToken:""}};
  const globalAdmin=(await fixtureRpc(dispatch,cs.listRenewalCoordinations,admin,globalInput)).body;
  const globalViewer=(await fixtureRpc(dispatch,cs.listRenewalCoordinations,viewer,globalInput)).body;
  assert.ok(globalAdmin.items.some(item=>item.coordination?.recordId===recordId));
  assert.deepEqual(globalViewer.items,globalAdmin.items);
  const otherGlobal=(await fixtureRpc(dispatch,cs.listRenewalCoordinations,tenantB,globalInput)).body;
  assert.ok(!otherGlobal.items.some(item=>item.coordination?.recordId===recordId));
  assert.equal((await fixtureRpcError(dispatch,cs.listRenewalCoordinations,viewer,{...globalInput,accountId:customerSuccessAccountId})).status,400);
  assert.equal((await fixtureRpcError(dispatch,cs.listRenewalCoordinations,viewer,{...globalInput,planId})).status,400);
  assert.equal((await fixtureRpcError(dispatch,cs.listRenewalCoordinations,viewer,{})).status,400);
  assert.equal((await fixtureRpcError(dispatch,cs.getRenewalCoordination,tenantB,{recordId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,cs.listRenewalCoordinations,tenantB,{
    accountId:customerSuccessAccountId,
  })).status,404);
  const inactivePlanRejection=await fixtureRpcError(dispatch,cs.createRenewalCoordination,admin,{
    planId:inactivePlanId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-inactive-plan-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+17,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Must require an active Success Plan",precondition:pre("renewal-inactive-plan"),
  });
  assert.equal(inactivePlanRejection.status,400);
  assert.equal(inactivePlanRejection.body.code,"failed_precondition");
  assert.equal(await count(sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND source_id=?",
    "cs-inactive-plan-"+suffix),0,"inactive plan rejection must not persist a renewal");


  // Owner-specific reliability: both mutations reach the real signed workerd
  // dispatcher concurrently against the same expected version and local D1.
  const raceInput={
    planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.MANUAL,sourceId:"cs-renewal-race-"+suffix,sourceVersion:1n,
    periodStartEpochDay:periodStart,periodEndEpochDay:periodEnd,
    dueDateEpochDay:renewalDateEpochDays+18,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Concurrent synthetic renewal",precondition:pre("race-create-a"),
  };
  const duplicateInput={...raceInput,precondition:pre("race-create-b")};
  const creates=await Promise.all([
    fixtureRpcRace(dispatch,cs.createRenewalCoordination,admin,raceInput),
    fixtureRpcRace(dispatch,cs.createRenewalCoordination,admin,duplicateInput),
  ]);
  assert.deepEqual(creates.map(result=>result.status),[200,200]);
  const raceId=creates[0].body?.item?.coordination?.recordId;
  assert.ok(raceId);
  assert.equal(creates[1].body?.item?.coordination?.recordId,raceId);
  assert.equal(creates.filter(result=>result.body?.receipt?.replayed===false).length,1);
  const original=creates.find(result=>result.body?.receipt?.replayed===false)?.body?.receipt?.requestId;
  assert.ok(original);
  for(const result of creates){
    assert.equal(result.body?.item?.coordination?.version,1n);
    assert.equal(result.body?.receipt?.originalRequestId,original);
  }
  const state=async()=>({
    head:await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",raceId),
    versions:await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_versions WHERE tenant='tenant-a' AND record_id=? ORDER BY version",raceId),
    receipts:await sql("SELECT key,version,state,original_request_id FROM crm_customer_success_renewal_receipts WHERE tenant='tenant-a' AND resource_id=? ORDER BY key",raceId),
    audits:await sql("SELECT action,request_id FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY request_id",raceId),
  });
  const beforeRace=await state();
  assert.equal(beforeRace.head.length,1);
  assert.equal(beforeRace.versions.length,1);
  assert.equal(beforeRace.receipts.length,2);
  assert.equal(beforeRace.audits.length,1);
  const updateRaceInput={
    recordId:raceId,expectedVersion:1n,dueDateEpochDay:renewalDateEpochDays+18,
    ownerIdentity,decision:RenewalDecision.PROCEED,nextAction:"Concurrent decision A",
    precondition:pre("race-update-a",1n),
  };
  const candidates=[updateRaceInput,{...updateRaceInput,nextAction:"Concurrent decision B",precondition:pre("race-update-b",1n)}];
  const outcomes=await Promise.all(candidates.map(input=>fixtureRpcRace(dispatch,cs.updateRenewalCoordination,admin,input)));
  assert.deepEqual(outcomes.map(result=>result.status).sort((a,b)=>a-b),[200,409]);
  const winnerIndex=outcomes.findIndex(result=>result.status===200);
  const winningInput=candidates[winnerIndex];
  const winningResult=outcomes[winnerIndex];
  const losingInput=candidates[1-winnerIndex];
  assert.ok(winningInput && winningResult && losingInput);
  assert.equal(winningResult.body?.item?.coordination?.version,2n);
  assert.equal(winningResult.body?.item?.coordination?.nextAction,winningInput.nextAction);
  const committed=await state();
  assert.equal(committed.head[0]?.version,2);
  assert.equal(committed.versions.length,2);
  assert.equal(committed.receipts.length,3);
  assert.equal(committed.audits.length,2);
  const winningReceipt=committed.receipts.find(row=>row.key===winningInput.precondition.idempotencyKey);
  assert.ok(winningReceipt);
  assert.equal(winningReceipt.state,committed.head[0]?.state);
  assert.equal(winningReceipt.state,committed.versions[1]?.state);
  assert.equal(winningReceipt.original_request_id,winningResult.body?.receipt?.requestId);
  assert.equal(committed.receipts.some(row=>row.key===losingInput.precondition.idempotencyKey),false);
  assert.ok(committed.audits.some(row=>row.request_id===winningReceipt.original_request_id));

  // Inject a late statement failure at receipt insertion, after the history
  // insert in the real D1 trigger. The entire statement must roll back.
  const faultInput={...winningInput,expectedVersion:2n,nextAction:"Must roll back",
    precondition:pre("rollback",2n)};
  await sql("CREATE TRIGGER fixture_renewal_receipt_abort BEFORE INSERT ON crm_customer_success_renewal_receipts "+
    "WHEN NEW.key LIKE 'customer-success-renewal-rollback-%' BEGIN SELECT RAISE(ABORT,'FIXTURE_RENEWAL_RECEIPT_ABORT'); END");
  try {
    const failed=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,faultInput);
    assert.equal(failed.status,503);
    const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(failed.body).details));
    assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
    assert.equal(detail.commitOutcome,2);
    assert.equal(detail.requestId,failed.headers.get("x-request-id"));
    assert.deepEqual(await state(),committed,"record, versions, receipts and audit roll back together");
  } finally {
    await sql("DROP TRIGGER fixture_renewal_receipt_abort");
  }

  // Existing isolated-harness technique: make the receipt table unavailable
  // AFTER a known committed write, then verify uncertainty on replay and
  // read-only recovery. This is not a fault inside the exact write/read window.
  await sql("ALTER TABLE crm_customer_success_renewal_receipts RENAME TO fixture_unavailable_renewal_receipts");
  try {
    const unavailable=await fixtureRpcError(dispatch,cs.getRenewalMutation,viewer,{
      recordId:raceId,receiptIdempotencyKey:winningInput.precondition.idempotencyKey,
    });
    assert.equal(unavailable.status,503);
    const unknown=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,winningInput);
    assert.equal(unknown.status,503);
    const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(unknown.body).details));
    assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
    assert.equal(detail.commitOutcome,2);
    assert.equal(detail.requestId,unknown.headers.get("x-request-id"));
    const readable=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:raceId});
    assert.equal(readable.body.item?.coordination?.version,2n);
  } finally {
    await sql("ALTER TABLE fixture_unavailable_renewal_receipts RENAME TO crm_customer_success_renewal_receipts");
  }
  const recovery=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:raceId,receiptIdempotencyKey:winningInput.precondition.idempotencyKey,
  });
  assert.equal(recovery.body.confirmedMutation?.resourceVersion,2n);
  assert.equal(recovery.body.confirmedMutation?.originalRequestId,winningReceipt.original_request_id);
  const replayWinner=await fixtureRpc(dispatch,cs.updateRenewalCoordination,admin,winningInput);
  assert.equal(replayWinner.body.receipt?.replayed,true);
  assert.equal(replayWinner.body.item?.coordination?.version,2n);
  assert.deepEqual(await state(),committed,"recovery and replay must not append state or audit");

  // Fail the first receipt read of a fresh committed write. SQLite renames
  // the real table in all original triggers/FKs, so the owner statement still
  // commits its complete history, receipt and audit. Only the lookup name is
  // temporarily a fixture view; before the write the key is absent,
  // afterwards projecting its digest or version raises a real D1 read error.
  const postCommitInput={...winningInput,expectedVersion:2n,nextAction:"Fresh commit with unreadable receipt",
    precondition:pre("postcommit",2n)};
  const postKey=postCommitInput.precondition.idempotencyKey;
  let postRequestId:string|null=null;
  await sql("ALTER TABLE crm_customer_success_renewal_receipts RENAME TO fixture_postcommit_renewal_receipts");
  try {
    await sql("CREATE VIEW crm_customer_success_renewal_receipts AS SELECT tenant,key,"+
      "CASE WHEN key LIKE 'customer-success-renewal-postcommit-%' THEN json_extract('invalid json',char(36)) ELSE digest END AS digest,"+
      "resource_kind,resource_id,CASE WHEN key LIKE 'customer-success-renewal-postcommit-%' THEN json_extract('invalid json',char(36)) ELSE version END AS version,"+
      "state,original_request_id,created_at,actor FROM fixture_postcommit_renewal_receipts");
    try {
      assert.deepEqual(await sql("SELECT digest,version FROM crm_customer_success_renewal_receipts WHERE tenant='tenant-a' AND key=?",postKey),[]);
      const uncertainWrite=await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,postCommitInput);
      assert.equal(uncertainWrite.status,503);
      const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(jsonRecord(uncertainWrite.body).details));
      assert.equal(detail.domainCode,"CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED");
      assert.equal(detail.commitOutcome,2);
      postRequestId=uncertainWrite.headers.get("x-request-id");
      assert.ok(postRequestId);
      assert.equal(detail.requestId,postRequestId);
      const actual=await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_records WHERE tenant='tenant-a' AND id=?",raceId);
      assert.equal(actual.length,1);
      assert.equal(actual[0]?.version,3);
      assert.equal(actual[0]?.request_id,postRequestId);
      const history=await sql("SELECT version,state,request_id FROM crm_customer_success_renewal_versions WHERE tenant='tenant-a' AND record_id=? ORDER BY version",raceId);
      assert.equal(history.length,3);
      assert.deepEqual(history.slice(0,2),committed.versions);
      assert.deepEqual(history[2],actual[0]);
      const physical=await sql("SELECT key,version,state,original_request_id FROM fixture_postcommit_renewal_receipts WHERE tenant='tenant-a' AND resource_id=? ORDER BY key",raceId);
      assert.equal(physical.length,4);
      assert.deepEqual(physical.filter(row=>row.key!==postKey),committed.receipts);
      const exact=physical.find(row=>row.key===postKey);
      assert.equal(exact?.version,3);
      assert.equal(exact?.state,actual[0]?.state);
      assert.equal(exact?.original_request_id,postRequestId);
      const audits=await sql("SELECT action,request_id FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY request_id",raceId);
      assert.equal(audits.length,3);
      assert.deepEqual(audits.filter(row=>row.request_id!==postRequestId),committed.audits);
      assert.equal(audits.find(row=>row.request_id===postRequestId)?.action,"customer_success.renewal.update");
      assert.equal((await fixtureRpcError(dispatch,cs.getRenewalMutation,viewer,{
        recordId:raceId,receiptIdempotencyKey:postKey,
      })).status,503);
      const current=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId:raceId});
      assert.equal(current.body.item?.coordination?.version,3n);
      assert.equal(current.body.item?.coordination?.nextAction,postCommitInput.nextAction);
    } finally {
      await sql("DROP VIEW crm_customer_success_renewal_receipts");
    }
  } finally {
    await sql("ALTER TABLE fixture_postcommit_renewal_receipts RENAME TO crm_customer_success_renewal_receipts");
  }
  assert.ok(postRequestId);
  const postCommitState=await state();
  const recoveredCommit=await fixtureRpc(dispatch,cs.getRenewalMutation,viewer,{
    recordId:raceId,receiptIdempotencyKey:postKey,
  });
  assert.equal(recoveredCommit.body.confirmedMutation?.resourceVersion,3n);
  assert.equal(recoveredCommit.body.confirmedMutation?.originalRequestId,postRequestId);
  assert.deepEqual(await state(),postCommitState,"read-only recovery of the fresh uncertain commit must not retry the write");
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.customer-success.renewal-reliability",record_id:raceId,
    duplicate_create:true,concurrent_cas:true,atomic_receipt_abort:true,unavailable_receipt_recovery:true,postcommit_first_read_fault:true,
    status:"PASS"}));

  const bumped=await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,{
    planId,expectedVersion:2n,name:"Renewal plan revised",
    desiredOutcome:"Retain the customer",ownerIdentity,status:SuccessPlanStatus.ACTIVE,
    renewalDateEpochDays,renewalStage:RenewalStage.REVIEW,renewalRisk:RenewalRisk.NONE,
    renewalBlockers:[],renewalNextAction:"Confirm the revised renewal",
    precondition:pre("renewal-plan-version-bump",2n),
  });
  assert.equal(bumped.body.plan?.version,3n);
  const staleItem=await fixtureRpc(dispatch,cs.getRenewalCoordination,viewer,{recordId});
  assert.equal(staleItem.body.item?.planVersionStale,true);
  assert.equal((await fixtureRpcError(dispatch,cs.updateRenewalCoordination,admin,{
    recordId,expectedVersion:2n,dueDateEpochDay:renewalDateEpochDays,ownerIdentity,
    decision:RenewalDecision.RENEWED,nextAction:"Must reject stale plan",
    reason:"Signed",evidence:"Signed renewal",precondition:pre("renewal-stale-plan",2n),
  })).status,409);

  console.log(JSON.stringify({
    event:"crm.customer-success.renewal-coordination",
    plan_id:planId,record_id:recordId,source_kinds:["health_snapshot","risk_evaluation","customer_review","manual"],
    current_deal_version:2,deal_snapshot_version:1,supersession_record_id:newSignal.body.item?.coordination?.recordId,
    deal_link_transfer_record_id:transferNew.body.item?.coordination?.recordId,
    followup_task_id:followupTaskId,status:"PASS",
  }));
}

// W11B/AR-10: one actual account, a due renewal, original urgent Case and
// withdrawn proactive consent. The employee-approved existing Risk owner
// creates the internal service Task; the cadence owner must not create contact.
// Keep this scenario independent of existing renewal and cadence fixtures.
export async function verifyRenewalServiceHandoff({
  dispatch,sql,admin,viewer,tenantB,sourceSha,runScheduled,reloadAutomationWorker,
}:Pick<Fixture,"dispatch"|"sql"|"admin"|"viewer"|"tenantB"> & {
  sourceSha:string;runScheduled:(offsetMs?:number)=>Promise<void>;reloadAutomationWorker:()=>Promise<void>;
}){
  const cs=CustomerSuccessService.method, cadence=CadenceEnrollmentService.method;
  const cases=CaseService.method, consent=ConsentAuthorizationService.method;
  const suffix=randomUUID(),partyId="w11b-party-"+suffix,accountId="w11b-account-"+suffix;
  const planId="w11b-plan-"+suffix,caseId="w11b-case-"+suffix,queueId="w11b-queue-"+suffix;
  const teamId="w11b-team-"+suffix,contactPointId="w11b-contact-"+suffix;
  const authorizationId="w11b-consent-"+suffix,cadenceId="w11b-cadence-"+suffix;
  const enrollmentId="w11b-enrollment-"+suffix,snapshotId="w11b-health-"+suffix;
  const playbookId="w11b-risk-"+suffix,purpose="sales.cadence.renewal-service";
  const ownerIdentity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
  assert.ok(ownerIdentity);
  const due=Math.floor(Date.now()/86400000)-1;
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:"Renewal service handoff "+suffix,precondition:pre("handoff-party")});
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:"Renewal service handoff",precondition:pre("handoff-account")});
  const plan={planId,accountId,name:"At-risk renewal",desiredOutcome:"Resolve service issue before renewal",
    ownerIdentity,renewalDateEpochDays:due,renewalStage:RenewalStage.REVIEW,renewalRisk:RenewalRisk.HIGH,
    renewalBlockers:["SERVICE_REVIEW_REQUIRED"],renewalNextAction:"Resolve service concern before proactive follow-up",precondition:pre("handoff-plan")};
  await fixtureRpc(dispatch,cs.createSuccessPlan,admin,plan);
  const active=await fixtureRpc(dispatch,cs.updateSuccessPlan,admin,{
    ...plan,expectedVersion:1n,status:SuccessPlanStatus.ACTIVE,precondition:pre("handoff-plan-active",1n),
  });
  assert.equal(active.body.plan?.version,2n);
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId,partyId,kind:1,value:ownerIdentity,preferred:false,precondition:pre("handoff-contact")});
  await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId,precondition:pre("handoff-contact-verify",1n)});
  await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,{authorizationId,partyId,contactPointId,purpose,jurisdiction:"eu",precondition:pre("handoff-grant")});
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId,name:"Renewal proactive contact",purpose,
    steps:[{action:CadenceActionKind.TASK,subject:"Prepare proactive renewal contact",condition:CadenceConditionKind.ALWAYS}],precondition:pre("handoff-cadence")});
  await fixtureRpc(dispatch,cadence.enrollCadence,admin,{enrollmentId,cadenceId,cadenceVersion:1n,partyId,accountId,contactPointId,
    assigneeIdentity:ownerIdentity,timezone:"UTC",precondition:pre("handoff-enroll")});
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{teamId,name:teamId,roster:{memberEmails:[ownerIdentity]},precondition:pre("handoff-team")});
  await fixtureRpc(dispatch,cases.createQueue,admin,{queueId,name:queueId,teamId,precondition:pre("handoff-queue")});
  const urgent=await fixtureRpc(dispatch,cases.createCase,admin,{caseId,accountId,partyId,queueId,priority:CasePriority.URGENT,
    subject:"Critical service issue before renewal",description:"Original service issue",precondition:pre("handoff-case")});
  assert.equal(urgent.body.case?.priority,CasePriority.URGENT);
  assert.ok(urgent.body.receipt?.requestId);
  const withdrawInput={authorizationId,precondition:pre("handoff-withdraw",1n)};
  const withdrawn=await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,withdrawInput);
  assert.ok(withdrawn.body.receipt?.requestId);
  const stateBefore=await sql("SELECT critical_service,allowed FROM crm_sales_cadence_safety WHERE tenant=? AND id=?","tenant-a",enrollmentId);
  assert.deepEqual(stateBefore,[{critical_service:1,allowed:0}]);

  const scopedTasks=()=>sql("SELECT id,version,state FROM crm_activity_task_records WHERE tenant=? AND account_id=? ORDER BY id","tenant-a",accountId);
  const noContact=async()=>{
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",enrollmentId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects e JOIN crm_purpose_contact_intents i ON i.tenant=e.tenant AND i.id=e.intent_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",enrollmentId),[{n:0}]);
  };
  assert.deepEqual(await scopedTasks(),[]);
  // Bound retries by actual dispatcher batches rather than sleeping.
  for(let i=0;i<3;i++){
    await runScheduled(i*300001);
    if((await fixtureRpc(dispatch,cadence.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment?.status===CadenceEnrollmentStatus.STOPPED)break;
  }
  const stopped=(await fixtureRpc(dispatch,cadence.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment;
  assert.equal(stopped?.status,CadenceEnrollmentStatus.STOPPED);
  assert.equal(stopped.outcomeCode,"CRITICAL_SERVICE");
  assert.equal(stopped.lastTaskId,undefined);
  await noContact();
  assert.deepEqual(await scopedTasks(),[]);

  // The actual health projection is captured after the Case and withdrawal.
  // 100 is a fixture threshold, not a calibrated production policy.
  const health=await fixtureRpc(dispatch,cs.refreshHealth,admin,{accountId,planId,snapshotId,rubricVersion:"cs-health-v1",precondition:pre("handoff-health")});
  assert.equal(health.body.snapshot?.status,HealthSnapshotStatus.COMPLETE);
  assert.ok(health.body.snapshot?.score!==undefined);
  const reason="Overdue renewal; review critical Case "+caseId+"; proactive consent withdrawn; internal service handoff only";
  const playbook=await fixtureRpc(dispatch,cs.saveRiskPlaybook,admin,{playbook:{
    playbookId,accountId,accountVersion:1n,version:1n,title:"Service handoff",scoreAtOrBelow:100,
    actionSubject:"Resolve critical service issue before renewal",actionDescription:reason,
  },precondition:pre("handoff-playbook")});
  assert.equal(playbook.body.playbook?.approvedBy,ownerIdentity);
  const evaluateInput={accountId,playbookId,playbookVersion:1n,snapshotId,precondition:pre("handoff-evaluate")};
  const evaluation=await fixtureRpc(dispatch,cs.evaluateRiskPlaybook,admin,evaluateInput);
  assert.equal(evaluation.body.evaluation?.decision,RiskDecision.THRESHOLD_CROSSED);
  const taskId=evaluation.body.evaluation?.taskId;
  assert.ok(taskId);
  const task=(await fixtureRpc(dispatch,TaskService.method.getTask,viewer,{taskId,receiptIdempotencyKey:taskId})).body;
  assert.equal(task.task?.accountId,accountId);
  assert.equal(task.task?.assigneeIdentity,ownerIdentity);
  assert.equal(task.task?.description,reason);
  assert.equal(task.task?.priority,TaskPriority.HIGH);
  const originalTaskRequest=task.confirmedMutation?.originalRequestId;
  assert.ok(originalTaskRequest);
  assert.equal(task.confirmedMutation?.resourceVersion,1n);
  assert.equal((await scopedTasks()).length,1);
  assert.deepEqual(await sql("SELECT original_request_id,task_id,task_version,task_request_id FROM crm_sales_cadence_followup_sources WHERE tenant=? AND account_id=? AND kind='risk_evaluation' AND source_id=? AND source_version=1 AND snapshot_id=?",
    "tenant-a",accountId,playbookId,snapshotId),[{original_request_id:evaluation.body.receipt?.requestId,task_id:taskId,task_version:1,task_request_id:originalTaskRequest}]);

  const renewalInput={planId,opportunityKind:RenewalOpportunityKind.RENEWAL,
    sourceKind:RenewalSourceKind.RISK_EVALUATION,sourceId:playbookId+":"+snapshotId,sourceVersion:1n,
    periodStartEpochDay:due-365,periodEndEpochDay:due-1,dueDateEpochDay:due,ownerIdentity,decision:RenewalDecision.OPEN,
    nextAction:"Resolve original service Case before any renewal outreach",precondition:pre("handoff-renewal")};
  const renewal=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,renewalInput);
  const recordId=renewal.body.item?.coordination?.recordId;
  assert.ok(recordId);
  assert.equal(renewal.body.item?.readiness?.status,RenewalReadinessStatus.OVERDUE);
  assert.equal(renewal.body.item?.coordination?.sourceId,renewalInput.sourceId);
  const tasksBeforeReload=await scopedTasks();
  await reloadAutomationWorker();
  for(let i=0;i<3;i++)await runScheduled(i*300001);
  const replay=await fixtureRpc(dispatch,cs.evaluateRiskPlaybook,admin,{...evaluateInput,precondition:pre("handoff-evaluate-repeat")});
  assert.equal(replay.body.evaluation?.taskId,taskId);
  assert.equal(replay.body.receipt?.originalRequestId,evaluation.body.receipt?.requestId);
  const renewedSignal=await fixtureRpc(dispatch,cs.createRenewalCoordination,admin,{...renewalInput,precondition:pre("handoff-renewal-repeat")});
  assert.equal(renewedSignal.body.item?.coordination?.recordId,recordId);
  assert.equal(renewedSignal.body.receipt?.originalRequestId,renewal.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,withdrawInput)).body.receipt?.originalRequestId,withdrawn.body.receipt?.requestId);
  assert.deepEqual(await scopedTasks(),tasksBeforeReload);
  await noContact();
  assert.deepEqual((await fixtureRpc(dispatch,cadence.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment,stopped);
  assert.equal((await fixtureRpc(dispatch,cases.getCase,viewer,{caseId})).body.case?.priority,CasePriority.URGENT);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create' AND request_id=?","tenant-a",taskId,originalTaskRequest),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_customer_success_renewal_records WHERE tenant=? AND plan_id=?","tenant-a",planId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.cadence.stopped'","tenant-a",enrollmentId),[{n:1}]);
  assert.equal((await fixtureRpcError(dispatch,TaskService.method.getTask,tenantB,{taskId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,cs.getRenewalCoordination,tenantB,{recordId})).status,404);
  console.log(JSON.stringify({event:"crm.wave11.renewal-service-handoff",result:"PASS",source_sha:sourceSha,
    overdue_renewal:true,original_urgent_case:true,withdrawn_consent:true,zero_proactive_contact:true,one_assigned_internal_task:true,
    explicit_reason:true,original_risk_task_receipt:true,one_renewal:true,worker_reload:true,scheduler_retry:true,tenant_isolation:true,external_delivery:false}));
}
