import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import {fromBinary} from "@bufbuild/protobuf";
import {AutomationActionKind,AutomationRunStatus,AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import type {AutomationRun} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {TaskService,TaskStatus} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {PurposeContactService,PurposeContactStatus} from "../../../../packages/client/gen/crm/communications/v2/purpose_contact_pb.js";
import {CommunicationPreferencesService,PreferenceChannel,PreferenceMode} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;runScheduled:(offsetMs?:number)=>Promise<unknown>;sourceSha:string;base:string;
};

export async function verifyPurposeContact({dispatch,sql,admin,viewer,tenantB,runScheduled,sourceSha,base}:Fixture){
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
  // Evaluate the actual migrated SQL definition at controlled clock seconds.
  // This read-only probe fails on the previous raw-second revision even
  // when the scheduler fixture happens to execute within a single second.
  const schema=await sql("SELECT sql FROM sqlite_schema WHERE type='view' AND name='crm_purpose_contact_policy'");
  assert.equal(schema.length,1);
  const definition=String(schema[0]?.sql);
  assert.match(definition,/^CREATE VIEW crm_purpose_contact_policy AS\s/);
  const select=definition.replace(/^CREATE VIEW crm_purpose_contact_policy AS\s+/,"").replace(/;\s*$/,"");
  const fenceMinute=Math.floor(Date.now()/60000)*60;
  const revisionAt=async(seconds:number)=>{
    const rows=await sql("SELECT revision,authority,campaign_gate FROM ("+select.replaceAll("unixepoch('now')",String(seconds))+") WHERE tenant=? AND id=?","tenant-a",first.intentId);
    assert.equal(rows.length,1);
    return rows[0];
  };
  assert.deepEqual(await revisionAt(fenceMinute+1),await revisionAt(fenceMinute+59),"unchanged policy must survive second crossings within one UTC minute");
  assert.notDeepEqual(await revisionAt(fenceMinute+59),await revisionAt(fenceMinute+60),"quiet-hours minute fence must remain live");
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
  // Workflow uses the original Communications intent, not an external
  // message receipt or a direct Task write. Revoke one exact grant after
  // publication and before the original scheduler admits the action.
  const automation=AutomationService.method;
  const workflowAllowed=await create("Workflow contact allowed"),workflowDenied=await create("Workflow contact revoked");
  const lateRevoked=await create("Workflow contact revoked after queue"),disabled=await create("Workflow contact disabled after queue");
  const member=(await sql("SELECT CAST(version AS TEXT) version FROM crm_users WHERE tenant_id=? AND email=?","tenant-a","native-a@example.test"))[0];
  assert.ok(member?.version);
  const target=(customer:typeof workflowAllowed)=>({accountId:customer.accountId,partyId:customer.partyId,
    contactPointId:customer.contactPointId,purpose:customer.purpose,subject:"Authorized Workflow follow-up",
    assigneeIdentity:"native-a@example.test",assigneeVersion:BigInt(String(member.version))});
  const scheduledAt=BigInt(Date.now()+120000);
  const rule=(customer:typeof workflowAllowed)=>({ruleId:"workflow-contact-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,
    enabled:true,omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
    scheduleAccountId:customer.accountId,scheduleStartMillis:scheduledAt,scheduleIntervalSeconds:0n,
    draftActions:[{kind:AutomationActionKind.QUEUE_PURPOSE_CONTACT,key:"contact",subject:"",dependsOn:[],queuePurposeContact:target(customer)}]});
  const permittedBase=rule(workflowAllowed),revokedRule=rule(workflowDenied);
  const permittedRule={...permittedBase,dueAfterSeconds:3600n,draftActions:[
    {...permittedBase.draftActions[0]!,dependsOn:["prepare-contact"]},
    {kind:AutomationActionKind.CREATE_TASK,key:"prepare-contact",subject:"Review customer context",dependsOn:[],dueAfterSeconds:3600n},
  ]};
  const premature={...permittedRule,draftActions:[
    {...permittedBase.draftActions[0]!,dependsOn:[]},
    {...permittedRule.draftActions[1]!,dependsOn:["contact"]},
  ]};
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...premature,precondition:key()})).status>=400);
  const lateRule=rule(lateRevoked),disabledRule=rule(disabled);
  for(const reserved of [
    {...input(workflowAllowed),intentId:"automation-"+randomUUID()},
    {...input(workflowAllowed),precondition:{idempotencyKey:"automation-"+randomUUID()}},
  ]){
    assert.equal((await fixtureRpcError(dispatch,rpc.queuePurposeContact,admin,reserved)).status,400);
  }
  const intentCount=(partyId:string)=>sql("SELECT COUNT(*) n FROM crm_purpose_contact_intents WHERE tenant=? AND party_id=?","tenant-a",partyId);
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...permittedRule,precondition:key()})).status,403);
  const invalidTarget={...permittedBase,draftActions:[{...permittedBase.draftActions[0]!,queuePurposeContact:{...target(workflowAllowed),contactPointId:workflowDenied.contactPointId}}]};
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...invalidTarget,precondition:key()})).status>=400);
  const staleAssignee={...permittedBase,draftActions:[{...permittedBase.draftActions[0]!,queuePurposeContact:{...target(workflowAllowed),assigneeVersion:target(workflowAllowed).assigneeVersion+1n}}]};
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...staleAssignee,precondition:key()})).status>=400);
  for(const definition of [permittedRule,revokedRule,lateRule,disabledRule]){
    const published=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...definition,precondition:key()})).body.rule;
    const pinned=published?.draftActions.find(node=>node.kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT)?.queuePurposeContact;
    const expected=definition.draftActions.find(node=>"queuePurposeContact" in node)?.queuePurposeContact;
    assert.ok(pinned&&expected);
    for(const field of ["accountId","partyId","contactPointId","purpose","subject","assigneeIdentity","assigneeVersion"] as const)assert.equal(pinned[field],expected[field]);
    const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:definition.ruleId,version:1n,scheduleOccurrenceMillis:scheduledAt})).body;
    assert.equal(preview.hypotheticalEffects.length,definition.ruleId===permittedRule.ruleId?2:1);
    const contact=preview.hypotheticalEffects.at(-1);
    assert.equal(contact?.capabilityMethod,"crm.communications.v2.PurposeContactService/QueuePurposeContact");
    if(definition.ruleId===permittedRule.ruleId){
      assert.deepEqual(contact?.dependsOnTaskIds,[preview.hypotheticalEffects[0]!.taskId]);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",preview.hypotheticalEffects[0]!.taskId),[{n:0}]);
    }
    assert.deepEqual(await intentCount(expected.partyId),[{n:0}]);
  }
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:workflowDenied.authorizationId,precondition:{...key(),expectedVersion:1n}});
  // The existing Cron dispatches PurposeContact before Workflow. The first
  // occurrence therefore queues the original intent but cannot prepare it
  // until a subsequent tick. Revoke consent / disable the rule at that seam.
  // Fault only the permitted Workflow's final confirmation, after the
  // original Communications owner has committed its queue receipt.
  const pendingContact=()=>sql("SELECT i.id,i.task_id,i.state,r.status run_status,i.request_id FROM crm_purpose_contact_intents i JOIN crm_activity_automation_action_intents a ON a.tenant=i.tenant AND a.effect_key=i.id JOIN crm_activity_automation_runs r ON r.tenant=a.tenant AND r.seq=a.run_seq WHERE i.tenant=? AND i.party_id=? AND r.rule_id=?","tenant-a",workflowAllowed.partyId,permittedRule.ruleId);
  const noPreparedTask=async(partyId:string)=>{
    const rows=await sql("SELECT id,task_id,state FROM crm_purpose_contact_intents WHERE tenant=? AND party_id=?","tenant-a",partyId);
    assert.equal(rows.length,1);
    const row=rows[0]!;
    assert.equal(row.state,"queued");
    assert.equal(typeof row.task_id,"string");
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND intent_id=?","tenant-a",String(row.id)),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",String(row.task_id)),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(row.task_id)),[{n:0}]);
  };
  await sql("CREATE TRIGGER fixture_fail_contact_workflow_confirmation BEFORE UPDATE ON crm_activity_automation_runs WHEN NEW.tenant='tenant-a' AND NEW.rule_id='"+permittedRule.ruleId+"' AND NEW.status='committed' BEGIN SELECT RAISE(ABORT,'fixture contact Workflow confirmation unavailable'); END");
  let queuedIntentId="",queuedTaskId="",queuedRequestId="";
  try{
    await runScheduled(180001);
    for(const customer of [workflowAllowed,lateRevoked,disabled])await noPreparedTask(customer.partyId);
    const pendingRun=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:permittedRule.ruleId,page:{pageSize:10}})).body.runs[0];
    assert.equal(pendingRun?.status,AutomationRunStatus.PENDING);
    const prerequisite=pendingRun?.actionEvidence[0];
    assert.ok(prerequisite?.confirmedRequestId);
    assert.equal(prerequisite.kind,AutomationActionKind.CREATE_TASK);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=? AND original_request_id=?","tenant-a",prerequisite.taskId,prerequisite.confirmedRequestId),[{n:1}]);
    const pending=await pendingContact();
    assert.equal(pending.length,1);
    assert.equal(pending[0]?.run_status,"pending");
    assert.equal(pending[0]?.state,"queued");
    queuedIntentId=String(pending[0]!.id);
    queuedTaskId=String(pending[0]!.task_id);
    queuedRequestId=String(pending[0]!.request_id);
    assert.notEqual(queuedTaskId,queuedIntentId);
    const originalReceipt=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:queuedIntentId,receiptIdempotencyKey:queuedIntentId})).body.confirmedMutation;
    assert.equal(originalReceipt?.originalRequestId,queuedRequestId);
    assert.equal(originalReceipt?.resourceVersion,1n);
    await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:lateRevoked.authorizationId,precondition:{...key(),expectedVersion:1n}});
    await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...disabledRule,enabled:false,precondition:{...key(),expectedVersion:1n}});
    // Another real Cron must not consume the still-pending intent even
    // though its original queue receipt is already durable.
    await runScheduled(180001);
    await noPreparedTask(workflowAllowed.partyId);
    assert.deepEqual(await pendingContact(),pending);
  }finally{await sql("DROP TRIGGER fixture_fail_contact_workflow_confirmation");}
  await runScheduled(180001);
  const confirmedRun:AutomationRun|undefined=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:permittedRule.ruleId,page:{pageSize:10}})).body.runs[0];
  assert.equal(confirmedRun?.status,AutomationRunStatus.COMMITTED);
  const action=confirmedRun?.actionEvidence.find(node=>node.kind===AutomationActionKind.QUEUE_PURPOSE_CONTACT);
  assert.ok(action?.confirmedRequestId);
  assert.equal(action.kind,AutomationActionKind.QUEUE_PURPOSE_CONTACT);
  assert.equal(action.resourceId,action.taskId);
  assert.equal(action.resourceId,queuedIntentId);
  assert.equal(action.confirmedRequestId,queuedRequestId);
  const original=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:action.resourceId,receiptIdempotencyKey:action.taskId})).body;
  assert.equal(original.confirmedMutation?.originalRequestId,action.confirmedRequestId);
  assert.equal(original.confirmedMutation?.resourceVersion,1n);
  assert.equal(original.intent?.partyId,workflowAllowed.partyId);
  assert.equal(original.intent?.contactPointId,workflowAllowed.contactPointId);
  assert.equal(original.intent?.dueAtUnixNanos,scheduledAt*1000000n);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPurposeContact,tenantB,{intentId:action.resourceId})).status,404);
  assert.deepEqual(await intentCount(workflowAllowed.partyId),[{n:1}]);
  assert.deepEqual(await intentCount(workflowDenied.partyId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_events WHERE tenant=? AND intent_id=? AND version=1 AND request_id=? AND actor_identity='service:crm-automation'","tenant-a",action.resourceId,action.confirmedRequestId),[{n:1}]);
  await noPreparedTask(workflowAllowed.partyId);
  const notPrepared=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{taskId:queuedTaskId})).body;
  assert.equal(notPrepared.intent,undefined);
  assert.equal(notPrepared.currentContactGranted,undefined);
  await runScheduled(180001);
  const prepared=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{intentId:action.resourceId})).body.intent;
  assert.equal(prepared?.status,PurposeContactStatus.COMPLETED);
  assert.ok(prepared.taskId&&prepared.taskRequestId);
  assert.equal(prepared.taskId,queuedTaskId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",queuedTaskId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects e JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE e.tenant=? AND e.intent_id=?","tenant-a",action.resourceId),[{n:1}]);
  await runScheduled(180001);
  assert.deepEqual(await intentCount(workflowAllowed.partyId),[{n:1}]);
  assert.deepEqual(await intentCount(workflowDenied.partyId),[{n:0}]);
  for(const [customer,code] of [[lateRevoked,"CONSENT_DENIED"],[disabled,"AUTHORITY_REVOKED"]] as const){
    const deniedRows=await sql("SELECT id,state,outcome_code,task_id FROM crm_purpose_contact_intents WHERE tenant=? AND party_id=?","tenant-a",customer.partyId);
    assert.equal(deniedRows.length,1);
    const deniedRow=deniedRows[0]!;
    assert.equal(deniedRow.state,"denied");
    assert.equal(deniedRow.outcome_code,code);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects WHERE tenant=? AND intent_id=?","tenant-a",String(deniedRow.id)),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",String(deniedRow.task_id)),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",String(deniedRow.task_id)),[{n:0}]);
  }
  for(const definition of [permittedRule,revokedRule,lateRule])await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...definition,enabled:false,precondition:{...key(),expectedVersion:1n}});
  const byTask={taskId:queuedTaskId};
  const readAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const taskContext=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,byTask)).body;
  assert.deepEqual(taskContext.intent,prepared);
  assert.equal(taskContext.currentContactGranted,true);
  assert.equal(taskContext.confirmedMutation,undefined);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getPurposeContact,admin,byTask)).body,taskContext);
  for(const response of [
    (await fixtureRpc(dispatch,rpc.getPurposeContact,tenantB,byTask)).body,
    (await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,{taskId:"unrelated-task"})).body
  ]){
    assert.equal(response.intent,undefined);
    assert.equal(response.currentContactGranted,undefined);
  }
  for(const invalid of [{...byTask,intentId:action.resourceId},{...byTask,receiptIdempotencyKey:queuedIntentId},{taskId:""}]){
    assert.equal((await fixtureRpcError(dispatch,rpc.getPurposeContact,viewer,invalid)).status,400);
  }
  const personal={personalPreparedOnly:true,page:{pageSize:1}};
  const personalIds=async(token:string)=>{
    const ids:string[]=[];const seen=new Set<string>();let cursor="";
    do{
      const response=(await fixtureRpc(dispatch,rpc.listPurposeContacts,token,{
        ...personal,page:{pageSize:1,pageToken:cursor},
      })).body;
      assert.ok(response.intents.length<=1);
      ids.push(...response.intents.map(intent=>intent.intentId));
      cursor=response.pageInfo?.nextPageToken??"";
      if(cursor){assert.ok(!seen.has(cursor));seen.add(cursor);}
    }while(cursor);
    assert.equal(new Set(ids).size,ids.length);
    return ids;
  };
  assert.ok((await personalIds(admin)).includes(queuedIntentId));
  assert.ok(!(await personalIds(viewer)).includes(queuedIntentId));
  assert.ok(!(await personalIds(tenantB)).includes(queuedIntentId));
  assert.equal((await fixtureRpcError(dispatch,rpc.listPurposeContacts,admin,{...personal,partyId:workflowAllowed.partyId})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listPurposeContacts,admin,{...personal,page:{pageSize:26}})).status,400);
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},timezoneId:"UTC"});
    try{
      const page=await context.newPage();
      await page.goto(base+"/#workday");
      const notifications=page.getByRole("region",{name:"Личные уведомления",exact:true});
      const pending=page.waitForResponse(response=>{
        if(!response.url().endsWith(fixtureRpcPath(rpc.listPurposeContacts))||response.request().method()!=="POST")return false;
        const bytes=response.request().postDataBuffer();
        return bytes!==null&&fromBinary(rpc.listPurposeContacts.input,bytes).personalPreparedOnly;
      });
      await notifications.getByRole("button",{name:"Открыть уведомления",exact:true}).click();
      const response=await pending;
      assert.equal(response.status(),200);
      assert.equal(response.headers()["x-crm-source-sha"],sourceSha);
      const region=notifications.getByRole("region",{name:"Подготовленные контакты",exact:true});
      const taskLink=region.locator('a[href="#tasks?'+new URLSearchParams({accountId:workflowAllowed.accountId,taskId:queuedTaskId}).toString()+'"]');
      // Bounded server pages may contain a filtered-out item. Follow the
      // actual cursor rather than relying on a fixture's random ID order.
      for(let pageNumber=0;pageNumber<100;pageNumber++){
        await expect(region.getByRole("button",{name:"Обновить подготовленные контакты",exact:true})).toBeEnabled();
        if(await taskLink.count())break;
        const next=region.getByRole("button",{name:"Следующие подготовленные контакты",exact:true});
        assert.equal(await next.count(),1,"Missing intended notification in all server pages");
        await next.click();
      }
      await expect(taskLink).toBeVisible();
      await expect(taskLink).toHaveText(prepared.subject);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),readAudit);
      const ackInput={intentId:queuedIntentId,precondition:{...key(),expectedVersion:prepared.version}};
      assert.equal((await fixtureRpcError(dispatch,rpc.acknowledgePurposeContactNotification,viewer,ackInput)).status,403);
      assert.equal((await fixtureRpcError(dispatch,rpc.acknowledgePurposeContactNotification,tenantB,ackInput)).status,404);
      const ackResponse=page.waitForResponse(response=>response.url().endsWith(fixtureRpcPath(rpc.acknowledgePurposeContactNotification))&&response.request().method()==="POST");
      const notice=taskLink.locator("..");
      await notice.getByRole("button",{name:"Подтвердить получение",exact:true}).click();
      const ackHttp=await ackResponse;
      assert.equal(ackHttp.status(),200);
      const ackBytes=ackHttp.request().postDataBuffer();
      assert.ok(ackBytes);
      const originalAck=fromBinary(rpc.acknowledgePurposeContactNotification.input,ackBytes);
      await expect(notice.getByText("Получение подтверждено",{exact:true})).toBeVisible();
      const ackReplay=(await fixtureRpc(dispatch,rpc.acknowledgePurposeContactNotification,admin,originalAck)).body.receipt;
      assert.ok(ackReplay?.replayed&&ackReplay.originalRequestId);
      assert.equal(ackReplay.resourceVersion,prepared.version+1n);
      assert.equal((await fixtureRpcError(dispatch,rpc.acknowledgePurposeContactNotification,admin,{...ackInput,precondition:{...key(),expectedVersion:ackReplay.resourceVersion}})).status,409);
      const evidence=await sql("SELECT actor_identity,request_id,outcome_code FROM crm_purpose_contact_events WHERE tenant=? AND intent_id=? AND outcome_code='NOTIFICATION_ACKNOWLEDGED'","tenant-a",queuedIntentId);
      assert.deepEqual(evidence,[{actor_identity:prepared.assigneeIdentity,request_id:ackReplay.originalRequestId,outcome_code:"NOTIFICATION_ACKNOWLEDGED"}]);
      const ackAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='communications.purpose_contact.notification_acknowledged'","tenant-a",queuedIntentId);
      assert.deepEqual(ackAudit,[{n:1}]);
      await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{
        authorizationId:workflowAllowed.authorizationId,precondition:{...key(),expectedVersion:1n}
      });
      const revokedAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
      await notifications.getByRole("button",{name:"Обновить все уведомления",exact:true}).click();
      await expect(region.getByRole("button",{name:"Обновить подготовленные контакты",exact:true})).toBeEnabled();
      await expect(taskLink).toHaveCount(0);
      assert.ok(!(await personalIds(admin)).includes(queuedIntentId));
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),revokedAudit);
    }finally{await context.close();}
  }finally{await browser.close();}
  const revokedContext=(await fixtureRpc(dispatch,rpc.getPurposeContact,viewer,byTask)).body;
  assert.deepEqual(revokedContext.intent,{...prepared,version:prepared.version+1n,notificationAcknowledged:true});
  assert.equal(revokedContext.currentContactGranted,false);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",queuedTaskId),[{n:1}]);
  // A different, still-authorized preparation isolates the Task lifecycle
  // from the consent-withdrawal case above. Use the real signed Task owner,
  // not SQL fixture mutations or another scheduler invocation.
  const tasks=TaskService.method;
  const recipient=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,viewer,{})).body.member;
  assert.ok(recipient?.active&&recipient.email&&recipient.email!==second.assigneeIdentity);
  const lifecycleTask=(await fixtureRpc(dispatch,tasks.getTask,admin,{taskId:secondRead.taskId})).body.task;
  assert.ok(lifecycleTask);
  assert.equal(lifecycleTask.status,TaskStatus.OPEN);
  assert.equal(lifecycleTask.assigneeIdentity,second.assigneeIdentity);
  assert.equal((await fixtureRpc(dispatch,rpc.getPurposeContact,admin,{taskId:secondRead.taskId})).body.currentContactGranted,true);
  assert.ok((await personalIds(admin)).includes(second.intentId));
  const reassigned=(await fixtureRpc(dispatch,tasks.updateTask,admin,{
    taskId:secondRead.taskId,assigneeEmail:recipient.email,
    precondition:{...key(),expectedVersion:lifecycleTask.version},
  })).body;
  assert.ok(reassigned.task&&reassigned.receipt);
  assert.equal(reassigned.task.assigneeIdentity,recipient.email);
  const reassignedAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  assert.ok(!(await personalIds(admin)).includes(second.intentId));
  const reassignedAck={intentId:second.intentId,precondition:{...key(),expectedVersion:secondRead.version}};
  assert.equal((await fixtureRpcError(dispatch,rpc.acknowledgePurposeContactNotification,admin,reassignedAck)).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.acknowledgePurposeContactNotification,viewer,reassignedAck)).status,403);
  // The original purpose-contact recipient is immutable; reassignment
  // cannot silently deliver that original notification to another member.
  assert.ok(!(await personalIds(viewer)).includes(second.intentId));
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),reassignedAudit);
  const restored=(await fixtureRpc(dispatch,tasks.updateTask,admin,{
    taskId:secondRead.taskId,assigneeEmail:second.assigneeIdentity,
    precondition:{...key(),expectedVersion:reassigned.task.version},
  })).body;
  assert.ok(restored.task&&restored.receipt);
  assert.equal(restored.task.assigneeIdentity,second.assigneeIdentity);
  assert.ok((await personalIds(admin)).includes(second.intentId));
  const completed=(await fixtureRpc(dispatch,tasks.completeTask,admin,{
    taskId:secondRead.taskId,precondition:{...key(),expectedVersion:restored.task.version},
  })).body;
  assert.ok(completed.task&&completed.receipt&&completed.changed);
  assert.equal(completed.task.status,TaskStatus.COMPLETED);
  const completedAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  assert.ok(!(await personalIds(admin)).includes(second.intentId));
  assert.ok(!(await personalIds(viewer)).includes(second.intentId));
  const retained=(await fixtureRpc(dispatch,rpc.getPurposeContact,admin,{taskId:secondRead.taskId})).body;
  assert.equal(retained.currentContactGranted,true);
  assert.deepEqual(retained.intent,secondRead);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_purpose_contact_effects e JOIN crm_activity_task_receipts r ON r.tenant=e.tenant AND r.key=e.task_id AND r.original_request_id=e.task_request_id WHERE e.tenant=? AND e.intent_id=?","tenant-a",second.intentId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),completedAudit);
  console.log(JSON.stringify({event:"crm.wave10.p219-native-in-app-notification",result:"PASS",source_sha:sourceSha,actual_signed_recipient:true,browser_rendered:true,original_task_receipt:true,explicit_signed_channel_ack:true,one_ack_event:true,other_recipient_excluded:true,withdrawal_removes_notification:true,reassignment_excludes_original_and_new_recipient:true,completion_removes_notification_with_live_consent:true,original_effect_retained:true,no_read_write:true,external_delivery:false}));
  console.log(JSON.stringify({event:"crm.wave10.prepared-contact-task-context",result:"PASS",original_task_receipt:true,current_consent:true,withdrawal_visible:true,tenant_isolation:true,read_only:true,external_delivery:false}));
  console.log(JSON.stringify({event:"crm.wave10.workflow-purpose-contact",result:"PASS",source_sha:sourceSha,original_communications_receipt:true,exact_recipient:true,revoked_zero_intents:true,simulation_no_write:true,prepared_original_task:true,post_queue_revocation_zero_effects:true,disabled_workflow_zero_effects:true,reserved_keys_denied:true,pending_confirmation_zero_effects:true,exact_deferred_task_id:true,external_delivery:false}));
  console.log(JSON.stringify({event:"crm.native.p204-purpose-contact",result:"PASS",source_sha:sourceSha,grant_queue_withdraw:true,scheduled:true,zero_prohibited_tasks:true,late_claim_withdrawal:true,zero_task_receipts:true,original_grant_withdrawal_receipts:true,independent_party:true,replay:true,original_task_receipt:true,role_tenant:true}));
}
