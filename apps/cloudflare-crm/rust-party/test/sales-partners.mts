import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {DealService,PartnerContribution,PartnerDecision} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;dealId:string;customerAccountId:string;
};
const key=()=>({idempotencyKey:"partner-"+randomUUID()});
export async function verifyDealPartners({dispatch,sql,admin,viewer,tenantB,dealId,customerAccountId}:Fixture){
  const rpc=DealService.method;
  const deal=(await fixtureRpc(dispatch,rpc.getDeal,viewer,{dealId})).body.deal!;
  const accounts=await sql("SELECT id FROM crm_account_records WHERE tenant=? AND id<>? AND json_extract(state,'$.status')='active' ORDER BY id LIMIT 2","tenant-a",customerAccountId);
  assert.equal(accounts.length,2,"Two existing active partner account fixtures required");
  const register=(partnerAccountId:string,contribution:PartnerContribution)=>({
    registrationId:"partner-"+randomUUID(),dealId,expectedDealVersion:deal.version,
    partnerAccountId,contribution,sourceReference:"evidence-"+randomUUID(),precondition:key()
  });
  const a=register(String(accounts[0]?.id),PartnerContribution.SOURCE);
  const b=register(String(accounts[1]?.id),PartnerContribution.SOURCE);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,a)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,tenantB,a)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,{...a,partnerAccountId:customerAccountId})).status,400);
  const first=await fixtureRpc(dispatch,rpc.registerDealPartner,admin,a);
  assert.equal(first.body.registration?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.registerDealPartner,admin,a)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,{...a,registrationId:"partner-"+randomUUID(),precondition:key()})).status,409);
  await fixtureRpc(dispatch,rpc.registerDealPartner,admin,b);
  const decide=(registrationId:string,decision:PartnerDecision)=>({registrationId,dealId,expectedDealVersion:deal.version,
    decision,reason:"Explicit review of source evidence",precondition:{...key(),expectedVersion:1n}});
  const outcomes=await Promise.all([
    fixtureRpcRace(dispatch,rpc.decideDealPartner,admin,decide(a.registrationId,PartnerDecision.ACCEPT)),
    fixtureRpcRace(dispatch,rpc.decideDealPartner,admin,decide(b.registrationId,PartnerDecision.ACCEPT))
  ]);
  assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);
  const loser=outcomes[0]?.status===200?b:a;
  const reject=decide(loser.registrationId,PartnerDecision.REJECT);
  await fixtureRpc(dispatch,rpc.decideDealPartner,admin,reject);
  assert.equal((await fixtureRpc(dispatch,rpc.decideDealPartner,admin,reject)).body.receipt?.replayed,true);
  const influence=register(loser.partnerAccountId,PartnerContribution.INFLUENCE);
  await fixtureRpc(dispatch,rpc.registerDealPartner,admin,influence);
  await fixtureRpc(dispatch,rpc.decideDealPartner,admin,decide(influence.registrationId,PartnerDecision.ACCEPT));
  const result=(await fixtureRpc(dispatch,rpc.listDealPartners,viewer,{dealId,page:{pageSize:10}})).body.registrations;
  assert.equal(result.filter(x=>x.contribution===PartnerContribution.SOURCE&&x.decision===PartnerDecision.ACCEPT).length,1);
  assert.equal(result.filter(x=>x.contribution===PartnerContribution.INFLUENCE&&x.decision===PartnerDecision.ACCEPT).length,1);
  assert.equal((await fixtureRpcError(dispatch,rpc.getDealPartner,tenantB,{registrationId:a.registrationId})).status,404);
  const read=await fixtureRpc(dispatch,rpc.getDealPartner,viewer,{registrationId:a.registrationId,receiptIdempotencyKey:a.precondition.idempotencyKey});
  assert.equal(read.body.confirmedMutation?.resourceVersion,1n);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getDeal,viewer,{dealId})).body.deal,deal);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_partner_registration_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.registration_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.deal_id=?","tenant-a",dealId))[0]?.n,6);
  console.log(JSON.stringify({event:"crm.native.partner-registration",result:"PASS",source_conflict:true,influence_separate:true,replay:true,tenant:true,audit:true}));
}
