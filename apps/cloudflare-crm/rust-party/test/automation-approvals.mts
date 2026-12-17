import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {AutomationService,AutomationApprovalMode as Mode,AutomationApprovalDecision as Decision,
  AutomationApprovalGateStatus as Gate,AutomationTrigger,AutomationCalendarFrequency,AutomationStepKind} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {TaskPriority} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {InteractionService} from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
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
  reloadAutomationWorker:()=>Promise<void>;
};
export async function verifyAutomationApprovals({dispatch,sql,accountId,contactId,admin,viewer,tenantB,knownService,jwt,runScheduled,reloadAutomationWorker}:Fixture){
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
  async function scenario(label:string,mode:Mode,delaySeconds=0n,expirySeconds=3600n,joinAny=false,
    escalation?:{escalationSlot:bigint;escalationApprover:string;escalationAfterSeconds:bigint}){
    const ruleId="f2-rule-"+label+"-"+suffix,sourceId="f2-deal-"+label+"-"+suffix;
    const put={ruleId,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,taskSubject:"F2 "+label,assigneeEmail:first,dueAfterSeconds:3600n,
      approvalPolicy:{mode,firstApprover:first,secondApprover:mode===Mode.SINGLE?"":second,delaySeconds,expirySeconds,joinAny,...escalation},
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
  {
    // Escalation transfers an undecided slot, never a vote. D1 time is
    // authoritative; the scheduler may not use a future timestamp to transfer early.
    const escalation={escalationSlot:1n,escalationApprover:second,escalationAfterSeconds:5n};
    const escalated=await scenario("escalation",Mode.SINGLE,0n,3600n,false,escalation);
    const due=Number(escalated.run.approvalGate!.escalationDueUnixMillis);
    const transfers=()=>sql("SELECT x.* FROM crm_activity_automation_approval_escalations x JOIN crm_activity_automation_runs r ON r.tenant=x.tenant AND r.seq=x.run_seq WHERE r.tenant=? AND r.task_id=?","tenant-a",escalated.run.taskId);
    assert.equal(escalated.run.approvalGate?.escalationApprover,second);
    assert.equal(escalated.run.approvalGate?.escalatedAtUnixMillis,0n);
    assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,reviewer,escalated.input("too-early"))).status,403);
    const early=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(due-1)});
    assert.equal(early.outcome,"ok");assert.deepEqual(await transfers(),[]);
    await reloadAutomationWorker();
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,due-Date.now()+150)));
    await Promise.all([tick(),tick()]);await tick();
    const physical=await transfers();assert.equal(physical.length,1);
    const transferred=(await escalated.get()).run;assert.ok(transferred?.approvalGate);
    assert.equal(transferred.approvalGate.firstDelegate,second);
    assert.ok(transferred.approvalGate.escalatedAtUnixMillis>=BigInt(due));
    assert.equal(transferred.approvalGate.firstDecision,Decision.UNSPECIFIED);
    assert.equal(transferred.attemptCount,0n);assert.equal(await count(escalated.run.taskId),0);
    await reloadAutomationWorker();assert.deepEqual(await transfers(),physical);
    assert.deepEqual((await escalated.get()).run,transferred);
    assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,escalated.input("old-actor"))).status,403);
    const vote=escalated.input("backup-vote");
    assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,viewer,vote)).status,403);
    assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,tenantB,vote)).status,404);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,vote)).status,200);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,vote)).body.receipt?.replayed,true);
    await tick();await tick();assert.equal(await count(escalated.run.taskId),1);
    assert.equal((await escalated.get()).run?.approvalGate?.status,Gate.COMMITTED);
    assert.deepEqual(await transfers(),physical);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_activity_automation_step_history h JOIN crm_activity_automation_runs r ON r.tenant=h.tenant AND r.seq=h.run_seq WHERE r.tenant=? AND r.task_id=? AND h.kind='approval_escalated'","tenant-a",escalated.run.taskId))[0]?.n),1);
    await escalated.disable();
    const cancelledEscalation=await scenario("cancel-escalation",Mode.SINGLE,0n,3600n,false,escalation);
    assert.equal((await fixtureRpc(dispatch,methods.cancelAutomationRun,admin,{...cancelledEscalation.read,precondition:key("cancel-escalation-run")})).status,200);
    const cancelDue=Number(cancelledEscalation.run.approvalGate!.escalationDueUnixMillis);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,cancelDue-Date.now()+150)));
    await tick();assert.equal((await cancelledEscalation.get()).run?.approvalGate?.escalatedAtUnixMillis,0n);
    assert.equal(await count(cancelledEscalation.run.taskId),0);await cancelledEscalation.disable();
    // A serial second slot is not eligible until the first human has approved.
    const backup="escalation-"+suffix+"@example.test";
    assert.equal((await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,
      {email:backup,role:MemberRole.ADMIN,precondition:key("escalation-member")})).status,200);
    const backupJwt=jwt(backup);
    const secondSlot={escalationSlot:2n,escalationApprover:backup,escalationAfterSeconds:2n};
    const serialEscalation=await scenario("serial-escalation",Mode.SERIAL,0n,3600n,false,secondSlot);
    const serialDue=Number(serialEscalation.run.approvalGate!.escalationDueUnixMillis);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,serialDue-Date.now()+150)));
    await tick();assert.equal((await serialEscalation.get()).run?.approvalGate?.escalatedAtUnixMillis,0n);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,serialEscalation.input("first"))).status,200);
    await tick();assert.equal((await serialEscalation.get()).run?.approvalGate?.secondDelegate,backup);
    assert.equal(await count(serialEscalation.run.taskId),0);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,backupJwt,serialEscalation.input("backup"))).status,200);
    await tick();assert.equal(await count(serialEscalation.run.taskId),1);await serialEscalation.disable();
    // Parallel ALL still needs both distinct humans after transfer; ANY
    // remains waiting after the other slot rejects and completes once on approval.
    for(const joinAny of [false,true]){
      const label=joinAny?"parallel-any-escalation":"parallel-all-escalation";
      const joined=await scenario(label,Mode.PARALLEL,0n,3600n,joinAny,
        {escalationSlot:1n,escalationApprover:backup,escalationAfterSeconds:2n});
      const joinedDue=Number(joined.run.approvalGate!.escalationDueUnixMillis);
      assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,
        joined.input("other",joinAny?Decision.REJECT:Decision.APPROVE))).status,200);
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,joinedDue-Date.now()+150)));
      await tick();await tick();
      const joinedGate=(await joined.get()).run?.approvalGate;assert.ok(joinedGate);
      assert.equal(joinedGate.status,Gate.WAITING_APPROVAL);
      assert.equal(joinedGate.firstDelegate,backup);
      assert.equal(joinedGate.secondDecision,joinAny?Decision.REJECT:Decision.APPROVE);
      assert.equal(joinedGate.firstDecision,Decision.UNSPECIFIED);
      assert.equal(await count(joined.run.taskId),0);
      assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,backupJwt,joined.input("backup"))).status,200);
      await Promise.all([tick(),tick()]);await tick();
      assert.equal(await count(joined.run.taskId),1);
      assert.equal((await joined.get()).run?.approvalGate?.status,Gate.COMMITTED);
      await joined.disable();
    }
    // A completed or explicitly delegated slot must not be transferred again.
    const decided=await scenario("decided-escalation",Mode.SINGLE,0n,3600n,false,
      {escalationSlot:1n,escalationApprover:backup,escalationAfterSeconds:5n});
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,decided.input("first"))).status,200);
    const delegatedBefore=await scenario("delegate-before-escalation",Mode.SINGLE,0n,3600n,false,
      {escalationSlot:1n,escalationApprover:backup,escalationAfterSeconds:5n});
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,{
      ...delegatedBefore.input("delegate",Decision.DELEGATE),delegateEmail:second
    })).status,200);
    const skipDue=Number(delegatedBefore.run.approvalGate!.escalationDueUnixMillis);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,skipDue-Date.now()+150)));
    await tick();await tick();
    assert.equal((await decided.get()).run?.approvalGate?.escalatedAtUnixMillis,0n);
    assert.equal(await count(decided.run.taskId),1);
    assert.equal((await delegatedBefore.get()).run?.approvalGate?.firstDelegate,second);
    assert.equal((await delegatedBefore.get()).run?.approvalGate?.escalatedAtUnixMillis,0n);
    assert.equal(await count(delegatedBefore.run.taskId),0);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,delegatedBefore.input("vote"))).status,200);
    await tick();assert.equal(await count(delegatedBefore.run.taskId),1);
    await decided.disable();await delegatedBefore.disable();
    // Revocation after transfer and vote fences the original Task effect,
    // including restoration with a new membership version.
    const revokeEscalation=await scenario("revoke-escalation",Mode.SINGLE,0n,3600n,false,
      {escalationSlot:1n,escalationApprover:backup,escalationAfterSeconds:2n});
    const revokeDue=Number(revokeEscalation.run.approvalGate!.escalationDueUnixMillis);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,revokeDue-Date.now()+150)));
    await tick();assert.equal((await revokeEscalation.get()).run?.approvalGate?.firstDelegate,backup);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,backupJwt,revokeEscalation.input("vote"))).status,200);
    assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,
      {email:backup,active:false,precondition:key("escalation-revoke",1n)})).status,200);
    await tick();assert.equal((await revokeEscalation.get()).run?.approvalGate?.status,Gate.AUTHORITY_MISSING);
    assert.equal(await count(revokeEscalation.run.taskId),0);
    assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,
      {email:backup,active:true,precondition:key("escalation-restore",2n)})).status,200);
    await tick();assert.equal((await revokeEscalation.get()).run?.approvalGate?.status,Gate.AUTHORITY_MISSING);
    assert.equal((await revokeEscalation.get()).run?.attemptCount,0n);
    assert.equal(await count(revokeEscalation.run.taskId),0);await revokeEscalation.disable();
    console.log(JSON.stringify({event:"crm.native-w8-approval-escalation",result:"PASS",before_due_no_transfer:true,
      duplicate_tick_once:true,reload:true,original_approver_denied:true,viewer_tenant_denied:true,
      no_automatic_vote:true,one_task_receipt:true,cancel_fenced:true,serial_slot_order:true,parallel_all_any:true,prior_vote_and_delegation_fenced:true,revoked_backup_zero_effect:true}));
  }
  // Serial: no second vote before the first; no service, Viewer or cross-tenant vote.
  const serial=await scenario("serial",Mode.SERIAL,12n);
  const a=serial.input("first"),b=serial.input("second");
  const assertMyQueue=async(identity:string,ruleId:string,expected:string[])=>{
    const response=await fixtureRpc(dispatch,methods.listAutomationRuns,identity,{
      ruleId,awaitingMyApproval:true,includeSummary:true,page:{pageSize:1}
    });
    assert.equal(response.status,200);
    assert.deepEqual(response.body.runs.map(run=>run.taskId),expected);
    assert.equal(response.body.summary?.total,BigInt(expected.length));
    assert.equal(response.body.pageInfo?.nextPageToken??"","");
  };
  await assertMyQueue(admin,a.ruleId,[serial.run.taskId]);
  await assertMyQueue(reviewer,a.ruleId,[]);
  await assertMyQueue(viewer,a.ruleId,[]);
  await assertMyQueue(knownService,a.ruleId,[]);
  await assertMyQueue(tenantB,a.ruleId,[]);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,viewer,a)).status,403);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,knownService,a)).status,403);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,tenantB,a)).status,404);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,reviewer,b)).status,400);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,{...a,expectedTaskId:"wrong-task"})).status,400);
  const saved=await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,a);
  assert.equal(saved.status,200);assert.equal(saved.body.evidence?.actor,first);
  assert.equal(saved.body.evidence?.slot,1);
  await assertMyQueue(admin,a.ruleId,[]);
  await assertMyQueue(reviewer,a.ruleId,[serial.run.taskId]);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,a)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,{...a,decision:Decision.REJECT})).status,409);
  const proof=await serial.get(a.precondition.idempotencyKey);
  assert.deepEqual(proof.confirmedApproval,saved.body.evidence);assert.equal(proof.confirmedMutation?.resourceVersion,1n);
  await tick();assert.equal(await count(serial.run.taskId),0);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,b)).status,200);
  await assertMyQueue(admin,a.ruleId,[]);
  await assertMyQueue(reviewer,a.ruleId,[]);
  const gate=(await serial.get()).run?.approvalGate;assert.ok(gate);
  if(gate.status===Gate.WAITING_TIME){await tick();assert.equal(await count(serial.run.taskId),0);}
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,Number(gate.notBeforeUnixMillis)-Date.now()+150)));
  await Promise.all([tick(),tick()]);await tick();
  assert.equal((await serial.get()).run?.approvalGate?.status,Gate.COMMITTED);
  assert.equal(await count(serial.run.taskId),1);
  await serial.disable();
  // Parallel join: independently authorized distinct slots, reverse ordering.
  const parallel=await scenario("parallel",Mode.PARALLEL);
  const secondVote=parallel.input("second");
  await assertMyQueue(admin,secondVote.ruleId,[parallel.run.taskId]);
  await assertMyQueue(reviewer,secondVote.ruleId,[parallel.run.taskId]);
  const secondSaved=await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,secondVote);
  assert.equal(secondSaved.status,200);
  await assertMyQueue(admin,secondVote.ruleId,[parallel.run.taskId]);
  await assertMyQueue(reviewer,secondVote.ruleId,[]);
  await tick();assert.equal(await count(parallel.run.taskId),0);
  const readJoin=()=>parallel.get(secondVote.precondition.idempotencyKey);
  const beforeReload=await readJoin();
  assert.ok(beforeReload.confirmedApproval);
  assert.deepEqual(beforeReload.confirmedApproval,secondSaved.body.evidence);
  const readDecisions=()=>sql("SELECT d.* FROM crm_activity_automation_approval_decisions d JOIN crm_activity_automation_runs r ON r.tenant=d.tenant AND r.seq=d.run_seq WHERE r.tenant=? AND r.task_id=? ORDER BY d.slot","tenant-a",parallel.run.taskId);
  const decisionsBefore=await readDecisions();
  assert.equal(decisionsBefore.length,1);
  await reloadAutomationWorker();
  assert.deepEqual(await readDecisions(),decisionsBefore,"partial join decision must survive native reload");
  const afterReload=await readJoin();
  assert.ok(beforeReload.confirmedMutation&&afterReload.confirmedMutation);
  // A read has its own request ID, while the original mutation receipt,
  // resource version, approval evidence and entire run must remain identical.
  assert.ok(afterReload.confirmedMutation.requestId);
  assert.notEqual(afterReload.confirmedMutation.requestId,beforeReload.confirmedMutation.requestId);
  assert.equal(afterReload.confirmedMutation.originalRequestId,secondSaved.body.evidence?.originalRequestId);
  assert.deepEqual(afterReload,{
    ...beforeReload,confirmedMutation:{...beforeReload.confirmedMutation,requestId:afterReload.confirmedMutation.requestId}
  },"signed approval and original receipt readback must survive reload");
  await tick();assert.equal(await count(parallel.run.taskId),0);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,secondVote)).body.receipt?.replayed,true);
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
  assert.equal(await count(expired.run.taskId),0);
  await Promise.all([tick(),tick()]);await tick();
  const expiredHistory=(await expired.get()).run?.stepHistory.filter(event=>event.kind===AutomationStepKind.APPROVAL_EXPIRED);
  assert.equal(expiredHistory?.length,1);assert.equal(expiredHistory?.[0]?.attempt,0n);
  assert.ok(expiredHistory?.[0]&&expiredHistory[0].atUnixMillis>=expired.run.approvalGate!.expiresAtUnixMillis);
  const expiryAudit=await sql("SELECT request_id,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activities.automation.approval.expire'","tenant-a",expired.run.taskId);
  assert.deepEqual(expiryAudit,[{request_id:expiredHistory?.[0]?.requestId,actor:"service:crm-automation"}]);
  await reloadAutomationWorker();
  assert.deepEqual((await expired.get()).run?.stepHistory.filter(event=>event.kind===AutomationStepKind.APPROVAL_EXPIRED),expiredHistory);
  assert.equal((await expired.get()).run?.attemptCount,0n);
  assert.equal(await count(expired.run.taskId),0);
  const cancelledHistory=(await cancel.get()).run?.stepHistory;
  assert.equal(cancelledHistory?.filter(event=>event.kind===AutomationStepKind.CANCELLED).length,1);
  assert.equal(cancelledHistory?.filter(event=>event.kind===AutomationStepKind.APPROVAL_EXPIRED).length,0);
  await expired.disable();
  console.log(JSON.stringify({event:"crm.native-w8-approval-expiry-history",result:"PASS",observed_once:true,
    signed_reload:true,atomic_audit:true,cancel_distinct:true,no_attempt_or_task:true}));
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
  // Any join: one rejection is not the final result if the other slot can approve.
  const any=await scenario("any",Mode.PARALLEL,0n,3600n,true);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,any.input("first",Decision.REJECT))).status,200);
  await tick();assert.equal(await count(any.run.taskId),0);
  assert.equal((await any.get()).run?.approvalGate?.status,Gate.WAITING_APPROVAL);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,any.input("second"))).status,200);
  await tick();await tick();assert.equal(await count(any.run.taskId),1);
  await any.disable();
  const anyRejected=await scenario("any-both-reject",Mode.PARALLEL,0n,3600n,true);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,anyRejected.input("first",Decision.REJECT))).status,200);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,anyRejected.input("second",Decision.REJECT))).status,200);
  await tick();assert.equal((await anyRejected.get()).run?.approvalGate?.status,Gate.REJECTED);
  assert.equal(await count(anyRejected.run.taskId),0);await anyRejected.disable();
  // Concurrent signed cancellation must fence the effect whether the vote
  // is recorded just before cancellation or rejected because cancellation won.
  const cancelRace=await scenario("cancel-race",Mode.SINGLE);
  const [vote,cancelled]=await Promise.all([
    fixtureRpcRace(dispatch,methods.decideAutomationApproval,admin,cancelRace.input("vote")),
    fixtureRpcRace(dispatch,methods.cancelAutomationRun,admin,{...cancelRace.read,precondition:key("cancel-race-run")})
  ]);
  assert.ok([200,400].includes(vote.status),JSON.stringify(vote.errorBody));
  assert.equal(cancelled.status,200,JSON.stringify(cancelled.errorBody));
  await tick();assert.equal((await cancelRace.get()).run?.approvalGate?.status,Gate.CANCELLED);
  assert.equal(await count(cancelRace.run.taskId),0);await cancelRace.disable();
  // One-hop run-specific transfer: the original human must sign; the delegate
  // already has active admin rights and cannot transfer the slot further.
  const delegated=await scenario("delegate",Mode.SINGLE);
  const transfer={...delegated.input("transfer",Decision.DELEGATE),delegateEmail:second};
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,viewer,transfer)).status,403);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,reviewer,transfer)).status,403);
  const transferred=await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,transfer);
  assert.equal(transferred.status,200);assert.equal(transferred.body.evidence?.delegateEmail,second);
  await assertMyQueue(admin,transfer.ruleId,[]);
  await assertMyQueue(reviewer,transfer.ruleId,[delegated.run.taskId]);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,transfer)).body.receipt?.replayed,true);
  assert.equal((await delegated.get(transfer.precondition.idempotencyKey)).confirmedApproval?.delegateEmail,second);
  assert.equal((await any.get(transfer.precondition.idempotencyKey)).confirmedApproval,undefined);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,{
    ...any.input("cross-run",Decision.DELEGATE),delegateEmail:second,precondition:transfer.precondition
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,reviewer,{
    ...delegated.input("second-hop",Decision.DELEGATE),delegateEmail:first
  })).status,403);
  assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,admin,delegated.input("original"))).status,403);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,delegated.input("delegate-vote"))).status,200);
  await tick();await tick();assert.equal(await count(delegated.run.taskId),1);
  await delegated.disable();
  const delegateRevoked=await scenario("delegate-revoked",Mode.SINGLE);
  const revokedTransfer={...delegateRevoked.input("transfer",Decision.DELEGATE),delegateEmail:second};
  const transferSaved=(await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,revokedTransfer)).body;
  const revokedVote=delegateRevoked.input("vote");
  const voteSaved=(await fixtureRpc(dispatch,methods.decideAutomationApproval,reviewer,revokedVote)).body;
  assert.ok(transferSaved.evidence&&voteSaved.evidence);
  const revokedDecisions=()=>sql("SELECT d.* FROM crm_activity_automation_approval_decisions d JOIN crm_activity_automation_runs r ON r.tenant=d.tenant AND r.seq=d.run_seq WHERE r.tenant=? AND r.task_id=? ORDER BY d.slot","tenant-a",delegateRevoked.run.taskId);
  const decisionSnapshot=await revokedDecisions();
  assert.equal(decisionSnapshot.length,1);
  assert.equal(await count(delegateRevoked.run.taskId),0);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
    email:second,active:false,precondition:key("delegate-revoke",3n)
  })).status,200);
  const auditAfterRevoke=await sql("SELECT * FROM crm_audit WHERE tenant_id=? ORDER BY rowid","tenant-a");
  for(const input of [revokedVote,delegateRevoked.input("after-revoke")]){
    assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,reviewer,input)).status,401);
  }
  assert.deepEqual(await revokedDecisions(),decisionSnapshot);
  assert.deepEqual(await sql("SELECT * FROM crm_audit WHERE tenant_id=? ORDER BY rowid","tenant-a"),auditAfterRevoke);
  await reloadAutomationWorker();
  await tick();assert.equal((await delegateRevoked.get()).run?.approvalGate?.status,Gate.AUTHORITY_MISSING);
  assert.equal(await count(delegateRevoked.run.taskId),0);
  const originalTransfer=await delegateRevoked.get(revokedTransfer.precondition.idempotencyKey);
  const originalVote=await delegateRevoked.get(revokedVote.precondition.idempotencyKey);
  assert.deepEqual(originalTransfer.confirmedApproval,transferSaved.evidence);
  assert.deepEqual(originalVote.confirmedApproval,voteSaved.evidence);
  assert.equal(originalVote.confirmedMutation?.originalRequestId,voteSaved.evidence.originalRequestId);
  assert.deepEqual(await revokedDecisions(),decisionSnapshot);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
    email:second,active:true,precondition:key("delegate-restore",4n)
  })).status,200);
  await tick();assert.equal((await delegateRevoked.get()).run?.approvalGate?.status,Gate.AUTHORITY_MISSING);
  assert.equal(await count(delegateRevoked.run.taskId),0);
  assert.deepEqual(await revokedDecisions(),decisionSnapshot);
  console.log(JSON.stringify({event:"crm.wave11.delegated-next-step-revoked",result:"PASS",original_vote_preserved:true,
    original_transfer_preserved:true,revoked_retry_denied:true,revoked_new_key_denied:true,denial_no_audit:true,
    worker_reload:true,next_protected_effect_zero:true,restored_membership_fenced:true}));
  await delegateRevoked.disable();
  console.log(JSON.stringify({event:"crm.native-w8-automation-join-delegation",result:"PASS",any_single_approval:true,
    any_both_reject:true,cancel_vote_race:true,cross_run_receipt_fenced:true,second_hop_denied:true,delegate_revocation_fenced:true}));
  // A separate human published the rule. Approval by a still-authorized
  // administrator must not grant the revoked publisher authority to execute.
  const publisher="w8-publisher-"+suffix+"@example.test";
  assert.equal((await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,
    {email:publisher,role:MemberRole.ADMIN,precondition:key("publisher-member")})).status,200);
  const publisherRule="w8-publisher-rule-"+suffix,publisherDeal="w8-publisher-deal-"+suffix;
  assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,jwt(publisher),{
    ruleId:publisherRule,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,
    taskSubject:"W8 authority fence",assigneeEmail:first,dueAfterSeconds:0n,
    approvalPolicy:{mode:Mode.SINGLE,firstApprover:first,secondApprover:"",delaySeconds:0n,expirySeconds:3600n},
    precondition:key("publisher-rule")
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,
    {...dealCreationInput(publisherDeal,accountId,contactId),name:"W8 publisher source",
      precondition:key("publisher-deal")})).status,200);
  await tick();
  const publisherRead={ruleId:publisherRule,sourceId:publisherDeal,sourceType:AutomationTrigger.DEAL_CREATED,expectedRuleVersion:1n};
  const pinned=(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,publisherRead)).body.run;
  assert.ok(pinned?.approvalGate);
  assert.equal(pinned.attemptCount,0n);
  assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,{
    ruleId:publisherRule,sourceId:publisherDeal,ruleVersion:1n,expectedTaskId:pinned.taskId,
    decision:Decision.APPROVE,precondition:key("publisher-approved")
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,
    {email:publisher,active:false,precondition:key("publisher-revoke",1n)})).status,200);
  await tick();
  const blocked=(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,publisherRead)).body.run;
  assert.equal(blocked?.disposition,12);
  assert.equal(blocked?.attemptCount,0n);
  assert.equal(await count(pinned.taskId),0);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,
    {email:publisher,active:true,precondition:key("publisher-restore",2n)})).status,200);
  await Promise.all([tick(),tick()]);
  const stillBlocked=(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,publisherRead)).body.run;
  assert.equal(stillBlocked?.disposition,12,"restored membership cannot revive the old pinned authority");
  assert.equal(await count(pinned.taskId),0);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?",
    "tenant-a",pinned.taskId))[0]?.n,0);
  assert.equal((await fixtureRpc(dispatch,methods.cancelAutomationRun,admin,{
    ...publisherRead,precondition:key("publisher-cancel")
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
    ruleId:publisherRule,trigger:AutomationTrigger.DEAL_CREATED,enabled:false,
    taskSubject:"W8 authority fence",assigneeEmail:first,dueAfterSeconds:0n,
    approvalPolicy:{mode:Mode.SINGLE,firstApprover:first,secondApprover:"",delaySeconds:0n,expirySeconds:3600n},
    precondition:key("publisher-disable",1n)
  })).status,200);
  console.log(JSON.stringify({event:"crm.native-w8-automation-publisher-fence",result:"PASS",revoked:true,
    restored_does_not_revive:true,zero_effect:true,closed_ui:true}));
  // A signed manual claim may opt into the existing native wait/approval
  // engine, but only with the original initiating member revision pinned.
  const initiator="w8-manual-initiator-"+suffix+"@example.test";
  assert.equal((await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,{
    email:initiator,role:MemberRole.ADMIN,precondition:key("manual-member")
  })).status,200);
  const manualRule="w8-manual-deferred-"+suffix;
  const manualPut={ruleId:manualRule,trigger:AutomationTrigger.INTERACTION_CREATED,enabled:true,
    taskSubject:"W8 manual durable approval",assigneeEmail:first,dueAfterSeconds:0n,waitAfterSeconds:120n,
    approvalPolicy:{mode:Mode.SINGLE,firstApprover:first,secondApprover:"",delaySeconds:0n,expirySeconds:3600n},
    precondition:key("manual-rule")};
  assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,manualPut)).status,200);
  const manualSource=async(label:string,token:string)=>{
    const sourceId="w8-manual-"+label+"-"+suffix;
    assert.equal((await fixtureRpc(dispatch,InteractionService.method.createInteraction,admin,{
      interactionId:sourceId,accountId,kind:1,text:"W8 manual deferred "+label,
      occurredAt:{seconds:1700000000n,nanos:0},precondition:key(label+"-source")
    })).status,200);
    const input={ruleId:manualRule,interactionId:sourceId,expectedRuleVersion:1n,precondition:key(label+"-run")};
    const saved=await fixtureRpcRace(dispatch,methods.runInteractionAutomation,token,input);
    assert.equal(saved.status,200,JSON.stringify(saved.errorBody));
    const run=saved.body?.run;assert.ok(run?.approvalGate);
    assert.equal(run.approvalGate.status,Gate.WAITING_APPROVAL);
    assert.equal(run.attemptCount,0n);assert.ok(run.waitUntilUnixMillis>0n);
    assert.equal(await count(run.taskId),0);
    const read={ruleId:manualRule,sourceType:AutomationTrigger.INTERACTION_CREATED,sourceId,expectedRuleVersion:1n};
    const get=async()=>(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,read)).body.run;
    const proof=await fixtureRpc(dispatch,methods.getAutomationRun,viewer,{
      ...read,receiptIdempotencyKey:input.precondition.idempotencyKey
    });
    assert.equal(proof.body.confirmedMutation?.originalRequestId,run.originalRequestId);
    assert.equal((await fixtureRpc(dispatch,methods.runInteractionAutomation,token,input)).body.receipt?.replayed,true);
    const vote={ruleId:manualRule,sourceType:AutomationTrigger.INTERACTION_CREATED,sourceId,
      ruleVersion:1n,expectedTaskId:run.taskId,decision:Decision.APPROVE,precondition:key(label+"-vote")};
    assert.equal((await fixtureRpcError(dispatch,methods.decideAutomationApproval,viewer,vote)).status,403);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,vote)).status,200);
    return {run,get,read,input};
  };
  const authorized=await manualSource("manual-authorized",admin);
  const revokedManual=await manualSource("manual-revoked",jwt(initiator));
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
    email:initiator,active:false,precondition:key("manual-revoke",1n)
  })).status,200);
  const tickAt=async(at:number)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(at)})).outcome,"ok");
  await reloadAutomationWorker();
  await tickAt(Number(authorized.run.waitUntilUnixMillis)-1);
  assert.equal(await count(authorized.run.taskId),0);
  await tickAt(Number(authorized.run.waitUntilUnixMillis));
  await tickAt(Number(revokedManual.run.waitUntilUnixMillis)+1);
  assert.equal((await authorized.get())?.status,2);assert.equal(await count(authorized.run.taskId),1);
  assert.equal((await revokedManual.get())?.disposition,12);assert.equal(await count(revokedManual.run.taskId),0);
  assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
    email:initiator,active:true,precondition:key("manual-restore",2n)
  })).status,200);
  await tickAt(Number(revokedManual.run.waitUntilUnixMillis)+2);
  assert.equal((await revokedManual.get())?.disposition,12);assert.equal(await count(revokedManual.run.taskId),0);
  assert.equal((await fixtureRpcError(dispatch,methods.runInteractionAutomation,admin,{
    ...revokedManual.input,precondition:key("manual-bypass")
  })).status,400);
  assert.equal((await fixtureRpc(dispatch,methods.cancelAutomationRun,admin,{
    ...revokedManual.read,precondition:key("manual-cancel")
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
    ...manualPut,enabled:false,precondition:key("manual-disable",1n)
  })).status,200);
  console.log(JSON.stringify({event:"crm.native-w8-manual-deferred",result:"PASS",
    signed_manual_claim:true,claim_receipt:true,approval:true,wait_before_due:true,closed_ui:true,reload:true,
    one_effect:true,initiator_revocation:true,restoration_fenced:true,manual_retry_fenced:true}));
  // Timer-specific publication, revision and authority proof. Generic Deal
  // wait tests do not establish the distinct scheduled occurrence boundary.
  {
    const ruleId="w8-timer-pinned-"+suffix;
    const start=Date.now()+120_000;
    const day=86_400_000;
    const anchor=start-day;
    const put={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
      taskSubject:"W8 timer original revision",assigneeEmail:first,dueAfterSeconds:0n,
      scheduleAccountId:accountId,scheduleStartMillis:BigInt(anchor),
      scheduleIntervalSeconds:86_400n,waitAfterSeconds:120n};
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...put,precondition:key("timer-pinned-rule")
    })).status,200);
    const rows=()=>sql("SELECT rule_version,source_schedule_millis FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY rule_version,source_schedule_millis","tenant-a",ruleId);
    await tickAt(start-1);
    assert.deepEqual(await rows(),[],"prepublication occurrences must never be backfilled");
    await tickAt(start);
    const read={ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,
      sourceId:"schedule-"+start,expectedRuleVersion:1n};
    const get=async()=>(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,read)).body.run;
    const original=await get();assert.ok(original);
    assert.equal(original.disposition,15);assert.equal(original.attemptCount,0n);
    assert.equal(original.waitUntilUnixMillis,BigInt(start+120_000));
    assert.equal(await count(original.taskId),0);
    const nextStart=start+60_000;
    const next={...put,taskSubject:"W8 timer second revision",scheduleStartMillis:BigInt(nextStart),
      scheduleIntervalSeconds:0n,waitAfterSeconds:0n};
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...next,precondition:key("timer-pinned-v2",1n)
    })).status,200);
    await reloadAutomationWorker();
    assert.deepEqual(await get(),original);
    await tickAt(nextStart-1);
    assert.deepEqual(await rows(),[{rule_version:1,source_schedule_millis:start}]);
    await tickAt(nextStart);
    const secondRead={...read,sourceId:"schedule-"+nextStart,expectedRuleVersion:2n};
    const secondRun=(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,secondRead)).body.run;
    assert.ok(secondRun);assert.equal(secondRun.status,2);
    assert.notEqual(secondRun.taskId,original.taskId);
    assert.equal(await count(secondRun.taskId),1);
    await tickAt(start+120_000-1);
    assert.equal((await get())?.disposition,15);assert.equal(await count(original.taskId),0);
    await Promise.all([tickAt(start+120_000),tickAt(start+120_000)]);
    assert.equal((await get())?.status,2);assert.equal(await count(original.taskId),1);
    assert.equal((await sql("SELECT json_extract(task_intent,'$.subject') subject FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",original.taskId))[0]?.subject,put.taskSubject);
    assert.equal((await sql("SELECT json_extract(task_intent,'$.subject') subject FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",secondRun.taskId))[0]?.subject,next.taskSubject);
    assert.deepEqual(await rows(),[{rule_version:1,source_schedule_millis:start},{rule_version:2,source_schedule_millis:nextStart}]);
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...next,enabled:false,precondition:key("timer-pinned-disable",2n)
    })).status,200);

    const revokedStart=start+180_000;
    const revokedPut={...put,ruleId:"w8-timer-revoked-"+suffix,
      scheduleStartMillis:BigInt(revokedStart),scheduleIntervalSeconds:0n};
    // The existing publisher was restored above at membership version 3.
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,jwt(publisher),{
      ...revokedPut,precondition:key("timer-revoked-rule")
    })).status,200);
    await tickAt(revokedStart);
    const revokedRead={ruleId:revokedPut.ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,
      sourceId:"schedule-"+revokedStart,expectedRuleVersion:1n};
    const revokedGet=async()=>(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,revokedRead)).body.run;
    const revokedRun=await revokedGet();assert.ok(revokedRun);
    assert.equal(revokedRun.disposition,15);assert.equal(await count(revokedRun.taskId),0);
    assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
      email:publisher,active:false,precondition:key("timer-publisher-revoke",3n)
    })).status,200);
    await reloadAutomationWorker();
    await tickAt(Number(revokedRun.waitUntilUnixMillis));
    assert.equal((await revokedGet())?.disposition,12);
    assert.equal((await revokedGet())?.attemptCount,0n);
    assert.equal(await count(revokedRun.taskId),0);
    assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
      email:publisher,active:true,precondition:key("timer-publisher-restore",4n)
    })).status,200);
    await tickAt(Number(revokedRun.waitUntilUnixMillis)+1);
    assert.equal((await revokedGet())?.disposition,12);
    assert.equal(await count(revokedRun.taskId),0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",revokedRun.taskId))[0]?.n,0);
    assert.equal((await fixtureRpc(dispatch,methods.cancelAutomationRun,admin,{
      ...revokedRead,precondition:key("timer-revoked-cancel")
    })).status,200);
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...revokedPut,enabled:false,precondition:key("timer-revoked-disable",1n)
    })).status,200);
    console.log(JSON.stringify({event:"crm.native-w8-schedule-revision-authority",result:"PASS",
      no_prepublication_backfill:true,pinned_wait_revision:true,new_revision_distinct:true,
      native_reload:true,one_receipt_per_occurrence:true,revoked_publisher_zero_effect:true,
      restoration_fenced:true}));
  }
  // Finite UTC civil dates use the original Activities recurrence policy.
  {
    const ruleId="w8-civil-months-"+suffix;
    const year=new Date().getUTCFullYear()+1;
    const start=Date.UTC(year,0,31,9,15,0,123);
    const feb=Date.UTC(year,2,0,9,15,0,123);
    const march=Date.UTC(year,2,31,9,15,0,123);
    const put={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
      taskSubject:"W8 civil date series",assigneeEmail:first,dueAfterSeconds:0n,
      scheduleAccountId:accountId,scheduleStartMillis:BigInt(start),
      scheduleCalendarFrequency:AutomationCalendarFrequency.MONTHLY,
      scheduleCalendarInterval:1n,scheduleCalendarCount:3n};
    for(const [label,patch] of [
      ["elapsed",{scheduleIntervalSeconds:60n}],["count",{scheduleCalendarCount:257n}],
      ["interval",{scheduleCalendarInterval:0n}],["trigger",{trigger:AutomationTrigger.DEAL_CREATED}]
    ] as const){
      assert.equal((await fixtureRpcError(dispatch,methods.putAutomationRule,admin,{
        ...put,...patch,precondition:key("civil-"+label)
      })).status,400);
    }
    const saved=await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...put,precondition:key("civil-publish")
    });
    assert.equal(saved.status,200);assert.equal(saved.body.rule?.scheduleCalendarCount,3n);
    assert.deepEqual((await fixtureRpc(dispatch,methods.getAutomationRule,viewer,{ruleId,version:1n})).body.rule,saved.body.rule);
    const rows=()=>sql("SELECT source_schedule_millis,task_id,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_schedule_millis","tenant-a",ruleId);
    await tickAt(start-1);assert.deepEqual(await rows(),[]);
    await tickAt(start);await tickAt(start);
    await reloadAutomationWorker();
    await tickAt(feb-1);assert.deepEqual((await rows()).map(row=>row.source_schedule_millis),[start]);
    await tickAt(feb);await tickAt(march);await tickAt(march+40*86_400_000);
    const runs=await rows();
    assert.deepEqual(runs.map(row=>row.source_schedule_millis),[start,feb,march]);
    for(const row of runs){
      assert.equal(row.status,"committed");assert.equal(await count(String(row.task_id)),1);
    }
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...put,enabled:false,precondition:key("civil-disable",1n)
    })).status,200);
    console.log(JSON.stringify({event:"crm.native-w8-civil-schedule",result:"PASS",monthly_anchor:true,
      clamped_february:true,original_time_of_day:true,finite_count:true,invalid_series_denied:true,
      native_reload:true,one_receipt_per_date:true}));
  }
  // Local calendar time is resolved by the original bundled IANA authority,
  // not by the browser or a fixed UTC offset. Reject DST gap and fold series.
  {
    const ruleId="w8-local-dst-"+suffix;
    const year=new Date().getUTCFullYear()+1;
    const spring=new Date(Date.UTC(year,2,31));
    while(spring.getUTCDay()!==0)spring.setUTCDate(spring.getUTCDate()-1);
    const autumn=new Date(Date.UTC(year,9,31));
    while(autumn.getUTCDay()!==0)autumn.setUTCDate(autumn.getUTCDate()-1);
    const dayBefore=new Date(spring.getTime()-86_400_000);
    const localDate=(date:Date)=>date.toISOString().slice(0,10);
    const localStart=localDate(dayBefore)+"T09:00:00";
    const start=dayBefore.getTime()+8*3_600_000;
    const next=spring.getTime()+7*3_600_000;
    const third=next+86_400_000;
    const put={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
      taskSubject:"W8 IANA local series",assigneeEmail:first,dueAfterSeconds:0n,
      scheduleAccountId:accountId,scheduleCalendarFrequency:AutomationCalendarFrequency.DAILY,
      scheduleCalendarInterval:1n,scheduleCalendarCount:3n,
      scheduleTimezone:"Europe/Warsaw",scheduleLocalStart:localStart};
    for(const [label,patch] of [
      ["unknown-zone",{scheduleTimezone:"Invalid/Zone"}],
      ["gap",{scheduleLocalStart:localDate(dayBefore)+"T02:30:00"}],
      ["fold",{scheduleLocalStart:localDate(autumn)+"T02:30:00"}],
      ["mismatch",{scheduleStartMillis:BigInt(start+1)}],
      ["elapsed",{scheduleCalendarFrequency:AutomationCalendarFrequency.UNSPECIFIED,
        scheduleCalendarInterval:0n,scheduleCalendarCount:0n}]
    ] as const){
      assert.equal((await fixtureRpcError(dispatch,methods.putAutomationRule,admin,{
        ...put,...patch,precondition:key("dst-"+label)
      })).status,400);
    }
    const published=await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...put,precondition:key("dst-publish")
    });
    assert.equal(published.status,200);
    assert.equal(published.body.rule?.scheduleStartMillis,BigInt(start));
    assert.equal(published.body.rule?.scheduleTimezone,"Europe/Warsaw");
    assert.equal(published.body.rule?.scheduleLocalStart,localStart);
    assert.deepEqual((await fixtureRpc(dispatch,methods.getAutomationRule,viewer,{ruleId,version:1n})).body.rule,published.body.rule);
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...put,precondition:key("dst-publish")
    })).body.receipt?.replayed,true);
    const rows=()=>sql("SELECT source_schedule_millis,task_id,status FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=? ORDER BY source_schedule_millis","tenant-a",ruleId);
    await tickAt(start-1);assert.deepEqual(await rows(),[]);
    await tickAt(start);await reloadAutomationWorker();
    await tickAt(next-1);assert.deepEqual((await rows()).map(row=>row.source_schedule_millis),[start]);
    await tickAt(next);await tickAt(next);await tickAt(third);
    const runs=await rows();
    assert.deepEqual(runs.map(row=>row.source_schedule_millis),[start,next,third]);
    assert.equal(next-start,23*3_600_000);
    for(const row of runs){
      assert.equal(row.status,"committed");assert.equal(await count(String(row.task_id)),1);
    }
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{
      ...put,enabled:false,precondition:key("dst-disable",1n)
    })).status,200);
    console.log(JSON.stringify({event:"crm.native-w8-local-schedule",result:"PASS",iana_authority:true,
      dst_wall_clock:true,skipped_and_repeated_rejected:true,normalized_anchor:true,
      immutable_readback:true,receipt_replay:true,one_receipt_per_date:true}));
  }
  console.log(JSON.stringify({event:"crm.native-f2-durable-approvals",result:"PASS",serial:true,parallel:true,
    native_worker_reload_join:true,partial_decision_persisted:true,approval_receipt_replayed:true,
    signed_authority:true,receipt_recovery:true,expiry:true,cancellation:true,revocation_fenced:true,
    original_task_owner:true,cron_independent:true}));
  {
    const ruleId="w8-old-approval-"+suffix,sourceId="w8-old-approval-deal-"+suffix;
    const put={ruleId,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,taskSubject:"Original approval before edit",assigneeEmail:first,dueAfterSeconds:60n,
      taskPriority:TaskPriority.URGENT,reminderAfterSeconds:30n,
      approvalPolicy:{mode:Mode.SINGLE,firstApprover:first,delaySeconds:0n,expirySeconds:3600n}};
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{...put,precondition:key("old-approval-v1")})).status,200);
    assert.equal((await fixtureRpc(dispatch,DealService.method.createDeal,admin,{...dealCreationInput(sourceId,accountId,contactId),name:"Approval event before edit",precondition:key("old-approval-deal")})).status,200);
    const next={ruleId,trigger:AutomationTrigger.DEAL_CREATED,enabled:true,taskSubject:"No approval in new version",assigneeEmail:first,dueAfterSeconds:0n,taskPriority:TaskPriority.LOW};
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{...next,precondition:key("old-approval-v2",1n)})).status,200);
    await reloadAutomationWorker();await tick();
    const read={ruleId,sourceId,sourceType:AutomationTrigger.DEAL_CREATED,expectedRuleVersion:1n};
    const get=async()=>(await fixtureRpc(dispatch,methods.getAutomationRun,viewer,read)).body.run;
    const old=await get();assert.ok(old?.approvalGate);
    assert.equal(old.approvalGate.pinnedSubject,put.taskSubject);
    assert.equal(old.approvalGate.pinnedDueAfterSeconds,60n);
    assert.equal(old.approvalGate.pinnedTaskPriority,TaskPriority.URGENT);
    assert.equal(old.approvalGate.pinnedReminderAfterSeconds,30n);
    assert.equal(old.approvalGate.pinnedDueAtUnixNanos,undefined);
    assert.equal(old.approvalGate.status,Gate.WAITING_APPROVAL);
    assert.equal(await count(old.taskId),0);
    assert.equal((await sql("SELECT task_due_anchor_millis FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?","tenant-a",old.taskId))[0]?.task_due_anchor_millis,0);
    assert.equal((await fixtureRpcError(dispatch,methods.getAutomationRun,viewer,{...read,expectedRuleVersion:2n})).status,404);
    assert.equal((await fixtureRpc(dispatch,methods.decideAutomationApproval,admin,{ruleId,ruleVersion:1n,sourceId,expectedTaskId:old.taskId,
      decision:Decision.APPROVE,precondition:key("old-approval-vote")})).status,200);
    await tick();await tick();
    assert.equal((await get())?.approvalGate?.status,Gate.COMMITTED);
    assert.equal(await count(old.taskId),1);
    const deadline=(await sql("SELECT a.task_due_anchor_millis,CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) AS due_nanos FROM crm_activity_automation_runs a JOIN crm_activity_task_records t ON t.tenant=a.tenant AND t.id=a.task_id WHERE a.tenant=? AND a.task_id=?","tenant-a",old.taskId))[0];
    assert.ok(Number(deadline?.task_due_anchor_millis)>0);
    assert.equal(BigInt(String(deadline?.due_nanos)),BigInt(String(deadline?.task_due_anchor_millis))*1_000_000n+60_000_000_000n);
    const pinnedAction=(await sql("SELECT json_extract(state,'$.priority') priority,CAST(json_extract(state,'$.reminder_at_unix_nanos') AS TEXT) reminder FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",old.taskId))[0];
    assert.equal(pinnedAction?.priority,"urgent");
    assert.equal(BigInt(String(pinnedAction?.reminder)),BigInt(String(deadline?.task_due_anchor_millis))*1_000_000n+30_000_000_000n);
    await reloadAutomationWorker();await tick();assert.equal(await count(old.taskId),1);
    const reloadedGate=(await get())?.approvalGate;
    assert.equal(reloadedGate?.pinnedTaskPriority,TaskPriority.URGENT);
    assert.equal(reloadedGate?.pinnedReminderAfterSeconds,30n);
    assert.equal((await fixtureRpc(dispatch,methods.putAutomationRule,admin,{...next,enabled:false,precondition:key("old-approval-disable",2n)})).status,200);
    console.log(JSON.stringify({event:"crm.native-w8-unclaimed-approval-revision",result:"PASS",old_policy_preserved:true,new_policy_not_used:true,relative_deadline_pinned:true,signed_vote:true,one_receipt:true,reload:true}));
  }

}
