import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {PurposeContactService,PurposeContactStatus} from "../../../../packages/client/gen/crm/communications/v2/purpose_contact_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;runScheduled:()=>Promise<unknown>;sourceSha:string;
};

export async function verifyPurposeContact({dispatch,sql,admin,viewer,tenantB,runScheduled,sourceSha}:Fixture){
  const rpc=PurposeContactService.method;
  const consent=ConsentAuthorizationService.method;
  const key=()=>({idempotencyKey:randomUUID()});
  const create=async(label:string)=>{
    const partyId="p204-party-"+randomUUID(),accountId="p204-account-"+randomUUID();
    const contactPointId="p204-contact-"+randomUUID(),authorizationId="p204-consent-"+randomUUID();
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:2,displayName:label,precondition:key()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:label,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId,contactPointId,kind:1,value:"native-a@example.test",preferred:false,precondition:key()});
    await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId,precondition:{...key(),expectedVersion:1n}});
    const purpose="marketing.p204";
    const grant=await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,{authorizationId,partyId,contactPointId,purpose,jurisdiction:"eu",precondition:key()});
    assert.equal(grant.body.receipt?.resourceVersion,1n);
    return {partyId,accountId,contactPointId,purpose,authorizationId};
  };
  const denied=await create("P204 withdrawn"),allowed=await create("P204 independent party");
  const input=(target:typeof denied)=>({intentId:"p204-intent-"+randomUUID(),partyId:target.partyId,accountId:target.accountId,
    contactPointId:target.contactPointId,purpose:target.purpose,subject:"P204 authorized follow-up",assigneeIdentity:"native-a@example.test",
    dueAtUnixNanos:BigInt(Date.now())*1000000n,precondition:key()});
  const first=input(denied),second=input(allowed);
  assert.equal((await fixtureRpcError(dispatch,rpc.queuePurposeContact,viewer,first)).status,403);
  const queued=await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,first);
  assert.equal(queued.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,first)).body.receipt?.replayed,true);
  await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,second);
  const cancelled=input(allowed);
  await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,cancelled);
  const cancelInput={intentId:cancelled.intentId,precondition:{...key(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,rpc.cancelPurposeContact,admin,cancelInput)).body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.cancelPurposeContact,admin,cancelInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:cancelled.intentId})).body.intent?.status,PurposeContactStatus.CANCELLED);
  const withdrawal={authorizationId:denied.authorizationId,precondition:{...key(),expectedVersion:1n}};
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,withdrawal);
  assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,viewer,{partyId:denied.partyId,contactPointId:denied.contactPointId,purpose:denied.purpose,channel:1})).body.allowed,false);
  await runScheduled();await runScheduled();
  const firstRead=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:first.intentId,receiptIdempotencyKey:first.precondition.idempotencyKey})).body;
  assert.equal(firstRead.intent?.status,PurposeContactStatus.DENIED);
  assert.equal(firstRead.intent?.outcomeCode,"CONSENT_DENIED");
  assert.equal(firstRead.intent?.taskId,undefined);
  assert.equal(firstRead.confirmedMutation?.originalRequestId,queued.body.receipt?.requestId);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getPurposeContact,admin,{intentId:first.intentId})).body.intent,firstRead.intent);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPurposeContact,tenantB,{intentId:first.intentId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelPurposeContact,viewer,{intentId:first.intentId,precondition:{...key(),expectedVersion:2n}})).status,403);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND intent_id=?","tenant-a",cancelled.intentId),[{n:0}]);
  const secondRead=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:second.intentId})).body.intent;
  assert.equal(secondRead?.status,PurposeContactStatus.COMPLETED);
  assert.ok(secondRead.taskId&&secondRead.taskRequestId);
  assert.deepEqual(await sql("SELECT CAST(json_extract(state,'$.due_at_unix_nanos') AS TEXT) task_due FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",secondRead.taskId),[{task_due:String(second.dueAtUnixNanos)}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND intent_id=?","tenant-a",first.intentId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects e JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE e.tenant=? AND e.intent_id=?","tenant-a",second.intentId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records t JOIN crm_purpose_contact_intents i ON i.tenant=t.tenant AND i.task_id=t.id WHERE i.tenant=? AND i.id=?","tenant-a",first.intentId),[{n:0}]);
  assert.deepEqual(await sql("SELECT state FROM crm_purpose_contact_events WHERE tenant=? AND intent_id=? ORDER BY version","tenant-a",first.intentId),[{state:"queued"},{state:"denied"}]);
  const list=(await fixtureRpc(dispatch,rpc.listPurposeContacts,viewer,{partyId:denied.partyId,page:{pageSize:1}})).body;
  assert.deepEqual(list.intents.map(i=>i.intentId),[first.intentId]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='communications.purpose_contact.denied'","tenant-a",first.intentId),[{n:1}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native.p204-purpose-contact",result:"PASS",source_sha:sourceSha,grant_queue_withdraw:true,scheduled:true,zero_prohibited_tasks:true,independent_party:true,replay:true,original_task_receipt:true,role_tenant:true}));
}
