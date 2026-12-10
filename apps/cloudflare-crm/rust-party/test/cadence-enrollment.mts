import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {SalesCadenceService,CadenceActionKind as A,CadenceConditionKind as C} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import {CadenceEnrollmentService,CadenceEnrollmentCommand as Command,CadenceEnrollmentStatus as Status} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {MarketingSegmentService} from "../../../../packages/client/gen/crm/sales/v2/marketing_segment_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export async function verifyCadenceEnrollment({dispatch,sql,admin,viewer,tenantB,runScheduled,sourceSha}:{
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;runScheduled:()=>Promise<unknown>;sourceSha:string;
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
  const change={enrollmentId,command:Command.PAUSE,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.changeCadenceEnrollment,viewer,change)).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,change)).body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,change)).body.receipt?.replayed,true);
  await fixtureRpc(dispatch,rpc.changeCadenceEnrollment,admin,{enrollmentId,command:Command.RESUME,precondition:{...key(),expectedVersion:2n}});
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId,name:"Revised cadence",purpose,steps:[{action:A.MANUAL,subject:"Different",condition:C.ALWAYS}],precondition:{...key(),expectedVersion:1n}});
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:withdrawn.authorizationId,precondition:{...key(),expectedVersion:1n}});
  let active;
  for(let i=0;i<6;i++){
    await runScheduled();
    active=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId})).body.enrollment;
    if(active?.status===Status.COMPLETED)break;
  }
  assert.equal(active?.status,Status.COMPLETED);
  assert.equal(active.cadenceVersion,1n);
  assert.ok(active.lastTaskId&&active.lastTaskRequestId);
  const stopped=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:withdrawn.input.enrollmentId})).body.enrollment;
  assert.equal(stopped?.status,Status.STOPPED);assert.equal(stopped.lastTaskId,undefined);
  await runScheduled();
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,admin,{enrollmentId})).body.enrollment,active);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId})).status,404);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_purpose_contact_effects e ON e.tenant=i.tenant AND e.intent_id=i.id JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE i.tenant=? AND i.cadence_enrollment_id=?","tenant-a",enrollmentId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND cadence_enrollment_id=?","tenant-a",withdrawn.input.enrollmentId),[{n:0}]);
  const history=(await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{enrollmentId,page:{pageSize:1}})).body;
  assert.equal(history.enrollments[0]?.version,1n);assert.ok(history.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listCadenceEnrollments,viewer,{cadenceId,page:{pageSize:10}})).body.enrollments.length,2);
  assert.equal((await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId,receiptIdempotencyKey:granted.input.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,saved.body.receipt?.requestId);
  // A bounded batch uses the same individual owner writes and receipt keys.
  const allowedA=await create("Batch allowed A"),allowedB=await create("Batch allowed B"),revoked=await create("Batch revoked"),outside=await create("Batch outside");
  const segmentId="batch-segment-"+randomUUID();
  await fixtureRpc(dispatch,MarketingSegmentService.method.captureMarketingSegment,admin,{
    segmentId,name:"Batch source",selection:{selection:{case:"staticAccounts",value:{accountIds:[allowedA.input.accountId,allowedB.input.accountId,revoked.input.accountId]}}},precondition:key()
  });
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:revoked.authorizationId,precondition:{...key(),expectedVersion:1n}});
  const batch={enrollments:[allowedA,revoked,allowedB,outside].map(v=>({...v.input,segmentId,segmentVersion:1n}))};
  assert.equal((await fixtureRpcError(dispatch,rpc.applyCadenceBatch,viewer,batch)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyCadenceBatch,admin,{enrollments:[batch.enrollments[0]!,batch.enrollments[0]!]})).status,400);
  const applied=(await fixtureRpc(dispatch,rpc.applyCadenceBatch,admin,batch)).body.items;
  assert.equal(applied.length,4);
  assert.deepEqual(applied.map(v=>[!!v.receipt,v.errorCode,v.unconfirmed]),[[true,"",false],[false,"permission_denied",false],[true,"",false],[false,"permission_denied",false]]);
  assert.ok(applied[0]?.receipt?.originalRequestId);
  assert.ok(applied[2]?.receipt?.originalRequestId);
  const again=(await fixtureRpc(dispatch,rpc.applyCadenceBatch,admin,batch)).body.items;
  assert.equal(again[0]?.receipt?.replayed,true);assert.equal(again[2]?.receipt?.replayed,true);
  assert.equal(again[0]?.receipt?.originalRequestId,applied[0]?.receipt?.originalRequestId);
  const memberA=(await fixtureRpc(dispatch,rpc.getCadenceEnrollment,viewer,{enrollmentId:allowedA.input.enrollmentId,receiptIdempotencyKey:allowedA.input.precondition.idempotencyKey})).body;
  assert.equal(memberA.enrollment?.segmentId,segmentId);assert.equal(memberA.enrollment?.segmentVersion,1n);
  assert.equal(memberA.confirmedMutation?.originalRequestId,applied[0]?.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.getCadenceEnrollment,tenantB,{enrollmentId:allowedA.input.enrollmentId})).status,404);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollments WHERE tenant=? AND segment_id=?","tenant-a",segmentId),[{n:2}]);
  const cancellations=[allowedA,allowedB].map((v,i)=>({enrollmentId:v.input.enrollmentId,command:Command.CANCEL,precondition:{...key(),expectedVersion:i===0?1n:2n}}));
  const cancel=(await fixtureRpc(dispatch,rpc.applyCadenceBatch,admin,{cancellations})).body.items;
  assert.equal(cancel[0]?.receipt?.resourceVersion,2n);assert.equal(cancel[1]?.errorCode,"aborted");
  const cancelReplay=(await fixtureRpc(dispatch,rpc.applyCadenceBatch,admin,{cancellations})).body.items;
  assert.equal(cancelReplay[0]?.receipt?.replayed,true);
  const correction=(await fixtureRpc(dispatch,rpc.applyCadenceBatch,admin,{cancellations:[{...cancellations[1]!,precondition:{...key(),expectedVersion:1n}}]})).body.items;
  assert.equal(correction[0]?.receipt?.resourceVersion,2n);
  await runScheduled();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_sales_cadence_enrollments WHERE tenant=? AND segment_id=? AND status='stopped'","tenant-a",segmentId),[{n:2}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents i JOIN crm_sales_cadence_enrollments e ON e.tenant=i.tenant AND e.id=i.cadence_enrollment_id WHERE e.tenant=? AND e.segment_id=?","tenant-a",segmentId),[{n:0}]);
  console.log(JSON.stringify({event:"crm.native.cadence-batch",result:"PASS",source_sha:sourceSha,segment_version:true,partial_result:true,individual_receipts:true,replay:true,stale_cancel:true,zero_cancelled_effects:true,role_tenant:true}));
  console.log(JSON.stringify({event:"crm.native.cadence-enrollment",result:"PASS",source_sha:sourceSha,immutable_version:true,original_task_receipt:true,revocation_stop:true,role_tenant:true,replay:true}));
}
