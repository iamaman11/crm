import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {dealCreationInput} from "../../../../packages/client/test/cloudflare-deal-fixture.ts";
import {AutomationActionKind,AutomationCadenceChangeCommand,AutomationConditionField,AutomationConditionOperator,AutomationRunStatus,AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService,CaseStatus} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {WebChatService,WebChatMessageOrigin} from "../../../../packages/client/gen/crm/communications/v2/web_chat_pb.js";
import {SalesCadenceService,CadenceActionKind as A,CadenceConditionKind as C} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import type {GetCadenceEnrollmentResponse} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {CadenceEnrollmentService,CadenceEnrollmentCommand as Command,CadenceEnrollmentStatus as Status} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {MessageCompositionService,CompositionChannel} from "../../../../packages/client/gen/crm/communications/v2/message_composition_pb.js";
import {MarketingSegmentService} from "../../../../packages/client/gen/crm/sales/v2/marketing_segment_pb.js";
import {MarketingCampaignService,CampaignStatus} from "../../../../packages/client/gen/crm/sales/v2/marketing_campaign_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {ContactPointService,ContactPointKind} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyCadenceEnrollment({dispatch,sql,admin,viewer,tenantB,knownService,runScheduled,sourceSha}:{
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;runScheduled:(offsetMs?:number)=>Promise<unknown>;sourceSha:string;
}){
  const rpc=CadenceEnrollmentService.method,consent=ConsentAuthorizationService.method;
  const key=()=>({idempotencyKey:randomUUID()});
  const purpose="sales.cadence.native",cadenceId="native-cadence-"+randomUUID();
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId,name:"Native cadence",purpose,steps:[{action:A.TASK,subject:"Prepare cadence task",condition:C.ALWAYS},{action:A.WAIT,condition:C.ALWAYS}],precondition:key()});
  const create=async(label:string)=>{
    const partyId="cadence-party-"+randomUUID(),accountId="cadence-account-"+randomUUID(),contactPointId="cadence-contact-"+randomUUID(),authorizationId="cadence-consent-"+randomUUID();
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:label,precondition:key()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:label,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId,contactPointId,kind:1,value:"native-a@example.test",preferred:false,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId,precondition:{...key(),expectedVersion:1n}});
    await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,{authorizationId,partyId,contactPointId,purpose,jurisdiction:"eu",precondition:key()});
    return {authorizationId,input:{enrollmentId:"cadence-enrollment-"+randomUUID(),cadenceId,cadenceVersion:1n,partyId,accountId,contactPointId,assigneeIdentity:"native-a@example.test",timezone:"Europe/Warsaw",precondition:key()}};
  };
  const granted=await create("Cadence allowed"),withdrawn=await create("Cadence withdrawn");
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,viewer,granted.input)).status,403);
  const saved=await fixtureRpc(dispatch,rpc.enrollCadence,admin,granted.input);
  assert.equal(saved.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.enrollCadence,admin,granted.input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,admin,{...granted.input,enrollmentId:"duplicate-"+randomUUID(),precondition:key()})).status,409);
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,withdrawn.input);
  const enrollmentId=granted.input.enrollmentId;
  const planned=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment;
  assert.equal(planned?.plannedStep?.action,A.TASK);assert.equal(planned?.plannedStep?.subject,"Prepare cadence task");
  const ordered=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,orderByDue:true,page:{pageSize:1}})).body;
  assert.ok(ordered.pageInfo?.nextPageToken);
  const orderedNext=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,orderByDue:true,page:{pageSize:1,pageToken:ordered.pageInfo.nextPageToken}})).body;
  assert.ok(ordered.enrollments[0]&&orderedNext.enrollments[0]);
  assert.notEqual(ordered.enrollments[0].enrollmentId,orderedNext.enrollments[0].enrollmentId);
  assert.ok(ordered.enrollments[0].dueAtUnixNanos!<=orderedNext.enrollments[0].dueAtUnixNanos!);
  const change={enrollmentId,command:Command.PAUSE,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,viewer,change)).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,change)).body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,change)).body.receipt?.replayed,true);
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:withdrawn.authorizationId,precondition:{...key(),expectedVersion:1n}});
  const lifecycleEffects=()=>sql("SELECT (SELECT COUNT(*) FROM crm_purpose_contact_intents i WHERE i.tenant=? AND i.cadence_enrollment_id=?) intents,(SELECT COUNT(*) FROM crm_purpose_contact_effects e JOIN crm_purpose_contact_intents i ON i.tenant=e.tenant AND i.id=e.intent_id WHERE i.tenant=? AND i.cadence_enrollment_id=?) effects","tenant-a",enrollmentId,"tenant-a",enrollmentId);
  const pausedBefore=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment;
  assert.equal(pausedBefore?.status,Status.PAUSED);
  assert.equal(pausedBefore?.version,2n);
  await runScheduled();
  await runScheduled(300001);
  assert.deepEqual(await lifecycleEffects(),[{intents:0,effects:0}]);
  const pausedAfter=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment;
  assert.equal(pausedAfter?.version,2n);
  assert.equal(pausedAfter?.status,Status.PAUSED);
  assert.equal(pausedAfter?.dueAtUnixNanos,planned?.dueAtUnixNanos);
  const resume={enrollmentId,command:Command.RESUME,precondition:{...key(),expectedVersion:2n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,admin,{...resume,precondition:{...key(),expectedVersion:1n}})).status,409);
  const resumed=await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,resume);
  assert.equal(resumed.body.receipt?.resourceVersion,3n);
  const replayedResume=await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,resume);
  assert.equal(replayedResume.body.receipt?.replayed,true);
  assert.equal(replayedResume.body.receipt?.originalRequestId,resumed.body.receipt?.requestId);
  assert.notEqual(replayedResume.body.receipt?.requestId,resumed.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{
    enrollmentId,receiptIdempotencyKey:resume.precondition.idempotencyKey
  })).body.confirmedMutation?.originalRequestId,resumed.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment?.status,Status.ACTIVE);
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId,name:"Revised cadence",purpose,steps:[{action:A.MANUAL,subject:"Different",condition:C.ALWAYS}],precondition:{...key(),expectedVersion:1n}});
  // Drive the real scheduler at its native five-minute cadence. Repeated
  // wall-clock ticks do not make a deferred reconciliation due.
  let active;
  for(let i=0;i<6;i++){
    await runScheduled(i*300001);
    active=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment;
    if(active?.status===Status.COMPLETED)break;
  }
  assert.equal(active?.status,Status.COMPLETED);
  assert.equal(active.cadenceVersion,1n);assert.equal(active.plannedStep,undefined);
  const oldPlan=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId,version:1n})).body.enrollment;
  assert.equal(oldPlan?.plannedStep?.subject,"Prepare cadence task");
  assert.ok(active.lastTaskId&&active.lastTaskRequestId);
  assert.deepEqual(await sql("SELECT CAST(json_extract(t.state,'$.due_at_unix_nanos') AS TEXT) task_due,CAST(i.due_at AS TEXT) intent_due FROM crm_activity_task_records t JOIN crm_purpose_contact_effects e ON e.tenant=t.tenant AND e.task_id=t.id JOIN crm_purpose_contact_intents i ON i.tenant=e.tenant AND i.id=e.intent_id WHERE t.tenant=? AND t.id=?","tenant-a",active.lastTaskId),[{task_due:String(planned?.dueAtUnixNanos),intent_due:String(planned?.dueAtUnixNanos)}]);
  const stopped=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:withdrawn.input.enrollmentId})).body.enrollment;
  assert.equal(stopped?.status,Status.STOPPED);assert.equal(stopped.lastTaskId,undefined);
  await runScheduled();
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,admin,{enrollmentId})).body.enrollment,active);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId})).status,404);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",enrollmentId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",withdrawn.input.enrollmentId),[{n:0}]);
  assert.deepEqual(await lifecycleEffects(),[{intents:1,effects:1}]);
  console.log(JSON.stringify({event:"crm.wave10.p221-cadence-owner-lifecycle",result:"PASS",source_sha:sourceSha,paused_scheduler_no_effect:true,resume_original_receipt:true,stale_version_denied:true,original_step_once:true,workflow_invocation:false}));
  const history=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{enrollmentId,page:{pageSize:1}})).body;
  assert.equal(history.enrollments[0]?.version,1n);assert.ok(history.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,page:{pageSize:10}})).body.enrollments.length,2);
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId,receiptIdempotencyKey:granted.input.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,saved.body.receipt?.requestId);
  // Work queues filter in the original owner before pagination; history remains independent.
  const completed=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,status:Status.COMPLETED,assigneeIdentity:granted.input.assigneeIdentity,page:{pageSize:1}})).body;
  assert.deepEqual(completed.enrollments.map(v=>v.enrollmentId),[enrollmentId]);
  const stoppedQueue=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,status:Status.STOPPED})).body;
  assert.deepEqual(stoppedQueue.enrollments.map(v=>v.enrollmentId),[withdrawn.input.enrollmentId]);
  const queueFilter={cadenceId,assigneeIdentity:granted.input.assigneeIdentity,page:{pageSize:1}};
  const queueFirst=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,queueFilter)).body;
  const queueToken=queueFirst.pageInfo?.nextPageToken;assert.ok(queueToken);
  const queueSecond=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{...queueFilter,page:{pageSize:1,pageToken:queueToken}})).body;
  assert.equal(new Set([...queueFirst.enrollments,...queueSecond.enrollments].map(v=>v.enrollmentId)).size,2);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCadenceEnrollments,viewer,{...queueFilter,status:Status.COMPLETED,page:{pageSize:1,pageToken:queueToken}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCadenceEnrollments,viewer,{enrollmentId,status:Status.COMPLETED})).status,400);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,tenantB,{cadenceId,status:Status.COMPLETED})).body.enrollments.length,0);
  // A team queue is the live original Access roster, not a second owner.
  const teamId="cadence-team-"+randomUUID(),outsideTeam="cadence-team-"+randomUUID();
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{teamId,name:teamId,roster:{memberEmails:[granted.input.assigneeIdentity]},precondition:key()});
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{teamId:outsideTeam,name:outsideTeam,roster:{memberEmails:["native-viewer@example.test"]},precondition:key()});
  const teamFilter={cadenceId,teamId,orderByDue:true,page:{pageSize:1}};
  const teamFirst=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,teamFilter)).body;
  assert.ok(teamFirst.pageInfo?.nextPageToken);
  const teamSecond=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{...teamFilter,page:{pageSize:1,pageToken:teamFirst.pageInfo.nextPageToken}})).body;
  assert.equal(new Set([...teamFirst.enrollments,...teamSecond.enrollments].map(v=>v.enrollmentId)).size,2);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,teamId})).body.enrollments.length,2);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,teamId:outsideTeam})).body.enrollments.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,tenantB,{cadenceId,teamId})).body.enrollments.length,0);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCadenceEnrollments,viewer,{...teamFilter,teamId:outsideTeam,page:{pageSize:1,pageToken:teamFirst.pageInfo.nextPageToken}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCadenceEnrollments,viewer,{enrollmentId,teamId})).status,400);
  await fixtureRpc(dispatch,MemberService.method.updateTeam,admin,{teamId,active:false,precondition:{...key(),expectedVersion:1n}});
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,teamId})).body.enrollments.length,0);
  console.log(JSON.stringify({event:"crm.native.cadence-queue",result:"PASS",source_sha:sourceSha,filter:true,pagination:true,tenant:true,viewer:true,live_access_team:true}));
  // A bounded batch uses the same individual owner writes and receipt keys.
  const allowedA=await create("Batch allowed A"),allowedB=await create("Batch allowed B"),revoked=await create("Batch revoked"),outside=await create("Batch outside");
  const segmentId="batch-segment-"+randomUUID();
  await fixtureRpc(dispatch,MarketingSegmentService.method.captureMarketingSegment,admin,{
    segmentId,name:"Batch source",selection:{selection:{case:"staticAccounts",value:{accountIds:[allowedA.input.accountId,allowedB.input.accountId,revoked.input.accountId]}}},precondition:key()
  });
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:revoked.authorizationId,precondition:{...key(),expectedVersion:1n}});
  const batch=[allowedA,revoked,allowedB,outside].map(v=>({...v.input,segmentId,segmentVersion:1n}));
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,viewer,batch[0]!)).status,403);
  const appliedA=(await fixtureRpc(dispatch,rpc.enrollCadence,admin,batch[0]!)).body.receipt;
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,admin,batch[1]!)).status,403);
  const appliedB=(await fixtureRpc(dispatch,rpc.enrollCadence,admin,batch[2]!)).body.receipt;
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,admin,batch[3]!)).status,403);
  assert.ok(appliedA?.originalRequestId&&appliedB?.originalRequestId);
  const againA=(await fixtureRpc(dispatch,rpc.enrollCadence,admin,batch[0]!)).body.receipt;
  const againB=(await fixtureRpc(dispatch,rpc.enrollCadence,admin,batch[2]!)).body.receipt;
  assert.equal(againA?.replayed,true);assert.equal(againB?.replayed,true);
  assert.equal(againA?.originalRequestId,appliedA.originalRequestId);
  const memberA=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:allowedA.input.enrollmentId,receiptIdempotencyKey:allowedA.input.precondition.idempotencyKey})).body;
  assert.equal(memberA.enrollment?.segmentId,segmentId);assert.equal(memberA.enrollment?.segmentVersion,1n);
  assert.equal(memberA.confirmedMutation?.originalRequestId,appliedA.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId:allowedA.input.enrollmentId})).status,404);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollments WHERE tenant=? AND segment_id=?","tenant-a",segmentId),[{n:2}]);
  const cancellations=[allowedA,allowedB].map((v,i)=>({enrollmentId:v.input.enrollmentId,command:Command.CANCEL,precondition:{...key(),expectedVersion:i===0?1n:2n}}));
  const cancel=(await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,cancellations[0]!)).body.receipt;
  assert.equal(cancel?.resourceVersion,2n);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,admin,cancellations[1]!)).status,409);
  const cancelReplay=(await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,cancellations[0]!)).body.receipt;
  assert.equal(cancelReplay?.replayed,true);
  const correction=(await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,{...cancellations[1]!,precondition:{...key(),expectedVersion:1n}})).body.receipt;
  assert.equal(correction?.resourceVersion,2n);
  await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollments WHERE tenant=? AND segment_id=? AND status='stopped'","tenant-a",segmentId),[{n:2}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_sales_cadence_enrollments e ON e.tenant=i.tenant AND e.id=i.cadence_enrollment_id WHERE e.tenant=? AND e.segment_id=?","tenant-a",segmentId),[{n:0}]);
  // A real late Task write failure leaves the claimed step and original
  // purpose-contact intent. A human stop must fence all later retries.
  const inflight=await create("In-flight cancellation");
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,inflight.input);
  await sql("CREATE TRIGGER fixture_cadence_cancel_inflight BEFORE INSERT ON crm_activity_task_records WHEN NEW.account_id='"+inflight.input.accountId+"' AND NEW.id LIKE 'purpose-contact-%' BEGIN SELECT RAISE(ABORT,'FIXTURE_CADENCE_INFLIGHT'); END");
  try{
    await runScheduled();
    const inProgress=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:inflight.input.enrollmentId})).body.enrollment;
    assert.ok(inProgress);assert.ok([Status.CLAIMED,Status.UNKNOWN].includes(inProgress.status));
    const stop={enrollmentId:inflight.input.enrollmentId,command:Command.CANCEL,precondition:{...key(),expectedVersion:inProgress.version}};
    assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,viewer,stop)).status,403);
    assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,stop)).body.receipt?.resourceVersion,inProgress.version+1n);
    assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,stop)).body.receipt?.replayed,true);
  }finally{await sql("DROP TRIGGER fixture_cadence_cancel_inflight");}
  await runScheduled();await runScheduled();
  const stoppedFlight=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:inflight.input.enrollmentId})).body.enrollment;
  assert.equal(stoppedFlight?.status,Status.STOPPED);assert.equal(stoppedFlight.outcomeCode,"CANCELLED");
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",inflight.input.enrollmentId),[{n:0}]);
  console.log(JSON.stringify({event:"crm.native.cadence-inflight-stop",result:"PASS",source_sha:sourceSha,late_failure:true,zero_effects:true,replay:true}));
  // Unknown score waits; actual human assessments select different branches.
  const scoreCadence="cadence-score-"+randomUUID();
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId:scoreCadence,name:"Score branch",purpose,steps:[{action:A.TASK,subject:"Qualified follow-up",condition:C.SCORE_AT_LEAST,minimumScore:70,otherwiseStep:1},{action:A.TASK,subject:"Needs qualification",condition:C.ALWAYS}],precondition:key()});
  const high=await create("High assessment"),low=await create("Low assessment");
  for(const target of [high,low])await fixtureRpc(dispatch,rpc.enrollCadence,admin,{...target.input,cadenceId:scoreCadence});
  await runScheduled();
  const unknown=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:high.input.enrollmentId})).body.enrollment;
  assert.equal(unknown?.assessmentScore,undefined);assert.equal(unknown?.status,Status.ACTIVE);assert.equal(unknown?.lastTaskId,undefined);
  const assessment=(target:typeof high,score:number)=>({enrollmentId:target.input.enrollmentId,command:Command.ASSESS,assessmentScore:score,assessmentReason:"Employee qualification review",precondition:{...key(),expectedVersion:1n}});
  const good=assessment(high,80);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,viewer,good)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,admin,assessment(high,101))).status,400);
  const scored=await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,good);
  assert.equal(scored.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,good)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,admin,assessment(high,90))).status,409);
  await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,assessment(low,30));
  const historical=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:high.input.enrollmentId,version:1n})).body.enrollment;
  assert.equal(historical?.assessmentScore,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:high.input.enrollmentId,version:2n})).body.enrollment?.assessmentScore,80);
  for(let i=0;i<6;i++)await runScheduled(i*300001);
  const scoreTasks=async(target:typeof high)=>sql("SELECT json_extract(t.state,'$.subject') subject FROM crm_activity_task_records t JOIN crm_purpose_contact_effects e ON e.tenant=t.tenant AND e.task_id=t.id JOIN crm_purpose_contact_intents i ON i.tenant=e.tenant AND i.id=e.intent_id WHERE i.tenant=? AND i.cadence_enrollment_id=? ORDER BY subject","tenant-a",target.input.enrollmentId);
  assert.deepEqual(await scoreTasks(high),[{subject:"Needs qualification"},{subject:"Qualified follow-up"}]);
  assert.deepEqual(await scoreTasks(low),[{subject:"Needs qualification"}]);
  console.log(JSON.stringify({event:"crm.native.cadence-assessment",result:"PASS",source_sha:sourceSha,unknown_wait:true,branch:true,history:true,role:true,replay:true,cas:true}));
  // The actual Deal owner supplies a separate probability fact; an absent Deal is unknown.
  const probabilityCadence="cadence-probability-"+randomUUID();
  const probabilityDefinition={cadenceId:probabilityCadence,name:"Probability branch",purpose,steps:[{action:A.TASK,subject:"Qualified probability",condition:C.DEAL_PROBABILITY_AT_LEAST,minimumDealProbabilityBasisPoints:7500}],precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{...probabilityDefinition,steps:[{...probabilityDefinition.steps[0]!,minimumDealProbabilityBasisPoints:10001}]})).status,400);
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,probabilityDefinition);
  const deals=DealService.method;
  const pipeline=(await fixtureRpc(dispatch,deals.getPipeline,viewer,{pipelineId:"pipeline.enterprise"})).body.pipeline;
  const stage=pipeline?.stages.find(s=>s.stageId==="qualified"&&!s.archived);assert.ok(stage);
  const probabilityTargets=[await create("Probability high"),await create("Probability low"),await create("Probability unknown")];
  for(const [index,target] of probabilityTargets.entries()){
    const dealId=index<2?"cadence-deal-"+randomUUID():undefined;
    if(dealId)await fixtureRpc(dispatch,deals.createDeal,admin,{...dealCreationInput(dealId,target.input.accountId,target.input.contactPointId),stage:{pipelineId:"pipeline.enterprise",stageId:stage.stageId,ordinal:stage.ordinal},probabilityBasisPoints:index===0?7500:7499,precondition:key()});
    await fixtureRpc(dispatch,rpc.enrollCadence,admin,{...target.input,cadenceId:probabilityCadence,...(dealId?{dealId}:{})});
  }
  for(let i=0;i<6;i++)await runScheduled(i*300001);
  const probabilityResults=[];
  for(const target of probabilityTargets)probabilityResults.push((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:target.input.enrollmentId})).body.enrollment);
  assert.equal(probabilityResults[0]?.status,Status.COMPLETED);assert.ok(probabilityResults[0]?.lastTaskId);
  assert.equal(probabilityResults[1]?.status,Status.COMPLETED);assert.equal(probabilityResults[1]?.lastTaskId,undefined);
  assert.equal(probabilityResults[2]?.status,Status.ACTIVE);assert.equal(probabilityResults[2]?.lastTaskId,undefined);
  // A real late Task insert failure leaves the original claim. An actual
  // Deal update below the threshold must fence the retry, not create a Task.
  const lateTarget=await create("Probability drops after claim"),lateDealId="cadence-deal-"+randomUUID();
  await fixtureRpc(dispatch,deals.createDeal,admin,{...dealCreationInput(lateDealId,lateTarget.input.accountId,lateTarget.input.contactPointId),stage:{pipelineId:"pipeline.enterprise",stageId:stage.stageId,ordinal:stage.ordinal},probabilityBasisPoints:7500,precondition:key()});
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,{...lateTarget.input,cadenceId:probabilityCadence,dealId:lateDealId});
  await sql("CREATE TRIGGER fixture_cadence_probability_late BEFORE INSERT ON crm_activity_task_records WHEN NEW.account_id='"+lateTarget.input.accountId+"' AND NEW.id LIKE 'purpose-contact-%' BEGIN SELECT RAISE(ABORT,'FIXTURE_CADENCE_PROBABILITY_LATE'); END");
  try{
    await runScheduled();
    const claimed=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:lateTarget.input.enrollmentId})).body.enrollment;
    assert.ok(claimed);assert.ok([Status.CLAIMED,Status.UNKNOWN].includes(claimed.status));
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",lateTarget.input.enrollmentId),[{n:1}]);
    const edit=await fixtureRpc(dispatch,deals.updateDeal,admin,{dealId:lateDealId,probabilityBasisPoints:7499,precondition:{...key(),expectedVersion:1n}});
    assert.equal(edit.body.deal?.probabilityBasisPoints,7499);
  }finally{await sql("DROP TRIGGER fixture_cadence_probability_late");}
  // The live D1 fence must close immediately after the actual Deal edit.
  // A scheduler tick may lose a policy-revision CAS at a wall-clock second
  // boundary (the revision includes the current frequency-window second).
  // Reconciliation can also be deferred by one native five-minute interval.
  // Permit bounded native retries, but never permit a prohibited Task/effect
  // at ANY tick, including before the terminal denial is recorded.
  const lateId=lateTarget.input.enrollmentId;
  assert.deepEqual(await sql("SELECT s.deal_probability_basis_points probability,s.allowed,p.authority FROM crm_sales_cadence_safety s JOIN crm_purpose_contact_intents i ON i.tenant=s.tenant AND i.cadence_enrollment_id=s.id JOIN crm_purpose_contact_policy p ON p.tenant=i.tenant AND p.id=i.id WHERE s.tenant=? AND s.id=?","tenant-a",lateId),[{probability:7499,allowed:0,authority:0}]);
  const assertNoLateEffect=async()=>{
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.task_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.task_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateId),[{n:0}]);
  };
  await assertNoLateEffect();
  let late;
  let lateTick=0;
  for(;lateTick<6;lateTick++){
    await runScheduled(lateTick*300001);
    await assertNoLateEffect();
    late=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:lateId})).body.enrollment;
    if(late?.status===Status.STOPPED)break;
  }
  assert.equal(late?.status,Status.STOPPED);assert.equal(late.lastTaskId,undefined);
  assert.deepEqual(await sql("SELECT state,outcome_code FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",lateId),[{state:"denied",outcome_code:"AUTHORITY_REVOKED"}]);
  const lateDenial=()=>sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_events e ON e.tenant=i.tenant AND e.intent_id=i.id AND e.version=i.version AND e.state='denied' AND e.request_id=i.request_id JOIN crm_audit a ON a.tenant_id=i.tenant AND a.subject_id=i.id AND a.request_id=e.request_id AND a.action='communications.purpose_contact.denied' WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateId);
  assert.deepEqual(await lateDenial(),[{n:1}]);
  await runScheduled((lateTick+1)*300001);
  await assertNoLateEffect();
  assert.deepEqual(await lateDenial(),[{n:1}]);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:lateId})).body.enrollment,late);
  console.log(JSON.stringify({event:"crm.native.cadence-deal-probability",result:"PASS",source_sha:sourceSha,exact_threshold:true,unknown_wait:true,original_deal:true,late_change_zero_effects:true,replay:true}));
  // P339: use real Deal stage changes, not a synthetic branch fact. Both
  // participants start at the same stage, then one moves before dispatch.
  const stageCadence="cadence-stage-"+randomUUID(),stagePipeline="cadence-pipeline-"+randomUUID();
  await fixtureRpc(dispatch,deals.createPipeline,admin,{pipelineId:stagePipeline,name:"Cadence stage fixture",
    stages:[{stageId:"initial",name:"Initial",probabilityBasisPoints:1000},{stageId:"qualified",name:"Qualified",probabilityBasisPoints:5000},{stageId:"final",name:"Final",probabilityBasisPoints:9000}],precondition:key()});
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId:stageCadence,name:"Live stage branch",purpose,steps:[
    {action:A.TASK,subject:"Qualified stage follow-up",condition:C.STAGE_EQUALS,stageId:"qualified",otherwiseStep:1},
    {action:A.TASK,subject:"Initial stage follow-up",condition:C.STAGE_EQUALS,stageId:"initial"}
  ],precondition:key()});
  const movedStage=await create("Moved stage"),retainedStage=await create("Retained stage");
  const stageDeal=async(target:typeof movedStage,stageId:string,ordinal:number)=>{
    const dealId="cadence-stage-deal-"+randomUUID();
    await fixtureRpc(dispatch,deals.createDeal,admin,{...dealCreationInput(dealId,target.input.accountId,target.input.contactPointId),
      stage:{pipelineId:stagePipeline,stageId,ordinal},precondition:key()});
    await fixtureRpc(dispatch,rpc.enrollCadence,admin,{...target.input,cadenceId:stageCadence,dealId});
    return dealId;
  };
  const movedDeal=await stageDeal(movedStage,"initial",1),retainedDeal=await stageDeal(retainedStage,"initial",1);
  const stageFact=(target:typeof movedStage)=>sql("SELECT stage_id,allowed FROM crm_sales_cadence_safety WHERE tenant=? AND id=?","tenant-a",target.input.enrollmentId);
  assert.deepEqual(await stageFact(movedStage),[{stage_id:"initial",allowed:1}]);
  assert.deepEqual(await stageFact(retainedStage),[{stage_id:"initial",allowed:1}]);
  const advance={dealId:movedDeal,targetStage:{pipelineId:stagePipeline,stageId:"qualified",ordinal:2},targetStatus:1,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,deals.advanceStage,viewer,advance)).status,403);
  const advanced=await fixtureRpc(dispatch,deals.advanceStage,admin,advance);
  assert.equal(advanced.body.deal?.stage?.stageId,"qualified");
  assert.equal(advanced.body.deal?.version,2n);
  assert.equal((await fixtureRpc(dispatch,deals.advanceStage,admin,advance)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,deals.getDeal,viewer,{dealId:retainedDeal})).body.deal?.stage?.stageId,"initial");
  assert.deepEqual(await stageFact(movedStage),[{stage_id:"qualified",allowed:1}]);
  assert.deepEqual(await stageFact(retainedStage),[{stage_id:"initial",allowed:1}]);
  const stageRead=async(target:typeof movedStage)=>(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:target.input.enrollmentId})).body.enrollment;
  let movedResult,retainedResult;
  for(let i=0;i<6;i++){
    await runScheduled(i*300001);
    movedResult=await stageRead(movedStage);retainedResult=await stageRead(retainedStage);
    if(movedResult?.status===Status.COMPLETED&&retainedResult?.status===Status.COMPLETED)break;
  }
  assert.equal(movedResult?.status,Status.COMPLETED);assert.equal(retainedResult?.status,Status.COMPLETED);
  assert.ok(movedResult.lastTaskId&&retainedResult.lastTaskId);
  const stageEffects=(target:typeof movedStage)=>sql("SELECT json_extract(t.state,'$.subject') subject,e.task_id FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id JOIN crm_activity_task_records t ON t.tenant=e.tenant AND t.id=e.task_id JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",target.input.enrollmentId);
  assert.deepEqual(await stageEffects(movedStage),[{subject:"Qualified stage follow-up",task_id:movedResult.lastTaskId}]);
  assert.deepEqual(await stageEffects(retainedStage),[{subject:"Initial stage follow-up",task_id:retainedResult.lastTaskId}]);
  await runScheduled(1800006);
  assert.deepEqual(await stageRead(movedStage),movedResult);assert.deepEqual(await stageRead(retainedStage),retainedResult);
  assert.deepEqual(await stageEffects(movedStage),[{subject:"Qualified stage follow-up",task_id:movedResult.lastTaskId}]);
  assert.deepEqual(await stageEffects(retainedStage),[{subject:"Initial stage follow-up",task_id:retainedResult.lastTaskId}]);
  // The condition must also hold at the atomic Task fence, not only when
  // the scheduler first claims the step.
  const lateStage=await create("Stage changes after claim"),lateStageDeal=await stageDeal(lateStage,"qualified",2);
  const lateStageId=lateStage.input.enrollmentId;
  await sql("CREATE TRIGGER fixture_cadence_stage_late BEFORE INSERT ON crm_activity_task_records WHEN NEW.account_id='"+lateStage.input.accountId+"' AND NEW.id LIKE 'purpose-contact-%' BEGIN SELECT RAISE(ABORT,'FIXTURE_CADENCE_STAGE_LATE'); END");
  try{
    await runScheduled();
    const claimed=await stageRead(lateStage);
    assert.ok(claimed);assert.ok([Status.CLAIMED,Status.UNKNOWN].includes(claimed.status));
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",lateStageId),[{n:1}]);
    const edit=await fixtureRpc(dispatch,deals.advanceStage,admin,{dealId:lateStageDeal,targetStage:{pipelineId:stagePipeline,stageId:"final",ordinal:3},targetStatus:1,precondition:{...key(),expectedVersion:1n}});
    assert.equal(edit.body.deal?.stage?.stageId,"final");
  }finally{await sql("DROP TRIGGER fixture_cadence_stage_late");}
  assert.deepEqual(await stageFact(lateStage),[{stage_id:"final",allowed:0}]);
  assert.deepEqual(await sql("SELECT p.authority FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_policy p ON p.tenant=i.tenant AND p.id=i.id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateStageId),[{authority:0}]);
  const noStageEffect=async()=>{
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateStageId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_activity_task_records t ON t.tenant=i.tenant AND t.id=i.task_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateStageId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.task_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateStageId),[{n:0}]);
  };
  await noStageEffect();
  let stoppedStage,stageTick=0;
  for(;stageTick<6;stageTick++){
    await runScheduled(stageTick*300001);
    await noStageEffect();
    stoppedStage=await stageRead(lateStage);
    if(stoppedStage?.status===Status.STOPPED)break;
  }
  assert.equal(stoppedStage?.status,Status.STOPPED);assert.equal(stoppedStage.lastTaskId,undefined);
  assert.deepEqual(await sql("SELECT state,outcome_code FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",lateStageId),[{state:"denied",outcome_code:"AUTHORITY_REVOKED"}]);
  const stageDenial=()=>sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_events e ON e.tenant=i.tenant AND e.intent_id=i.id AND e.version=i.version AND e.state='denied' AND e.request_id=i.request_id JOIN crm_audit a ON a.tenant_id=i.tenant AND a.subject_id=i.id AND a.request_id=e.request_id AND a.action='communications.purpose_contact.denied' WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",lateStageId);
  assert.deepEqual(await stageDenial(),[{n:1}]);
  await runScheduled((stageTick+1)*300001);
  await noStageEffect();assert.deepEqual(await stageDenial(),[{n:1}]);
  assert.deepEqual(await stageRead(lateStage),stoppedStage);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId:lateStageId})).status,404);
  console.log(JSON.stringify({event:"crm.native.cadence-deal-stage",result:"PASS",source_sha:sourceSha,original_deal_transition:true,different_next_steps:true,independent_deal:true,late_stage_change_zero_effects:true,original_task_receipts:true,denial_audit:true,replay:true,role_tenant:true}));
  // A real linked WebChat inbound observation after enrollment stops the
  // same Party before any Task. An earlier message is not a reply.
  const replyTarget=await create("Cadence web reply"),otherTarget=await create("Cadence other party");
  const chat=WebChatService.method,sourceId="cadence-webchat-"+randomUUID(),siteOrigin="https://cadence-reply.example.test",participantSourceId="cadence-visitor-"+randomUUID();
  await fixtureRpc(dispatch,chat.registerWebChatSource,admin,{sourceId,siteOrigin,label:"Cadence reply fixture",adapterIdentity:"service:ci-fixture.access",precondition:key()});
  const providerThreadId="cadence-thread-"+randomUUID();
  const observation=(sequence:bigint,at:bigint,expectedVersion?:bigint)=>({
    sourceId,sourceVersion:1n,siteOrigin,providerThreadId,participantSourceId,
    providerEventId:"cadence-chat-"+randomUUID(),providerSequence:sequence,occurredAtUnixNanos:at,
    event:{case:"message" as const,value:{providerMessageId:"cadence-chat-msg-"+randomUUID(),origin:WebChatMessageOrigin.VISITOR,body:"Synthetic reply"}},
    precondition:{...key(),...(expectedVersion===undefined?{}:{expectedVersion})}
  });
  const firstChat=await fixtureRpc(dispatch,chat.observeWebChatEvent,knownService,observation(1n,BigInt(Date.now()-1000)*1000000n));
  const threadId=firstChat.body.threadId;
  const hash=createHash("sha256");
  for(const field of ["tenant-a",sourceId,participantSourceId]){
    const value=Buffer.from(field),size=Buffer.alloc(8);size.writeBigUInt64BE(BigInt(value.length));hash.update(size);hash.update(value);
  }
  const messagingId="cadence-chat-contact-"+randomUUID();
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId:replyTarget.input.partyId,contactPointId:messagingId,kind:ContactPointKind.MESSAGING,value:"webchat:participant-"+hash.digest("hex"),preferred:false,precondition:key()});
  // Existing signed fixture convention: no external verification provider
  // in this wave. Seed only the verified endpoint using original owner triggers.
  await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:cadence-webchat-proof','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",randomUUID(),randomUUID(),randomUUID(),messagingId);
  const linkedChat=await fixtureRpc(dispatch,chat.linkWebChatParticipant,admin,{threadId,partyId:replyTarget.input.partyId,contactPointId:messagingId,precondition:{...key(),expectedVersion:1n}});
  assert.equal(linkedChat.body.receipt?.resourceVersion,2n);
  for(const target of [replyTarget,otherTarget])await fixtureRpc(dispatch,rpc.enrollCadence,admin,target.input);
  assert.deepEqual(await sql("SELECT replied FROM crm_sales_cadence_stop_facts WHERE tenant=? AND id=?","tenant-a",replyTarget.input.enrollmentId),[{replied:0}]);
  const secondChat=await fixtureRpc(dispatch,chat.observeWebChatEvent,knownService,observation(2n,BigInt(Date.now())*1000000n,2n));
  assert.equal(secondChat.body.receipt?.resourceVersion,3n);
  assert.deepEqual(await sql("SELECT replied FROM crm_sales_cadence_stop_facts WHERE tenant=? AND id=?","tenant-a",replyTarget.input.enrollmentId),[{replied:1}]);
  assert.deepEqual(await sql("SELECT replied FROM crm_sales_cadence_stop_facts WHERE tenant=? AND id=?","tenant-a",otherTarget.input.enrollmentId),[{replied:0}]);
  const noReplyIntent=()=>sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",replyTarget.input.enrollmentId);
  let otherCompleted;
  let replyTick=0;
  for(;replyTick<6;replyTick++){
    await runScheduled(replyTick*300001);
    assert.deepEqual(await noReplyIntent(),[{n:0}]);
    otherCompleted=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:otherTarget.input.enrollmentId})).body.enrollment;
    if(otherCompleted?.status===Status.COMPLETED)break;
  }
  const replied=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:replyTarget.input.enrollmentId})).body.enrollment;
  assert.equal(replied?.status,Status.STOPPED);assert.equal(replied.outcomeCode,"REPLIED");assert.equal(replied.lastTaskId,undefined);
  assert.deepEqual(await noReplyIntent(),[{n:0}]);
  assert.equal(otherCompleted?.status,Status.COMPLETED);
  assert.ok(otherCompleted.lastTaskId&&otherCompleted.lastTaskRequestId);
  const independentReceipt=()=>sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id JOIN crm_activity_task_records t ON t.tenant=e.tenant AND t.id=e.task_id JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE i.tenant=? AND i.cadence_enrollment_id=? AND e.task_id=? AND e.task_request_id=?","tenant-a",otherTarget.input.enrollmentId,otherCompleted.lastTaskId!,otherCompleted.lastTaskRequestId!);
  assert.deepEqual(await independentReceipt(),[{n:1}]);
  await runScheduled((replyTick+1)*300001);
  assert.deepEqual(await noReplyIntent(),[{n:0}]);
  assert.deepEqual(await independentReceipt(),[{n:1}]);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:otherTarget.input.enrollmentId})).body.enrollment,otherCompleted);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:replyTarget.input.enrollmentId})).body.enrollment,replied);
  await fixtureRpc(dispatch,chat.setWebChatSourceEnabled,admin,{sourceId,enabled:false,precondition:{...key(),expectedVersion:1n}});
  console.log(JSON.stringify({event:"crm.native.cadence-reply-stop",result:"PASS",source_sha:sourceSha,old_reply_ignored:true,original_linked_observation:true,zero_effects:true,independent_party:true}));
  const composition=MessageCompositionService.method,templateId="cadence-email-"+randomUUID();
  const template={templateId,channel:CompositionChannel.EMAIL,locale:"en",title:"Original email title",subject:"Original subject",body:"Original body",enabled:true,precondition:key()};
  const templateCadence="cadence-email-"+randomUUID();
  const definition={cadenceId:templateCadence,name:"Email preparation",purpose,steps:[{action:A.EMAIL_INTENT,templateId,templateVersion:1n,condition:C.ALWAYS}],precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,definition)).status,400);
  const initialTemplate=await fixtureRpc(dispatch,composition.saveMessageTemplate,admin,template);
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,definition);
  await fixtureRpc(dispatch,composition.saveMessageTemplate,admin,{...template,title:"Revised email title",body:"Revised body",precondition:{...key(),expectedVersion:1n}});
  const old=(await fixtureRpc(dispatch,composition.getMessageTemplateVersion,viewer,{templateId,channel:CompositionChannel.EMAIL,version:1n})).body.template;
  assert.equal(old?.body,"Original body");assert.equal(old?.title,"Original email title");
  assert.equal((await fixtureRpcError(dispatch,composition.getMessageTemplateVersion,tenantB,{templateId,channel:CompositionChannel.EMAIL,version:1n})).status,404);
  assert.deepEqual(await sql("SELECT request_id FROM crm_message_template_versions WHERE tenant=? AND template_id=? AND version=1","tenant-a",templateId),[{request_id:initialTemplate.body.receipt?.requestId}]);
  const emailTarget=await create("Historical email"),disabledTarget=await create("Disabled email");
  const emailInput={...emailTarget.input,cadenceId:templateCadence},disabledInput={...disabledTarget.input,cadenceId:templateCadence};
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,emailInput);
  let emailResult;
  // Cadence reconciliation precedes purpose-contact dispatch on each real
  // tick. If it sees a still-claimed intent it defers for 300 seconds.
  // Advance the actual scheduled event clock instead of six immediate polls.
  for(let i=0;i<6;i++){
    await runScheduled(i*300001);
    emailResult=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:emailInput.enrollmentId})).body.enrollment;
    if(emailResult?.status===Status.COMPLETED)break;
  }
  assert.equal(emailResult?.status,Status.COMPLETED);assert.ok(emailResult.lastTaskId);
  const taskTitle=await sql("SELECT json_extract(state,'$.subject') subject FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",emailResult.lastTaskId);
  assert.equal(taskTitle[0]?.subject,"Prepare email: Original email title ("+templateId+" v1)");
  await runScheduled(1800006);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:emailInput.enrollmentId})).body.enrollment,emailResult);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE i.tenant=? AND i.cadence_enrollment_id=? AND e.task_id=?","tenant-a",emailInput.enrollmentId,emailResult.lastTaskId),[{n:1}]);
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,disabledInput);
  await fixtureRpc(dispatch,composition.saveMessageTemplate,admin,{...template,enabled:false,precondition:{...key(),expectedVersion:2n}});
  assert.equal((await fixtureRpcError(dispatch,composition.getMessageTemplateVersion,viewer,{templateId,channel:CompositionChannel.EMAIL,version:1n})).status,404);
  assert.equal((await fixtureRpc(dispatch,composition.getMessageTemplateVersion,admin,{templateId,channel:CompositionChannel.EMAIL,version:1n})).body.template?.body,"Original body");
  for(let i=0;i<3;i++)await runScheduled();
  const disabledResult=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:disabledInput.enrollmentId})).body.enrollment;
  assert.equal(disabledResult?.status,Status.STOPPED);assert.equal(disabledResult.lastTaskId,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",disabledInput.enrollmentId),[{n:0}]);
  console.log(JSON.stringify({event:"crm.native.cadence-template",result:"PASS",source_sha:sourceSha,exact_revision:true,original_task:true,disabled_stop:true,role_tenant:true}));
  // P348: an urgent original Case fences both a new cadence action and an
  // already claimed action whose original Task receipt is still absent.
  const urgentTeam="cadence-service-"+randomUUID(),urgentQueue="cadence-queue-"+randomUUID();
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{teamId:urgentTeam,name:urgentTeam,roster:{memberEmails:[granted.input.assigneeIdentity]},precondition:key()});
  const cases=CaseService.method;
  await fixtureRpc(dispatch,cases.createQueue,admin,{queueId:urgentQueue,name:urgentQueue,teamId:urgentTeam,precondition:key()});
  const earlyUrgent=await create("Urgent case before claim"),lateUrgent=await create("Urgent case after claim"),independent=await create("Independent service cadence");
  const createUrgent=async(target:typeof earlyUrgent)=>{
    const caseId=randomUUID();
    const input={caseId,accountId:target.input.accountId,partyId:target.input.partyId,queueId:urgentQueue,
      priority:CasePriority.URGENT,subject:"Urgent service "+caseId,description:"Original support case",precondition:key()};
    const result=(await fixtureRpc(dispatch,cases.createCase,admin,input)).body;
    assert.ok(result.receipt?.requestId);assert.equal(result.case?.priority,CasePriority.URGENT);
    const replay=(await fixtureRpc(dispatch,cases.createCase,admin,input)).body;
    assert.equal(replay.receipt?.replayed,true);assert.equal(replay.receipt?.originalRequestId,result.receipt.requestId);
    return caseId;
  };
  const serviceFollowup=await create("Service follow-up source");
  const sourceCase=randomUUID();
  const sourceCaseResult=(await fixtureRpc(dispatch,cases.createCase,admin,{
    caseId:sourceCase,accountId:serviceFollowup.input.accountId,partyId:serviceFollowup.input.partyId,
    queueId:urgentQueue,priority:CasePriority.NORMAL,subject:"Service follow-up",description:"Original case",precondition:key()
  })).body;
  const serviceInput={...serviceFollowup.input,followupSource:{source:{case:"supportCase" as const,value:{caseId:sourceCase,caseVersion:1n}}}};
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,admin,{...independent.input,followupSource:serviceInput.followupSource})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.enrollCadence,viewer,serviceInput)).status,403);
  const serviceReceipt=(await fixtureRpc(dispatch,rpc.enrollCadence,admin,serviceInput)).body.receipt;
  assert.ok(serviceReceipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.enrollCadence,admin,serviceInput)).body.receipt?.replayed,true);
  const serviceRead=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:serviceInput.enrollmentId,receiptIdempotencyKey:serviceInput.precondition.idempotencyKey})).body;
  assert.equal(serviceRead.enrollment?.followupEvidence?.source?.source.case,"supportCase");
  assert.equal(serviceRead.enrollment?.followupEvidence?.originalRequestId,sourceCaseResult.receipt?.requestId);
  assert.equal(serviceRead.confirmedMutation?.originalRequestId,serviceReceipt.requestId);
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:serviceFollowup.authorizationId,precondition:{...key(),expectedVersion:1n}});
  await runScheduled(300001);
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:serviceInput.enrollmentId})).body.enrollment?.status,Status.STOPPED);
  assert.equal((await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:sourceCase})).body.case?.version,1n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",serviceInput.enrollmentId),[{n:0}]);
  const urgentSegment="urgent-segment-"+randomUUID(),urgentCampaign="urgent-campaign-"+randomUUID();
  await fixtureRpc(dispatch,MarketingSegmentService.method.captureMarketingSegment,admin,{segmentId:urgentSegment,name:"Urgent service audience",
    selection:{selection:{case:"staticAccounts",value:{accountIds:[lateUrgent.input.accountId]}}},precondition:key()});
  const campaign={campaignId:urgentCampaign,name:"Urgent service campaign",goal:"Proactive follow-up",segment:{id:urgentSegment,version:1n},
    journey:{id:cadenceId,version:1n},status:CampaignStatus.ACTIVE,ownBudget:{currencyCode:"EUR",minorUnits:100n},controlBasisPoints:0,treatmentName:"Follow-up"};
  const campaigns=MarketingCampaignService.method;
  await fixtureRpc(dispatch,campaigns.publishMarketingCampaign,admin,{definition:campaign,precondition:key()});
  for(const target of [earlyUrgent,independent])await fixtureRpc(dispatch,rpc.enrollCadence,admin,target.input);
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,{...lateUrgent.input,campaignId:urgentCampaign,campaignVersion:1n,segmentId:urgentSegment,segmentVersion:1n});
  const earlyCase=await createUrgent(earlyUrgent);
  const urgentLateId=lateUrgent.input.enrollmentId;
  const readUrgent=async(target:typeof earlyUrgent)=>(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:target.input.enrollmentId})).body.enrollment;
  await sql("CREATE TRIGGER fixture_cadence_urgent_late BEFORE INSERT ON crm_activity_task_records WHEN NEW.account_id='"+lateUrgent.input.accountId+"' AND NEW.id LIKE 'purpose-contact-%' BEGIN SELECT RAISE(ABORT,'FIXTURE_CADENCE_URGENT_LATE'); END");
  let lateCase="";
  try{
    await runScheduled();
    assert.equal((await readUrgent(earlyUrgent))?.outcomeCode,"CRITICAL_SERVICE");
    const claimed=await readUrgent(lateUrgent);
    assert.ok(claimed&&[Status.CLAIMED,Status.UNKNOWN].includes(claimed.status));
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",urgentLateId),[{n:1}]);
    await fixtureRpc(dispatch,campaigns.publishMarketingCampaign,admin,{definition:{...campaign,status:CampaignStatus.PAUSED},precondition:{...key(),expectedVersion:1n}});
    lateCase=await createUrgent(lateUrgent);
    assert.deepEqual(await sql("SELECT critical_service,allowed,campaign_gate FROM crm_sales_cadence_safety WHERE tenant=? AND id=?","tenant-a",urgentLateId),[{critical_service:1,allowed:0,campaign_gate:"paused"}]);
  }finally{await sql("DROP TRIGGER fixture_cadence_urgent_late");}
  assert.ok(lateCase);
  let independentResult;
  for(let i=0;i<6;i++){
    await runScheduled(i*300001);
    independentResult=await readUrgent(independent);
    if((await readUrgent(lateUrgent))?.status===Status.STOPPED&&independentResult?.status===Status.COMPLETED)break;
  }
  assert.equal(independentResult?.status,Status.COMPLETED);assert.ok(independentResult.lastTaskId);
  for(const target of [earlyUrgent,lateUrgent]){
    const id=target.input.enrollmentId;
    const stopped=await readUrgent(target);
    assert.equal(stopped?.status,Status.STOPPED);assert.equal(stopped.outcomeCode,"CRITICAL_SERVICE");
    assert.equal(stopped.lastTaskId,undefined);
    assert.deepEqual(await sql("SELECT json_extract(state,'$.state.stopped.reason') reason FROM crm_sales_cadence_enrollments WHERE tenant=? AND id=?","tenant-a",id),[{reason:"critical_service"}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_activity_task_receipts r ON r.tenant=i.tenant AND r.key=i.task_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",id),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollment_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.enrollment_id AND a.request_id=e.request_id AND a.action='sales.cadence.stopped' WHERE e.tenant=? AND e.enrollment_id=? AND e.outcome_code='CRITICAL_SERVICE'","tenant-a",id),[{n:1}]);
    assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId:id})).status,404);
  }
  assert.deepEqual(await sql("SELECT state,outcome_code FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",urgentLateId),[{state:"denied",outcome_code:"CRITICAL_SERVICE"}]);
  // Service remains independent of marketing permission, and resolving the
  // original Case cannot silently restart the stopped proactive cadence.
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:lateUrgent.authorizationId,precondition:{...key(),expectedVersion:1n}});
  for(const caseId of [earlyCase,lateCase]){
    await fixtureRpc(dispatch,cases.startCase,admin,{caseId,precondition:{...key(),expectedVersion:1n}});
    await fixtureRpc(dispatch,cases.resolveCase,admin,{caseId,resolutionReason:"Handled urgent service independently",precondition:{...key(),expectedVersion:2n}});
    assert.equal((await fixtureRpc(dispatch,cases.getCase,viewer,{caseId})).body.case?.status,CaseStatus.RESOLVED);
  }
  const stoppedBefore=await readUrgent(lateUrgent);
  await runScheduled(1800006);
  assert.deepEqual(await readUrgent(lateUrgent),stoppedBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects e JOIN crm_purpose_contact_intents i ON i.tenant=e.tenant AND i.id=e.intent_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",urgentLateId),[{n:0}]);
  console.log(JSON.stringify({event:"crm.wave10.p348-urgent-cadence-stop",result:"PASS",source_sha:sourceSha,original_case:true,before_and_after_claim:true,paused_campaign:true,zero_denied_task_receipts:true,independent_service:true,independent_cadence:true,no_restart:true}));

  // W11B: simultaneous critical service and withdrawn proactive consent.
  // Preserve the critical service reason before claim as well as after claim;
  // neither outcome can create or resume the prohibited contact.
  const combined=await create("Critical service with consent withdrawn");
  await fixtureRpc(dispatch,rpc.enrollCadence,admin,combined.input);
  const combinedCase=await createUrgent(combined);
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{
    authorizationId:combined.authorizationId,precondition:{...key(),expectedVersion:1n},
  });
  assert.deepEqual(await sql("SELECT critical_service,allowed FROM crm_sales_cadence_safety WHERE tenant=? AND id=?",
    "tenant-a",combined.input.enrollmentId),[{critical_service:1,allowed:0}]);
  for(let i=0;i<3;i++)await runScheduled(i*300001);
  const combinedStopped=await readUrgent(combined);
  assert.equal(combinedStopped?.status,Status.STOPPED);
  assert.equal(combinedStopped.outcomeCode,"CRITICAL_SERVICE");
  assert.equal(combinedStopped.lastTaskId,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?",
    "tenant-a",combined.input.enrollmentId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollment_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.enrollment_id AND a.request_id=e.request_id AND a.action='sales.cadence.stopped' WHERE e.tenant=? AND e.enrollment_id=? AND e.outcome_code='CRITICAL_SERVICE'",
    "tenant-a",combined.input.enrollmentId),[{n:1}]);
  assert.equal((await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:combinedCase})).body.case?.priority,CasePriority.URGENT);
  await runScheduled(1200004);
  assert.deepEqual(await readUrgent(combined),combinedStopped);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId:combined.input.enrollmentId})).status,404);
  console.log(JSON.stringify({event:"crm.wave11.critical-service-withdrawal-fence",result:"PASS",source_sha:sourceSha,critical_service_reason:true,withdrawn_consent:true,zero_contact_intents:true,one_stop_audit:true,retry_stable:true,original_case:true,tenant_isolation:true}));
  console.log(JSON.stringify({event:"crm.native.cadence-batch",result:"PASS",source_sha:sourceSha,segment_version:true,partial_result:true,individual_receipts:true,replay:true,stale_cancel:true,zero_cancelled_effects:true,role_tenant:true}));
  console.log(JSON.stringify({event:"crm.native.cadence-enrollment",result:"PASS",source_sha:sourceSha,immutable_version:true,original_task_receipt:true,revocation_stop:true,role_tenant:true,replay:true}));
  // P337: original Workflow occurrence, not a direct scheduler-created
  // enrollment. Consent revoked after publication must deny the owner write.
  const automation=AutomationService.method;
  const workflowCadence="workflow-cadence-"+randomUUID();
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{
    cadenceId:workflowCadence,name:"Workflow pinned cadence",purpose,
    steps:[{action:A.WAIT,condition:C.ALWAYS,delaySeconds:86400}],precondition:key()
  });
  const wfAllowed=await create("Workflow enrollment allowed");
  const wfRevoked=await create("Workflow enrollment revoked");
  const start=Date.now()+120000;
  const ruleFor=(target:typeof wfAllowed)=>({
    ruleId:"workflow-enroll-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
    omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
    scheduleAccountId:target.input.accountId,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:0n,
    draftActions:[{kind:AutomationActionKind.ENROLL_CADENCE,key:"enroll",subject:"",dependsOn:[],
      enrollCadence:{cadenceId:workflowCadence,cadenceVersion:1n,accountId:target.input.accountId,
        partyId:target.input.partyId,contactPointId:target.input.contactPointId,
        assigneeIdentity:target.input.assigneeIdentity,timezone:target.input.timezone}}]
  });
  const allowedRule=ruleFor(wfAllowed),revokedRule=ruleFor(wfRevoked);
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...allowedRule,precondition:key()})).status,403);
  const outOfScope={...allowedRule,ruleId:"workflow-cross-account-"+randomUUID(),scheduleAccountId:wfRevoked.input.accountId};
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...outOfScope,precondition:key()})).status,400);
  for(const rule of [allowedRule,revokedRule]){
    const published=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:key()})).body.rule;
    assert.equal(published?.draftActions[0]?.enrollCadence?.cadenceVersion,1n);
  }
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{
    cadenceId:workflowCadence,name:"Workflow new edition",purpose,
    steps:[{action:A.WAIT,condition:C.ALWAYS,delaySeconds:172800}],precondition:{...key(),expectedVersion:1n}
  });
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{
    authorizationId:wfRevoked.authorizationId,precondition:{...key(),expectedVersion:1n}
  });
  const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
    ruleId:allowedRule.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)
  })).body;
  assert.equal(preview.hypotheticalEffects.length,1);
  assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.sales.v2.CadenceEnrollmentService/EnrollCadence");
  await runScheduled(180001);await runScheduled(180001);
  const readRun=async(ruleId:string)=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,page:{pageSize:10}})).body.runs[0];
  const wfDone=await readRun(allowedRule.ruleId),wfDenied=await readRun(revokedRule.ruleId);
  assert.ok(wfDone&&wfDenied);
  assert.equal(wfDone.status,AutomationRunStatus.COMMITTED);
  assert.notEqual(wfDenied.status,AutomationRunStatus.COMMITTED);
  const effect=wfDone.actionEvidence[0],deniedEffect=wfDenied.actionEvidence[0];
  assert.ok(effect?.confirmedRequestId&&deniedEffect);
  assert.equal(effect.kind,AutomationActionKind.ENROLL_CADENCE);
  assert.equal(effect.resourceId,effect.taskId);
  assert.equal(effect.enrollCadence?.cadenceVersion,1n);
  assert.equal(deniedEffect.receiptObserved,false);
  const enrollment=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:effect.resourceId,receiptIdempotencyKey:effect.taskId})).body;
  assert.equal(enrollment.enrollment?.cadenceVersion,1n);
  assert.equal(enrollment.enrollment?.cadenceName,"Workflow pinned cadence");
  assert.equal(enrollment.confirmedMutation?.originalRequestId,effect.confirmedRequestId);
  const originals=()=>sql("SELECT e.enrollment_id,e.request_id,e.actor_identity,c.publisher_identity,c.cadence_version FROM crm_sales_cadence_enrollment_events e JOIN crm_sales_cadence_enrollments c ON c.tenant=e.tenant AND c.id=e.enrollment_id WHERE e.tenant=? AND c.cadence_id=? AND e.version=1","tenant-a",workflowCadence);
  const before=await originals();assert.equal(before.length,1);
  assert.equal(before[0]?.request_id,effect.confirmedRequestId);assert.equal(before[0]?.actor_identity,"service:crm-automation");
  assert.equal(before[0]?.publisher_identity,"native-a@example.test");
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=? AND action='sales.cadence.enroll'","tenant-a",effect.resourceId,effect.confirmedRequestId),[{n:1}]);
  await runScheduled(180001);await runScheduled(180001);
  assert.deepEqual(await originals(),before);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND account_id=?","tenant-a",wfRevoked.input.accountId),[{n:0}]);
  assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id IN (?,?,?)","tenant-a",wfDone.taskId,effect.taskId,wfDenied.taskId),[]);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId:effect.resourceId})).status,404);
  for(const rule of [allowedRule,revokedRule])await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:{...key(),expectedVersion:1n}});
  // P221: each published one-off rule pins the exact original enrollment
  // revision and calls the existing Sales lifecycle owner via the real graph.
  const lifecycleRule=(command:AutomationCadenceChangeCommand,version:bigint)=>({
    ruleId:"workflow-cadence-change-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
    omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
    scheduleAccountId:wfAllowed.input.accountId,scheduleStartMillis:BigInt(Date.now()+120000),scheduleIntervalSeconds:0n,
    draftActions:[{kind:AutomationActionKind.CHANGE_CADENCE,key:"change",subject:"",dependsOn:[],
      changeCadence:{accountId:wfAllowed.input.accountId,enrollmentId:effect.resourceId,enrollmentVersion:version,command}}]
  });
  const lifecycleHistory=()=>sql("SELECT version,status,request_id,idem_key,actor_identity FROM crm_sales_cadence_enrollment_events WHERE tenant=? AND enrollment_id=? ORDER BY version","tenant-a",effect.resourceId);
  const lifecycleContactEffects=()=>sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",effect.resourceId);
  const pauseRule=lifecycleRule(AutomationCadenceChangeCommand.PAUSE,1n);
  const pauseGraph={...pauseRule,dueAfterSeconds:3600n,draftActions:[
    {kind:AutomationActionKind.CREATE_TASK,key:"follow-up",subject:"Review paused cadence",dependsOn:["change"],dueAfterSeconds:3600n},
    ...pauseRule.draftActions,
  ]};
  const duplicateCadence={...pauseRule,draftActions:[
    ...pauseRule.draftActions,
    {...pauseRule.draftActions[0]!,key:"duplicate",dependsOn:["change"]},
  ]};
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...duplicateCadence,precondition:key()})).status>=400);
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...pauseRule,precondition:key()})).status,403);
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...pauseRule,scheduleAccountId:wfRevoked.input.accountId,precondition:key()})).status,400);
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...pauseRule,scheduleIntervalSeconds:300n,precondition:key()})).status>=400);
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...lifecycleRule(AutomationCadenceChangeCommand.PAUSE,2n),precondition:key()})).status>=400);
  for(const [index,command,expectedStatus] of [
    [0,AutomationCadenceChangeCommand.PAUSE,Status.PAUSED],
    [1,AutomationCadenceChangeCommand.RESUME,Status.ACTIVE],
    [2,AutomationCadenceChangeCommand.CANCEL,Status.STOPPED]
  ] as const){
    const version=BigInt(index+1);
    const rule=index===0?pauseGraph:lifecycleRule(command,version);
    const before=await lifecycleHistory();
    const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:key()});
    assert.equal(published.status,200);
    assert.equal(published.body.rule?.draftActions[0]?.changeCadence?.enrollmentVersion,version);
    const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{
      ruleId:rule.ruleId,version:1n,scheduleOccurrenceMillis:rule.scheduleStartMillis
    })).body;
    assert.equal(preview.hypotheticalEffects.length,index===0?2:1);
    assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.sales.v2.CadenceEnrollmentService/ChangeCadenceEnrollment");
    assert.equal(preview.hypotheticalEffects[0]?.resourceId,effect.resourceId);
    assert.equal(preview.hypotheticalEffects[0]?.expectedResourceVersion,version);
    assert.deepEqual(await lifecycleHistory(),before);
    const followUp=preview.hypotheticalEffects[1];
    const taskCount=(id:string)=>sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",id);
    if(index===0){
      assert.ok(followUp);
      assert.deepEqual(followUp.dependsOnTaskIds,[preview.hypotheticalEffects[0]!.taskId]);
      assert.deepEqual(await taskCount(followUp.taskId),[{n:0}]);
      await sql("CREATE TRIGGER fixture_fail_cadence_graph_confirmation BEFORE INSERT ON crm_activity_automation_action_confirmations WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs r ON r.tenant=i.tenant AND r.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number AND i.action_kind='change_cadence' AND r.rule_id='"+rule.ruleId+"') BEGIN SELECT RAISE(ABORT,'fixture cadence graph confirmation unavailable'); END");
      try{
        await runScheduled(180001);
        const pending=await readRun(rule.ruleId);
        assert.equal(pending?.status,AutomationRunStatus.PENDING);
        assert.equal(pending?.actionEvidence[0]?.receiptObserved,true);
        assert.equal(pending?.actionEvidence[0]?.confirmedRequestId,"");
        assert.equal(pending?.actionEvidence[1]?.attemptCount,0n);
        assert.deepEqual(await sql("SELECT lease_until_unix_millis FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",rule.ruleId),[{lease_until_unix_millis:0}]);
        assert.equal((await lifecycleHistory()).length,before.length+1);
        assert.deepEqual(await taskCount(followUp.taskId),[{n:0}]);
      }finally{await sql("DROP TRIGGER fixture_fail_cadence_graph_confirmation");}
    }
    await runScheduled(180001);await runScheduled(180001);
    const completed=await readRun(rule.ruleId);
    assert.equal(completed?.status,AutomationRunStatus.COMMITTED,JSON.stringify(completed,(_key,value)=>typeof value==="bigint"?value.toString():value));
    const action=completed?.actionEvidence[0];
    assert.ok(action?.confirmedRequestId);
    assert.equal(action.kind,AutomationActionKind.CHANGE_CADENCE);
    assert.equal(action.resourceId,effect.resourceId);
    assert.notEqual(action.taskId,action.resourceId);
    assert.equal(action.changeCadence?.command,command);
    const confirmed:GetCadenceEnrollmentResponse=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{
      enrollmentId:effect.resourceId,receiptIdempotencyKey:action.taskId
    })).body;
    assert.equal(confirmed.enrollment?.status,expectedStatus);
    assert.equal(confirmed.enrollment?.version,version+1n);
    assert.equal(confirmed.confirmedMutation?.originalRequestId,action.confirmedRequestId);
    assert.equal(confirmed.confirmedMutation?.resourceVersion,version+1n);
    const after=await lifecycleHistory();
    assert.equal(after.length,before.length+1);
    assert.equal(after.at(-1)?.actor_identity,"service:crm-automation");
    assert.equal(after.at(-1)?.idem_key,action.taskId);
    assert.equal(after.at(-1)?.request_id,action.confirmedRequestId);
    assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",action.taskId),[]);
    assert.deepEqual(await lifecycleContactEffects(),[{n:0}]);
    await runScheduled(180001);
    assert.deepEqual(await lifecycleHistory(),after);
    if(followUp){
      assert.equal(completed?.actionEvidence[1]?.taskId,followUp.taskId);
      assert.ok(completed?.actionEvidence[1]?.confirmedRequestId);
      assert.deepEqual(await taskCount(followUp.taskId),[{n:1}]);
    }
    await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:{...key(),expectedVersion:1n}});
  }
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:effect.resourceId})).body.enrollment?.status,Status.STOPPED);
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...lifecycleRule(AutomationCadenceChangeCommand.RESUME,4n),precondition:key()})).status>=400);
  await runScheduled(180001);
  assert.deepEqual(await lifecycleContactEffects(),[{n:0}]);
  console.log(JSON.stringify({event:"crm.wave10.p221-cadence-workflow",result:"PASS",source_sha:sourceSha,exact_original_owner:true,workflow_pause:true,workflow_resume:true,workflow_cancel:true,no_task_proxy:true,original_receipts:true,scope_stale_denied:true,repeat_scheduler_no_duplicate:true,mixed_graph:true,unconfirmed_owner_blocks_successor:true,duplicate_enrollment_denied:true}));
  // P348: an actual original Case assignment event, not an invented source.
  const wfService=await create("Workflow Service source");
  const wfCaseId=randomUUID(),wfCaseQueue=randomUUID();
  await fixtureRpc(dispatch,cases.createQueue,admin,{queueId:wfCaseQueue,name:"Workflow service destination",teamId:urgentTeam,precondition:key()});
  await fixtureRpc(dispatch,cases.createCase,admin,{caseId:wfCaseId,accountId:wfService.input.accountId,partyId:wfService.input.partyId,queueId:urgentQueue,priority:CasePriority.NORMAL,subject:"Workflow original service case",description:"",precondition:key()});
  const baseCaseRule=ruleFor(wfService);
  const wfCaseRule={ruleId:baseCaseRule.ruleId,trigger:AutomationTrigger.CASE_ASSIGNMENT_CHANGED,enabled:true,
    omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
    conditions:{anyOf:[{allOf:[{field:AutomationConditionField.ACCOUNT_ID,operator:AutomationConditionOperator.EQUAL,textOperand:wfService.input.accountId}]}]},
    draftActions:baseCaseRule.draftActions};
  await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...wfCaseRule,precondition:key()});
  const assigned=(await fixtureRpc(dispatch,cases.assignCase,admin,{caseId:wfCaseId,queueId:wfCaseQueue,assigneeIdentity:wfService.input.assigneeIdentity,precondition:{...key(),expectedVersion:1n}})).body;
  assert.equal(assigned.case?.version,2n);
  await runScheduled(180001);await runScheduled(180001);
  const serviceRun=await readRun(wfCaseRule.ruleId);
  assert.equal(serviceRun?.status,AutomationRunStatus.COMMITTED);
  const serviceEffect=serviceRun?.actionEvidence[0];
  assert.ok(serviceEffect?.confirmedRequestId);
  const linkedService=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:serviceEffect.resourceId,receiptIdempotencyKey:serviceEffect.taskId})).body;
  assert.equal(linkedService.enrollment?.followupEvidence?.source?.source.case,"supportCase");
  assert.equal(linkedService.enrollment?.followupEvidence?.originalRequestId,assigned.receipt?.requestId);
  assert.equal(linkedService.confirmedMutation?.originalRequestId,serviceEffect.confirmedRequestId);
  assert.equal((await fixtureRpc(dispatch,cases.getCase,viewer,{caseId:wfCaseId})).body.case?.version,2n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollment_events WHERE tenant=? AND enrollment_id=? AND version=1","tenant-a",serviceEffect.resourceId),[{n:1}]);
  await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...wfCaseRule,enabled:false,precondition:{...key(),expectedVersion:1n}});
  console.log(JSON.stringify({event:"crm.wave10.p348-workflow-service",result:"PASS",source_sha:sourceSha,original_assignment_receipt:true,original_enrollment_receipt:true,one_enrollment:true}));
  console.log(JSON.stringify({event:"crm.wave10.p337-workflow-enrollment",result:"PASS",source_sha:sourceSha,original_cadence_owner:true,pinned_edition:true,original_publisher:true,service_audit:true,revoked_consent_denied:true,one_receipt:true,tenant_scope:true,no_implicit_task:true}));
}
