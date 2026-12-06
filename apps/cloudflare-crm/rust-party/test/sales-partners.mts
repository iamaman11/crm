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
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1_000_000});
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
  const grantId="partner-grant-"+randomUUID();
  const issue={grantId,dealId,dealVersion:deal.version,partnerAccountId:loser.partnerAccountId,
    contribution:PartnerContribution.INFLUENCE,subject:"native-viewer@example.test",
    expiresAt:ts(Date.now()+60_000),precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,viewer,issue)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,expiresAt:ts(Date.now()-1000)})).status,400);
  const granted=await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,issue);
  assert.equal(granted.body.grant?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.issueDealPartnerGrant,admin,issue)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDealPartnerGrant,admin,{...issue,subject:"native-a@example.test"})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.getDealPartnerGrant,viewer,{grantId})).body.grant?.subject,issue.subject);
  assert.equal((await fixtureRpcError(dispatch,rpc.getDealPartnerGrant,tenantB,{grantId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.listDealPartnerGrants,viewer,{dealId,page:{pageSize:10}})).body.grants.length,1);
  const scoped={...influence,grant:{grantId,version:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,admin,scoped)).status,403,"a grant cannot be used by a different signed human");
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,tenantB,scoped)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,contribution:PartnerContribution.SOURCE})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,expectedDealVersion:deal.version+1n})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,grant:{grantId,version:2n}})).status,403);
  const submitted=await fixtureRpc(dispatch,rpc.registerDealPartner,viewer,scoped);
  assert.equal(submitted.body.registration?.registeredBy,issue.subject);
  assert.equal(submitted.body.registration?.grant?.grantId,grantId);
  assert.equal((await fixtureRpc(dispatch,rpc.registerDealPartner,viewer,scoped)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.decideDealPartner,viewer,decide(influence.registrationId,PartnerDecision.ACCEPT))).status,403);
  const revoke={grantId,dealId,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.revokeDealPartnerGrant,viewer,revoke)).status,403);
  const revoked=await fixtureRpc(dispatch,rpc.revokeDealPartnerGrant,admin,revoke);
  assert.equal(revoked.body.grant?.version,2n);
  assert.ok(revoked.body.grant?.revokedAt);
  assert.equal((await fixtureRpc(dispatch,rpc.revokeDealPartnerGrant,admin,revoke)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,{...scoped,registrationId:"partner-"+randomUUID(),precondition:key()})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerDealPartner,viewer,scoped)).status,403,"revoked capability cannot be replayed as a new authorized invocation");
  assert.equal((await fixtureRpc(dispatch,rpc.getDealPartnerGrant,admin,{grantId,receiptIdempotencyKey:issue.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_partner_grant_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.grant_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.grant_id=?","tenant-a",grantId))[0]?.n,2);
  await fixtureRpc(dispatch,rpc.decideDealPartner,admin,decide(influence.registrationId,PartnerDecision.ACCEPT));
  console.log(JSON.stringify({event:"crm.native.partner-grant",result:"PASS",subject:true,tenant:true,exact_scope:true,revocation:true,replay:true,decision_denied:true}));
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
