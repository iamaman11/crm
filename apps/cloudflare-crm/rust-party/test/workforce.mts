import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { expect } from "playwright/test";
import { MemberRole, MemberService } from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import { PartyKind, PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { TaskPriority, TaskService, TaskStatus } from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import { collectFixturePages, decodeFixtureDetail, fixtureRpc, fixtureRpcError, fixtureRpcRace, fixtureRpcPath, decodeFixtureRpcOutput } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { record, records } from "../../scripts/json-boundary.mts";
import { formatRpcFailure } from "../../scripts/rpc-error-response.mts";

type WorkforceFixture = {
 dispatch: RpcDispatch;
 sql: (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
 jwt: (email: string) => string;
 accountId: string; admin: string; viewer: string; tenantB: string; knownService: string;
};
export async function verifyWorkforce({dispatch,sql,jwt,accountId,admin,viewer,tenantB,knownService}: WorkforceFixture) {
 const member=MemberService.method;
 const task=TaskService.method;
 // SK-07.B: signed human membership, CAS role/deactivation and original
 // TaskOwner reassignment. No identity headers or service->human impersonation.
 const beforeMemberRead=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n;
 const myMember=await fixtureRpc(dispatch,member.getMyMembership,admin,{});
 assert.equal(myMember.status,200,formatRpcFailure(myMember));
 assert.equal(myMember.body.member?.email,"native-a@example.test");
 assert.equal(myMember.body.member?.role,2);
 assert.equal((await fixtureRpc(dispatch,member.getMyMembership,viewer,{})).body.member?.role,1);
 assert.equal((await fixtureRpc(dispatch,member.getMyMembership,knownService,{})).body.member?.email,
   "service:ci-fixture.access","service actor remains a SERVICE");
 assert.equal((await fixtureRpc(dispatch,member.getMyMembership,tenantB,{})).body.member?.email,"native-b@example.test");
 const initialRoster=await fixtureRpc(dispatch,member.listMembers,viewer,{page:{pageSize:1}});
 assert.equal(initialRoster.status,200);
 assert.equal(initialRoster.body.members.length,1);
 assert.ok(initialRoster.body.pageInfo?.nextPageToken);
 assert.equal((await fixtureRpcError(dispatch,member.getMember,tenantB,{email:"native-a@example.test"})).status,404);
 assert.equal((await fixtureRpc(dispatch,member.getMember,viewer,{email:"native-a@example.test"})).status,200);
 assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n,
   beforeMemberRead,"Signed membership reads must not append audit");

 const newStaff="native-staff@example.test";
 const staffCreate={email:newStaff,role:1,
   precondition:{idempotencyKey:"sk07-member-create-staff"}};
 assert.equal((await fixtureRpcError(dispatch,member.provisionMember,viewer,staffCreate)).status,403);
 assert.equal((await fixtureRpc(dispatch,member.provisionMember,tenantB,{
   ...staffCreate,precondition:{idempotencyKey:"sk07-member-tenant-b"}
 })).status,200,"tenant B may independently invite an email ONLY if globally unused");
 const staffWrongTenant=await fixtureRpcError(dispatch,member.provisionMember,admin,staffCreate);
 assert.equal(staffWrongTenant.status,409,"an email enrolled by tenant B cannot be reparented");
 assert.equal(staffWrongTenant.body.code,"aborted");
 const staffConflict=decodeFixtureDetail(DomainErrorDetailSchema,records(record(staffWrongTenant.body).details));
 assert.equal(staffConflict.domainCode,"ACCESS_MEMBER_ALREADY_EXISTS");
 assert.equal(staffConflict.commitOutcome,MutationCommitOutcome.REJECTED);
 assert.equal(staffConflict.requestId,staffWrongTenant.headers.get("x-request-id"));
 // A second independent human is provisioned inside tenant A, not minted as JWT.
 const assignee="native-assignee@example.test";
 const staffInput={email:assignee,role:1,
   precondition:{idempotencyKey:"sk07-member-create-assignee"}};
 const memberStateBefore=(await sql("SELECT COUNT(*) n FROM crm_users WHERE tenant_id=? AND email=?",
   "tenant-a",assignee))[0]?.n;
 const memberReceiptBefore=(await sql("SELECT COUNT(*) n FROM crm_member_receipts WHERE tenant=? AND key=?",
   "tenant-a",staffInput.precondition.idempotencyKey))[0]?.n;
 const memberAuditBefore=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='access.member.provision'",
   "tenant-a",assignee))[0]?.n;
 assert.equal(memberStateBefore,0);
 assert.equal(memberReceiptBefore,0);
 assert.equal(memberAuditBefore,0);
 await sql("ALTER TABLE crm_member_receipts RENAME TO fixture_unavailable_member_receipts");
 try {
   const failed=await fixtureRpcError(dispatch,member.provisionMember,admin,staffInput);
   assert.equal(failed.status,503);
   assert.equal(failed.body.code,"unavailable");
   const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(failed.body).details));
   assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
   assert.equal(detail.domainCode,"ACCESS_MEMBER_WRITE_FAILED");
   assert.match(failed.headers.get("x-request-id")??"",/^[a-f0-9-]{36}$/i);
   assert.equal(detail.requestId,failed.headers.get("x-request-id"));
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_users WHERE tenant_id=? AND email=?",
     "tenant-a",assignee))[0]?.n,memberStateBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM fixture_unavailable_member_receipts WHERE tenant=? AND key=?",
     "tenant-a",staffInput.precondition.idempotencyKey))[0]?.n,memberReceiptBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='access.member.provision'",
     "tenant-a",assignee))[0]?.n,memberAuditBefore);
 } finally {
   await sql("ALTER TABLE fixture_unavailable_member_receipts RENAME TO crm_member_receipts");
 }
 const staffCreated=await fixtureRpc(dispatch,member.provisionMember,admin,staffInput);
 assert.equal(staffCreated.status,200,formatRpcFailure(staffCreated));
 assert.equal(staffCreated.body.member?.email,assignee);
 assert.equal(staffCreated.body.member?.active,true);
 assert.equal(staffCreated.body.member?.version,1n);
 assert.equal((await fixtureRpc(dispatch,member.provisionMember,admin,staffInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,member.provisionMember,admin,{...staffInput,role:2})).status,409);
 const memberProof=await fixtureRpc(dispatch,member.getMember,viewer,{email:assignee,
   receiptIdempotencyKey:staffInput.precondition.idempotencyKey});
 assert.equal(memberProof.body.confirmedMutation?.originalRequestId,
   staffCreated.body.receipt?.requestId);
 assert.equal(memberProof.body.confirmedMutation?.resourceVersion,1n);
 assert.equal((await fixtureRpcError(dispatch,member.getMember,tenantB,{email:assignee})).status,404);
 assert.equal((await fixtureRpcError(dispatch,member.provisionMember,admin,{
   email:"service:forged.access",role:2,
   precondition:{idempotencyKey:"sk07-member-forged-service"}
 })).status,400);

 // Signed invited HUMAN login really joins the same tenant through Access.
 const invitedJwt=jwt(assignee);
 const invitedMe=await fixtureRpc(dispatch,member.getMyMembership,invitedJwt,{});
 assert.equal(invitedMe.status,200);
 assert.equal(invitedMe.body.member?.email,assignee);
 assert.equal((await fixtureRpcError(dispatch,member.provisionMember,invitedJwt,staffCreate)).status,403);
 const changeMember={email:assignee,role:2,
   precondition:{idempotencyKey:"sk07-member-promote",expectedVersion:1n}};
 const promoted=await fixtureRpc(dispatch,member.updateMember,admin,changeMember);
 assert.equal(promoted.status,200,formatRpcFailure(promoted));
 assert.equal(promoted.body.member?.version,2n);
 assert.equal(promoted.body.member?.role,2);
 assert.equal((await fixtureRpc(dispatch,member.updateMember,admin,changeMember)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,member.updateMember,admin,{
   ...changeMember,precondition:{idempotencyKey:"sk07-member-stale",expectedVersion:1n}
 })).status,409);
 assert.equal((await fixtureRpcError(dispatch,member.updateMember,invitedJwt,{
   email:assignee,active:false,
   precondition:{idempotencyKey:"sk07-member-self",expectedVersion:2n}
 })).status,403,"no self lockout");
 assert.equal((await fixtureRpcError(dispatch,member.updateMember,admin,{
   email:"native-b@example.test",active:false,
   precondition:{idempotencyKey:"sk07-member-foreign",expectedVersion:1n}
 })).status,409,"cross tenant membership mutation is forbidden");

 // One original Task owner: assign to a signed human, query BEFORE LIMIT,
 // reassign by original Rust domain Patch<TaskOwner>, CAS and receipts.
 const delegatedTask="sk07-task-"+randomUUID();
 const delegatedCreate={taskId:delegatedTask,accountId,subject:"SK07 assigned Task",
   priority:2,assigneeEmail:assignee,
   precondition:{idempotencyKey:"sk07-task-create-"+delegatedTask}};
 const delegated=await fixtureRpc(dispatch,task.createTask,admin,delegatedCreate);
 assert.equal(delegated.status,200,formatRpcFailure(delegated));
 assert.equal(delegated.body.task?.assigneeIdentity,assignee);
 const delegatedList=await fixtureRpc(dispatch,task.listTasks,viewer,{
   assigneeEmail:assignee,page:{pageSize:100}
 });
 assert.equal(delegatedList.status,200);
 assert.ok(delegatedList.body.tasks.some(t=>t.taskId===delegatedTask));
 assert.equal((await fixtureRpc(dispatch,task.listTasks,invitedJwt,{assignedToMe:true,
   page:{pageSize:100}})).body.tasks.some(t=>t.taskId===delegatedTask),true);
 assert.equal((await fixtureRpcError(dispatch,task.listTasks,viewer,{assignedToMe:true,
   assigneeEmail:assignee})).status,400);
 assert.equal((await fixtureRpc(dispatch,task.listTasks,tenantB,{assigneeEmail:assignee})).body.tasks.length,0);
 assert.equal((await fixtureRpcError(dispatch,task.createTask,admin,{
   ...delegatedCreate,taskId:"sk07-task-foreign",
   assigneeEmail:"native-b@example.test",
   precondition:{idempotencyKey:"sk07-task-foreign"}
 })).status,400);
 const workload=await fixtureRpc(dispatch,task.listTaskWorkload,viewer,{});
 assert.equal(workload.status,200);
 assert.ok(workload.body.buckets.some(b=>b.assigneeIdentity===assignee&&b.openCount>0n));
 assert.ok(workload.body.asOfUnixSeconds>0n);
 assert.deepEqual((await fixtureRpc(dispatch,task.listTaskWorkload,admin,{})).body.buckets,workload.body.buckets);
 assert.equal((await fixtureRpc(dispatch,task.listTaskWorkload,tenantB,{})).body.buckets
   .some(b=>b.assigneeIdentity===assignee),false);
 const personalBefore={taskId:delegatedTask,
   precondition:{expectedVersion:1n,idempotencyKey:"sk07-not-my-task"}};
 assert.equal((await fixtureRpcError(dispatch,task.completeTask,viewer,personalBefore)).status,403);
 assert.equal((await fixtureRpcError(dispatch,task.scheduleReminder,viewer,{
   ...personalBefore,reminderAt:{seconds:1860000000n,nanos:0}
 })).status,403);
 const delegationChange={taskId:delegatedTask,assigneeEmail:"native-viewer@example.test",
   precondition:{idempotencyKey:"sk07-task-reassign",expectedVersion:1n}};
 const reassign=await fixtureRpc(dispatch,task.updateTask,admin,delegationChange);
 assert.equal(reassign.status,200,formatRpcFailure(reassign));
 assert.equal(reassign.body.task?.assigneeIdentity,"native-viewer@example.test");
 assert.equal(reassign.body.task?.version,2n);
 assert.equal((await fixtureRpc(dispatch,task.updateTask,admin,delegationChange)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,task.updateTask,admin,{
   ...delegationChange,precondition:{idempotencyKey:"sk07-task-stale",expectedVersion:1n}
 })).status,409);
 const delegatedProof=await fixtureRpc(dispatch,task.getTask,viewer,{
   taskId:delegatedTask,receiptIdempotencyKey:"sk07-task-reassign"
 });
 assert.equal(delegatedProof.body.confirmedMutation?.originalRequestId,
   reassign.body.receipt?.requestId);
 assert.equal((await fixtureRpc(dispatch,task.listTasks,viewer,{assignedToMe:true,
   page:{pageSize:100}})).body.tasks.some(t=>t.taskId===delegatedTask),true);
 assert.equal((await fixtureRpc(dispatch,task.listTasks,invitedJwt,{assignedToMe:true,
   page:{pageSize:100}})).body.tasks.some(t=>t.taskId===delegatedTask),false);

 // C275: filter by the signed owner and OPEN before LIMIT, across all pages.
 const minePrefix="SK07 personal pages "+randomUUID();
 const ownIds=[randomUUID(),randomUUID(),randomUUID()];
 const otherId=randomUUID(),closedId=randomUUID();
 const due={seconds:BigInt(Date.parse("2030-01-03T12:00:00Z")/1000),nanos:0};
 for(const taskId of [...ownIds,otherId,closedId]){
   await fixtureRpc(dispatch,task.createTask,admin,{taskId,accountId,subject:minePrefix+" "+taskId,
     priority:TaskPriority.NORMAL,assigneeEmail:taskId===otherId?"native-a@example.test":"native-viewer@example.test",
     dueAt:due,precondition:{idempotencyKey:"mine-create-"+taskId}});
 }
 await fixtureRpc(dispatch,task.completeTask,viewer,{taskId:closedId,
   precondition:{expectedVersion:1n,idempotencyKey:"mine-close-"+closedId}});
 const readMine=async(token:string)=>collectFixturePages(async pageToken=>{
   const response=await fixtureRpc(dispatch,task.listTasks,token,{assignedToMe:true,status:TaskStatus.OPEN,
     search:minePrefix,page:{pageSize:1,pageToken}});
   return {items:response.body.tasks,nextPageToken:response.body.pageInfo?.nextPageToken};
 });
 const beforeMine=await readMine(viewer);
 assert.deepEqual(beforeMine.map(t=>t.taskId),[...ownIds].sort());
 assert.ok(beforeMine.every(t=>t.status===TaskStatus.OPEN&&t.owner?.owner.case==="assigneeIdentity"&&
   t.owner.owner.value==="native-viewer@example.test"));
 const changedId=ownIds[1]!;
 const newDue={seconds:due.seconds+3600n,nanos:0};
 await fixtureRpc(dispatch,task.updateTask,admin,{taskId:changedId,dueAt:{operation:{case:"set",value:newDue}},
   precondition:{expectedVersion:1n,idempotencyKey:"mine-reschedule-"+changedId}});
 const auditMine=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
 const fresh=await readMine(jwt("native-viewer@example.test"));
 assert.deepEqual(fresh.map(t=>t.taskId),[...ownIds].sort());
 assert.equal(fresh.find(t=>t.taskId===changedId)?.dueAt?.seconds,newDue.seconds);
 assert.equal(fresh.find(t=>t.taskId===changedId)?.dueAt?.nanos,0);
 assert.equal(fresh.find(t=>t.taskId===changedId)?.version,2n);
 assert.deepEqual((await readMine(admin)).map(t=>t.taskId),[otherId]);
 assert.deepEqual(await readMine(tenantB),[]);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),auditMine);
 console.log(JSON.stringify({event:"crm.native-w10c-personal-open-tasks",result:"PASS",pages:3,
   signed_owner:true,closed_and_other_owner_excluded:true,reschedule_readback:true,tenant_denial:true,no_read_audit:true}));
 // Close only these isolated fixture tasks so later workload scenarios retain their original scope.
 for(const taskId of ownIds)await fixtureRpc(dispatch,task.completeTask,viewer,{taskId,
   precondition:{expectedVersion:taskId===changedId?2n:1n,idempotencyKey:"mine-clean-"+taskId}});
 await fixtureRpc(dispatch,task.completeTask,admin,{taskId:otherId,
   precondition:{expectedVersion:1n,idempotencyKey:"mine-clean-"+otherId}});

 // Personal writes use the signed viewer, not administrator impersonation.
 const personalReminder={taskId:delegatedTask,reminderAt:{seconds:1860000000n,nanos:0},
   precondition:{expectedVersion:2n,idempotencyKey:"sk07-own-reminder"}};
 const reminderOwn=await fixtureRpc(dispatch,task.scheduleReminder,viewer,personalReminder);
 assert.equal(reminderOwn.status,200,formatRpcFailure(reminderOwn));
 assert.equal(reminderOwn.body.task?.version,3n);
 assert.equal((await fixtureRpc(dispatch,task.scheduleReminder,viewer,personalReminder)).body.receipt?.replayed,true);
 const personalComplete={taskId:delegatedTask,
   precondition:{expectedVersion:3n,idempotencyKey:"sk07-own-complete"}};
 assert.equal((await fixtureRpcError(dispatch,task.completeTask,tenantB,personalComplete)).status,404);
 assert.equal((await fixtureRpcError(dispatch,task.updateTask,viewer,{
   ...delegationChange,precondition:{expectedVersion:3n,idempotencyKey:"sk07-no-self-delegate"}
 })).status,403);
 const ownDone=await fixtureRpc(dispatch,task.completeTask,viewer,personalComplete);
 assert.equal(ownDone.status,200,formatRpcFailure(ownDone));
 assert.equal(ownDone.body.task?.status,2);
 assert.equal(ownDone.body.task?.version,4n);
 assert.equal((await fixtureRpc(dispatch,task.completeTask,viewer,personalComplete)).body.receipt?.replayed,true);
 assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND actor=?",
   "tenant-a",delegatedTask,"native-viewer@example.test"))[0]?.n,2);

 // Assignment and revocation contend in the same D1. A successful assignment
 // must appear before revocation; a rejected command must not write/audit.
 const raceCreateId="sk07-race-create-"+randomUUID();
 const raceUpdateId="sk07-race-update-"+randomUUID();
 const raceBase=await fixtureRpc(dispatch,task.createTask,admin,{
   taskId:raceUpdateId,accountId,subject:"SK07 race reassignment base",priority:TaskPriority.NORMAL,
   precondition:{idempotencyKey:"sk07-race-base-"+raceUpdateId}
 });
 assert.equal(raceBase.status,200,formatRpcFailure(raceBase));
 const raceCreate={...delegatedCreate,taskId:raceCreateId,
   precondition:{idempotencyKey:"sk07-race-assign-"+raceCreateId}};
 const raceUpdate={taskId:raceUpdateId,assigneeEmail:assignee,
   precondition:{expectedVersion:1n,idempotencyKey:"sk07-race-assign-"+raceUpdateId}};
 // C293: the same signed member discovers the exact original Task before
 // the committed access revocation; an old discovery result is not a grant.
 const discovered=(await fixtureRpc(dispatch,task.listTasks,invitedJwt,{
   search:raceUpdateId,page:{pageSize:1}
 })).body.tasks;
 assert.equal(discovered.length,1);
 assert.equal(discovered[0]?.taskId,raceUpdateId);
 const [createRace,updateRace,deactivate]=await Promise.all([
   fixtureRpcRace(dispatch,task.createTask,admin,raceCreate),
   fixtureRpcRace(dispatch,task.updateTask,admin,raceUpdate),
   fixtureRpcRace(dispatch,member.updateMember,admin,{email:assignee,active:false, precondition:{idempotencyKey:"sk07-member-deactivate",expectedVersion:2n}})
 ]);
 assert.equal(deactivate.status,200,formatRpcFailure(deactivate));
 assert.ok(deactivate.body?.receipt);
 const revokedAt=(await sql("SELECT rowid AS seq FROM crm_audit WHERE tenant_id=? AND request_id=?",
   "tenant-a",deactivate.body.receipt.requestId))[0]?.seq;
 assert.ok(typeof revokedAt==="number");
 for(const [response,taskId,action,method] of [
   [createRace,raceCreateId,"activity_tasks.create","CreateTask"],
   [updateRace,raceUpdateId,"activity_tasks.update","UpdateTask"]
 ] as const){
   const audit=await sql("SELECT rowid AS seq FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action=?",
     "tenant-a",taskId,action);
   if(response.status===200){
     assert.equal(audit.length,1);
     const assignedAt=audit[0]?.seq;
     assert.ok(typeof assignedAt==="number");
     assert.ok(assignedAt<revokedAt,"assignment committed after member was revoked");
     const replay=method==="CreateTask"
       ? await fixtureRpc(dispatch,task.createTask,admin,raceCreate)
       : await fixtureRpc(dispatch,task.updateTask,admin,raceUpdate);
     assert.equal(replay.body.receipt?.replayed,true);
   }else{
     assert.ok([400,409].includes(response.status),formatRpcFailure(response));
     assert.equal(audit.length,0,"rejected concurrent assignment wrote audit");
   }
 }
 assert.equal(deactivate.body.member?.active,false);
 // W11C: a denied request cannot silently create an isolated workspace.
 // Capture all tenants and the original inactive membership before the first
 // post-revocation authentication, not just the original tenant's audit.
 const revokedTenants=()=>sql("SELECT id,name FROM crm_tenants ORDER BY id");
 const revokedMember=()=>sql("SELECT tenant_id,role,active,version FROM crm_users WHERE email=?",assignee);
 const tenantsAtRevocation=await revokedTenants();
 const membershipAtRevocation=await revokedMember();
 const revokedReadAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit");
 assert.equal((await fixtureRpcError(dispatch,member.getMyMembership,invitedJwt,{})).status,401);
 assert.equal((await fixtureRpcError(dispatch,task.getTask,invitedJwt,{taskId:raceUpdateId})).status,401);
 assert.equal((await fixtureRpcError(dispatch,task.listTasks,invitedJwt,{
   search:raceUpdateId,page:{pageSize:1}
 })).status,401);
 assert.equal((await fixtureRpc(dispatch,task.getTask,admin,{taskId:raceUpdateId})).body.task?.taskId,raceUpdateId);
 for(let attempt=0;attempt<2;attempt++){
   assert.equal((await fixtureRpcError(dispatch,member.getMyMembership,invitedJwt,{})).status,401);
 }
 assert.deepEqual(await revokedTenants(),tenantsAtRevocation,"revoked authentication must never allocate a workspace");
 assert.deepEqual(await revokedMember(),membershipAtRevocation,"revoked identity must remain on its original inactive membership");
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),revokedReadAudit);
 console.log(JSON.stringify({event:"crm.native-w10c-search-revoked-member",result:"PASS",
   original_discovery:true,committed_revocation:true,source_read_denied:true,search_denied:true,source_retained:true,no_read_audit:true}));
 console.log(JSON.stringify({event:"crm.wave11.revoked-access-no-enrollment",result:"PASS",
   same_signed_identity:true,source_read_denied:true,search_denied:true,no_tenant_allocation:true,original_membership_unchanged:true,no_audit_write:true}));
 assert.equal((await fixtureRpcError(dispatch,task.createTask,admin,{
   ...delegatedCreate,taskId:"sk07-task-inactive",assigneeEmail:assignee,
   precondition:{idempotencyKey:"sk07-task-inactive"}
 })).status,400);
 assert.equal((await fixtureRpc(dispatch,member.listMembers,viewer,{includeInactive:true,
   page:{pageSize:100}})).body.members.some(m=>m.email===assignee&&!m.active),true);
 const workflowAudit=await sql("SELECT action FROM crm_audit WHERE tenant_id='tenant-a' "+
   "AND (subject_id=? OR subject_id=?) ORDER BY rowid",assignee,delegatedTask);
 assert.deepEqual(workflowAudit.map(r=>r.action),[
   "access.member.provision","access.member.update","activity_tasks.create",
   "activity_tasks.update","activity_tasks.reminder_scheduled","activity_tasks.complete","access.member.update"
 ]);
 console.log(JSON.stringify({event:"crm.native-sk07b-workforce",result:"PASS",
   signed_human:true,service_distinct:true,tenant_ab:true,viewer_read_all:true,
   admin_delegation_only:true,personal_task_write:true,atomic_assignment_revocation:true,
   member_receipts:true,cas:true,replay:true,revocation:true,
   task_assignee_original_domain:true,mine_signed:true,workload_before_paging:true}));

 // SK-07.C shared Task pool and original Access team aggregate.
 const teamId="sk07-team-"+randomUUID();
 const teamMember="native-viewer@example.test";
 const teamInput={teamId,name:"Native shared team "+teamId,description:"QA",
   roster:{memberEmails:[teamMember,"native-a@example.test"]},
   precondition:{idempotencyKey:"sk07-team-create-"+teamId}};
 assert.equal((await fixtureRpcError(dispatch,member.createTeam,viewer,teamInput)).status,403);
 const teamStateBefore=(await sql("SELECT COUNT(*) n FROM crm_access_teams WHERE tenant=? AND id=?",
   "tenant-a",teamId))[0]?.n;
 const teamReceiptBefore=(await sql("SELECT COUNT(*) n FROM crm_team_receipts WHERE tenant=? AND key=?",
   "tenant-a",teamInput.precondition.idempotencyKey))[0]?.n;
 const teamAuditBefore=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='access.team.create'",
   "tenant-a",teamId))[0]?.n;
 assert.equal(teamStateBefore,0);
 assert.equal(teamReceiptBefore,0);
 assert.equal(teamAuditBefore,0);
 await sql("ALTER TABLE crm_team_receipts RENAME TO fixture_unavailable_team_receipts");
 try {
   const failed=await fixtureRpcError(dispatch,member.createTeam,admin,teamInput);
   assert.equal(failed.status,503);
   assert.equal(failed.body.code,"unavailable");
   const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(failed.body).details));
   assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
   assert.equal(detail.domainCode,"ACCESS_TEAM_WRITE_FAILED");
   assert.match(failed.headers.get("x-request-id")??"",/^[a-f0-9-]{36}$/i);
   assert.equal(detail.requestId,failed.headers.get("x-request-id"));
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_access_teams WHERE tenant=? AND id=?",
     "tenant-a",teamId))[0]?.n,teamStateBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM fixture_unavailable_team_receipts WHERE tenant=? AND key=?",
     "tenant-a",teamInput.precondition.idempotencyKey))[0]?.n,teamReceiptBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='access.team.create'",
     "tenant-a",teamId))[0]?.n,teamAuditBefore);
 } finally {
   await sql("ALTER TABLE fixture_unavailable_team_receipts RENAME TO crm_team_receipts");
 }
 const teamCreated=await fixtureRpc(dispatch,member.createTeam,admin,teamInput);
 assert.equal(teamCreated.status,200,formatRpcFailure(teamCreated));
 assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,teamInput)).body.receipt?.replayed,true);
 const teamRead=await fixtureRpc(dispatch,member.getTeam,viewer,{teamId,receiptIdempotencyKey:teamInput.precondition.idempotencyKey});
 assert.equal(teamRead.body.confirmedMutation?.resourceVersion,1n);
 assert.equal((await fixtureRpcError(dispatch,member.getTeam,tenantB,{teamId})).status,404);
 assert.ok((await fixtureRpc(dispatch,member.listTeams,viewer,{page:{pageSize:100}})).body.teams.some(t=>t.teamId===teamId));
 const poolId="sk07-pool-"+randomUUID();
 const poolOwner={owner:{case:"teamId" as const,value:teamId}};
 const poolCreate={taskId:poolId,accountId,subject:"Native team pool",priority:2,owner:poolOwner,
   precondition:{idempotencyKey:"sk07-pool-create-"+poolId}};
 const pool=await fixtureRpc(dispatch,task.createTask,admin,poolCreate);
 assert.equal(pool.status,200,formatRpcFailure(pool));
 assert.equal(pool.body.task?.ownerTeamId,teamId);
 assert.deepEqual(pool.body.task?.owner?.owner,poolOwner.owner);
 // A pre-existing v2 request maps to precisely the same original digest.
 const {owner:canonicalPoolOwner,...legacyPoolCreate}=poolCreate;
 assert.equal(canonicalPoolOwner.owner.value,teamId);
 assert.equal((await fixtureRpc(dispatch,task.createTask,admin,{...legacyPoolCreate,ownerTeamId:teamId})).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,task.createTask,admin,{...poolCreate,ownerTeamId:teamId})).status,400);
 assert.equal((await fixtureRpcError(dispatch,task.createTask,admin,{...poolCreate,owner:{}})).status,400);
 assert.equal((await fixtureRpcError(dispatch,task.listTasks,viewer,{ownerFilter:poolOwner,assignedToMe:true})).status,400);
 assert.equal((await fixtureRpcError(dispatch,task.listTasks,viewer,{ownerFilter:poolOwner,ownerTeamId:teamId})).status,400);
 const poolBucket=(await fixtureRpc(dispatch,task.listTaskWorkload,viewer,{})).body.buckets.find(b=>b.owner?.owner.case==="teamId"&&b.owner.owner.value===teamId);
 assert.equal(poolBucket?.openCount,1n);
 const teamArchive={teamId,active:false,precondition:{expectedVersion:1n,idempotencyKey:"sk07-team-archive-"+teamId}};
 assert.equal((await fixtureRpcError(dispatch,member.updateTeam,admin,teamArchive)).status,409);
 const teamList=await fixtureRpc(dispatch,task.listTasks,viewer,{ownerFilter:poolOwner,page:{pageSize:1}});
 assert.equal(teamList.body.tasks[0]?.taskId,poolId);
 assert.equal((await fixtureRpc(dispatch,task.listTasks,tenantB,{ownerFilter:poolOwner})).body.tasks.length,0);
 const claim={taskId:poolId,precondition:{expectedVersion:1n,idempotencyKey:"sk07-pool-claim-"+poolId}};
 assert.equal((await fixtureRpcError(dispatch,task.claimTask,knownService,claim)).status,403);
 assert.equal((await fixtureRpcError(dispatch,task.claimTask,tenantB,claim)).status,404);
 const claimStateBefore=await sql("SELECT state,version FROM crm_activity_task_records WHERE tenant=? AND id=?",
   "tenant-a",poolId);
 const claimReceiptBefore=(await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",
   "tenant-a",claim.precondition.idempotencyKey))[0]?.n;
 const claimAuditBefore=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.update'",
   "tenant-a",poolId))[0]?.n;
 assert.equal(claimStateBefore.length,1);
 assert.equal(claimReceiptBefore,0);
 assert.equal(claimAuditBefore,0);
 await sql("ALTER TABLE crm_activity_task_receipts RENAME TO fixture_unavailable_task_receipts");
 try {
   const failed=await fixtureRpcError(dispatch,task.claimTask,viewer,claim);
   assert.equal(failed.status,503);
   assert.equal(failed.body.code,"unavailable");
   const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(failed.body).details));
   assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
   assert.equal(detail.domainCode,"ACTIVITIES_CLAIM_FAILED");
   assert.match(failed.headers.get("x-request-id")??"",/^[a-f0-9-]{36}$/i);
   assert.equal(detail.requestId,failed.headers.get("x-request-id"));
   assert.deepEqual(await sql("SELECT state,version FROM crm_activity_task_records WHERE tenant=? AND id=?",
     "tenant-a",poolId),claimStateBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM fixture_unavailable_task_receipts WHERE tenant=? AND key=?",
     "tenant-a",claim.precondition.idempotencyKey))[0]?.n,claimReceiptBefore);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.update'",
     "tenant-a",poolId))[0]?.n,claimAuditBefore);
 } finally {
   await sql("ALTER TABLE fixture_unavailable_task_receipts RENAME TO crm_activity_task_receipts");
 }
 const claimOther={...claim,precondition:{...claim.precondition,idempotencyKey:"sk07-other-claim-"+poolId}};
 const claimResults=await Promise.all([
   fixtureRpcRace(dispatch,task.claimTask,viewer,claim),
   fixtureRpcRace(dispatch,task.claimTask,admin,claimOther)
 ]);
 assert.deepEqual(claimResults.map(r=>r.status).sort(),[200,409]);
 const claimWinner=claimResults[0].status===200?viewer:admin;
 const wonInput=claimResults[0].status===200?claim:claimOther;
 const claimed=claimResults.find(r=>r.status===200);
 assert.ok(claimed?.body);
 assert.equal(claimed.body.task?.version,2n);
 assert.equal(claimed.body.task?.owner?.owner.case,"assigneeIdentity");
 assert.equal(claimed.body.task?.owner?.owner.value,claimWinner===viewer?teamMember:"native-a@example.test");
 assert.equal((await fixtureRpc(dispatch,task.claimTask,claimWinner,wonInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,task.listTasks,viewer,{ownerTeamId:teamId})).body.tasks.length,0);
 assert.equal((await fixtureRpc(dispatch,task.completeTask,claimWinner,{taskId:poolId,
   precondition:{expectedVersion:2n,idempotencyKey:"sk07-pool-complete-"+poolId}})).status,200);
 assert.equal((await fixtureRpc(dispatch,member.updateTeam,admin,teamArchive)).status,200);
 assert.equal((await fixtureRpcError(dispatch,task.createTask,admin,{...poolCreate,taskId:"sk07-inactive-pool-"+poolId,
   precondition:{idempotencyKey:"sk07-inactive-pool-"+poolId}})).status,400);
 assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",poolId))[0]?.n,3);
 console.log(JSON.stringify({event:"crm.native-sk07c-team-pool",result:"PASS",atomic_claim:true,tenant_ab:true,archive_guard:true,receipts:true,adapter_failures_unconfirmed:true}));

 // SK-07.C3: roster revocation and assignment/archival are actual atomic
 // owner races, not browser timing assumptions. All identities remain signed.
 {
   const id="sk07-claim-race-"+randomUUID();
   const create={teamId:id,name:"Claim revocation "+id,roster:{memberEmails:["native-a@example.test"]},
     precondition:{idempotencyKey:"create-"+id}};
   assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,create)).status,200);
   const owner={owner:{case:"teamId" as const,value:id}};
   const taskId="sk07-race-task-"+randomUUID();
   const input={taskId,accountId,subject:"Claim revocation QA",priority:2,owner,
     precondition:{idempotencyKey:"create-"+taskId}};
   assert.equal((await fixtureRpc(dispatch,task.createTask,admin,input)).status,200);
   const attempt={taskId,precondition:{expectedVersion:1n,idempotencyKey:"claim-"+taskId}};
   assert.equal((await fixtureRpcError(dispatch,task.claimTask,viewer,attempt)).status,403);
   const add={teamId:id,roster:{memberEmails:["native-a@example.test",teamMember]},
     precondition:{expectedVersion:1n,idempotencyKey:"add-"+id}};
   assert.equal((await fixtureRpc(dispatch,member.updateTeam,admin,add)).status,200);
   const remove={teamId:id,roster:{memberEmails:["native-a@example.test"]},
     precondition:{expectedVersion:2n,idempotencyKey:"remove-"+id}};
   const [claim,removed]=await Promise.all([
     fixtureRpcRace(dispatch,task.claimTask,viewer,attempt),
     fixtureRpcRace(dispatch,member.updateTeam,admin,remove)
   ]);
   assert.equal(removed.status,200,formatRpcFailure(removed));
   assert.ok([200,403,409].includes(claim.status),formatRpcFailure(claim));
   const current=await fixtureRpc(dispatch,task.getTask,admin,{taskId});
   assert.equal(current.status,200);
   if(claim.status===200){
     assert.equal(current.body.task?.owner?.owner.value,teamMember);
     assert.equal(current.body.task?.version,2n);
   }else{
     assert.equal(current.body.task?.owner?.owner.value,id);
     assert.equal(current.body.task?.version,1n);
     assert.equal((await fixtureRpcError(dispatch,task.claimTask,viewer,{...attempt,precondition:{...attempt.precondition,idempotencyKey:"denied-"+taskId}})).status,403);
     assert.equal((await fixtureRpc(dispatch,task.claimTask,admin,{...attempt,precondition:{...attempt.precondition,idempotencyKey:"admin-"+taskId}})).status,200);
   }
   assert.equal((await fixtureRpc(dispatch,task.completeTask,claim.status===200?viewer:admin,{taskId,
     precondition:{expectedVersion:2n,idempotencyKey:"complete-"+taskId}})).status,200);
   assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",taskId))[0]?.n,3);
   assert.equal((await fixtureRpc(dispatch,member.updateTeam,admin,{teamId:id,active:false,
     precondition:{expectedVersion:3n,idempotencyKey:"archive-"+id}})).status,200);

   const raceTeam="sk07-assignment-race-"+randomUUID();
   const raceCreate={teamId:raceTeam,name:"Assignment archive "+raceTeam,roster:{memberEmails:["native-a@example.test"]},
     precondition:{idempotencyKey:"create-"+raceTeam}};
   assert.equal((await fixtureRpc(dispatch,member.createTeam,admin,raceCreate)).status,200);
   const raceTask="sk07-assignment-task-"+randomUUID();
   const raceInput={taskId:raceTask,accountId,subject:"Assignment archive QA",priority:TaskPriority.NORMAL,
     owner:{owner:{case:"teamId" as const,value:raceTeam}},precondition:{idempotencyKey:"create-"+raceTask}};
   const archive={teamId:raceTeam,active:false,precondition:{expectedVersion:1n,idempotencyKey:"archive-"+raceTeam}};
   const [assigned,archived]=await Promise.all([
     fixtureRpcRace(dispatch,task.createTask,admin,raceInput),
     fixtureRpcRace(dispatch,member.updateTeam,admin,archive)
   ]);
   assert.equal(Number(assigned.status===200)+Number(archived.status===200),1,
     "assignment and archive cannot both commit");
   if(assigned.status===200){
     assert.equal(archived.status,409);
     assert.equal((await fixtureRpc(dispatch,task.claimTask,admin,{taskId:raceTask,precondition:{expectedVersion:1n,idempotencyKey:"claim-"+raceTask}})).status,200);
     assert.equal((await fixtureRpc(dispatch,task.completeTask,admin,{taskId:raceTask,precondition:{expectedVersion:2n,idempotencyKey:"complete-"+raceTask}})).status,200);
     assert.equal((await fixtureRpc(dispatch,member.updateTeam,admin,archive)).status,200);
   }else{
     assert.ok([400,409].includes(assigned.status),formatRpcFailure(assigned));
     assert.equal((await fixtureRpcError(dispatch,task.getTask,admin,{taskId:raceTask})).status,404);
   }
   const team=await fixtureRpc(dispatch,member.getTeam,viewer,{teamId:raceTeam});
   assert.equal(team.body.team?.active,false);
   console.log(JSON.stringify({event:"crm.native-sk07c3-owner-oneof",result:"PASS",shared_owner:true,
     legacy_digest:true,mixed_rejected:true,nonmember_denied:true,claim_remove_race:true,assignment_archive_race:true}));
 }


 // Deterministic local D1 interposition: the fixture advances the same member
 // inside the first statement, before its acknowledgement reaches Rust. The
 // production audit triggers still persist both immutable command snapshots.
 // Unlike a timing-based CAS race, the head is guaranteed to be v3 when the
 // fresh v2 response is assembled. This trigger is never a migration.
 const exactEmail="native-exact-receipt@example.test";
 const firstKey="sk07-exact-member-first";
 const nextKey="sk07-exact-member-interposed";
 const nextRequest="754fef9d-9f38-47c0-8125-31847b221e31";
 const exactCreate=await fixtureRpc(dispatch,member.provisionMember,admin,{
   email:exactEmail,role:1,precondition:{idempotencyKey:"sk07-exact-member-create"}
 });
 assert.equal(exactCreate.body.member?.version,1n);
 await sql(`CREATE TRIGGER fixture_member_interposed_head AFTER UPDATE ON crm_users
   WHEN NEW.tenant_id='tenant-a' AND NEW.email='${exactEmail}' AND NEW.idem_key='${firstKey}'
   BEGIN
     UPDATE crm_users SET role='viewer',active=0,version=NEW.version+1,
       idem_key='${nextKey}',idem_digest='${"a".repeat(64)}',request_id='${nextRequest}',actor=NEW.actor
       WHERE tenant_id=NEW.tenant_id AND email=NEW.email;
   END`);
 const exactInput={email:exactEmail,role:2,
   precondition:{expectedVersion:1n,idempotencyKey:firstKey}};
 try {
   const first=await fixtureRpc(dispatch,member.updateMember,admin,exactInput);
   const requestId=first.headers.get("x-request-id");
   assert.ok(requestId);
   assert.equal(first.body.member?.version,2n);
   assert.equal(first.body.member?.role,2);
   assert.equal(first.body.member?.active,true);
   assert.equal(first.body.receipt?.resourceVersion,2n);
   assert.equal(first.body.receipt?.originalRequestId,requestId);
   assert.equal(first.body.receipt?.replayed,false);
   const latest=await fixtureRpc(dispatch,member.getMember,viewer,{
     email:exactEmail,receiptIdempotencyKey:firstKey
   });
   assert.equal(latest.body.member?.version,3n);
   assert.equal(latest.body.member?.role,1);
   assert.equal(latest.body.member?.active,false);
   assert.equal(latest.body.confirmedMutation?.resourceVersion,2n);
   assert.equal(latest.body.confirmedMutation?.originalRequestId,requestId);
   const replay=await fixtureRpc(dispatch,member.updateMember,admin,exactInput);
   assert.deepEqual(replay.body.member,first.body.member);
   assert.equal(replay.body.receipt?.resourceVersion,2n);
   assert.equal(replay.body.receipt?.originalRequestId,requestId);
   assert.equal(replay.body.receipt?.replayed,true);
   const snapshots=await sql("SELECT key,json_extract(state,'$.version') AS version,original_request_id FROM crm_member_receipts WHERE tenant=? AND email=? ORDER BY version",
     "tenant-a",exactEmail);
   assert.deepEqual(snapshots.map(row=>row.version),[1,2,3]);
   assert.equal(snapshots[1]?.original_request_id,requestId);
   assert.equal(snapshots[2]?.original_request_id,nextRequest);
   const audits=await sql("SELECT request_id FROM crm_audit WHERE tenant_id=? AND subject_id=?",
     "tenant-a",exactEmail);
   assert.equal(audits.length,3);
   assert.equal(audits.filter(row=>row.request_id===requestId).length,1);
   assert.equal(audits.filter(row=>row.request_id===nextRequest).length,1);
 } finally {
   await sql("DROP TRIGGER fixture_member_interposed_head");
 }
 console.log(JSON.stringify({event:"crm.native-member-exact-receipt",result:"PASS",fresh_version:2,head_version:3,replay:true}));
}

/** A fresh signed human, not a pre-existing administrator, follows the actual guide. */
export async function verifyNewEmployeeGuide({dispatch,sql,jwt,admin,viewer,tenantB,base,sourceSha}:
 Pick<WorkforceFixture,"dispatch"|"sql"|"jwt"|"admin"|"viewer"|"tenantB">&{base:string;sourceSha:string}) {
 const email="onboarding-"+randomUUID()+"@example.test";
 const employee=jwt(email),title="Onboarding Party "+randomUUID();
 const member=MemberService.method,party=PartyService.method;
 // Unknown signed humans have an existing isolated-workspace enrollment
 // path. Inspect fixture D1 without authenticating the new employee first.
 const enrollment=()=>sql("SELECT tenant_id,role,active,version FROM crm_users WHERE email=?",email);
 assert.deepEqual(await enrollment(),[]);
 const tenantsBefore=await sql("SELECT COUNT(*) AS n FROM crm_tenants");
 const provision=await fixtureRpc(dispatch,member.provisionMember,admin,{
   email,role:MemberRole.ADMIN,precondition:{idempotencyKey:randomUUID()}});
 assert.equal(provision.status,200);
 assert.equal(provision.body.member?.email,email);
 assert.equal(provision.body.member?.version,1n);
 assert.equal(provision.body.member?.active,true);
 assert.deepEqual(await enrollment(),[{tenant_id:"tenant-a",role:"admin",active:1,version:1}]);
 const audit=()=>sql("SELECT id,action,subject_id,actor,request_id FROM crm_audit WHERE tenant_id=? ORDER BY id","tenant-a");
 const browser=await chromium.launch({headless:true});
 try {
   const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":employee},viewport:{width:390,height:844}});
   const page=await context.newPage();
   const before=await audit();
   const firstMembership=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(member.getMyMembership)&&response.request().method()==="POST");
   await page.goto(base+"/#workday");
   const signedLogin=await firstMembership;
   assert.equal(signedLogin.status(),200);
   const login=decodeFixtureRpcOutput(member.getMyMembership,new Uint8Array(await signedLogin.body())).member;
   assert.equal(login?.email,email);
   assert.equal(login?.role,MemberRole.ADMIN);
   assert.equal(login?.active,true);
   assert.equal(login?.version,1n);
   assert.deepEqual(await enrollment(),[{tenant_id:"tenant-a",role:"admin",active:1,version:1}]);
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_tenants"),tenantsBefore);
   await page.getByText("Как начать работу",{exact:true}).click();
   const guide=page.getByRole("region",{name:"Первые шаги в CRM",exact:true});
   await guide.getByRole("link",{name:"Создать участника",exact:true}).click();
   await expect(page.getByRole("heading",{name:"Люди и организации",exact:true})).toBeVisible();
   assert.deepEqual(await audit(),before);
   const createButton=page.getByRole("button",{name:"Создать участника",exact:true});
   const panel=page.getByRole("dialog",{name:"Новый участник",exact:true});
   await createButton.focus();await page.keyboard.press("Enter");
   await expect(panel).toBeVisible();
   await expect(panel.getByRole("button",{name:"Закрыть панель",exact:true})).toBeFocused();
   const name=panel.getByRole("textbox",{name:"Имя или название",exact:true});
   const kind=panel.getByRole("combobox",{name:"Тип",exact:true});
   const save=panel.getByRole("button",{name:"Сохранить участника",exact:true});
   const cancel=panel.getByRole("button",{name:"Отмена",exact:true});
   for(const target of [name,kind,save,cancel]){
     await page.keyboard.press("Tab");await expect(target).toBeFocused();
   }
   await page.keyboard.press("Enter");await expect(panel).toHaveCount(0);
   await expect(createButton).toBeFocused();
   assert.deepEqual(await audit(),before);
   await page.keyboard.press("Enter");
   await expect(panel).toBeVisible();
   const mobileBounds=await panel.evaluate(element=>({width:element.getBoundingClientRect().width,viewport:innerWidth,document:document.documentElement.scrollWidth}));
   assert.ok(mobileBounds.width>=mobileBounds.viewport-2&&mobileBounds.width<=mobileBounds.viewport+1&&mobileBounds.document<=mobileBounds.viewport+1,JSON.stringify(mobileBounds));
   await kind.selectOption(String(PartyKind.PERSON));
   await name.fill(title);
   await save.scrollIntoViewIfNeeded();await expect(save).toBeInViewport();
   const creation=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(party.createParty)&&response.request().method()==="POST");
   await page.getByRole("button",{name:"Сохранить участника",exact:true}).click();
   const created=await creation;
   assert.equal(created.status(),200);
   const result=decodeFixtureRpcOutput(party.createParty,new Uint8Array(await created.body()));
   assert.ok(result.party?.partyId&&result.receipt?.requestId);
   const partyId=result.party.partyId;
   await expect(page.getByRole("dialog")).toHaveCount(0);
   const search=page.getByLabel("Поиск участников",{exact:true});
   await search.fill(title);await search.press("Enter");
   const card=page.locator("section").filter({has:page.getByRole("heading",{name:title,exact:true})});
   await expect(card.getByText("ID: "+partyId,{exact:true})).toBeVisible();
   const direct=card.getByRole("link",{name:"Открыть карточку участника",exact:true});
   await expect(direct).toHaveAttribute("href","#parties?partyId="+encodeURIComponent(partyId));
   await direct.scrollIntoViewIfNeeded();await expect(direct).toBeInViewport();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),"mobile saved Party page must not overflow horizontally");
   const originalRead=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(party.getParty)&&response.request().method()==="POST");
   await direct.click();
   const response=await originalRead;assert.equal(response.status(),200);
   const opened=decodeFixtureRpcOutput(party.getParty,new Uint8Array(await response.body())).party;
   assert.equal(opened?.partyId,partyId);assert.equal(opened?.displayName,title);
   await expect(page.getByRole("heading",{name:title,exact:true})).toBeVisible();
   await page.reload();
   await expect(page.getByText("ID: "+partyId,{exact:true})).toBeVisible();
   assert.deepEqual((await fixtureRpc(dispatch,party.getParty,viewer,{partyId})).body.party,opened);
   assert.equal((await fixtureRpcError(dispatch,party.getParty,tenantB,{partyId})).status,404);
   const after=await audit();
   assert.equal(after.length,before.length+1);
   const original=after.filter(row=>row.subject_id===partyId&&row.action==="parties.create");
   assert.equal(original.length,1);assert.equal(original[0]?.actor,email);
   assert.equal(original[0]?.request_id,result.receipt.requestId);
   const revokedMember=await fixtureRpc(dispatch,member.updateMember,admin,{
     email,active:false,precondition:{expectedVersion:1n,idempotencyKey:randomUUID()}});
   assert.equal(revokedMember.body.member?.active,false);
   assert.deepEqual(await enrollment(),[{tenant_id:"tenant-a",role:"admin",active:0,version:2}]);
   const revoked=await audit();
   assert.equal((await fixtureRpcError(dispatch,party.getParty,employee,{partyId})).status,401);
   assert.equal((await fixtureRpc(dispatch,party.getParty,admin,{partyId})).body.party?.partyId,partyId);
   assert.deepEqual(await audit(),revoked);
   console.log(JSON.stringify({event:"crm.browser-w10c-new-employee-guide",result:"PASS",source_sha:sourceSha,
     fresh_membership:true,first_browser_login:true,original_tenant:true,mobile:true,mobile_keyboard_order:true,cancel_focus_return:true,main_action_and_result_in_viewport:true,guide:true,original_party:true,reload:true,one_employee_audit:true,tenant_denial:true,revocation:true}));
 } finally {await browser.close();}
}
