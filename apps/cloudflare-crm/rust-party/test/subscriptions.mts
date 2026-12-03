import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {setTimeout as delay} from "node:timers/promises";
import {ContractService} from "../../../../packages/client/gen/crm/contracts/v2/contract_pb.js";
import {SubscriptionService,SubscriptionState,SubscriptionTransition,EntitlementStatus} from "../../../../packages/client/gen/crm/contracts/v2/subscription_pb.js";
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
  assert.equal((await fixtureRpc(dispatch,rpc.recordSubscriptionUsage,admin,firstUsage)).body.subscription?.balances[0]?.used,2n);
  const renewal={subscriptionId,contractVersion:contract.version,planId,planVersion:1n,
    period:{start:ts(firstEnd),end:ts(firstEnd+600_000)},precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.renewSubscriptionPeriod,viewer,renewal)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.renewSubscriptionPeriod,admin,renewal)).status,409);
  await delay(Math.max(0,firstEnd-Date.now()+30));
  const renewed=await fixtureRpc(dispatch,rpc.renewSubscriptionPeriod,admin,renewal);
  assert.equal(renewed.body.subscription?.version,4n);
  assert.deepEqual(renewed.body.subscription?.balances,[]);
  assert.equal((await fixtureRpc(dispatch,rpc.renewSubscriptionPeriod,admin,renewal)).body.receipt?.replayed,true);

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
  const stop=Date.now()+60_000;
  await fixtureRpc(dispatch,ContractService.method.terminateContract,admin,{contractId,effectiveAt:ts(stop),reason:"Subscription fixture end",precondition:pre(contract.version)});
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,{...grant,asOf:ts(stop)})).body.status,EntitlementStatus.CONTRACT_INELIGIBLE);
  await fixtureRpc(dispatch,rpc.transitionSubscription,admin,{subscriptionId,transition:SubscriptionTransition.TERMINATE,precondition:pre(9n)});
  assert.equal((await fixtureRpc(dispatch,rpc.checkEntitlement,viewer,grant)).body.status,EntitlementStatus.SUBSCRIPTION_INACTIVE);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_subscription_events WHERE tenant=? AND subscription_id=?","tenant-a",subscriptionId),[{n:10}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_subscription_receipts WHERE tenant=? AND subscription_id=?","tenant-a",subscriptionId),[{n:10}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",subscriptionId),[{n:10}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.subscriptions.native",result:"PASS",source_sha:f.sourceSha,
    all_rpc:true,period_rollover:true,concurrent_usage:true,receipt_recovery:true,source_termination:true,rollback:true,role_and_tenant:true,browser_reload_recovery:true}));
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
