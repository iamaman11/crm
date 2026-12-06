import assert from "node:assert/strict";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {fixtureRpc, fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {formatRpcFailure} from "../../scripts/rpc-error-response.mts";

type Fixture={
  dispatch:RpcDispatch;
  admin:string;
  viewer:string;
  tenantB:string;
  accountId:string;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
};

export async function verifySalesStageRules({dispatch,admin,viewer,tenantB,accountId,sql}:Fixture){
  const sales=DealService.method;
  const pipelineId="wave8-stage-rules";
  const stages=[
    {stageId:"initial",name:"Initial",probabilityBasisPoints:1000,rules:{allowSkip:false,exit:{requireAmount:true}}},
    {stageId:"qualified",name:"Qualified",probabilityBasisPoints:5000,rules:{entry:{requireExpectedCloseDate:true}}},
    {stageId:"final",name:"Final",probabilityBasisPoints:9000,rules:{entry:{adminOnly:true}}}
  ];
  const created=await fixtureRpc(dispatch,sales.createPipeline,admin,{
    pipelineId,name:"Stage criteria",stages,precondition:{idempotencyKey:"w8d-stage-rules-create"}
  });
  assert.equal(created.status,200,formatRpcFailure(created));
  assert.equal(created.body.pipeline?.stages[0]?.rules?.allowSkip,false);
  const read=(await fixtureRpc(dispatch,sales.getPipeline,viewer,{pipelineId})).body.pipeline;
  assert.equal(read?.stages[0]?.rules?.exit?.requireAmount,true);
  assert.equal(read?.stages[1]?.rules?.entry?.requireExpectedCloseDate,true);
  assert.equal((await fixtureRpcError(dispatch,sales.getPipeline,tenantB,{pipelineId})).status,404);
  const stage=(stageId:string,ordinal:number)=>({pipelineId,stageId,ordinal});
  const base={name:"Stage criteria deal",accountId};
  assert.equal((await fixtureRpcError(dispatch,sales.createDeal,admin,{
    ...base,dealId:"w8d-stage-direct-denied",stage:stage("qualified",2),
    precondition:{idempotencyKey:"w8d-stage-direct-denied"}
  })).status,409,"direct creation cannot bypass entry criteria");
  const dealId="w8d-stage-rules-deal";
  const deal=await fixtureRpc(dispatch,sales.createDeal,admin,{
    ...base,dealId,stage:stage("initial",1),precondition:{idempotencyKey:"w8d-stage-deal-create"}
  });
  assert.equal(deal.status,200,formatRpcFailure(deal));
  const move=(targetStage:ReturnType<typeof stage>,expectedVersion:bigint,key:string)=>({
    dealId,targetStage,targetStatus:1,precondition:{expectedVersion,idempotencyKey:key}
  });
  const denied=move(stage("qualified",2),1n,"w8d-stage-exit-denied");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,denied)).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.closeDeal,admin,{
    dealId,outcome:2,reasonCode:"test",precondition:{expectedVersion:1n,idempotencyKey:"w8d-stage-close-denied"}
  })).status,409,"closing cannot bypass exit criteria");
  const updated=await fixtureRpc(dispatch,sales.updateDeal,admin,{
    dealId,amount:{operation:{case:"set",value:{currencyCode:"USD",minorUnits:12345n}}},
    precondition:{expectedVersion:1n,idempotencyKey:"w8d-stage-add-amount"}
  });
  assert.equal(updated.status,200,formatRpcFailure(updated));
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,
    move(stage("qualified",2),2n,"w8d-stage-entry-denied"))).status,409);
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,admin,
    move(stage("final",3),2n,"w8d-stage-skip-denied"))).status,409);
  const complete=await fixtureRpc(dispatch,sales.updateDeal,admin,{
    dealId,expectedCloseDate:{operation:{case:"set",value:{year:2027,month:12,day:1}}},
    precondition:{expectedVersion:2n,idempotencyKey:"w8d-stage-add-date"}
  });
  assert.equal(complete.status,200,formatRpcFailure(complete));
  const request=move(stage("qualified",2),3n,"w8d-stage-valid");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,viewer,request)).status,403);
  const applied=await fixtureRpc(dispatch,sales.advanceStage,admin,request);
  assert.equal(applied.status,200,formatRpcFailure(applied));
  assert.equal(applied.body.deal?.stage?.stageId,"qualified");
  assert.equal(applied.body.deal?.version,4n);
  assert.equal((await fixtureRpc(dispatch,sales.advanceStage,admin,request)).body.receipt?.replayed,true);
  const actual=(await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal;
  assert.equal(actual?.version,4n);
  assert.equal(actual?.stage?.stageId,"qualified");
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_deal_receipts WHERE tenant=? AND key IN ('w8d-stage-exit-denied','w8d-stage-entry-denied','w8d-stage-skip-denied','w8d-stage-close-denied','w8d-stage-direct-denied')","tenant-a"))[0]?.n,0);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_link_delivery_records WHERE tenant=? AND deal_id=?","tenant-a",dealId))[0]?.n,1);
  const delegated=await fixtureRpc(dispatch,sales.setOpportunityParticipant,admin,{
    dealId,email:"native-viewer@example.test",role:3,
    precondition:{expectedVersion:4n,idempotencyKey:"w8d-stage-delegate"}
  });
  assert.equal(delegated.status,200,formatRpcFailure(delegated));
  assert.equal(delegated.body.deal?.version,5n);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.capabilities?.advance,true,
    "the signed lead has the existing scoped permission before the stage restriction");
  const restricted=move(stage("final",3),5n,"w8d-stage-admin-only");
  assert.equal((await fixtureRpcError(dispatch,sales.advanceStage,viewer,restricted)).status,403);
  assert.equal((await fixtureRpc(dispatch,sales.getDeal,viewer,{dealId})).body.deal?.version,5n);
  const adminApplied=await fixtureRpc(dispatch,sales.advanceStage,admin,restricted);
  assert.equal(adminApplied.status,200,formatRpcFailure(adminApplied));
  assert.equal(adminApplied.body.deal?.stage?.stageId,"final");
  console.log(JSON.stringify({event:"crm.native-sales-stage-rules",result:"PASS",entry:true,exit:true,skip:true,replay:true,tenant:true,delegated_role:true}));
}
