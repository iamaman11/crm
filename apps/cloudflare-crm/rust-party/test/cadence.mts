import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {SalesCadenceService,CadenceActionKind as A,CadenceConditionKind as C} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyCadenceVersions({dispatch,sql,admin,viewer,tenantB,sourceSha}:{
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;sourceSha:string;
}){
  const rpc=SalesCadenceService.method;
  const key=()=>({idempotencyKey:randomUUID()});
  const cadenceId="cadence-"+randomUUID();
  const first={cadenceId,name:"Follow-up cadence",purpose:"sales.followup",
    steps:[{action:A.TASK,subject:"Prepare follow-up",delaySeconds:60,condition:C.ALWAYS},{action:A.WAIT,delaySeconds:300,condition:C.ACTIVITY_COMPLETED}],precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishCadenceVersion,viewer,first)).status,403);
  const published=await fixtureRpc(dispatch,rpc.publishCadenceVersion,admin,first);
  assert.equal(published.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishCadenceVersion,admin,first)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishCadenceVersion,admin,{...first,name:"Different replay"})).status,409);
  const v1=(await fixtureRpc(dispatch,rpc.getCadenceVersion,viewer,{cadenceId,version:1n})).body.definition;
  assert.equal(v1?.steps[0]?.subject,"Prepare follow-up");
  const second={...first,name:"Revised follow-up",precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,rpc.publishCadenceVersion,admin,second)).body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishCadenceVersion,admin,{...second,precondition:{...key(),expectedVersion:1n}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceVersion,tenantB,{cadenceId})).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceVersion,admin,{cadenceId,version:1n})).body.definition,v1);
  const current=(await fixtureRpc(dispatch,rpc.getCadenceVersion,viewer,{cadenceId,receiptIdempotencyKey:first.precondition.idempotencyKey})).body;
  assert.equal(current.definition?.version,2n);
  assert.equal(current.confirmedMutation?.resourceVersion,1n);
  assert.equal(current.confirmedMutation?.originalRequestId,published.body.receipt?.requestId);
  const page=(await fixtureRpc(dispatch,rpc.listCadenceVersions,viewer,{cadenceId,page:{pageSize:1}})).body;
  assert.equal(page.definitions[0]?.version,1n);
  const next=page.pageInfo?.nextPageToken;
  assert.ok(next);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceVersions,viewer,{cadenceId,page:{pageSize:1,pageToken:next}})).body.definitions[0]?.version,2n);
  const latest=(await fixtureRpc(dispatch,rpc.listCadenceVersions,viewer,{page:{pageSize:25}})).body.definitions.find(v=>v.cadenceId===cadenceId);
  assert.equal(latest?.version,2n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_versions WHERE tenant=? AND cadence_id=?","tenant-a",cadenceId),[{n:2}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.cadence.publish'","tenant-a",cadenceId),[{n:2}]);
  console.log(JSON.stringify({event:"crm.native.cadence-versions",result:"PASS",source_sha:sourceSha,immutable:true,replay:true,cas:true,pagination:true,role_tenant:true}));
}
