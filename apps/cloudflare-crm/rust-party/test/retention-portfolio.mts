import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {CustomerSuccessService} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {fixtureRpc} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;
};
const pre=()=>({idempotencyKey:"retention-portfolio-"+randomUUID()});

export async function verifyRetentionPortfolioScale({dispatch,sql,admin,viewer,tenantB}:Fixture){
  const tenant="tenant-retention-scale",suffix=randomUUID();
  const partyId="retention-scale-party-"+suffix;
  const ids=Array.from({length:101},(_,index)=>
    "retention-scale-"+String(index).padStart(3,"0")+"-"+suffix);
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
    partyId,kind:2,displayName:"Retention portfolio scale fixture",precondition:pre(),
  });
  for(const accountId of ids){
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{
      accountId,name:"Retention portfolio "+accountId,primaryPartyId:partyId,precondition:pre(),
    });
  }
  const last=ids.at(-1);
  assert.ok(last);
  const end=BigInt(Math.floor(Date.now()/1000)-60);
  const input={periodStart:{seconds:end-86400n,nanos:0},periodEndExclusive:{seconds:end,nanos:0}};
  const cs=CustomerSuccessService.method,snapshotId="retention-scale-health-"+suffix;
  await fixtureRpc(dispatch,cs.refreshHealth,admin,{
    accountId:last,snapshotId,rubricVersion:"cs-health-v1",precondition:pre(),
  });
  const audit=async()=>(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant))[0]?.n;
  const before=await audit();
  const first=(await fixtureRpc(dispatch,cs.getRetentionPortfolio,viewer,input)).body;
  assert.equal(first.accountScopeComplete,true);
  assert.deepEqual(first.sources.map(source=>source.accountId),ids);
  assert.equal(first.sources.at(-1)?.snapshotId,snapshotId);
  assert.equal(first.sources.at(-1)?.snapshotVersion,1n);
  assert.equal(first.sources.filter(source=>source.snapshotId!==undefined).length,1);
  assert.equal(first.complete,false);
  assert.equal(first.knownOutcomeRetentionPercent,undefined);
  const second=(await fixtureRpc(dispatch,cs.getRetentionPortfolio,admin,input)).body;
  assert.deepEqual(second.sources,first.sources);
  const foreign=(await fixtureRpc(dispatch,cs.getRetentionPortfolio,tenantB,input)).body;
  assert.equal(foreign.sources.some(source=>ids.includes(source.accountId)),false);
  assert.equal(await audit(),before);
}
