import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {AutomationService,AutomationApprovalMode as Mode,AutomationApprovalDecision as Decision,
  AutomationApprovalGateStatus as Gate,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {MemberService,MemberRole} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {dealCreationInput} from "../../../../packages/client/test/cloudflare-deal-fixture.ts";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  accountId:string;contactId:string;admin:string;viewer:string;tenantB:string;knownService:string;
  jwt:(email:string)=>string;
  runScheduled:(input:{cron:string;scheduledTime:Date})=>Promise<{outcome:string;noRetry:boolean}>;
};
export async function verifyAutomationApprovals({dispatch,sql,accountId,contactId,admin,viewer,tenantB,knownService,jwt,runScheduled}:Fixture){
  const suffix=randomUUID(),first="native-a@example.test",second="approval-"+suffix+"@example.test";
  const methods=AutomationService.method;
  const key=(label:string,expectedVersion?:bigint)=>({idempotencyKey:"f2-"+label+"-"+suffix,
    ...(expectedVersion===undefined?{}:{expectedVersion})});
  const enrolled=await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,
    {email:second,role:MemberRole.ADMIN,precondition:key("member")});
  assert.equal(enrolled.status,200);
  assert.equal(enrolled.body.member?.role,MemberRole.ADMIN);
  assert.equal(enrolled.body.member?.active,true);
  assert.equal(enrolled.body.member?.email,second);
  const reviewer=jwt(second);
  const tick=async()=>{const r=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
    assert.equal(r.outcome,"ok");assert.equal(r.noRetry,false);};
  const count=async(taskId:string)=>Number((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",taskId))[0]?.n);
  async function scenario(label:string,mode:Mode,delaySeconds=0n,expirySeconds=3600n){
    const ruleId="f2-rule-"+label+"-"+suffix,sourceId="f2-deal-"+label+"-"+suffix;
    const put={ruleId,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,taskSubject:"F2 "+label,assigneeEmail:first,dueAfterSeconds:3600n,
      approvalPolicy:{mode,firstApprover:first,secondApprover:mode===Mode.SINGLE?"":second,delaySeconds,expirySeconds},
      precondition:key(label+"-rule")};
    const published=await fixtureRpcRace(dispatch,methods.putAutomationRule,admin,put);
    assert.equal(published.status,200,JSON.stringify(published.errorBody));
    assert.equal(published.body?.rule?.approvalPolicy?.mode,mode);
    assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,
      {...dealCreationInput(sourceId,accountId,contactId),name:"F2 "+label,precondition:key(label+"-deal")})).status,200);
    await tick();
    const read={ruleId,sourceId,sourceType:AutomationTrigger.DEAL_CREATED,expectedRuleVersion:1n};
    const get=async(receiptIdempotencyKey?:string)=>(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,
      {...read,...(receiptIdempotencyKey?{receiptIdempotencyKey}:{})})).body;
    const run=(await get()).run;assert.ok(run?.approvalGate);assert.equal(run.attemptCount,0n);
    assert.equal(await count(run.taskId),0);
    const input=(slot:string,decision=Decision.APPROVE)=>({ruleId,ruleVersion:1n,sourceId,expectedTaskId:run.taskId,
      decision,precondition:key(label+"-"+slot)});
    const disable=async()=>assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,
      {...put,enabled:false,precondition:key(label+"-disable",1n)})).status,200);
    return {read,get,run,input,disable};
  }
  // Serial: no second vote before the first; no service, Viewer or cross-tenant vote.
  const serial=await scenario("serial",Mode.SERIAL,12n);
  const a=serial.input("first"),b=serial.input("second");
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,viewer,a)).status,403);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,knownService,a)).status,403);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,tenantB,a)).status,404);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,reviewer,b)).status,400);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,{...a,expectedTaskId:"wrong-task"})).status,400);
  const saved=await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,a);
  assert.equal(saved.status,200);assert.equal(saved.body.evidence?.actor,first);
  assert.equal(saved.body.evidence?.slot,1);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,a)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,{...a,decision:Decision.REJECT})).status,409);
  const proof=await serial.get(a.precondition.idempotencyKey);
  assert.deepEqual(proof.confirmedApproval,saved.body.evidence);assert.equal(proof.confirmedMutation?.resourceVersion,1n);
  await tick();assert.equal(await count(serial.run.taskId),0);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,b)).status,200);
  const gate=(await serial.get()).run?.approvalGate;assert.ok(gate);
  if(gate.status===Gate.WAITING_TIME){await tick();assert.equal(await count(serial.run.taskId),0);}
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,Number(gate.notBeforeUnixMillis)-Date.now()+150)));
  await Promise.all([tick(),tick()]);await tick();
  assert.equal((await serial.get()).run?.approvalGate?.status,Gate.COMMITTED);
  assert.equal(await count(serial.run.taskId),1);
  await serial.disable();
  // Parallel join: independently authorized distinct slots, reverse ordering.
  const parallel=await scenario("parallel",Mode.PARALLEL);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,parallel.input("second"))).status,200);
  await tick();assert.equal(await count(parallel.run.taskId),0);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,parallel.input("first"))).status,200);
  await tick();await tick();assert.equal(await count(parallel.run.taskId),1);
  assert.equal((await parallel.get()).run?.approvalGate?.status,Gate.COMMITTED);
  await parallel.disable();
  const reject=await scenario("reject",Mode.SINGLE);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,reject.input("reject",Decision.REJECT))).status,200);
  await tick();assert.equal((await reject.get()).run?.approvalGate?.status,Gate.REJECTED);
  assert.equal(await count(reject.run.taskId),0);assert.equal((await reject.get()).run?.attemptCount,0n);
  await reject.disable();
  const cancel=await scenario("cancel",Mode.SINGLE);
  assert.equal((await fixtureRpc(dispatch,methods.cancelAutomationRun,admin,{...cancel.read,precondition:key("cancel-run")})).status,200);
  await tick();assert.equal((await cancel.get()).run?.approvalGate?.status,Gate.CANCELLED);
  assert.equal(await count(cancel.run.taskId),0);await cancel.disable();
  const expired=await scenario("expired",Mode.SINGLE,0n,2n);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,Number(expired.run.approvalGate!.expiresAtUnixMillis)-Date.now()+150)));
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,expired.input("late"))).status,400);
  await tick();assert.equal((await expired.get()).run?.approvalGate?.status,Gate.EXPIRED);
  assert.equal(await count(expired.run.taskId),0);await expired.disable();
  const revoked=await scenario("revoked",Mode.PARALLEL);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,revoked.input("first"))).status,200);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,revoked.input("second"))).status,200);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,
    {email:second,active:false,precondition:key("revoke",1n)})).status,200);
  await tick();assert.equal((await revoked.get()).run?.approvalGate?.status,Gate.AUTHORITY_MISSING);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,
    {email:second,active:true,precondition:key("restore",2n)})).status,200);
  await tick();assert.equal((await revoked.get()).run?.approvalGate?.status,Gate.AUTHORITY_MISSING);
  assert.equal(await count(revoked.run.taskId),0);await revoked.disable();
  console.log(JSON.stringify({event:"crm.native-f2-durable-approvals",result:"PASS",serial:true,parallel:true,
    signed_authority:true,receipt_recovery:true,expiry:true,cancellation:true,revocation_fenced:true,
    original_task_owner:true,cron_independent:true}));
}
