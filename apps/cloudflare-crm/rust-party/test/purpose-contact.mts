import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {PurposeContactService,PurposeContactStatus} from "../../../../packages/client/gen/crm/communications/v2/purpose_contact_pb.js";
import {CommunicationPreferencesService,PreferenceChannel,PreferenceMode} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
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
    const grantInput={authorizationId,partyId,contactPointId,purpose,jurisdiction:"eu",precondition:key()};
    const grant=await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,grantInput);
    assert.equal(grant.body.receipt?.resourceVersion,1n);
    assert.ok(grant.body.receipt?.requestId);
    return {partyId,accountId,contactPointId,purpose,authorizationId,grantInput,grantRequestId:grant.body.receipt.requestId};
  };
  const denied=await create("P204 withdrawn"),allowed=await create("P204 independent party");
  const input=(target:typeof denied)=>({intentId:"p204-intent-"+randomUUID(),partyId:target.partyId,accountId:target.accountId,
    contactPointId:target.contactPointId,purpose:target.purpose,subject:"P204 authorized follow-up",assigneeIdentity:"native-a@example.test",
    dueAtUnixNanos:BigInt(Date.now())*1000000n,precondition:key()});
  const first=input(denied),second=input(allowed);
  // A verified email grant cannot authorize a different channel or purpose.
  const scope={partyId:allowed.partyId,contactPointId:allowed.contactPointId,purpose:allowed.purpose};
  const positive=(await fixtureRpc(dispatch,consent.evaluateConsent,viewer,{...scope,channel:1})).body;
  assert.equal(positive.allowed,true);
  for(const channel of [2,3,4,5,6]){
    const rejected=(await fixtureRpc(dispatch,consent.evaluateConsent,viewer,{...scope,channel})).body;
    assert.equal(rejected.allowed,false,"email evidence must not authorize channel "+channel);
  }
  const rejectedPurpose={...input(allowed),purpose:"marketing.ungranted"};
  const rejectedAccount={...input(allowed),accountId:denied.accountId};
  const rejectedContact={...input(allowed),contactPointId:denied.contactPointId};
  for(const rejected of [rejectedPurpose,rejectedAccount,rejectedContact]){
    assert.equal((await fixtureRpcError(dispatch,rpc.queuePurposeContact,admin,rejected)).status,403);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_events WHERE tenant=? AND idem_key=?","tenant-a",rejected.precondition.idempotencyKey),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND id=?","tenant-a",rejected.intentId),[{n:0}]);
  }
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
  const afterWithdrawal=input(denied);
  assert.equal((await fixtureRpcError(dispatch,rpc.queuePurposeContact,admin,afterWithdrawal)).status,403);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_events WHERE tenant=? AND idem_key=?","tenant-a",afterWithdrawal.precondition.idempotencyKey),[{n:0}]);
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
  // P204: also revoke after the scheduler has claimed but before any Task
  // has committed. The fixture injects a failed original INSERT, not an effect.
  const late=await create("P204 withdrawn after claim");
  const lateInput=input(late);
  const lateQueued=(await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,lateInput)).body.receipt;
  assert.ok(lateQueued?.requestId);
  const [reserved]=await sql("SELECT task_id FROM crm_purpose_contact_intents WHERE tenant=? AND id=?","tenant-a",lateInput.intentId);
  assert.ok(reserved&&typeof reserved.task_id==="string");
  const reservedTask=reserved.task_id;
  const noEffects=async()=>{
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND intent_id=?","tenant-a",lateInput.intentId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",reservedTask),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",reservedTask),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",reservedTask),[{n:0}]);
  };
  await sql("CREATE TRIGGER fixture_p204_late BEFORE INSERT ON crm_activity_task_records WHEN NEW.id='"+reservedTask+"' BEGIN SELECT RAISE(ABORT,'FIXTURE_P204_LATE'); END");
  const lateWithdrawal={authorizationId:late.authorizationId,precondition:{...key(),expectedVersion:1n}};
  let withdrawalRequestId="";
  try{
    await runScheduled();
    const claimed=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:lateInput.intentId})).body.intent;
    assert.equal(claimed?.status,PurposeContactStatus.CLAIMED);
    await noEffects();
    const revoked=(await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,lateWithdrawal)).body.receipt;
    assert.equal(revoked?.resourceVersion,2n);
    assert.ok(revoked?.requestId);
    withdrawalRequestId=revoked.requestId;
    const replay=(await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,lateWithdrawal)).body.receipt;
    assert.equal(replay?.replayed,true);
    assert.equal(replay?.originalRequestId,withdrawalRequestId);
  }finally{await sql("DROP TRIGGER fixture_p204_late");}
  await runScheduled();await runScheduled();
  const lateRead=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:lateInput.intentId,receiptIdempotencyKey:lateInput.precondition.idempotencyKey})).body;
  assert.equal(lateRead.intent?.status,PurposeContactStatus.DENIED);
  assert.equal(lateRead.intent?.outcomeCode,"CONSENT_DENIED");
  assert.equal(lateRead.confirmedMutation?.originalRequestId,lateQueued.requestId);
  for(const [receiptKey,version,requestId] of [[late.grantInput.precondition.idempotencyKey,1n,late.grantRequestId],[lateWithdrawal.precondition.idempotencyKey,2n,withdrawalRequestId]] as const){
    const original=(await fixtureRpc(dispatch,consent.getConsentAuthorization,viewer,{authorizationId:late.authorizationId,receiptIdempotencyKey:receiptKey})).body;
    assert.equal(original.confirmedMutation?.resourceVersion,version);
    assert.equal(original.confirmedMutation?.originalRequestId,requestId);
  }
  await noEffects();
  assert.deepEqual(await sql("SELECT state FROM crm_purpose_contact_events WHERE tenant=? AND intent_id=? ORDER BY version","tenant-a",lateInput.intentId),[{state:"queued"},{state:"claimed"},{state:"denied"}]);
  assert.equal((await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,lateInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.queuePurposeContact,admin,input(late))).status,403);
  await runScheduled();
  await noEffects();
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:lateInput.intentId})).body.intent,lateRead.intent);
  // A real, independently saved preference is applied at execution, even
  // if it was added after the intent was queued. Use a wide local window
  // around actual wall time so the native SQL clock remains inside it.
  const preferences=CommunicationPreferencesService.method;
  const quiet=await create("Purpose quiet hours"),limited=await create("Purpose daily limit"),independent=await create("Purpose preference independent");
  const quietIntent=input(quiet),initialLimited=input(limited),independentIntent=input(independent);
  await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,quietIntent);
  const local=new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Warsaw",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date());
  const minute=Number(local.find(v=>v.type==="hour")?.value)*60+Number(local.find(v=>v.type==="minute")?.value);
  assert.ok(Number.isInteger(minute)&&minute>=0&&minute<1440);
  const quietSettings={partyId:quiet.partyId,channel:PreferenceChannel.EMAIL,mode:PreferenceMode.NO_PREFERENCE,includeSupportReplies:false,quietHours:{timezone:"Europe/Warsaw",startMinute:(minute+1380)%1440,endMinute:(minute+60)%1440},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,preferences.saveContactPreferences,viewer,quietSettings)).status,403);
  await fixtureRpc(dispatch,preferences.saveContactPreferences,admin,quietSettings);
  await fixtureRpc(dispatch,preferences.saveContactPreferences,admin,{partyId:limited.partyId,channel:PreferenceChannel.EMAIL,mode:PreferenceMode.NO_PREFERENCE,includeSupportReplies:false,dailyLimit:1,precondition:key()});
  await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,initialLimited);
  await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,independentIntent);
  for(let i=0;i<3;i++)await runScheduled();
  const quietRead=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:quietIntent.intentId})).body.intent;
  assert.equal(quietRead?.status,PurposeContactStatus.QUEUED);
  assert.equal(quietRead.outcomeCode,"COMMUNICATIONS_PREFERENCE_QUIET_HOURS");
  assert.equal(quietRead.taskId,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:initialLimited.intentId})).body.intent?.status,PurposeContactStatus.COMPLETED);
  assert.equal((await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:independentIntent.intentId})).body.intent?.status,PurposeContactStatus.COMPLETED);
  const excess=input(limited);
  await fixtureRpc(dispatch,rpc.queuePurposeContact,admin,excess);
  for(let i=0;i<3;i++)await runScheduled();
  const excessRead=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:excess.intentId})).body.intent;
  assert.equal(excessRead?.status,PurposeContactStatus.QUEUED);
  assert.equal(excessRead.outcomeCode,"COMMUNICATIONS_PREFERENCE_FREQUENCY_LIMIT");
  assert.equal(excessRead.taskId,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND party_id=?","tenant-a",quiet.partyId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND party_id=?","tenant-a",limited.partyId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND party_id=?","tenant-a",independent.partyId),[{n:1}]);
  // Cleanly cancel the deferred fixture intents so they do not influence
  // other tests. No writes to their original immutable effect evidence.
  for(const record of [quietRead,excessRead])await fixtureRpc(dispatch,rpc.cancelPurposeContact,admin,{intentId:record.intentId,precondition:{...key(),expectedVersion:record.version}});
  console.log(JSON.stringify({event:"crm.native.purpose-contact-preferences",result:"PASS",source_sha:sourceSha,late_preference:true,iana_timezone:true,quiet_zero_effects:true,rolling_daily_cap:true,independent_party:true,viewer_denial:true}));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native.p204-purpose-contact",result:"PASS",source_sha:sourceSha,grant_queue_withdraw:true,scheduled:true,zero_prohibited_tasks:true,late_claim_withdrawal:true,zero_task_receipts:true,original_grant_withdrawal_receipts:true,independent_party:true,replay:true,original_task_receipt:true,role_tenant:true}));
}
