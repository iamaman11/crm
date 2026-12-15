import {CommunicationPreferencesService,PreferenceChannel as PC,PreferenceMode as PM} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {PhoneChannelsService,PhoneChannel as C,PhoneDirection as D,SmsProviderStatus as S,CallProviderStatus as K,PhoneObservationDisposition as O,SmsReplyState as R,CallMediaKind as MK,CallMediaState as MS,type PhoneTimelineEntry} from "../../../../packages/client/gen/crm/communications/v2/phone_channels_pb.js";
import {ContactPointService,ContactPointKind} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService,CommunicationChannel,EvaluationReason} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {TelegramInboxService} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export const phoneSmsSource="w9-sms-fixture";
export const phoneCallSource="w9-call-fixture";
export const phoneSmsLabel="W9D SMS fixture";
export const phoneCallLabel="W9D call fixture";
export const phoneBody="W9D isolated SMS searchable phrase";
export const phoneReplySource="w9-sms-reply-fixture";
export const phoneReplyBrowserThread="browser-reply-thread";

type Fixture={
  dispatch:RpcDispatch;sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  runScheduled:()=>Promise<void>;
  admin:string;viewer:string;tenantB:string;knownService:string;unknownService:string;partyId:string;caseId:string;accountCaseId:string;
};
const pre=(expectedVersion?:bigint)=>expectedVersion===undefined?{idempotencyKey:randomUUID()}:{idempotencyKey:randomUUID(),expectedVersion};

export async function verifyPhoneChannels({dispatch,sql,runScheduled,admin,viewer,tenantB,knownService,unknownService,partyId,caseId,accountCaseId}:Fixture){
  const rpc=PhoneChannelsService.method;
  const register={sourceId:phoneSmsSource,channel:C.SMS,label:phoneSmsLabel,adapterIdentity:"service:ci-fixture.access",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,rpc.registerPhoneSource,viewer,register)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerPhoneSource,knownService,register)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerPhoneSource,admin,{...register,channel:C.UNSPECIFIED})).status,400);
  const created=await fixtureRpc(dispatch,rpc.registerPhoneSource,admin,register);
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.registerPhoneSource,admin,register)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerPhoneSource,admin,{...register,channel:C.TELEPHONY})).status,409);
  await fixtureRpc(dispatch,rpc.registerPhoneSource,admin,{...register,sourceId:phoneCallSource,channel:C.TELEPHONY,label:phoneCallLabel,precondition:pre()});
  const sources=await fixtureRpc(dispatch,rpc.listPhoneSources,viewer,{page:{pageSize:1}});
  assert.equal(sources.body.sources.length,1);assert.ok(sources.body.pageInfo?.nextPageToken);
  const nextSource=await fixtureRpc(dispatch,rpc.listPhoneSources,viewer,{page:{pageSize:1,pageToken:sources.body.pageInfo.nextPageToken}});
  assert.equal(nextSource.body.sources.length,1);assert.notEqual(sources.body.sources[0]?.sourceId,nextSource.body.sources[0]?.sourceId);
  assert.equal((await fixtureRpc(dispatch,rpc.listPhoneSources,tenantB,{page:{pageSize:25}})).body.sources.length,0);

  const stamp=BigInt(Date.now()-10000)*1000000n;
  const sms=(status:S,body?:string)=>({case:"sms" as const,value:{providerMessageId:"message-1",status,...(body===undefined?{}:{body})}});
  const first={sourceId:phoneSmsSource,sourceVersion:1n,providerThreadId:"thread-1",participantSourceId:"participant-1",
    providerEventId:"sms-1",providerRevision:1n,direction:D.OUTBOUND,occurredAtUnixNanos:stamp,observation:sms(S.ACCEPTED,phoneBody),precondition:pre()};
  for(const [actor,status] of [[admin,403],[viewer,403],[unknownService,401]] as const)
    assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,actor,first)).status,status);
  assert.ok([403,404].includes((await fixtureRpcError(dispatch,rpc.observePhoneEvent,tenantB,first)).status));
  assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...first,sourceId:phoneCallSource})).status,403);
  const accepted=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,first);
  const threadId=accepted.body.threadId,recordId=accepted.body.recordId;
  assert.ok(threadId.startsWith("phone-thread-"));assert.ok(recordId.startsWith("phone-record-"));
  assert.equal(accepted.body.disposition,O.ADVANCE);
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,first)).body.receipt?.replayed,true);
  const alias={...first,precondition:pre()};
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,alias)).body.receipt?.originalRequestId,accepted.body.receipt?.requestId);
  const recovered=await fixtureRpc(dispatch,rpc.getPhoneMutationReceipt,knownService,{idempotencyKey:alias.precondition.idempotencyKey});
  assert.equal(recovered.body.resourceId,recordId);assert.equal(recovered.body.confirmedMutation?.originalRequestId,accepted.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...alias,providerEventId:"alias-other"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...first,observation:sms(S.ACCEPTED,"Changed text"),precondition:pre()})).status,409);
  const event=(id:string,revision:bigint,expected:bigint,status:S,body?:string)=>({...first,providerEventId:id,providerRevision:revision,
    occurredAtUnixNanos:stamp+revision,observation:sms(status,body),precondition:pre(expected)});
  const records=async()=>(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId,page:{pageSize:25}})).body.records;
  const current=async()=>(await records()).find(item=>item.recordId===recordId);
  const read=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,event("sms-3",3n,1n,S.READ));
  assert.equal(read.body.disposition,O.ADVANCE);
  const late=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,event("sms-2",2n,3n,S.DELIVERED));
  assert.equal(late.body.disposition,O.OLDER);
  const conflict=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,event("sms-conflict",4n,3n,S.BOUNCED));
  assert.equal(conflict.body.disposition,O.CONFLICT);
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,event("sms-same",3n,3n,S.READ))).body.disposition,O.REPLAY);
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,event("sms-changed-body",5n,3n,S.READ,"Not the original text"))).body.disposition,O.CONFLICT);
  assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...event("sms-direction",5n,3n,S.READ),direction:D.INBOUND})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...event("sms-participant",5n,3n,S.READ),participantSourceId:"other"})).status,409);
  const state=await current();assert.equal(state?.providerRevision,3n);assert.equal(state?.hasConflict,true);
  assert.equal(state?.value.case==="sms"?state.value.value.body:undefined,phoneBody);
  assert.equal(state?.value.case==="sms"?state.value.value.status:undefined,S.READ);

  // The actual D1 audit trigger must roll back observation, projection and receipt.
  const rollback=event("sms-rollback",6n,3n,S.READ);
  await sql("CREATE TRIGGER fixture_phone_audit_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.phone.observe' BEGIN SELECT RAISE(ABORT,'FIXTURE_PHONE_AUDIT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,rollback)).status,503);
    assert.equal((await current())?.providerRevision,3n);
    assert.equal((await fixtureRpc(dispatch,rpc.getPhoneMutationReceipt,knownService,{idempotencyKey:rollback.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_phone_audit_rollback");}
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,rollback)).body.disposition,O.ADVANCE);
  const competing=[event("sms-race-a",7n,6n,S.READ),event("sms-race-b",8n,6n,S.READ)];
  const race=await Promise.all(competing.map(input=>dispatchFixtureRpc(dispatch,rpc.observePhoneEvent,knownService,input)));
  assert.equal(race.filter(row=>row.status===200).length,1);assert.ok(race.every(row=>[200,409,503].includes(row.status)));
  assert.ok([7n,8n].includes((await current())?.providerRevision??0n));

  // Initial status can be a later provider observation: never invent earlier events.
  const second=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...first,providerEventId:"sms-second",direction:D.INBOUND,
    observation:{case:"sms",value:{providerMessageId:"message-2",status:S.DELIVERED}},precondition:pre()});
  assert.equal(second.body.threadId,threadId);assert.notEqual(second.body.recordId,recordId);
  const secondRecord=(await records()).find(item=>item.recordId===second.body.recordId);
  assert.equal(secondRecord?.value.case==="sms"?secondRecord.value.value.body:undefined,undefined);
  const anotherThread=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...first,providerThreadId:"thread-2",
    participantSourceId:"participant-2",providerEventId:"sms-other-thread",precondition:pre()});
  assert.notEqual(anotherThread.body.threadId,threadId);assert.notEqual(anotherThread.body.recordId,recordId);

  const call=(status:K,id="call-1")=>({case:"call" as const,value:{providerCallId:id,status}});
  const ringing={...first,sourceId:phoneCallSource,providerEventId:"call-1-ringing",direction:D.INBOUND,observation:call(K.RINGING),precondition:pre()};
  const called=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,ringing);
  assert.notEqual(called.body.threadId,threadId);
  const callThread=called.body.threadId,callId=called.body.recordId;
  const callEvent=(id:string,revision:bigint,expected:bigint,status:K)=>({...ringing,providerEventId:id,providerRevision:revision,
    occurredAtUnixNanos:stamp+revision,observation:call(status),precondition:pre(expected)});
  await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,callEvent("call-1-answered",2n,1n,K.ANSWERED));
  await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,callEvent("call-1-ended",3n,2n,K.ENDED));
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,callEvent("call-1-late",2n,3n,K.RINGING))).body.disposition,O.OLDER);
  assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,callEvent("call-1-conflict",4n,3n,K.NO_ANSWER))).body.disposition,O.CONFLICT);
  const missed=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...ringing,providerEventId:"call-2-missed",observation:call(K.NO_ANSWER,"call-2"),precondition:pre()});
  const calls=await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:callThread,page:{pageSize:25}});
  assert.equal(calls.body.records.length,2);
  const ended=calls.body.records.find(item=>item.recordId===callId),noAnswer=calls.body.records.find(item=>item.recordId===missed.body.recordId);
  assert.equal(ended?.value.case==="call"?ended.value.value.status:undefined,K.ENDED);
  assert.equal(ended?.hasConflict,true);
  assert.equal(noAnswer?.value.case==="call"?noAnswer.value.value.status:undefined,K.NO_ANSWER);
  const stored=await sql("SELECT COUNT(*) AS n FROM crm_phone_events WHERE tenant='tenant-a' AND channel='telephony' AND body_ciphertext IS NOT NULL");
  assert.deepEqual(stored,[{n:0}]);

  const snapshot=async()=>await sql("SELECT (SELECT COUNT(*) FROM crm_phone_events WHERE tenant='tenant-a') events,(SELECT COUNT(*) FROM crm_phone_receipts WHERE tenant='tenant-a') receipts,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'communications.phone.%') audits");
  const before=await snapshot();
  const threads=await fixtureRpc(dispatch,rpc.listPhoneThreads,viewer,{sourceId:phoneSmsSource,page:{pageSize:1}});
  assert.equal(threads.body.threads.length,1);assert.ok(threads.body.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listPhoneThreads,viewer,{sourceId:phoneSmsSource,page:{pageSize:1,pageToken:threads.body.pageInfo.nextPageToken}})).body.threads.length,1);
  assert.equal((await fixtureRpcError(dispatch,rpc.listPhoneThreads,viewer,{sourceId:phoneCallSource,page:{pageSize:1,pageToken:threads.body.pageInfo.nextPageToken}})).status,400);
  const recordPage=await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId,page:{pageSize:1}});
  assert.ok(recordPage.body.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId,page:{pageSize:1,pageToken:recordPage.body.pageInfo.nextPageToken}})).body.records.length,1);
  const exact=await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId,recordId,page:{pageSize:1}});
  assert.equal(exact.body.records[0]?.recordId,recordId);
  assert.equal((await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:callThread,recordId,page:{pageSize:1}})).body.records.length,0);
  const evidence=[];
  let cursor="";
  do{
    const result=await fixtureRpc(dispatch,rpc.listPhoneEventEvidence,viewer,{threadId,recordId,page:{pageSize:2,pageToken:cursor}});
    evidence.push(...result.body.events);cursor=result.body.pageInfo?.nextPageToken??"";
  }while(cursor);
  assert.equal(evidence.length,8);
  assert.ok(evidence.every(event=>event.observedParticipantSourceId===first.participantSourceId));
  const otherEvidence=(await fixtureRpc(dispatch,rpc.listPhoneEventEvidence,viewer,{threadId:anotherThread.body.threadId,recordId:anotherThread.body.recordId,page:{pageSize:1}})).body.events;
  assert.deepEqual(otherEvidence.map(event=>event.observedParticipantSourceId),["participant-2"]);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listPhoneEventEvidence,viewer,{threadId:anotherThread.body.threadId,recordId,page:{pageSize:1}})).body.events,[]);
  assert.ok(evidence.some(item=>item.disposition===O.OLDER)&&evidence.some(item=>item.disposition===O.CONFLICT));
  assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId})).body.thread?.channel,C.SMS);
  assert.equal((await fixtureRpcError(dispatch,rpc.getPhoneThread,tenantB,{threadId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.listPhoneRecords,tenantB,{threadId,page:{pageSize:25}})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.listPhoneEventEvidence,tenantB,{threadId,recordId,page:{pageSize:25}})).status,404);
  const inbox=TelegramInboxService.method.listChannelInbox;
  const smsResults=await fixtureRpc(dispatch,inbox,viewer,{search:phoneSmsLabel,page:{pageSize:25}});
  assert.equal(smsResults.body.entries.filter(e=>e.target.case==="smsThreadId").length,2);
  const callResults=await fixtureRpc(dispatch,inbox,viewer,{search:phoneCallLabel,page:{pageSize:25}});
  assert.equal(callResults.body.entries.filter(e=>e.target.case==="telephonyThreadId").length,1);
  const hits=[];
  let searchCursor="";
  do{
    const result=await fixtureRpc(dispatch,inbox,viewer,{contentQuery:phoneBody,page:{pageSize:100,pageToken:searchCursor}});
    hits.push(...result.body.entries.filter(e=>e.target.case==="smsThreadId"));searchCursor=result.body.pageInfo?.nextPageToken??"";
  }while(searchCursor);
  assert.equal(hits.length,2);
  assert.equal(hits.find(e=>e.target.value===threadId)?.phoneRecordId,recordId);
  assert.equal((await fixtureRpc(dispatch,inbox,tenantB,{search:phoneSmsLabel,page:{pageSize:25}})).body.entries.length,0);
  assert.deepEqual(await snapshot(),before);
  const bodyStorage=await sql("SELECT body_ciphertext,nonce,body_digest FROM crm_phone_events WHERE tenant='tenant-a' AND provider_event_id='sms-1'");
  assert.ok(bodyStorage[0]?.body_ciphertext);assert.equal(JSON.stringify(bodyStorage).includes(phoneBody),false);
  const disable={sourceId:phoneSmsSource,enabled:false,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneSourceEnabled,viewer,disable)).status,403);
  const disabled=await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,disable);
  assert.equal(disabled.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,disable)).body.receipt?.replayed,true);
  assert.ok([403,404].includes((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...first,providerEventId:"sms-revoked",precondition:pre()})).status));
  assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId})).body.thread?.sourceEnabled,false);
  assert.equal((await records()).length,2);
  // Isolated fixture: the original ContactPoint production verification is
  // email-only. This test seeds the original persisted verified Phone state;
  // no API manufactures proof, no real provider or number is contacted.
  const replySource={...register,sourceId:phoneReplySource,label:"W9D support SMS reply fixture",precondition:pre()};
  await fixtureRpc(dispatch,rpc.registerPhoneSource,admin,replySource);
  const employeeIdentity="native-viewer@example.test";
  const grant={sourceId:phoneReplySource,employeeIdentity,enabled:true,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,rpc.setSmsReplyGrant,viewer,grant)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setSmsReplyGrant,knownService,grant)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setSmsReplyGrant,admin,{...grant,sourceId:phoneCallSource})).status,400);
  const granted=await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,grant);
  assert.equal(granted.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,grant)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,rpc.listSmsReplyGrants,admin,{sourceId:phoneReplySource,page:{pageSize:25}})).body.grants[0]?.employeeIdentity,employeeIdentity);
  assert.equal((await fixtureRpcError(dispatch,rpc.listSmsReplyGrants,viewer,{sourceId:phoneReplySource,page:{pageSize:25}})).status,403);
  const toggle=(enabled:boolean,version:bigint)=>({...grant,enabled,precondition:pre(version)});
  const participant="+12025550123";
  const supportInput={
    ...first,sourceId:phoneReplySource,providerThreadId:"reply-thread",participantSourceId:participant,
    providerEventId:"inbound-reply-thread",direction:D.INBOUND,observation:sms(S.DELIVERED,"Isolated inbound support request"),precondition:pre(),
  };
  const support=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,supportInput);
  const replyThreadId=support.body.threadId;
  const detail=async(id=replyThreadId)=>(await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId:id})).body.thread;
  const version=async(id=replyThreadId)=>{const thread=await detail(id);assert.ok(thread);return thread.version;};
  const assign={threadId:replyThreadId,employeeIdentity,precondition:pre(await version())};
  assert.equal((await fixtureRpcError(dispatch,rpc.assignPhoneThread,viewer,assign)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.assignPhoneThread,admin,{...assign,employeeIdentity:"service:ci-fixture.access"})).status,400);
  const assigned=await fixtureRpc(dispatch,rpc.assignPhoneThread,admin,assign);
  assert.equal(assigned.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.assignPhoneThread,admin,assign)).body.receipt?.replayed,true);
  assert.equal((await detail())?.assignedIdentity,employeeIdentity);
  assert.equal((await detail())?.canQueueSmsReply,false);

  const seedVerified=async(contactPointId:string)=>{
    // Use original JSON schema and original version/receipt/audit triggers.
    await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:phone-contact-proof','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",
      randomUUID(),randomUUID(),"fixture-phone-contact-proof-"+randomUUID(),contactPointId);
  };
  const makeContact=async(number:string)=>{
    const contactPointId="w9-phone-contact-"+randomUUID();
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId,partyId,
      kind:ContactPointKind.PHONE,value:number,preferred:false,
      validFrom:{seconds:1577836800n,nanos:0},validUntil:{seconds:4070908800n,nanos:0},precondition:pre()});
    return contactPointId;
  };
  const contactPointId=await makeContact(participant);
  const wrongContact=await makeContact("+12025550124");await seedVerified(wrongContact);
  const link={threadId:replyThreadId,partyId,contactPointId,precondition:pre(await version())};
  assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,viewer,link)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,admin,link)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,admin,{...link,contactPointId:wrongContact})).status,403);
  await seedVerified(contactPointId);
  const contactBefore=await sql("SELECT state,version FROM crm_contact_point_records WHERE tenant='tenant-a' AND id=?",contactPointId);
  await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,link);
  assert.equal((await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,link)).body.receipt?.replayed,true);
  assert.deepEqual(await sql("SELECT state,version FROM crm_contact_point_records WHERE tenant='tenant-a' AND id=?",contactPointId),contactBefore);
  assert.equal((await detail())?.partyId,partyId);
  assert.equal((await detail())?.contactPointId,contactPointId);
  assert.equal((await detail())?.canQueueSmsReply,true);
  // Individual read position has its own receipt. It must not move the
  // shared optimistic thread version or affect another human's unread flag.
  const readVersion=await version();
  const readMark={threadId:replyThreadId,precondition:pre(readVersion)};
  assert.equal((await detail())?.unread,true);
  assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,admin,{threadId:replyThreadId})).body.thread?.unread,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.markPhoneThreadRead,knownService,readMark)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.markPhoneThreadRead,tenantB,readMark)).status,404);
  const marked=await fixtureRpc(dispatch,rpc.markPhoneThreadRead,viewer,readMark);
  assert.equal(marked.body.receipt?.resourceVersion,readVersion);
  assert.equal((await fixtureRpc(dispatch,rpc.markPhoneThreadRead,viewer,readMark)).body.receipt?.replayed,true);
  assert.equal(await version(),readVersion);
  assert.equal((await detail())?.unread,false);
  assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,admin,{threadId:replyThreadId})).body.thread?.unread,true);
  const newerInbound=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{
    ...first,sourceId:phoneReplySource,providerThreadId:"reply-thread",participantSourceId:participant,
    providerEventId:"second-inbound-reply-thread",direction:D.INBOUND,
    observation:{case:"sms",value:{providerMessageId:"message-2",status:S.DELIVERED,body:"Second inbound support request"}},
    precondition:pre(),
  });
  assert.equal(newerInbound.body.threadId,replyThreadId);
  assert.equal((await detail())?.unread,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.markPhoneThreadRead,viewer,{...readMark,precondition:pre(readVersion)})).status,409);
  await fixtureRpc(dispatch,rpc.markPhoneThreadRead,viewer,{threadId:replyThreadId,precondition:pre(await version())});
  assert.equal((await detail())?.unread,false);

  const supportBefore=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId})).body.case;
  assert.equal(supportBefore?.partyId,partyId);
  const caseBefore=await sql("SELECT * FROM crm_support_cases WHERE tenant='tenant-a' AND id=?",caseId);
  const caseEvents=await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant='tenant-a' AND case_id=?",caseId);
  const caseLink={threadId:replyThreadId,target:{case:"caseId" as const,value:caseId},precondition:pre(await version())};
  assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,viewer,caseLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,knownService,caseLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,tenantB,caseLink)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,admin,{...caseLink,target:{case:"caseId",value:accountCaseId}})).status,403);
  await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,caseLink);
  assert.equal((await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,caseLink)).body.receipt?.replayed,true);
  assert.equal((await detail())?.caseId,caseId);
  await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,{threadId:replyThreadId,target:{case:"clear",value:{}},precondition:pre(await version())});
  assert.equal((await detail())?.caseId,undefined);
  await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,{...caseLink,precondition:pre(await version())});
  assert.equal((await detail())?.caseId,caseId);
  assert.deepEqual(await sql("SELECT * FROM crm_support_cases WHERE tenant='tenant-a' AND id=?",caseId),caseBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant='tenant-a' AND case_id=?",caseId),caseEvents);
  // W10C C108/P378: the already-linked support conversation survives
  // original-key and provider-event alias replay with no extra business writes.
  const linkedThread=await detail();
  assert.equal(linkedThread?.partyId,partyId);assert.equal(linkedThread?.contactPointId,contactPointId);
  const channelEvents=await sql("SELECT COUNT(*) AS n FROM crm_phone_events WHERE tenant=? AND source_id=?","tenant-a",phoneReplySource);
  const caseCount=await sql("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=?","tenant-a");
  const allAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const replayAfterLink=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,supportInput);
  assert.equal(replayAfterLink.body.threadId,replyThreadId);assert.equal(replayAfterLink.body.recordId,support.body.recordId);
  assert.equal(replayAfterLink.body.receipt?.replayed,true);
  assert.equal(replayAfterLink.body.receipt?.originalRequestId,support.body.receipt?.requestId);
  const linkAlias={...supportInput,precondition:pre()};
  const linkAliasReply=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,linkAlias);
  assert.equal(linkAliasReply.body.threadId,replyThreadId);assert.equal(linkAliasReply.body.recordId,support.body.recordId);
  assert.equal(linkAliasReply.body.receipt?.originalRequestId,support.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.getPhoneMutationReceipt,knownService,{idempotencyKey:linkAlias.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,support.body.receipt?.requestId);
  assert.deepEqual(await detail(),linkedThread);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_phone_events WHERE tenant=? AND source_id=?","tenant-a",phoneReplySource),channelEvents);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=?","tenant-a"),caseCount);
  assert.deepEqual(await sql("SELECT * FROM crm_support_cases WHERE tenant=? AND id=?","tenant-a",caseId),caseBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant=? AND case_id=?","tenant-a",caseId),caseEvents);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),allAudit);
  console.log(JSON.stringify({event:"crm.native-w10c-phone-case-replay",result:"PASS",original_thread:true,original_record:true,original_receipt:true,case_link:true,no_duplicate_case_event_audit:true,physical_provider:false,multi_participant:false}));
  const createReply=async(id:string,body="W9D isolated SMS support reply")=>({replyId:id,threadId:replyThreadId,threadVersion:await version(),body,precondition:pre()});
  const replyList=async(actor=viewer)=>(await fixtureRpc(dispatch,rpc.listSmsReplies,actor,{threadId:replyThreadId,page:{pageSize:25}})).body.replies;
  const replyState=async(id:string)=>(await replyList()).find(item=>item.replyId===id);
  const begin=(replyId:string,expected=1n)=>({replyId,transition:{case:"begin" as const,value:{}},precondition:pre(expected)});
  const cancel=(replyId:string,expected=1n)=>({replyId,transition:{case:"cancel" as const,value:{}},precondition:pre(expected)});
  let preferenceVersion:bigint|undefined;
  const configure=async(mode:PM,includeSupportReplies:boolean,dailyLimit?:number,quietHours?:{timezone:string;startMinute:number;endMinute:number})=>{
    const result=await fixtureRpc(dispatch,CommunicationPreferencesService.method.saveContactPreferences,admin,{
      partyId,channel:PC.SMS,mode,includeSupportReplies,
      ...(dailyLimit===undefined?{}:{dailyLimit}),...(quietHours?{quietHours}:{}),
      precondition:pre(preferenceVersion),
    });
    preferenceVersion=result.body.receipt?.resourceVersion;
    assert.ok(preferenceVersion);
  };
  const preferenceAttempts=async()=>Number((await sql("SELECT COUNT(*) AS n FROM crm_contact_attempt_starts WHERE tenant='tenant-a' AND party_id=? AND channel='sms'",partyId))[0]?.n);
  const blocked=await createReply("w9-sms-grant-revoked");
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,admin,blocked)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,knownService,blocked)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,tenantB,blocked)).status,404);
  await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,blocked);
  assert.equal((await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,blocked)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,{...blocked,body:"changed"})).status,409);
  assert.equal((await replyState(blocked.replyId))?.state,R.QUEUED);
  assert.equal((await replyList(knownService)).find(item=>item.replyId===blocked.replyId)?.body,undefined);
  assert.equal((await detail())?.canQueueSmsReply,false);
  await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,toggle(false,1n));
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,knownService,begin(blocked.replyId))).status,403);
  assert.equal((await replyState(blocked.replyId))?.state,R.QUEUED);
  await fixtureRpc(dispatch,rpc.transitionSmsReply,viewer,cancel(blocked.replyId));
  await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,toggle(true,2n));
  await configure(PM.AVOID,false);
  const attemptsBefore=await preferenceAttempts();
  const pending=await createReply("w9-sms-confirmed","W9D one-shot SMS fixture body");
  await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,pending);
  const start=begin(pending.replyId);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,viewer,start)).status,403);
  const firstPermit=await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,start);
  assert.deepEqual({id:firstPermit.body.permit?.replyId,recipient:firstPermit.body.permit?.recipientE164,body:firstPermit.body.permit?.body},
    {id:pending.replyId,recipient:participant,body:pending.body});
  assert.equal((await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,start)).body.permit,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getPhoneMutationReceipt,knownService,{idempotencyKey:start.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,firstPermit.body.receipt?.requestId);
  await fixtureRpc(dispatch,rpc.transitionSmsReply,viewer,{replyId:pending.replyId,transition:{case:"markUnknown",value:{}},precondition:pre(2n)});
  assert.equal((await replyState(pending.replyId))?.state,R.UNKNOWN);
  assert.equal(await preferenceAttempts(),attemptsBefore+1);
  await configure(PM.AVOID,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,knownService,begin(pending.replyId,3n))).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,viewer,cancel(pending.replyId,3n))).status,409);
  await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,{sourceId:phoneReplySource,enabled:false,precondition:pre(1n)});
  const confirm={replyId:pending.replyId,transition:{case:"confirm" as const,value:{
    providerReceiptId:"fixture-original-sms-receipt",providerMessageId:"fixture-original-sms-message",
  }},precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,viewer,confirm)).status,403);
  const confirmed=await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,confirm);
  assert.equal(confirmed.body.permit,undefined);
  assert.equal((await replyState(pending.replyId))?.state,R.CONFIRMED);
  assert.equal((await replyState(pending.replyId))?.employeeIdentity,employeeIdentity);
  assert.equal((await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,confirm)).body.receipt?.replayed,true);
  await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,{sourceId:phoneReplySource,enabled:true,precondition:pre(2n)});
  assert.equal((await detail())?.canQueueSmsReply,false);
  await configure(PM.NO_PREFERENCE,true,attemptsBefore+1);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,await createReply("w9-sms-frequency-denied"))).status,403);
  const minute=Math.floor(Number((await sql("SELECT unixepoch('now') AS seconds"))[0]?.seconds)/60)%1440;
  await configure(PM.NO_PREFERENCE,true,undefined,{timezone:"UTC",startMinute:(minute+1320)%1440,endMinute:(minute+120)%1440});
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,await createReply("w9-sms-quiet-denied"))).status,403);
  await configure(PM.NO_PREFERENCE,false);
  // Provider delivery is independent evidence, correlated by the confirmed
  // original provider message ID. The local reply must not acquire a second bubble.
  const providerText="W9D different observed provider text";
  const providerDelivery=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{
    ...first,sourceId:phoneReplySource,sourceVersion:3n,providerThreadId:"reply-thread",participantSourceId:participant,
    providerEventId:"confirmed-reply-delivery",direction:D.OUTBOUND,
    observation:{case:"sms",value:{providerMessageId:"fixture-original-sms-message",status:S.DELIVERED,body:providerText}},
    precondition:pre(),
  });
  const providerRecordId=providerDelivery.body.recordId;
  assert.equal(providerDelivery.body.threadId,replyThreadId);
  const exactTimeline=async(entryId:string,actor=viewer)=>(await fixtureRpc(dispatch,rpc.listPhoneTimeline,actor,{threadId:replyThreadId,entryId,page:{pageSize:1}})).body.entries[0];
  const replyKey="reply:"+pending.replyId;
  const combined=await exactTimeline(replyKey);
  assert.equal(combined?.value.case,"smsReply");
  if(combined?.value.case!=="smsReply")throw new Error("Missing correlated reply");
  assert.equal(combined.value.value.reply?.body,pending.body);
  assert.equal(combined.value.value.reply?.state,R.CONFIRMED);
  assert.equal(combined.value.value.providerObservation?.recordId,providerRecordId);
  const observation=combined.value.value.providerObservation?.value;
  assert.equal(observation?.case==="sms"?observation.value.status:undefined,S.DELIVERED);
  assert.equal(observation?.case==="sms"?observation.value.body:undefined,providerText);
  assert.equal((await exactTimeline(providerRecordId))?.entryId,replyKey);
  const adapterView=await exactTimeline(replyKey,knownService);
  assert.equal(adapterView?.value.case==="smsReply"?adapterView.value.value.reply?.body:undefined,undefined);
  const history:PhoneTimelineEntry[]=[];
  let timelineCursor="";
  do{
    const page=await fixtureRpc(dispatch,rpc.listPhoneTimeline,viewer,{threadId:replyThreadId,page:{pageSize:1,pageToken:timelineCursor}});
    history.push(...page.body.entries);timelineCursor=page.body.pageInfo?.nextPageToken??"";
  }while(timelineCursor);
  assert.equal(history.length,4); // two inbound, cancelled and confirmed reply
  assert.equal(new Set(history.map(item=>item.entryId)).size,4);
  assert.equal(history.filter(item=>item.entryId===replyKey).length,1);
  assert.ok(history.every(item=>item.entryId!==providerRecordId));
  assert.ok(history.every((item,i)=>i===0||item.occurredAtUnixNanos>=history[i-1]!.occurredAtUnixNanos));
  const historyFirst=await fixtureRpc(dispatch,rpc.listPhoneTimeline,viewer,{threadId:replyThreadId,page:{pageSize:1}});
  assert.equal((await fixtureRpcError(dispatch,rpc.listPhoneTimeline,viewer,{threadId:callThread,page:{pageSize:1,pageToken:historyFirst.body.pageInfo?.nextPageToken??""}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.listPhoneTimeline,tenantB,{threadId:replyThreadId,page:{pageSize:25}})).status,404);
  const historyBefore=await snapshot();
  for(const contentQuery of [pending.body,providerText]){
    const results=[];
    let cursor="";
    do{
      const page=await fixtureRpc(dispatch,inbox,viewer,{partyId,contentQuery,page:{pageSize:100,pageToken:cursor}});
      results.push(...page.body.entries.filter(item=>item.target.case==="smsThreadId"));cursor=page.body.pageInfo?.nextPageToken??"";
    }while(cursor);
    assert.equal(results.length,1);
    assert.equal(results[0]?.target.value,replyThreadId);
    assert.equal(results[0]?.phoneRecordId,replyKey);
  }
  assert.deepEqual(await snapshot(),historyBefore);
  assert.equal((await detail())?.unread,false); // outbound evidence is not inbound unread
  const preferenceRace=await createReply("w9-sms-preference-after-queue");
  await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,preferenceRace);
  await configure(PM.AVOID,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,knownService,begin(preferenceRace.replyId))).status,403);
  assert.equal((await replyState(preferenceRace.replyId))?.state,R.QUEUED);
  assert.equal(await preferenceAttempts(),attemptsBefore+1);
  await fixtureRpc(dispatch,rpc.transitionSmsReply,viewer,cancel(preferenceRace.replyId));
  await configure(PM.NO_PREFERENCE,false);
  const deniedReply=await createReply("w9-sms-consent-denied");
  await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,deniedReply);
  const directPolicy=()=>sql("SELECT revision,json_extract(revision,'$[1][0]') valid_from,json_extract(revision,'$[1][1]') expired FROM crm_sms_recipient_policy WHERE tenant=? AND thread_id=? AND participant_source_id IS NULL","tenant-a",replyThreadId);
  const beforePolicy=(await directPolicy())[0];
  assert.ok(beforePolicy);
  assert.equal(beforePolicy.valid_from,1);assert.equal(beforePolicy.expired,0);
  assert.deepEqual(await sql("SELECT policy_revision FROM crm_sms_replies WHERE tenant=? AND reply_id=?","tenant-a",deniedReply.replyId),[{policy_revision:beforePolicy.revision}]);
  const scope={partyId,contactPointId,purpose:"customer_support",channel:CommunicationChannel.SMS};
  const denialId="w9-sms-deny-"+randomUUID();
  await fixtureRpc(dispatch,ConsentAuthorizationService.method.suppressCommunication,admin,{...scope,
    authorizationId:denialId,jurisdiction:"eu",precondition:pre()});
  assert.notEqual((await directPolicy())[0]?.revision,beforePolicy.revision);
  assert.deepEqual(await sql("SELECT json_extract(e.value,'$[2]') effective,json_extract(e.value,'$[3]') expired,json_extract(e.value,'$[4]') withdrawn FROM crm_sms_recipient_policy p,json_each(p.revision,'$[2]') e WHERE p.tenant=? AND p.thread_id=? AND p.participant_source_id IS NULL AND json_extract(e.value,'$[0]')=?","tenant-a",replyThreadId,denialId),[{effective:1,expired:null,withdrawn:null}]);
  assert.equal((await fixtureRpc(dispatch,ConsentAuthorizationService.method.evaluateConsent,viewer,scope)).body.reason,EvaluationReason.ACTIVE_DENY);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,knownService,begin(deniedReply.replyId))).status,403);
  assert.equal((await replyState(deniedReply.replyId))?.state,R.QUEUED);
  await fixtureRpc(dispatch,rpc.transitionSmsReply,viewer,cancel(deniedReply.replyId));
  assert.equal((await detail())?.canQueueSmsReply,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,await createReply("w9-sms-suppressed"))).status,403);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action='communications.sms.reply.started' AND subject_id IN ('w9-sms-grant-revoked','w9-sms-consent-denied')"),[{n:0}]);
  assert.equal((await fixtureRpcError(dispatch,rpc.listSmsReplies,tenantB,{threadId:replyThreadId,page:{pageSize:25}})).status,404);
  const byParty=await fixtureRpc(dispatch,inbox,viewer,{partyId,search:replySource.label,page:{pageSize:25}});
  assert.equal(byParty.body.entries.filter(e=>e.target.case==="smsThreadId").length,1);
  // Separate verified contact for a positive browser queue/cancel without
  // removing the original deny or weakening the original Consent owner.
  const browserThread=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{
    ...first,sourceId:phoneReplySource,sourceVersion:3n,providerThreadId:phoneReplyBrowserThread,participantSourceId:"+12025550124",
    providerEventId:"inbound-browser-reply-thread",direction:D.INBOUND,observation:sms(S.DELIVERED,"Browser fixture inbound request"),precondition:pre(),
  });
  await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,{threadId:browserThread.body.threadId,partyId,contactPointId:wrongContact,precondition:pre(await version(browserThread.body.threadId))});
  await fixtureRpc(dispatch,rpc.assignPhoneThread,admin,{threadId:browserThread.body.threadId,employeeIdentity,precondition:pre(await version(browserThread.body.threadId))});
  assert.equal((await detail(browserThread.body.threadId))?.canQueueSmsReply,true);
  // A recorded artifact is not created by this fixture. Only opaque
  // signed reference metadata is exercised; actual bytes and file owner
  // authorization remain unavailable in this Cloudflare deployment.
  const mediaCall=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{
    ...first,sourceId:phoneCallSource,providerThreadId:"media-call-thread",participantSourceId:"+12025550124",
    providerEventId:"media-call-ended",direction:D.INBOUND,observation:call(K.ENDED,"media-call"),precondition:pre(),
  });
  const mediaThreadId=mediaCall.body.threadId,mediaRecordId=mediaCall.body.recordId;
  await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,{threadId:mediaThreadId,partyId,contactPointId:wrongContact,precondition:pre(await version(mediaThreadId))});
  const mediaGrant={authorizationId:"w9-call-recording",threadId:mediaThreadId,recordId:mediaRecordId,
    kind:MK.RECORDING,readerIdentity:employeeIdentity,authorityReference:"fixture-recording-authority",
    accessUntilUnixNanos:BigInt(Date.now()+3600000)*1000000n,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,viewer,mediaGrant)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,knownService,mediaGrant)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,tenantB,mediaGrant)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,admin,{...mediaGrant,accessUntilUnixNanos:1n})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,admin,{...mediaGrant,threadId:callThread,recordId:missed.body.recordId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,admin,{...mediaGrant,threadId:replyThreadId,recordId:support.body.recordId})).status,400);
  const grantReceipt=await fixtureRpc(dispatch,rpc.authorizeCallMedia,admin,mediaGrant);
  assert.equal(grantReceipt.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.authorizeCallMedia,admin,mediaGrant)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,admin,{...mediaGrant,kind:MK.TRANSCRIPT})).status,409);
  const listMedia=async(actor=viewer)=>(await fixtureRpc(dispatch,rpc.listCallMedia,actor,{threadId:mediaThreadId,recordId:mediaRecordId,page:{pageSize:25}})).body.references;
  assert.equal((await listMedia())[0]?.state,MS.AWAITING_SOURCE);
  assert.equal((await listMedia())[0]?.providerArtifactId,undefined);
  const mediaObservation={authorizationId:mediaGrant.authorizationId,sourceId:phoneCallSource,sourceVersion:1n,
    providerEventId:"recording-event-fixture",providerArtifactId:"recording-reference-fixture",mediaType:"audio/ogg",sizeBytes:1234n,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,admin,mediaObservation)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,viewer,mediaObservation)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,knownService,{...mediaObservation,authorizationId:"nonexistent-grant"})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,knownService,{...mediaObservation,mediaType:"text/plain"})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,knownService,{...mediaObservation,providerArtifactId:"https://example.test/recording"})).status,400);
  const observedMedia=await fixtureRpc(dispatch,rpc.observeCallMedia,knownService,mediaObservation);
  assert.equal((await fixtureRpc(dispatch,rpc.observeCallMedia,knownService,mediaObservation)).body.receipt?.replayed,true);
  const mediaAlias={...mediaObservation,precondition:pre(1n)};
  assert.equal((await fixtureRpc(dispatch,rpc.observeCallMedia,knownService,mediaAlias)).body.receipt?.originalRequestId,observedMedia.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,knownService,{...mediaAlias,providerArtifactId:"different-reference"})).status,409);
  const mediaRead=(await listMedia())[0];
  assert.equal(mediaRead?.state,MS.OBSERVED);
  assert.equal(mediaRead?.providerArtifactId,mediaObservation.providerArtifactId);
  assert.equal(mediaRead?.mediaType,mediaObservation.mediaType);
  assert.equal(mediaRead?.sizeBytes,1234n);
  assert.equal((await listMedia(admin))[0]?.providerArtifactId,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCallMedia,knownService,{threadId:mediaThreadId,recordId:mediaRecordId,page:{pageSize:25}})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.listCallMedia,tenantB,{threadId:mediaThreadId,recordId:mediaRecordId,page:{pageSize:25}})).status,404);
  const revoke={authorizationId:mediaGrant.authorizationId,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.revokeCallMedia,viewer,revoke)).status,403);
  await fixtureRpc(dispatch,rpc.revokeCallMedia,admin,revoke);
  assert.equal((await fixtureRpc(dispatch,rpc.revokeCallMedia,admin,revoke)).body.receipt?.replayed,true);
  assert.equal((await listMedia())[0]?.state,MS.REVOKED);
  assert.equal((await listMedia())[0]?.providerArtifactId,undefined);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeCallMedia,knownService,{...mediaObservation,providerEventId:"after-revoke",precondition:pre(2n)})).status,403);

  const transcript={...mediaGrant,authorizationId:"w9-call-transcript",kind:MK.TRANSCRIPT,precondition:pre()};
  await fixtureRpc(dispatch,rpc.authorizeCallMedia,admin,transcript);
  const transcriptObservation={...mediaObservation,authorizationId:transcript.authorizationId,
    providerEventId:"transcript-event-fixture",providerArtifactId:"transcript-reference-fixture",mediaType:"text/plain",precondition:pre(1n)};
  await fixtureRpc(dispatch,rpc.observeCallMedia,knownService,transcriptObservation);
  assert.equal((await listMedia()).find(item=>item.authorizationId===transcript.authorizationId)?.providerArtifactId,transcriptObservation.providerArtifactId);
  // A changed original owner version invalidates the authorization without
  // modifying original Consent or pretending the recording has been erased.
  await fixtureRpc(dispatch,ConsentAuthorizationService.method.suppressCommunication,admin,{
    partyId,contactPointId:wrongContact,purpose:"fixture_other_phone_purpose",channel:CommunicationChannel.PHONE,
    authorizationId:"w9-call-media-policy-change-"+randomUUID(),jurisdiction:"eu",precondition:pre(),
  });
  const restricted=(await listMedia()).find(item=>item.authorizationId===transcript.authorizationId);
  assert.equal(restricted?.state,MS.RESTRICTED);
  assert.equal(restricted?.providerArtifactId,undefined);
  // A deny on the exact call-reference purpose blocks even an admin's
  // explicit attestation. Use the other verified number so the positive
  // browser fixture is still independent of that deny.
  const deniedCall=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{
    ...first,sourceId:phoneCallSource,providerThreadId:"media-denied-call",participantSourceId:participant,
    providerEventId:"media-denied-call-ended",direction:D.INBOUND,observation:call(K.ENDED,"media-denied-call"),precondition:pre(),
  });
  await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,{threadId:deniedCall.body.threadId,partyId,contactPointId,precondition:pre(await version(deniedCall.body.threadId))});
  await fixtureRpc(dispatch,ConsentAuthorizationService.method.suppressCommunication,admin,{
    partyId,contactPointId,purpose:"call_media_reference",channel:CommunicationChannel.PHONE,
    authorizationId:"w9-call-media-deny-"+randomUUID(),jurisdiction:"eu",precondition:pre(),
  });
  assert.equal((await fixtureRpcError(dispatch,rpc.authorizeCallMedia,admin,{...mediaGrant,authorizationId:"denied-media",
    threadId:deniedCall.body.threadId,recordId:deniedCall.body.recordId,precondition:pre()})).status,403);
  const browserMedia={...mediaGrant,authorizationId:"w9-call-browser-media",precondition:pre()};
  await fixtureRpc(dispatch,rpc.authorizeCallMedia,admin,browserMedia);
  await fixtureRpc(dispatch,rpc.observeCallMedia,knownService,{...mediaObservation,authorizationId:browserMedia.authorizationId,
    providerEventId:"browser-media-event",providerArtifactId:"browser-media-reference-fixture",precondition:pre(1n)});
  const readSnapshot=await snapshot();
  const mediaPage=await fixtureRpc(dispatch,rpc.listCallMedia,viewer,{threadId:mediaThreadId,recordId:mediaRecordId,page:{pageSize:1}});
  assert.equal(mediaPage.body.references.length,1);assert.ok(mediaPage.body.pageInfo?.nextPageToken);
  assert.equal((await fixtureRpc(dispatch,rpc.listCallMedia,viewer,{threadId:mediaThreadId,recordId:mediaRecordId,page:{pageSize:1,pageToken:mediaPage.body.pageInfo.nextPageToken}})).body.references.length,1);
  assert.deepEqual(await snapshot(),readSnapshot);
  console.log(JSON.stringify({event:"crm.native-call-media-reference",result:"PASS",explicit_reader:true,revocation:true,policy_version_fence:true,opaque_metadata_only:true,physical_file:false}));
  console.log(JSON.stringify({event:"crm.native-phone-timeline",result:"PASS",correlated_provider_id:true,exact_alias:true,search_original_and_provider:true,individual_read:true,case_owner_unchanged:true,physical_provider:false}));
  console.log(JSON.stringify({event:"crm.native-sms-reply",result:"PASS",verified_contact_fixture:true,grant_revoke_zero_begin:true,consent_after_queue_zero_begin:true,one_shot_payload:true,disabled_source_recovery:true,physical_provider:false}));
  // P379: multiple original message/call records in the same explicitly
  // grouped provider thread. A later status must not change its participant.
  for(const groupChannel of [C.SMS,C.TELEPHONY] as const){
    const groupSource="w10-p379-phone-"+groupChannel;
    const intakeQueue=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId})).body.case!.queueId;
    const groupRegistration={...register,sourceId:groupSource,channel:groupChannel,label:"P379 phone group "+groupChannel,autoCaseQueueId:intakeQueue,precondition:pre()};
    assert.equal((await fixtureRpcError(dispatch,rpc.registerPhoneSource,admin,{...groupRegistration,sourceId:"p378-invalid-"+groupChannel,autoCaseQueueId:"missing-queue",precondition:pre()})).status,400);
    await fixtureRpc(dispatch,rpc.registerPhoneSource,admin,groupRegistration);
    assert.equal((await fixtureRpc(dispatch,rpc.registerPhoneSource,admin,groupRegistration)).body.receipt?.replayed,true);
    assert.equal((await fixtureRpc(dispatch,rpc.listPhoneSources,viewer,{sourceId:groupSource,page:{pageSize:1}})).body.sources[0]?.autoCaseQueueId,intakeQueue);
    const groupObservation=(id:string)=>groupChannel===C.SMS
      ?{case:"sms" as const,value:{providerMessageId:id,status:S.DELIVERED,body:"Same group text"}}
      :{case:"call" as const,value:{providerCallId:id,status:K.ENDED}};
    const groupFirst={...first,sourceId:groupSource,groupConversation:true,providerThreadId:"group-1",
      participantSourceId:"+12025550123",providerEventId:"group-first",direction:D.INBOUND,observation:groupObservation("leg-1"),precondition:pre()};
    const a=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,groupFirst);
    const groupSecond={...groupFirst,participantSourceId:"+12025550124",providerEventId:"group-second",observation:groupObservation("leg-2"),precondition:pre()};
    const b=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,groupSecond);
    assert.equal(b.body.autoCaseId,undefined,"An unlinked participant is not an inferred Party");
    const groupId=a.body.threadId;
    assert.equal(b.body.threadId,groupId);assert.notEqual(b.body.recordId,a.body.recordId);
    assert.equal((await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,groupSecond)).body.receipt?.replayed,true);
    assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...groupFirst,participantSourceId:groupSecond.participantSourceId,
      providerEventId:"bad-participant-revision",providerRevision:2n,precondition:pre(1n)})).status,409);
    assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...groupFirst,groupConversation:false,
      providerEventId:"bad-mode",observation:groupObservation("leg-3"),precondition:pre()})).status,409);
    const other=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...groupFirst,providerThreadId:"group-2",providerEventId:"other-group",precondition:pre()});
    assert.notEqual(other.body.threadId,groupId);
    const groupPage=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,page:{pageSize:1}})).body;
    assert.ok(groupPage.pageInfo?.nextPageToken);
    const groupTail=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,page:{pageSize:1,pageToken:groupPage.pageInfo.nextPageToken}})).body;
    const records=[...groupPage.records,...groupTail.records];
    assert.deepEqual(new Set(records.map(r=>r.observedParticipantSourceId)),new Set([groupFirst.participantSourceId,groupSecond.participantSourceId]));
    assert.equal(records.find(r=>r.recordId===a.body.recordId)?.observedParticipantSourceId,groupFirst.participantSourceId);
    assert.equal(records.find(r=>r.recordId===b.body.recordId)?.observedParticipantSourceId,groupSecond.participantSourceId);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listPhoneRecords,admin,{threadId:groupId,page:{pageSize:2}})).body.records,records);
    assert.equal((await fixtureRpcError(dispatch,rpc.listPhoneRecords,tenantB,{threadId:groupId})).status,404);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:other.body.threadId,recordId:a.body.recordId})).body.records,[]);
    const projected=(await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId:groupId})).body.thread;
    assert.equal(projected?.groupConversation,true);assert.equal(projected?.partyId,undefined);assert.equal(projected?.canQueueSmsReply,false);
    assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,admin,{threadId:groupId,partyId,contactPointId,precondition:pre(2n)})).status,403);
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,admin,{threadId:groupId,target:{case:"caseId",value:caseId},precondition:pre(2n)})).status,403);
    if(groupChannel===C.SMS){
      assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,{threadId:groupId,replyId:"w10-phone-group-denied",threadVersion:2n,body:"Not a private recipient",precondition:pre()})).status,403);
    }
    const groupLink={threadId:groupId,partyId,contactPointId:wrongContact,participantSourceId:groupSecond.participantSourceId,precondition:pre(2n)};
    assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,viewer,groupLink)).status,403);
    assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,admin,{...groupLink,threadId:other.body.threadId,precondition:pre(1n)})).status,403);
    assert.equal((await fixtureRpcError(dispatch,rpc.linkPhoneParticipant,admin,{...groupLink,contactPointId})).status,403);
    const groupLinked=await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,groupLink);
    assert.equal(groupLinked.body.receipt?.resourceVersion,3n);
    assert.equal((await fixtureRpc(dispatch,rpc.linkPhoneParticipant,admin,groupLink)).body.receipt?.replayed,true);
    const linkedRecords=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,page:{pageSize:25}})).body.records;
    assert.equal(linkedRecords.find(r=>r.recordId===b.body.recordId)?.linkedContactPointId,wrongContact);
    assert.equal(linkedRecords.find(r=>r.recordId===b.body.recordId)?.linkedPartyId,partyId);
    assert.equal(linkedRecords.find(r=>r.recordId===a.body.recordId)?.linkedPartyId,undefined);
    assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId:groupId})).body.thread?.partyId,undefined);
    assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId:other.body.threadId})).body.thread?.version,1n);
    const groupInbox=(await fixtureRpc(dispatch,inbox,viewer,{partyId,search:"P379 phone group "+groupChannel,page:{pageSize:25}})).body.entries;
    assert.equal(groupInbox.length,1);
    assert.equal(groupInbox[0]?.target.value,groupId);
    assert.equal(groupInbox[0]?.partyId,undefined);
    assert.equal((await fixtureRpc(dispatch,inbox,tenantB,{partyId,search:"P379 phone group "+groupChannel,page:{pageSize:25}})).body.entries.length,0);
    if(groupChannel===C.SMS){
      const groupHits=[];
      let groupCursor="";
      do{
        const found=await fixtureRpc(dispatch,inbox,viewer,{partyId,contentQuery:"Same group text",page:{pageSize:100,pageToken:groupCursor}});
        groupHits.push(...found.body.entries.filter(e=>e.target.case==="smsThreadId"&&e.target.value===groupId));
        groupCursor=found.body.pageInfo?.nextPageToken??"";
      }while(groupCursor);
      assert.equal(groupHits.length,1);
      assert.equal(groupHits[0]?.phoneRecordId,b.body.recordId);
      assert.equal(groupHits[0]?.partyId,partyId);
    }
    const groupCase={threadId:groupId,participantSourceId:groupSecond.participantSourceId,target:{case:"caseId" as const,value:caseId},precondition:pre(3n)};
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,viewer,groupCase)).status,403);
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneCaseLink,admin,{...groupCase,participantSourceId:groupFirst.participantSourceId})).status,403);
    assert.equal((await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,groupCase)).body.receipt?.resourceVersion,4n);
    assert.equal((await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,groupCase)).body.receipt?.replayed,true);
    const caseRecords=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,page:{pageSize:25}})).body.records;
    assert.equal(caseRecords.find(r=>r.recordId===b.body.recordId)?.linkedCaseId,caseId);
    assert.equal(caseRecords.find(r=>r.recordId===a.body.recordId)?.linkedCaseId,undefined);
    assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId:groupId})).body.thread?.caseId,undefined);
    assert.equal((await fixtureRpc(dispatch,rpc.setPhoneCaseLink,admin,{...groupCase,target:{case:"clear",value:{}},precondition:pre(4n)})).body.receipt?.resourceVersion,5n);
    assert.equal((await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,page:{pageSize:25}})).body.records.find(r=>r.recordId===b.body.recordId)?.linkedCaseId,undefined);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_phone_events WHERE tenant=? AND thread_id=?","tenant-a",groupId),[{n:2}]);
    if(groupChannel===C.SMS){
      await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,{...grant,sourceId:groupSource,precondition:pre()});
      await fixtureRpc(dispatch,rpc.assignPhoneThread,admin,{threadId:groupId,employeeIdentity,precondition:pre(await version(groupId))});
      const authorized=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,page:{pageSize:25}})).body.records;
      assert.equal(authorized.find(r=>r.recordId===b.body.recordId)?.canQueueAddressedReply,true);
      assert.equal(authorized.find(r=>r.recordId===a.body.recordId)?.canQueueAddressedReply,false);
      assert.equal((await fixtureRpc(dispatch,rpc.getPhoneThread,viewer,{threadId:groupId})).body.thread?.canQueueSmsReply,false);
      const addressed={threadId:groupId,participantSourceId:groupSecond.participantSourceId,replyId:"p379-addressed-sms",
        threadVersion:await version(groupId),body:"P379 private group recipient",precondition:pre()};
      assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,{...addressed,participantSourceId:groupFirst.participantSourceId})).status,403);
      assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,{threadId:addressed.threadId,replyId:addressed.replyId,threadVersion:addressed.threadVersion,body:addressed.body,precondition:addressed.precondition})).status,403);
      assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,admin,addressed)).status,403);
      assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,tenantB,addressed)).status,404);
      await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,addressed);
      const addressedPolicy=(await sql("SELECT revision,json_extract(revision,'$[1][0]') valid_from,json_extract(revision,'$[1][1]') expired FROM crm_sms_recipient_policy WHERE tenant=? AND thread_id=? AND participant_source_id=?","tenant-a",groupId,groupSecond.participantSourceId))[0];
      assert.ok(addressedPolicy);assert.equal(addressedPolicy.valid_from,1);assert.equal(addressedPolicy.expired,0);
      assert.deepEqual(await sql("SELECT policy_revision FROM crm_sms_replies WHERE tenant=? AND reply_id=?","tenant-a",addressed.replyId),[{policy_revision:addressedPolicy.revision}]);
      assert.equal((await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,addressed)).body.receipt?.replayed,true);
      assert.equal((await fixtureRpcError(dispatch,rpc.queueSmsReply,viewer,{...addressed,participantSourceId:groupFirst.participantSourceId})).status,409);
      const startGroup=begin(addressed.replyId);
      const groupAttempts=await preferenceAttempts();
      await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,{...grant,sourceId:groupSource,enabled:false,precondition:pre(1n)});
      assert.equal((await fixtureRpcError(dispatch,rpc.transitionSmsReply,knownService,startGroup)).status,403);
      assert.equal(await preferenceAttempts(),groupAttempts);
      await fixtureRpc(dispatch,rpc.transitionSmsReply,viewer,cancel(addressed.replyId));
      await fixtureRpc(dispatch,rpc.setSmsReplyGrant,admin,{...grant,sourceId:groupSource,enabled:true,precondition:pre(2n)});
      const nextAddressed={...addressed,replyId:"p379-addressed-sms-confirmed",threadVersion:await version(groupId),precondition:pre()};
      await fixtureRpc(dispatch,rpc.queueSmsReply,viewer,nextAddressed);
      const nextStart=begin(nextAddressed.replyId);
      const groupPermit=await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,nextStart);
      assert.equal(groupPermit.body.permit?.recipientE164,groupSecond.participantSourceId);
      assert.equal(groupPermit.body.permit?.body,nextAddressed.body);
      assert.equal((await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,nextStart)).body.permit,undefined);
      assert.equal(await preferenceAttempts(),groupAttempts+1);
      const groupConfirm={replyId:nextAddressed.replyId,transition:{case:"confirm" as const,value:{providerReceiptId:"p379-addressed-receipt",providerMessageId:"p379-addressed-message"}},precondition:pre(2n)};
      await fixtureRpc(dispatch,rpc.transitionSmsReply,knownService,groupConfirm);
      const groupDelivery={...groupSecond,direction:D.OUTBOUND,providerEventId:"p379-addressed-delivery",observation:groupObservation("p379-addressed-message"),precondition:pre()};
      assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,{...groupDelivery,participantSourceId:groupFirst.participantSourceId})).status,409);
      const delivery=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,groupDelivery);
      assert.equal(delivery.body.autoCaseId,undefined,"Outbound status does not create a Case");
      const exact=(await fixtureRpc(dispatch,rpc.listPhoneTimeline,viewer,{threadId:groupId,entryId:delivery.body.recordId,page:{pageSize:1}})).body.entries[0];
      assert.equal(exact?.value.case,"smsReply");
      if(exact?.value.case!=="smsReply")throw new Error("Missing addressed reply");
      assert.equal(exact.value.value.reply?.participantSourceId,groupSecond.participantSourceId);
      assert.equal(exact.value.value.providerObservation?.recordId,delivery.body.recordId);
      assert.equal((await fixtureRpc(dispatch,rpc.listSmsReplies,knownService,{threadId:groupId,page:{pageSize:25}})).body.replies.find(r=>r.replyId===nextAddressed.replyId)?.body,undefined);
      console.log(JSON.stringify({event:"crm.wave10.p379-addressed-sms",result:"PASS",exact_recipient:true,grant_revoke_zero_begin:true,one_shot:true,provider_correlation:true,physical_provider:false}));
    }
    const incoming={...groupSecond,providerEventId:"p378-incoming-"+groupChannel,
      observation:groupObservation("p378-record-"+groupChannel),precondition:pre()};
    const auto=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,incoming);
    assert.ok(auto.body.autoCaseId);assert.ok(auto.body.autoCaseOriginalRequestId);
    assert.equal(auto.body.autoCaseOriginalRequestId,auto.body.receipt?.originalRequestId,"Case correlation is the original signed source request");
    const autoCaseId=auto.body.autoCaseId!;
    const createdCase=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId:autoCaseId})).body.case;
    assert.equal(createdCase?.partyId,partyId);assert.equal(createdCase?.queueId,intakeQueue);
    assert.equal(createdCase?.version,1n);assert.equal(createdCase?.description,"");
    const repeated=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,incoming);
    assert.equal(repeated.body.autoCaseId,autoCaseId);
    assert.equal(repeated.body.autoCaseOriginalRequestId,auto.body.autoCaseOriginalRequestId);
    const alias=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...incoming,precondition:pre()});
    assert.equal(alias.body.autoCaseId,autoCaseId);
    assert.equal(alias.body.autoCaseOriginalRequestId,auto.body.autoCaseOriginalRequestId);
    const revised=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...incoming,
      providerEventId:"p378-revised-"+groupChannel,providerRevision:2n,precondition:pre(1n)});
    assert.equal(revised.body.recordId,auto.body.recordId);
    assert.equal(revised.body.autoCaseId,autoCaseId);
    assert.equal(revised.body.autoCaseOriginalRequestId,auto.body.autoCaseOriginalRequestId);
    const read=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,recordId:auto.body.recordId,page:{pageSize:1}})).body.records[0];
    assert.equal(read?.autoCaseId,autoCaseId);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_source_id=? AND communication_record_id=?","tenant-a",groupSource,auto.body.recordId),[{n:1}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_events WHERE tenant=? AND case_id=?","tenant-a",autoCaseId),[{n:1}]);
    const disableIntake={sourceId:groupSource,enabled:true,autoCaseQueueId:"",precondition:pre(1n)};
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneSourceEnabled,viewer,disableIntake)).status,403);
    assert.equal((await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,disableIntake)).body.receipt?.resourceVersion,2n);
    assert.equal((await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,disableIntake)).body.receipt?.replayed,true);
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneSourceEnabled,admin,{...disableIntake,autoCaseQueueId:intakeQueue})).status,409);
    const offEvent={...incoming,sourceVersion:2n,providerEventId:"p378-off-"+groupChannel,
      observation:groupObservation("p378-off-record-"+groupChannel),precondition:pre()};
    const disabledRecord=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,offEvent);
    assert.equal(disabledRecord.body.autoCaseId,undefined);
    const enableIntake={sourceId:groupSource,enabled:true,autoCaseQueueId:intakeQueue,precondition:pre(2n)};
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneSourceEnabled,admin,{...enableIntake,autoCaseQueueId:"missing-queue"})).status,400);
    assert.equal((await fixtureRpcError(dispatch,rpc.setPhoneSourceEnabled,admin,{...enableIntake,precondition:pre(1n)})).status,409);
    assert.equal((await fixtureRpc(dispatch,rpc.setPhoneSourceEnabled,admin,enableIntake)).body.receipt?.resourceVersion,3n);
    const afterEnable=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...offEvent,sourceVersion:3n,
      providerEventId:"p378-off-revision-"+groupChannel,providerRevision:2n,precondition:pre(1n)});
    assert.equal(afterEnable.body.recordId,disabledRecord.body.recordId);
    assert.equal(afterEnable.body.autoCaseId,undefined,"New config must not reclassify the old record");
    const fresh=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,{...incoming,sourceVersion:3n,
      providerEventId:"p378-on-"+groupChannel,observation:groupObservation("p378-on-record-"+groupChannel),precondition:pre()});
    assert.ok(fresh.body.autoCaseId);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_source_id=?","tenant-a",groupSource),[{n:2}]);
    const recoveryEvent={...incoming,sourceVersion:3n,providerEventId:"p378-recovery-"+groupChannel,
      observation:groupObservation("p378-recovery-record-"+groupChannel),precondition:pre()};
    await sql("CREATE TRIGGER fixture_fail_phone_intake BEFORE INSERT ON crm_support_cases WHEN NEW.communication_channel IN ('sms','telephony') BEGIN SELECT RAISE(ABORT,'fixture Support intake unavailable'); END");
    try{
      assert.equal((await fixtureRpcError(dispatch,rpc.observePhoneEvent,knownService,recoveryEvent)).status,503);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant=? AND source_id=?","tenant-a",groupSource),[{n:1}]);
      await runScheduled();
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant=? AND source_id=?","tenant-a",groupSource),[{n:1}]);
    }finally{await sql("DROP TRIGGER fixture_fail_phone_intake");}
    await runScheduled();await runScheduled();
    const recoveryRecord=String((await sql("SELECT record_id FROM crm_phone_events WHERE tenant=? AND source_id=? AND provider_event_id=?","tenant-a",groupSource,recoveryEvent.providerEventId))[0]?.record_id);
    const recovered=(await fixtureRpc(dispatch,rpc.listPhoneRecords,viewer,{threadId:groupId,recordId:recoveryRecord,page:{pageSize:1}})).body.records[0];
    assert.ok(recovered?.autoCaseId,"Scheduled recovery without source replay");
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_source_id=?","tenant-a",groupSource),[{n:3}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_events WHERE tenant=? AND case_id=?","tenant-a",recovered.autoCaseId),[{n:1}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant=? AND source_id=?","tenant-a",groupSource),[{n:0}]);
    const recoveredReplay=await fixtureRpc(dispatch,rpc.observePhoneEvent,knownService,recoveryEvent);
    assert.equal(recoveredReplay.body.autoCaseId,recovered.autoCaseId);
    assert.equal(recoveredReplay.body.autoCaseOriginalRequestId,recoveredReplay.body.receipt?.originalRequestId,"Recovery preserves original ingress correlation");
    assert.equal(recoveredReplay.body.receipt?.replayed,true);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_phone_events WHERE tenant=? AND source_id=? AND provider_event_id IN ('group-first','group-second') AND intake_contact_version IS NOT NULL","tenant-a",groupSource),[{n:0}]);
    console.log(JSON.stringify({event:"crm.wave10.p378-phone-intake",channel:groupChannel,result:"PASS",original_case_owner:true,one_case_per_record:true,status_replay:true,versioned_configuration:true,no_retroactive_case:true,scheduled_recovery:true,physical_provider:false}));
  }
  console.log(JSON.stringify({event:"crm.wave10.p379-phone-group",result:"PASS",sms:true,call_legs:true,immutable_participant:true,distinct_threads:true,scoped_read:true,individual_effects_denied:true,physical_provider:false}));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-phone-channel-observations",result:"PASS",signed_source:true,sms_status:true,call_lifecycle:true,out_of_order:true,replay_receipt:true,encrypted_sms:true,atomic_rollback:true,common_inbox:true,physical_provider:false}));
}
