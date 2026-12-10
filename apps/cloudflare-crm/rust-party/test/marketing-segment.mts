import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MarketingSegmentService,SegmentAccountStatus as S} from "../../../../packages/client/gen/crm/sales/v2/marketing_segment_pb.js";
import {AccountService,AccountStatus} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyMarketingSegments({dispatch,sql,admin,viewer,tenantB,sourceSha}:{
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;sourceSha:string;
}){
  const rpc=MarketingSegmentService.method;
  const key=()=>({idempotencyKey:randomUUID()});
  const prefix="segment-"+randomUUID();
  const create=async(suffix:string)=>{
    const partyId=prefix+"-party-"+suffix,accountId=prefix+"-account-"+suffix;
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:prefix+" "+suffix,precondition:key()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:prefix+" "+suffix,precondition:key()});
    return {accountId,partyId};
  };
  const a=await create("a"),b=await create("b");
  const dynamic={segmentId:prefix+"-dynamic",name:"Active marketing accounts",selection:{selection:{case:"dynamicAccounts" as const,value:{search:prefix,status:S.ACTIVE}}},precondition:key()};
  const fixed={segmentId:prefix+"-static",name:"Selected marketing accounts",selection:{selection:{case:"staticAccounts" as const,value:{accountIds:[a.accountId]}}},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.captureMarketingSegment,viewer,dynamic)).status,403);
  const saved=await fixtureRpc(dispatch,rpc.captureMarketingSegment,admin,dynamic);
  assert.equal(saved.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.captureMarketingSegment,admin,dynamic)).body.receipt?.replayed,true);
  await fixtureRpc(dispatch,rpc.captureMarketingSegment,admin,fixed);
  const initial=(await fixtureRpc(dispatch,rpc.getMarketingSegment,viewer,{segmentId:dynamic.segmentId,version:1n})).body.segment;
  assert.deepEqual(initial?.members.map(m=>[m.accountId,m.partyId,m.accountVersion]),[[a.accountId,a.partyId,1n],[b.accountId,b.partyId,1n]]);
  const accountUpdate={accountId:a.accountId,name:prefix+" a",status:AccountStatus.INACTIVE,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,AccountService.method.updateAccount,admin,accountUpdate)).status,200);
  const updated={...dynamic,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,rpc.captureMarketingSegment,admin,updated)).body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpcError(dispatch,rpc.captureMarketingSegment,admin,{...updated,precondition:{...key(),expectedVersion:1n}})).status,409);
  const latest=(await fixtureRpc(dispatch,rpc.getMarketingSegment,viewer,{segmentId:dynamic.segmentId})).body.segment;
  assert.deepEqual(latest?.members.map(m=>m.accountId),[b.accountId]);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getMarketingSegment,admin,{segmentId:dynamic.segmentId,version:1n})).body.segment,initial);
  const staticRead=(await fixtureRpc(dispatch,rpc.getMarketingSegment,viewer,{segmentId:fixed.segmentId})).body.segment;
  assert.deepEqual(staticRead?.members.map(m=>[m.accountId,m.accountVersion]),[[a.accountId,1n]]);
  assert.equal((await fixtureRpcError(dispatch,rpc.getMarketingSegment,tenantB,{segmentId:dynamic.segmentId})).status,404);
  const first=(await fixtureRpc(dispatch,rpc.listMarketingSegments,viewer,{segmentId:dynamic.segmentId,page:{pageSize:1}})).body;
  assert.equal(first.segments[0]?.version,1n);
  const next=first.pageInfo?.nextPageToken;assert.ok(next);
  assert.equal((await fixtureRpc(dispatch,rpc.listMarketingSegments,viewer,{segmentId:dynamic.segmentId,page:{pageSize:1,pageToken:next}})).body.segments[0]?.version,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.getMarketingSegment,viewer,{segmentId:dynamic.segmentId,receiptIdempotencyKey:dynamic.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,saved.body.receipt?.requestId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_marketing_segments WHERE tenant=? AND segment_id=?","tenant-a",dynamic.segmentId),[{n:2}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.marketing.segment.capture'","tenant-a",dynamic.segmentId),[{n:2}]);
  console.log(JSON.stringify({event:"crm.native.marketing-segment",result:"PASS",source_sha:sourceSha,static_retained:true,dynamic_recomputed:true,source_versions:true,immutable:true,replay:true,cas:true,pagination:true,role_tenant:true}));
}
