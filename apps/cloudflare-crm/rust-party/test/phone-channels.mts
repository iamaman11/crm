import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {PhoneChannelsService,PhoneChannel as C,PhoneDirection as D,SmsProviderStatus as S,CallProviderStatus as K,PhoneObservationDisposition as O} from "../../../../packages/client/gen/crm/communications/v2/phone_channels_pb.js";
import {TelegramInboxService} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export const phoneSmsSource="w9-sms-fixture";
export const phoneCallSource="w9-call-fixture";
export const phoneSmsLabel="W9D SMS fixture";
export const phoneCallLabel="W9D call fixture";
export const phoneBody="W9D isolated SMS searchable phrase";

type Fixture={
  dispatch:RpcDispatch;sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;unknownService:string;
};
const pre=(expectedVersion?:bigint)=>expectedVersion===undefined?{idempotencyKey:randomUUID()}:{idempotencyKey:randomUUID(),expectedVersion};

export async function verifyPhoneChannels({dispatch,sql,admin,viewer,tenantB,knownService,unknownService}:Fixture){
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
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-phone-channel-observations",result:"PASS",signed_source:true,sms_status:true,call_lifecycle:true,out_of_order:true,replay_receipt:true,encrypted_sms:true,atomic_rollback:true,common_inbox:true,physical_provider:false}));
}
