import {CommunicationPreferencesService,PreferenceChannel as PC,PreferenceMode as PM} from "../../../../packages/client/gen/crm/communications/v2/communication_preferences_pb.js";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {WebChatService,WebChatHandling as H,WebChatMessageOrigin as O,WebChatReplyState as S,type WebChatTimelineEntry} from "../../../../packages/client/gen/crm/communications/v2/web_chat_pb.js";
import {ContactPointService,ContactPointKind} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {ConsentAuthorizationService,CommunicationChannel,EvaluationReason} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {AutomationActionKind,AutomationRunStatus,AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {TelegramInboxService,AttachmentAvailability} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export const webChatFixtureSource="w9-web-chat-fixture";
export const webChatFixtureLabel="W9D website fixture";
export const webChatFixtureBody="W9D fixture transcript searchable phrase";
type Fixture={
  dispatch:RpcDispatch;
  sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  runScheduled:(offsetMs?:number)=>Promise<void>;
  admin:string;viewer:string;tenantB:string;knownService:string;unknownService:string;partyId:string;caseId:string;accountCaseId:string;
};

export async function verifyWebChat({dispatch,sql,runScheduled,admin,viewer,tenantB,knownService,unknownService,partyId,caseId,accountCaseId}:Fixture){
  const rpc=WebChatService.method,sourceId=webChatFixtureSource,siteOrigin="https://web-chat-fixture.example.test";
  const register={sourceId,siteOrigin,label:webChatFixtureLabel,adapterIdentity:"service:ci-fixture.access",
    precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.registerWebChatSource,viewer,register)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerWebChatSource,knownService,register)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerWebChatSource,admin,{...register,siteOrigin:siteOrigin+"/path"})).status,400);
  const registered=await fixtureRpc(dispatch,rpc.registerWebChatSource,admin,register);
  assert.equal(registered.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.registerWebChatSource,admin,register)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerWebChatSource,admin,{...register,label:"Different website"})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.listWebChatSources,viewer,{page:{pageSize:25}})).body.sources[0]?.sourceId,sourceId);
  assert.equal((await fixtureRpc(dispatch,rpc.listWebChatSources,tenantB,{page:{pageSize:25}})).body.sources.length,0);

  const stamp=BigInt(Date.now()-1000)*1000000n;
  type Attachment={providerAttachmentId:string;mediaType:string;sizeBytes?:bigint};
  const image={providerAttachmentId:"image-1",mediaType:"image/png",sizeBytes:1234n};
  const document={providerAttachmentId:"document-1",mediaType:"application/pdf"};
  const message=(id:string,origin:O,body:string,attachments?:Attachment[])=>({case:"message" as const,value:{
    providerMessageId:id,origin,body,...(attachments===undefined?{}:{attachmentObservations:{attachments}}),
  }});
  const first={sourceId,sourceVersion:1n,siteOrigin,providerThreadId:"thread-1",participantSourceId:"visitor-1",
    providerEventId:"event-1",providerSequence:1n,occurredAtUnixNanos:stamp,event:message("message-1",O.VISITOR,webChatFixtureBody,[image,document]),
    precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,admin,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,viewer,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,unknownService,first)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...first,siteOrigin:"https://other.example.test"})).status,403);
  for(const attachments of [[image,image],[{...image,providerAttachmentId:"https://example.test/a"}],
      [{...image,mediaType:"image/png;token=x"}],[{...image,sizeBytes:9223372036854775808n}],
      Array.from({length:33},(_,i)=>({...image,providerAttachmentId:"attachment-"+i}))]){
    assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{
      ...first,event:message("message-1",O.VISITOR,webChatFixtureBody,attachments),
    })).status,400);
  }
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{
    ...first,event:message("message-1",O.VISITOR,"",[]),
  })).status,400);
  const created=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,first);
  const threadId=created.body.threadId;
  assert.ok(threadId.startsWith("web-chat-thread-"));
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,first)).body.receipt?.replayed,true);
  const alias={...first,event:message("message-1",O.VISITOR,webChatFixtureBody,[document,image]),precondition:{idempotencyKey:randomUUID()}};
  const duplicate=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,alias);
  assert.equal(duplicate.body.threadId,threadId);
  assert.equal(duplicate.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  const aliasReceipt=await fixtureRpc(dispatch,rpc.getWebChatMutationReceipt,knownService,{idempotencyKey:alias.precondition.idempotencyKey});
  assert.equal(aliasReceipt.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...alias,providerEventId:"different-alias-event"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...first,event:message("message-1",O.VISITOR,"altered body"),precondition:{idempotencyKey:randomUUID()}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{
    ...first,event:message("message-1",O.VISITOR,webChatFixtureBody,[{...image,sizeBytes:1235n},document]),
    precondition:{idempotencyKey:randomUUID()},
  })).status,409);
  const get=()=>fixtureRpc(dispatch,rpc.getWebChatThread,admin,{threadId});
  assert.equal((await get()).body.thread?.handling,H.BOT);
  assert.equal((await get()).body.thread?.unread,true);
  const handoff={...first,providerEventId:"event-3",providerSequence:3n,event:{case:"handoff" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  const transfer=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,handoff);
  assert.equal(transfer.body.receipt?.resourceVersion,2n);
  assert.equal((await get()).body.thread?.handling,H.WAITING_FOR_HUMAN);
  const delayed={...first,providerEventId:"event-2",providerSequence:2n,event:message("message-2",O.BOT,"Earlier bot response",[]),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,delayed);
  assert.equal((await get()).body.thread?.latestProviderSequence,3n);
  assert.equal((await get()).body.thread?.handling,H.WAITING_FOR_HUMAN);
  const botAfter={...first,providerEventId:"event-4",providerSequence:4n,event:message("message-4",O.BOT,"Late unauthorized bot"),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}};
  assert.ok([409,503].includes((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,botAfter)).status));
  assert.equal((await get()).body.thread?.version,3n);
  const spoof={...botAfter,participantSourceId:"another-visitor",event:message("message-4",O.VISITOR,"Different participant")};
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,spoof)).status,409);
  const assign={threadId,employeeIdentity:"native-a@example.test",precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.assignWebChatThread,viewer,assign)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.assignWebChatThread,knownService,assign)).status,403);
  const assigned=await fixtureRpc(dispatch,rpc.assignWebChatThread,admin,assign);
  assert.equal(assigned.body.receipt?.resourceVersion,4n);
  assert.equal((await fixtureRpc(dispatch,rpc.assignWebChatThread,admin,assign)).body.receipt?.replayed,true);
  assert.equal((await get()).body.thread?.handling,H.HUMAN);
  const read={threadId,precondition:{idempotencyKey:randomUUID(),expectedVersion:4n}};
  assert.equal((await fixtureRpc(dispatch,rpc.markWebChatThreadRead,admin,read)).body.receipt?.resourceVersion,5n);
  assert.equal((await get()).body.thread?.unread,false);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId})).body.thread?.unread,true);
  const next={...first,providerEventId:"event-4",providerSequence:4n,event:message("message-4",O.VISITOR,"",[{providerAttachmentId:"only-attachment",mediaType:"audio/ogg",sizeBytes:0n}]),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:5n}};
  await sql("CREATE TRIGGER fixture_web_chat_audit_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.web_chat.observe' BEGIN SELECT RAISE(ABORT,'FIXTURE_WEB_CHAT_AUDIT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,next)).status,503);
    assert.equal((await get()).body.thread?.version,5n);
    assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_web_chat_events WHERE tenant='tenant-a' AND provider_event_id='event-4'"),[{n:0}]);
    assert.equal((await fixtureRpc(dispatch,rpc.getWebChatMutationReceipt,knownService,{idempotencyKey:next.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_web_chat_audit_rollback");}
  const saved=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,next);
  assert.equal(saved.body.receipt?.resourceVersion,6n);
  assert.equal((await get()).body.thread?.unread,true);
  const recovery=await fixtureRpc(dispatch,rpc.getWebChatMutationReceipt,knownService,{idempotencyKey:next.precondition.idempotencyKey});
  assert.equal(recovery.body.resourceId,threadId);
  assert.equal(recovery.body.confirmedMutation?.originalRequestId,saved.body.receipt?.requestId);
  const other=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,{...first,providerThreadId:"thread-2",
    participantSourceId:"visitor-2",providerEventId:"other-event",precondition:{idempotencyKey:randomUUID()}});
  assert.notEqual(other.body.threadId,threadId);
  const collision=(eventId:string)=>({...next,providerEventId:eventId,providerSequence:5n,event:message(eventId,O.VISITOR,"Concurrent question"),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:6n}});
  const races=await Promise.all([dispatchFixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,collision("race-a")),
    dispatchFixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,collision("race-b"))]);
  assert.equal(races.filter(row=>row.status===200).length,1);
  assert.ok(races.every(row=>[200,409,503].includes(row.status)));
  assert.equal((await get()).body.thread?.version,7n);
  const viewerRead={threadId,precondition:{idempotencyKey:randomUUID(),expectedVersion:7n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.markWebChatThreadRead,knownService,viewerRead)).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.markWebChatThreadRead,viewer,viewerRead)).body.receipt?.resourceVersion,8n);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId})).body.thread?.unread,false);
  assert.equal((await get()).body.thread?.unread,true,"another employee's read cannot clear my unread position");
  const reassignment={...assign,employeeIdentity:"native-viewer@example.test",precondition:{idempotencyKey:randomUUID(),expectedVersion:8n}};
  assert.equal((await fixtureRpc(dispatch,rpc.assignWebChatThread,admin,reassignment)).body.receipt?.resourceVersion,9n);
  assert.equal((await get()).body.thread?.assignedIdentity,"native-viewer@example.test");

  const snapshot=async()=>await sql("SELECT (SELECT COUNT(*) FROM crm_web_chat_events WHERE tenant='tenant-a') AS events,(SELECT COUNT(*) FROM crm_web_chat_receipts WHERE tenant='tenant-a') AS receipts,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'communications.web_chat.%') AS audits");
  const before=await snapshot();
  const threads=await fixtureRpc(dispatch,rpc.listWebChatThreads,viewer,{sourceId,page:{pageSize:1}});
  assert.equal(threads.body.threads.length,1);
  assert.ok(threads.body.pageInfo?.nextPageToken);
  const more=await fixtureRpc(dispatch,rpc.listWebChatThreads,viewer,{sourceId,page:{pageSize:1,pageToken:threads.body.pageInfo.nextPageToken}});
  assert.equal(more.body.threads.length,1);
  assert.notEqual(more.body.threads[0]?.threadId,threads.body.threads[0]?.threadId);
  const page=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,page:{pageSize:2}});
  assert.deepEqual(page.body.entries.map(e=>e.providerSequence),[1n,2n]);
  assert.ok(page.body.pageInfo?.nextPageToken);
  const tail=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,page:{pageSize:25,pageToken:page.body.pageInfo.nextPageToken}});
  assert.deepEqual(tail.body.entries.map(e=>e.providerSequence),[3n,4n,5n]);
  assert.equal(tail.body.entries[0]?.entry.case,"handoff");
  assert.deepEqual([...page.body.entries,...tail.body.entries].map(e=>e.observedParticipantSourceId),Array(5).fill(first.participantSourceId));
  const observed=page.body.entries[0];
  assert.equal(observed?.attachmentMetadataObserved,true);
  assert.deepEqual(observed?.attachments.map(item=>item.providerAttachmentId),["document-1","image-1"]);
  assert.ok(observed?.attachments.every(item=>item.sourceEntryId===observed.entryId&&item.availability===AttachmentAvailability.METADATA_ONLY));
  assert.equal(observed?.attachments[0]?.sizeBytes,undefined);
  assert.equal(observed?.attachments[1]?.sizeBytes,1234n);
  assert.equal(page.body.entries[1]?.attachmentMetadataObserved,true);
  assert.deepEqual(page.body.entries[1]?.attachments,[]);
  assert.equal(tail.body.entries[0]?.attachmentMetadataObserved,false);
  const only=tail.body.entries[1];
  assert.equal(only?.entry.case==="message"?only.entry.value.body:undefined,"");
  assert.equal(only?.attachments[0]?.providerAttachmentId,"only-attachment");
  assert.equal(only?.attachments[0]?.sizeBytes,0n);
  assert.equal(tail.body.entries[2]?.attachmentMetadataObserved,false);
  const otherEntry=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:other.body.threadId,page:{pageSize:1}})).body.entries[0];
  assert.equal(otherEntry?.observedParticipantSourceId,"visitor-2");
  const otherAttachments=otherEntry?.attachments;
  assert.equal(otherAttachments?.length,2);
  assert.notEqual(otherAttachments?.[0]?.attachmentId,observed?.attachments[0]?.attachmentId);
  const exactAttachmentRead=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,entryId:observed!.entryId,page:{pageSize:1}});
  assert.deepEqual(exactAttachmentRead.body.entries[0]?.attachments,observed?.attachments);
  assert.equal((await fixtureRpcError(dispatch,rpc.listWebChatTimeline,tenantB,{threadId,entryId:observed!.entryId,page:{pageSize:1}})).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:other.body.threadId,entryId:observed!.entryId,page:{pageSize:1}})).body.entries,[],
    "An exact attachment source ID cannot be transplanted into another thread");
  assert.equal((await fixtureRpcError(dispatch,rpc.getWebChatThread,tenantB,{threadId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.listWebChatTimeline,tenantB,{threadId,page:{pageSize:25}})).status,404);
  const inbox=TelegramInboxService.method.listChannelInbox;
  const metadata=await fixtureRpc(dispatch,inbox,viewer,{search:webChatFixtureLabel,page:{pageSize:25}});
  assert.equal(metadata.body.entries.filter(e=>e.target.case==="webChatThreadId").length,2);
  const hits=[];
  let cursor="";
  do{
    const found=await fixtureRpc(dispatch,inbox,viewer,{contentQuery:webChatFixtureBody,page:{pageSize:100,pageToken:cursor}});
    hits.push(...found.body.entries.filter(e=>e.target.case==="webChatThreadId"));
    cursor=found.body.pageInfo?.nextPageToken??"";
  }while(cursor);
  assert.equal(hits.length,2);
  const exact=hits.find(e=>e.target.value===threadId);
  assert.ok(exact?.webChatEntryId);
  const hit=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,entryId:exact.webChatEntryId,page:{pageSize:1}});
  assert.equal(hit.body.entries[0]?.entry.case,"message");
  assert.equal((await fixtureRpc(dispatch,inbox,tenantB,{search:webChatFixtureLabel,page:{pageSize:25}})).body.entries.length,0);
  assert.deepEqual(await snapshot(),before,"read paths must not mutate");
  const stored=await sql("SELECT body_ciphertext,nonce,key_version,payload_digest,attachments_json FROM crm_web_chat_events WHERE tenant='tenant-a' AND provider_event_id='event-1'");
  assert.equal(stored.length,1);
  assert.ok(stored[0]?.body_ciphertext);
  assert.equal(JSON.stringify(stored).includes(webChatFixtureBody),false);
  assert.deepEqual(JSON.parse(String(stored[0]?.attachments_json)),[
    {provider_attachment_id:"document-1",media_type:"application/pdf",size_bytes:null},
    {provider_attachment_id:"image-1",media_type:"image/png",size_bytes:"1234"},
  ]);
  console.log(JSON.stringify({event:"crm.native-web-chat-attachments",result:"PASS",atomic_ingress:true,canonical_replay:true,attachment_only:true,known_empty:true,unobserved:true,exact_source_scope:true,copied_link_tenant_denial:true,wrong_thread_denied:true,physical_file:false}));

  // Outbound intents are distinct from inbound observations and from actual
  // provider delivery. No test dispatches an external HTTP request.
  const employeeIdentity="native-viewer@example.test";
  const currentThread=async()=>(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId})).body.thread;
  const version=async()=>{const thread=await currentThread();assert.ok(thread);return thread.version;};
  const createReply=(replyId:string,threadVersion:bigint,body="W9D staff support reply")=>({
    replyId,threadId,threadVersion,body,precondition:{idempotencyKey:randomUUID()},
  });
  const replyInput=createReply("w9-reply-revoked",9n);
  assert.equal((await currentThread())?.canQueueReply,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,replyInput)).status,403);
  const grant={sourceId,employeeIdentity,enabled:true,precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatReplyGrant,viewer,grant)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatReplyGrant,knownService,grant)).status,403);
  const granted=await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,grant);
  assert.equal(granted.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,grant)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,rpc.listWebChatReplyGrants,admin,{sourceId,page:{pageSize:25}})).body.grants[0]?.employeeIdentity,employeeIdentity);
  assert.equal((await fixtureRpcError(dispatch,rpc.listWebChatReplyGrants,viewer,{sourceId,page:{pageSize:25}})).status,403);
  assert.equal((await currentThread())?.canQueueReply,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,admin,replyInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,knownService,replyInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,tenantB,replyInput)).status,404);
  const queued=await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,replyInput);
  assert.equal(queued.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,replyInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,{...replyInput,body:"different body"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,createReply("w9-reply-overlap",await version()))).status,409);
  const replies=()=>fixtureRpc(dispatch,rpc.listWebChatReplies,viewer,{threadId,page:{pageSize:25}});
  const findReply=async(id:string)=>(await replies()).body.replies.find(item=>item.replyId===id);
  assert.equal((await findReply(replyInput.replyId))?.state,S.QUEUED);
  assert.equal((await findReply(replyInput.replyId))?.body,replyInput.body);
  const grantToggle=(enabled:boolean,version:bigint)=>({...grant,enabled,precondition:{idempotencyKey:randomUUID(),expectedVersion:version}});
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,grantToggle(false,1n));
  const begin=(replyId:string,version=1n)=>({replyId,transition:{case:"begin" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:version}});
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,begin(replyInput.replyId))).status,403);
  assert.equal((await findReply(replyInput.replyId))?.state,S.QUEUED);
  const cancel=(replyId:string,version=1n)=>({replyId,transition:{case:"cancel" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:version}});
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,cancel(replyInput.replyId));
  assert.equal((await findReply(replyInput.replyId))?.state,S.CANCELLED);
  assert.equal((await currentThread())?.canQueueReply,false);
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,grantToggle(true,2n));

  const confirmInput=createReply("w9-reply-confirmed",await version(),"W9D confirmed employee reply unique phrase");
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,confirmInput);
  const start=begin(confirmInput.replyId);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,viewer,start)).status,403);
  const started=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,start);
  assert.equal(started.body.mayInvokeProvider,true);
  assert.equal(started.body.receipt?.resourceVersion,2n);
  assert.equal(started.body.permit?.replyId,confirmInput.replyId);
  assert.equal(started.body.permit?.sourceId,sourceId);
  assert.equal(started.body.permit?.providerThreadId,first.providerThreadId);
  assert.equal(started.body.permit?.participantSourceId,first.participantSourceId);
  assert.equal(started.body.permit?.body,confirmInput.body);
  const repeatedStart=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,start);
  assert.equal(repeatedStart.body.mayInvokeProvider,false);
  assert.equal(repeatedStart.body.permit,undefined);
  const unknown={replyId:confirmInput.replyId,transition:{case:"markUnknown" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,unknown);
  assert.equal((await findReply(confirmInput.replyId))?.state,S.UNKNOWN);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,begin(confirmInput.replyId,3n))).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,viewer,cancel(confirmInput.replyId,3n))).status,409);
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,grantToggle(false,3n));
  const disableForRecovery={sourceId,enabled:false,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,disableForRecovery);
  const confirm={replyId:confirmInput.replyId,transition:{case:"confirm" as const,value:{
    providerReceiptId:"fixture-provider-original-receipt",providerMessageId:"fixture-provider-staff-message",
  }},precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,viewer,confirm)).status,403);
  const confirmed=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,confirm);
  assert.equal(confirmed.body.mayInvokeProvider,false);
  assert.equal(confirmed.body.permit,undefined);
  assert.equal(confirmed.body.receipt?.resourceVersion,4n);
  assert.equal((await findReply(confirmInput.replyId))?.state,S.CONFIRMED);
  assert.equal((await findReply(confirmInput.replyId))?.employeeIdentity,employeeIdentity);
  assert.equal((await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,confirm)).body.receipt?.replayed,true);
  const proof=await fixtureRpc(dispatch,rpc.getWebChatMutationReceipt,knownService,{idempotencyKey:confirm.precondition.idempotencyKey});
  assert.equal(proof.body.confirmedMutation?.originalRequestId,confirmed.body.receipt?.requestId);
  // Revoked source cannot begin or ingress, but an already-started result
  // must not disappear. Reenable is explicit and uses a new generation.
  const reenabled=await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,{sourceId,enabled:true,precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}});
  const currentSourceVersion=reenabled.body.receipt?.resourceVersion;
  assert.equal(currentSourceVersion,3n);
  assert.ok(currentSourceVersion);
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,grantToggle(true,4n));
  const rejectedInput=createReply("w9-reply-rejected",await version(),"W9D fixture rejected reply");
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,rejectedInput);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,begin(rejectedInput.replyId));
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,{replyId:rejectedInput.replyId,
    transition:{case:"reject",value:{providerReceiptId:"fixture-provider-rejection"}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}});
  assert.equal((await findReply(rejectedInput.replyId))?.state,S.REJECTED);
  assert.equal((await fixtureRpcError(dispatch,rpc.listWebChatReplies,tenantB,{threadId,page:{pageSize:25}})).status,404);

  // The frozen ContactPoint owner currently verifies email via Access.
  // Seed the already-verified messaging endpoint ONLY in the isolated
  // signed runtime fixture; no production API claims external proof.
  const hash=createHash("sha256");
  for(const field of ["tenant-a",sourceId,"visitor-1"]){
    const value=Buffer.from(field),size=Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(value.length));hash.update(size);hash.update(value);
  }
  const endpoint="webchat:participant-"+hash.digest("hex");
  const contactPointId="w9-webchat-contact-"+randomUUID();
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId,partyId,
    kind:ContactPointKind.MESSAGING,value:endpoint,preferred:false,
    validFrom:{seconds:1577836800n,nanos:0},validUntil:{seconds:4070908800n,nanos:0},precondition:{idempotencyKey:randomUUID()}});
  // Queue under the anonymous inbound-support authority, then establish
  // a CRM contact through the original signed link operation. The old
  // queued effect must not acquire this new recipient's authorization.
  const unlinkedReply=createReply("w10-webchat-before-recipient-link",await version(),"Original anonymous support reply");
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,unlinkedReply);
  const link={threadId,partyId,contactPointId,precondition:{idempotencyKey:randomUUID(),expectedVersion:await version()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,viewer,link)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,admin,link)).status,403);
  // Existing original persisted schema + atomic original receipt/audit.
  // Test seed cannot be reached through production RPCs.
  await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:web-chat-endpoint-proof','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",
    randomUUID(),randomUUID(),"fixture-web-chat-verified-contact",contactPointId);
  const contactBefore=await sql("SELECT state,version FROM crm_contact_point_records WHERE tenant='tenant-a' AND id=?",contactPointId);
  const linked=await fixtureRpc(dispatch,rpc.linkWebChatParticipant,admin,link);
  assert.equal(linked.body.receipt?.resourceVersion,link.precondition.expectedVersion+1n);
  assert.equal((await fixtureRpc(dispatch,rpc.linkWebChatParticipant,admin,link)).body.receipt?.replayed,true);
  assert.equal((await currentThread())?.partyId,partyId);
  assert.equal((await currentThread())?.contactPointId,contactPointId);
  assert.deepEqual(await sql("SELECT state,version FROM crm_contact_point_records WHERE tenant='tenant-a' AND id=?",contactPointId),contactBefore);
  assert.equal((await currentThread())?.canQueueReply,false);
  const staleRecipientBegin=begin(unlinkedReply.replyId);
  const staleRecipientAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,staleRecipientBegin)).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,staleRecipientBegin)).status,409);
  assert.equal((await findReply(unlinkedReply.replyId))?.state,S.QUEUED);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_contact_attempt_starts WHERE tenant=? AND operation_id=?","tenant-a",unlinkedReply.replyId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),staleRecipientAudit);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,cancel(unlinkedReply.replyId));
  assert.equal((await currentThread())?.canQueueReply,true);
  // A fresh signed queue under the now-linked recipient can actually
  // obtain one adapter permit. A retry never obtains another permit.
  const linkedReply=createReply("w10-webchat-after-recipient-link",await version(),"New linked support reply");
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,linkedReply);
  const linkedBegin=begin(linkedReply.replyId);
  const linkedStart=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,linkedBegin);
  assert.equal(linkedStart.body.mayInvokeProvider,true);
  assert.equal(linkedStart.body.permit?.replyId,linkedReply.replyId);
  assert.equal(linkedStart.body.permit?.participantSourceId,first.participantSourceId);
  assert.equal(linkedStart.body.permit?.body,linkedReply.body);
  const linkedReplay=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,linkedBegin);
  assert.equal(linkedReplay.body.mayInvokeProvider,false);
  assert.equal(linkedReplay.body.permit,undefined);
  assert.deepEqual(await sql("SELECT party_id FROM crm_contact_attempt_starts WHERE tenant=? AND channel='web_chat' AND operation_id=?","tenant-a",linkedReply.replyId),[{party_id:partyId}]);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,{replyId:linkedReply.replyId,
    transition:{case:"reject",value:{providerReceiptId:"fixture-linked-recipient-rejection"}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}});
  assert.equal((await findReply(linkedReply.replyId))?.state,S.REJECTED);
  console.log(JSON.stringify({event:"crm.wave10.p220-webchat-original-recipient",result:"PASS",old_anonymous_queue_denied:true,zero_old_effects:true,new_linked_queue_permit:true,replay_no_permit:true,physical_provider:false}));
  // The existing Support owner is read only. Link / replace / clear are
  // Communications mutations, not edits to the Case or its original history.
  const caseBefore=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId})).body.case;
  assert.equal(caseBefore?.partyId,partyId);
  const caseSnapshot=await sql("SELECT * FROM crm_support_cases WHERE tenant='tenant-a' AND id=?",caseId);
  const caseEventsBefore=await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant='tenant-a' AND case_id=?",caseId);
  const caseLink={threadId,target:{case:"caseId" as const,value:caseId},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:await version()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,viewer,caseLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,knownService,caseLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,tenantB,caseLink)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,admin,{...caseLink,target:{case:"caseId",value:accountCaseId}})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,admin,{...caseLink,threadId:other.body.threadId})).status,409);
  const linkedCase=await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,caseLink);
  assert.equal(linkedCase.body.receipt?.resourceVersion,caseLink.precondition.expectedVersion+1n);
  assert.equal((await currentThread())?.caseId,caseId);
  assert.equal((await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,caseLink)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,admin,{...caseLink,target:{case:"clear",value:{}}})).status,409);
  const clearCase={threadId,target:{case:"clear" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:await version()}};
  await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,clearCase);
  assert.equal((await currentThread())?.caseId,undefined);
  await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,{...caseLink,precondition:{idempotencyKey:randomUUID(),expectedVersion:await version()}});
  assert.equal((await currentThread())?.caseId,caseId);
  assert.deepEqual(await sql("SELECT * FROM crm_support_cases WHERE tenant='tenant-a' AND id=?",caseId),caseSnapshot);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant='tenant-a' AND case_id=?",caseId),caseEventsBefore);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_web_chat_case_links WHERE tenant='tenant-a' AND thread_id=?",threadId))[0]?.n,3);

  // W10C C108/P378: re-delivery after the original Case link must
  // preserve the current link and the original observation receipt.
  const linkedThread=await currentThread();
  assert.equal(linkedThread?.partyId,partyId);assert.equal(linkedThread?.contactPointId,contactPointId);
  const channelEvents=await sql("SELECT COUNT(*) AS n FROM crm_web_chat_events WHERE tenant=? AND source_id=?","tenant-a",sourceId);
  const caseCount=await sql("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=?","tenant-a");
  const allAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
  // Re-enabling a source advances its generation. A stale command must
  // remain forbidden even if its original observation receipt exists.
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,first)).status,403);
  const originalObservation=await fixtureRpc(dispatch,rpc.getWebChatMutationReceipt,knownService,{idempotencyKey:first.precondition.idempotencyKey});
  assert.equal(originalObservation.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  const redelivery={...first,sourceVersion:currentSourceVersion,precondition:{idempotencyKey:randomUUID()}};
  const replayAfterLink=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,redelivery);
  assert.equal(replayAfterLink.body.threadId,threadId);
  assert.equal(replayAfterLink.body.receipt?.replayed,true);
  assert.equal(replayAfterLink.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  assert.equal(replayAfterLink.body.receipt?.resourceVersion,created.body.receipt?.resourceVersion);
  const repeatedDelivery=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,redelivery);
  assert.equal(repeatedDelivery.body.threadId,threadId);
  assert.equal(repeatedDelivery.body.receipt?.replayed,true);
  assert.equal(repeatedDelivery.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  const linkAlias={...redelivery,precondition:{idempotencyKey:randomUUID()}};
  const linkAliasReply=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,linkAlias);
  assert.equal(linkAliasReply.body.threadId,threadId);
  assert.equal(linkAliasReply.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatMutationReceipt,knownService,{idempotencyKey:linkAlias.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.deepEqual(await currentThread(),linkedThread);
  const distinct=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:other.body.threadId})).body.thread;
  assert.equal(distinct?.participantSourceId,"visitor-2");
  assert.notEqual(distinct?.participantSourceId,linkedThread?.participantSourceId);
  assert.equal(distinct?.caseId,undefined);assert.equal(distinct?.partyId,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_web_chat_events WHERE tenant=? AND source_id=?","tenant-a",sourceId),channelEvents);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=?","tenant-a"),caseCount);
  assert.deepEqual(await sql("SELECT * FROM crm_support_cases WHERE tenant=? AND id=?","tenant-a",caseId),caseSnapshot);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_support_case_events WHERE tenant=? AND case_id=?","tenant-a",caseId),caseEventsBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),allAudit);
  console.log(JSON.stringify({event:"crm.native-w10c-web-chat-case-replay",result:"PASS",original_thread:true,original_receipt:true,case_link:true,distinct_participant:true,stale_source_denied:true,current_generation_replay:true,no_duplicate_case_event_audit:true,physical_provider:false,multi_participant:false}));

  const preferenceRace=createReply("w9-webchat-preference-race",await version(),"W9D preference race");
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,preferenceRace);
  const preferenceRpc=CommunicationPreferencesService.method;
  const preference=(await fixtureRpc(dispatch,preferenceRpc.saveContactPreferences,admin,{
    partyId,channel:PC.WEB_CHAT,mode:PM.AVOID,includeSupportReplies:true,precondition:{idempotencyKey:randomUUID()},
  })).body.receipt;
  assert.ok(preference);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,begin(preferenceRace.replyId))).status,403);
  assert.equal((await findReply(preferenceRace.replyId))?.state,S.QUEUED);
  assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_contact_attempt_starts WHERE tenant='tenant-a' AND channel='web_chat' AND operation_id=?",preferenceRace.replyId))[0]?.n),0);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,cancel(preferenceRace.replyId));
  await fixtureRpc(dispatch,preferenceRpc.saveContactPreferences,admin,{
    partyId,channel:PC.WEB_CHAT,mode:PM.NO_PREFERENCE,includeSupportReplies:false,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:preference.resourceVersion},
  });
  const policyInput=createReply("w9-reply-consent-denied",await version(),"W9D consent race support reply");
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,policyInput);
  const directPolicy=()=>sql("SELECT revision,json_extract(revision,'$[1][0]') valid_from,json_extract(revision,'$[1][1]') expired FROM crm_web_chat_recipient_policy WHERE tenant=? AND thread_id=? AND participant_source_id IS NULL","tenant-a",threadId);
  const beforePolicy=(await directPolicy())[0];
  assert.ok(beforePolicy);assert.equal(beforePolicy.valid_from,1);assert.equal(beforePolicy.expired,0);
  assert.deepEqual(await sql("SELECT policy_revision FROM crm_web_chat_replies WHERE tenant=? AND reply_id=?","tenant-a",policyInput.replyId),[{policy_revision:beforePolicy.revision}]);
  const scope={partyId,contactPointId,purpose:"customer_support",channel:CommunicationChannel.MESSAGING};
  const denialId="w9-webchat-deny-"+randomUUID();
  await fixtureRpc(dispatch,ConsentAuthorizationService.method.suppressCommunication,admin,{
    ...scope,authorizationId:denialId,jurisdiction:"eu",precondition:{idempotencyKey:randomUUID()},
  });
  assert.notEqual((await directPolicy())[0]?.revision,beforePolicy.revision);
  assert.deepEqual(await sql("SELECT json_extract(e.value,'$[2]') effective,json_extract(e.value,'$[3]') expired,json_extract(e.value,'$[4]') withdrawn FROM crm_web_chat_recipient_policy p,json_each(p.revision,'$[2]') e WHERE p.tenant=? AND p.thread_id=? AND p.participant_source_id IS NULL AND json_extract(e.value,'$[0]')=?","tenant-a",threadId,denialId),[{effective:1,expired:null,withdrawn:null}]);
  const decision=await fixtureRpc(dispatch,ConsentAuthorizationService.method.evaluateConsent,viewer,scope);
  assert.equal(decision.body.reason,EvaluationReason.ACTIVE_DENY);
  assert.equal((await currentThread())?.canQueueReply,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,begin(policyInput.replyId))).status,403);
  assert.equal((await findReply(policyInput.replyId))?.state,S.QUEUED);
  assert.deepEqual(await sql("SELECT provider_receipt_id,provider_message_id FROM crm_web_chat_replies WHERE tenant='tenant-a' AND reply_id=?",policyInput.replyId),[{provider_receipt_id:null,provider_message_id:null}]);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,cancel(policyInput.replyId));
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,createReply("w9-reply-forbidden",await version()))).status,403);
  const noEffects=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id IN ('w9-reply-consent-denied','w9-reply-revoked') AND action='communications.web_chat.reply.started'");
  assert.deepEqual(noEffects,[{n:0}]);
  const ciphertext=await sql("SELECT body_ciphertext FROM crm_web_chat_replies WHERE tenant='tenant-a' AND reply_id=?",confirmInput.replyId);
  assert.ok(ciphertext[0]?.body_ciphertext);
  assert.equal(JSON.stringify(ciphertext).includes(confirmInput.body),false);
  console.log(JSON.stringify({event:"crm.native-web-chat-replies",result:"PASS",source_grant:true,individual_actor:true,unknown_no_resend:true,disabled_source_reconciliation:true,consent_after_queue:true,fixture_verified_contact:true,physical_provider:false}));

  const disable={sourceId,enabled:false,precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}};
  const disabled=await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,disable);
  assert.equal(disabled.body.receipt?.resourceVersion,4n);
  const denied=await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...first,sourceVersion:3n,providerEventId:"after-revoke",precondition:{idempotencyKey:randomUUID(),expectedVersion:await version()}});
  assert.ok([403,404].includes(denied.status));
  assert.equal((await get()).body.thread?.sourceEnabled,false);
  const beforeHistory=await snapshot();
  const unified:WebChatTimelineEntry[]=[];
  let historyCursor="";
  do{
    const page=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,page:{pageSize:2,pageToken:historyCursor}});
    unified.push(...page.body.entries);
    historyCursor=page.body.pageInfo?.nextPageToken??"";
  }while(historyCursor);
  const expectedReplies=[
    [replyInput.replyId,S.CANCELLED],
    [confirmInput.replyId,S.CONFIRMED],
    [rejectedInput.replyId,S.REJECTED],
    [unlinkedReply.replyId,S.CANCELLED],
    [linkedReply.replyId,S.REJECTED],
    [preferenceRace.replyId,S.CANCELLED],
    [policyInput.replyId,S.CANCELLED],
  ] as const;
  assert.equal(unified.length,12);
  assert.equal(new Set(unified.map(entry=>entry.entryId)).size,12);
  assert.deepEqual(unified.filter(entry=>entry.entry.case!=="reply").map(entry=>entry.providerSequence),[1n,2n,3n,4n,5n]);
  const outbound=unified.filter(entry=>entry.entry.case==="reply");
  assert.equal(outbound.length,expectedReplies.length);
  assert.ok(outbound.every(entry=>entry.observedParticipantSourceId===undefined));
  assert.deepEqual(new Set(outbound.map(entry=>entry.entryId)),new Set(expectedReplies.map(([id])=>"reply:"+id)));
  for(const [id,state] of expectedReplies){
    const value=outbound.find(entry=>entry.entryId==="reply:"+id)?.entry;
    assert.equal(value?.case==="reply"?value.value.state:undefined,state);
  }
  assert.ok(outbound.every(entry=>entry.providerSequence===undefined&&entry.providerEventId===undefined));
  assert.ok(unified.every((entry,index)=>index===0||entry.occurredAtUnixNanos>=unified[index-1]!.occurredAtUnixNanos));
  const outgoingHits=[];
  let outgoingCursor="";
  do{
    const page=await fixtureRpc(dispatch,inbox,viewer,{partyId,contentQuery:confirmInput.body,page:{pageSize:100,pageToken:outgoingCursor}});
    outgoingHits.push(...page.body.entries.filter(entry=>entry.target.case==="webChatThreadId"));
    outgoingCursor=page.body.pageInfo?.nextPageToken??"";
  }while(outgoingCursor);
  assert.equal(outgoingHits.length,1);
  assert.equal(outgoingHits[0]?.target.value,threadId);
  assert.equal(outgoingHits[0]?.webChatEntryId,"reply:"+confirmInput.replyId);
  const replyHit=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,entryId:outgoingHits[0]?.webChatEntryId,page:{pageSize:1}});
  assert.equal(replyHit.body.entries[0]?.entry.case,"reply");
  const replyValue=replyHit.body.entries[0]?.entry;
  assert.equal(replyValue?.case==="reply"?replyValue.value.state:undefined,S.CONFIRMED);
  assert.equal(replyValue?.case==="reply"?replyValue.value.body:undefined,confirmInput.body);
  const wrongThread=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:other.body.threadId,entryId:"reply:"+confirmInput.replyId,page:{pageSize:1}});
  assert.equal(wrongThread.body.entries.length,0);
  const scopedPage=await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,page:{pageSize:1}});
  assert.equal((await fixtureRpcError(dispatch,rpc.listWebChatTimeline,viewer,{threadId:other.body.threadId,page:{pageSize:1,pageToken:scopedPage.body.pageInfo?.nextPageToken??""}})).status,400);
  const byParty=await fixtureRpc(dispatch,inbox,viewer,{partyId,search:webChatFixtureLabel,page:{pageSize:25}});
  assert.equal(byParty.body.entries.filter(entry=>entry.target.case==="webChatThreadId").length,1);
  assert.deepEqual(await snapshot(),beforeHistory);
  console.log(JSON.stringify({event:"crm.native-web-chat-history",result:"PASS",chronological:true,reply_exact_target:true,case_link:true,case_owner_unchanged:true,scoped_cursor:true,physical_provider:false}));
  // P379: a signed group observation keeps the original thread identity,
  // even when different visitors send identical content. It must not
  // inherit the individual Party link or private reply authority.
  const groupSource="w10-p379-web-group";
  const groupOrigin="https://web-chat-group-fixture.example.test";
  const intakeQueue=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId})).body.case!.queueId;
  assert.equal((await fixtureRpcError(dispatch,rpc.registerWebChatSource,admin,{...register,sourceId:"p378-bad-queue",autoCaseQueueId:"missing-queue",precondition:{idempotencyKey:randomUUID()}})).status,400);
  const groupRegistration={...register,sourceId:groupSource,siteOrigin:groupOrigin,label:"P379 group fixture",autoCaseQueueId:intakeQueue,precondition:{idempotencyKey:randomUUID()}};
  await fixtureRpc(dispatch,rpc.registerWebChatSource,admin,groupRegistration);
  assert.equal((await fixtureRpc(dispatch,rpc.registerWebChatSource,admin,groupRegistration)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,rpc.listWebChatSources,viewer,{page:{pageSize:100}})).body.sources.find(s=>s.sourceId===groupSource)?.autoCaseQueueId,intakeQueue);
  const groupFirst={...first,sourceId:groupSource,siteOrigin:groupOrigin,groupConversation:true,providerThreadId:"group-1",
    providerEventId:"group-event-1",event:message("group-message-1",O.VISITOR,"Same group display text"),
    precondition:{idempotencyKey:randomUUID()}};
  const groupCreated=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,groupFirst);
  const groupId=groupCreated.body.threadId;
  const groupSecond={...groupFirst,participantSourceId:"visitor-2",providerEventId:"group-event-2",providerSequence:2n,
    event:message("group-message-2",O.VISITOR,"Same group display text"),precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  const groupSaved=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,groupSecond);
  assert.equal(groupSaved.body.threadId,groupId);
  assert.equal(groupSaved.body.autoCaseId,undefined,"No inferred Party for unlinked visitor");
  assert.equal(groupSaved.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,groupSecond)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...groupSecond,groupConversation:false})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...groupSecond,groupConversation:false,
    providerEventId:"group-mode-conflict",providerSequence:3n,event:message("mode-conflict",O.VISITOR,"Rejected mode"),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}})).status,409);
  const otherGroup=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,{...groupFirst,providerThreadId:"group-2",
    providerEventId:"group-other-event",precondition:{idempotencyKey:randomUUID()}});
  assert.notEqual(otherGroup.body.threadId,groupId);
  const groupPage=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:1}})).body;
  assert.ok(groupPage.pageInfo?.nextPageToken);
  const groupTail=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:1,pageToken:groupPage.pageInfo.nextPageToken}})).body;
  assert.deepEqual([...groupPage.entries,...groupTail.entries].map(entry=>entry.observedParticipantSourceId),["visitor-1","visitor-2"]);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listWebChatTimeline,admin,{threadId:groupId,page:{pageSize:2}})).body.entries,[...groupPage.entries,...groupTail.entries]);
  assert.equal((await fixtureRpcError(dispatch,rpc.listWebChatTimeline,tenantB,{threadId:groupId})).status,404);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:otherGroup.body.threadId,entryId:groupTail.entries[0]!.entryId})).body.entries,[]);
  const groupHandoff={...groupSecond,providerEventId:"group-handoff",providerSequence:3n,
    event:{case:"handoff" as const,value:{}},precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,groupHandoff);
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,{...grant,sourceId:groupSource,precondition:{idempotencyKey:randomUUID()}});
  await fixtureRpc(dispatch,rpc.assignWebChatThread,admin,{threadId:groupId,employeeIdentity,precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}});
  const groupThread=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread;
  assert.equal(groupThread?.groupConversation,true);
  assert.equal(groupThread?.version,4n);
  assert.equal(groupThread?.partyId,undefined);
  assert.equal(groupThread?.canQueueReply,false);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,{...createReply("w10-p379-group-denied",4n),threadId:groupId})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,admin,{...link,threadId:groupId,precondition:{idempotencyKey:randomUUID(),expectedVersion:4n}})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,admin,{threadId:groupId,target:{case:"caseId",value:caseId},precondition:{idempotencyKey:randomUUID(),expectedVersion:4n}})).status,403);
  const groupContact="p379-group-contact-"+randomUUID();
  const groupHash=createHash("sha256");
  for(const field of ["tenant-a",groupSource,"visitor-2"]){
    const value=Buffer.from(field),size=Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(value.length));groupHash.update(size);groupHash.update(value);
  }
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId:groupContact,partyId,
    kind:ContactPointKind.MESSAGING,value:"webchat:participant-"+groupHash.digest("hex"),preferred:false,
    validFrom:{seconds:1577836800n,nanos:0},validUntil:{seconds:4070908800n,nanos:0},precondition:{idempotencyKey:randomUUID()}});
  const groupLink={threadId:groupId,partyId,contactPointId:groupContact,participantSourceId:"visitor-2",
    precondition:{idempotencyKey:randomUUID(),expectedVersion:4n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,admin,groupLink)).status,403);
  await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:group-webchat-proof','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",randomUUID(),randomUUID(),randomUUID(),groupContact);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,viewer,groupLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,admin,{...groupLink,threadId:otherGroup.body.threadId,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.linkWebChatParticipant,admin,{...groupLink,participantSourceId:"visitor-1"})).status,403);
  const groupLinked=await fixtureRpc(dispatch,rpc.linkWebChatParticipant,admin,groupLink);
  assert.equal(groupLinked.body.receipt?.resourceVersion,5n);
  assert.equal((await fixtureRpc(dispatch,rpc.linkWebChatParticipant,admin,groupLink)).body.receipt?.replayed,true);
  const linkedHistory=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:25}})).body.entries;
  assert.equal(linkedHistory.find(e=>e.providerEventId==="group-event-2")?.linkedContactPointId,groupContact);
  assert.equal(linkedHistory.find(e=>e.providerEventId==="group-event-2")?.linkedPartyId,partyId);
  assert.equal(linkedHistory.find(e=>e.providerEventId==="group-event-1")?.linkedPartyId,undefined);
  assert.equal(linkedHistory.find(e=>e.providerEventId==="group-handoff")?.linkedPartyId,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread?.partyId,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:otherGroup.body.threadId})).body.thread?.version,1n);
  const groupInbox=(await fixtureRpc(dispatch,inbox,viewer,{partyId,search:"P379 group fixture",page:{pageSize:25}})).body.entries;
  assert.equal(groupInbox.length,1);
  assert.equal(groupInbox[0]?.target.value,groupId);
  assert.equal(groupInbox[0]?.partyId,undefined,"Group membership is not a single conversation Party");
  const groupHits=[];
  let groupCursor="";
  do{
    const found=await fixtureRpc(dispatch,inbox,viewer,{partyId,contentQuery:"Same group display text",page:{pageSize:100,pageToken:groupCursor}});
    groupHits.push(...found.body.entries.filter(e=>e.target.case==="webChatThreadId"&&e.target.value===groupId));
    groupCursor=found.body.pageInfo?.nextPageToken??"";
  }while(groupCursor);
  assert.equal(groupHits.length,1,"Only the linked participant's own message matches the Party filter");
  assert.equal(groupHits[0]?.webChatEntryId,linkedHistory.find(e=>e.providerEventId==="group-event-2")?.entryId);
  assert.equal(groupHits[0]?.partyId,partyId);
  assert.equal((await fixtureRpc(dispatch,inbox,tenantB,{partyId,search:"P379 group fixture",page:{pageSize:25}})).body.entries.length,0);
  const groupCase={threadId:groupId,participantSourceId:"visitor-2",target:{case:"caseId" as const,value:caseId},precondition:{idempotencyKey:randomUUID(),expectedVersion:5n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,viewer,groupCase)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatCaseLink,admin,{...groupCase,participantSourceId:"visitor-1"})).status,403);
  const groupCaseSaved=await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,groupCase);
  assert.equal(groupCaseSaved.body.receipt?.resourceVersion,6n);
  assert.equal((await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,groupCase)).body.receipt?.replayed,true);
  const caseHistory=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:25}})).body.entries;
  assert.equal(caseHistory.find(e=>e.providerEventId==="group-event-2")?.linkedCaseId,caseId);
  assert.equal(caseHistory.find(e=>e.providerEventId==="group-event-1")?.linkedCaseId,undefined);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread?.caseId,undefined);
  const groupClear={...groupCase,target:{case:"clear" as const,value:{}},precondition:{idempotencyKey:randomUUID(),expectedVersion:6n}};
  assert.equal((await fixtureRpc(dispatch,rpc.setWebChatCaseLink,admin,groupClear)).body.receipt?.resourceVersion,7n);
  assert.equal((await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:25}})).body.entries.find(e=>e.providerEventId==="group-event-2")?.linkedCaseId,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_web_chat_events WHERE tenant=? AND thread_id=?","tenant-a",groupId),[{n:3}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_web_chat_replies WHERE tenant=? AND thread_id=?","tenant-a",groupId),[{n:0}]);
  const addressedHistory=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:25}})).body.entries;
  assert.equal(addressedHistory.find(e=>e.providerEventId==="group-event-2")?.canQueueAddressedReply,true);
  assert.equal(addressedHistory.find(e=>e.providerEventId==="group-event-1")?.canQueueAddressedReply,false);
  const addressed={...createReply("p379-addressed-webchat",7n,"P379 addressed visitor response"),threadId:groupId,participantSourceId:"visitor-2"};
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,{...addressed,participantSourceId:"visitor-1"})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,tenantB,addressed)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,admin,addressed)).status,403);
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,addressed);
  const addressedPolicy=(await sql("SELECT revision,json_extract(revision,'$[1][0]') valid_from,json_extract(revision,'$[1][1]') expired FROM crm_web_chat_recipient_policy WHERE tenant=? AND thread_id=? AND participant_source_id=?","tenant-a",groupId,"visitor-2"))[0];
  assert.ok(addressedPolicy);assert.equal(addressedPolicy.valid_from,1);assert.equal(addressedPolicy.expired,0);
  assert.deepEqual(await sql("SELECT policy_revision FROM crm_web_chat_replies WHERE tenant=? AND reply_id=?","tenant-a",addressed.replyId),[{policy_revision:addressedPolicy.revision}]);
  assert.equal((await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,addressed)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueWebChatReply,viewer,{...addressed,participantSourceId:"visitor-1"})).status,409);
  const groupBegin=begin(addressed.replyId);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,groupBegin)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,{...groupBegin,transition:{case:"begin",value:{participantSourceId:"visitor-1"}}})).status,403);
  const exactBegin={...groupBegin,transition:{case:"begin" as const,value:{participantSourceId:"visitor-2"}}};
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,{...grantToggle(false,1n),sourceId:groupSource});
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,exactBegin)).status,403);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,cancel(addressed.replyId));
  await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,{...grantToggle(true,2n),sourceId:groupSource});
  const groupVersion=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread!.version;
  const nextAddressed={...createReply("p379-addressed-webchat-confirmed",groupVersion,"P379 addressed visitor response"),threadId:groupId,participantSourceId:"visitor-2"};
  await fixtureRpc(dispatch,rpc.queueWebChatReply,viewer,nextAddressed);
  const nextBegin={...begin(nextAddressed.replyId),transition:{case:"begin" as const,value:{participantSourceId:"visitor-2"}}};
  const permission=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,nextBegin);
  assert.equal(permission.body.mayInvokeProvider,true);
  assert.equal(permission.body.participantSourceId,"visitor-2");
  assert.equal(permission.body.permit?.replyId,nextAddressed.replyId);
  assert.equal(permission.body.permit?.sourceId,groupSource);
  assert.equal(permission.body.permit?.providerThreadId,groupFirst.providerThreadId);
  assert.equal(permission.body.permit?.participantSourceId,"visitor-2");
  assert.equal(permission.body.permit?.body,nextAddressed.body);
  const repeated=await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,nextBegin);
  assert.equal(repeated.body.mayInvokeProvider,false);
  assert.equal(repeated.body.participantSourceId,undefined);
  assert.equal(repeated.body.permit,undefined);
  const groupConfirm={replyId:nextAddressed.replyId,transition:{case:"confirm" as const,value:{providerReceiptId:"p379-addressed-web-receipt",providerMessageId:"p379-addressed-web-message",participantSourceId:"visitor-2"}},precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,{...groupConfirm,transition:{case:"confirm",value:{...groupConfirm.transition.value,participantSourceId:"visitor-1"}}})).status,403);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,groupConfirm);
  const exactReply=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,entryId:"reply:"+nextAddressed.replyId,page:{pageSize:1}})).body.entries[0];
  assert.equal(exactReply?.entry.case,"reply");
  if(exactReply?.entry.case!=="reply")throw new Error("Missing addressed Web Chat reply");
  assert.equal(exactReply.entry.value.participantSourceId,"visitor-2");
  assert.equal(exactReply.entry.value.providerMessageId,"p379-addressed-web-message");
  assert.equal(exactReply.observedParticipantSourceId,undefined);
  console.log(JSON.stringify({event:"crm.wave10.p379-addressed-web-chat",result:"PASS",exact_recipient:true,grant_revoke_zero_begin:true,one_shot:true,confirmation_recipient:true,physical_provider:false}));
  const intakeVersion=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread!.version;
  const incoming={...groupSecond,providerEventId:"p378-intake-event",providerSequence:4n,
    event:message("p378-intake-message",O.VISITOR,"Automatic case source remains here"),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:intakeVersion}};
  const auto=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,incoming);
  assert.ok(auto.body.autoCaseId);assert.ok(auto.body.autoCaseOriginalRequestId);
  assert.equal(auto.body.autoCaseOriginalRequestId,auto.body.receipt?.originalRequestId,"Case correlation is the original signed source request");
  const autoCaseId=auto.body.autoCaseId!;
  const autoCase=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId:autoCaseId})).body.case;
  assert.equal(autoCase?.partyId,partyId);assert.equal(autoCase?.queueId,intakeQueue);assert.equal(autoCase?.version,1n);
  assert.equal(autoCase?.description,"","Source message is not duplicated into the Case");
  const autoReplay=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,incoming);
  assert.equal(autoReplay.body.receipt?.replayed,true);assert.equal(autoReplay.body.autoCaseId,autoCaseId);
  assert.equal(autoReplay.body.autoCaseOriginalRequestId,auto.body.autoCaseOriginalRequestId);
  const autoAlias=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,{...incoming,precondition:{...incoming.precondition,idempotencyKey:randomUUID()}});
  assert.equal(autoAlias.body.autoCaseId,autoCaseId);
  assert.equal(autoAlias.body.autoCaseOriginalRequestId,auto.body.autoCaseOriginalRequestId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_channel='web_chat' AND communication_source_id=?","tenant-a",groupSource),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_events WHERE tenant=? AND case_id=?","tenant-a",autoCaseId),[{n:1}]);
  const intakeEntry=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:100}})).body.entries.find(e=>e.providerEventId===incoming.providerEventId);
  assert.equal(intakeEntry?.autoCaseId,autoCaseId);
  assert.equal((await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread?.caseId,undefined);
  const disableIntake={sourceId:groupSource,enabled:true,autoCaseQueueId:"",precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatSourceEnabled,viewer,disableIntake)).status,403);
  const off=await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,disableIntake);
  assert.equal(off.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,disableIntake)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatSourceEnabled,admin,{...disableIntake,autoCaseQueueId:intakeQueue})).status,409);
  const settings=()=>fixtureRpc(dispatch,rpc.listWebChatSources,viewer,{page:{pageSize:100}});
  assert.equal((await settings()).body.sources.find(s=>s.sourceId===groupSource)?.autoCaseQueueId,undefined);
  const offVersion=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread!.version;
  const offEvent={...incoming,sourceVersion:2n,providerEventId:"p378-off-event",providerSequence:5n,
    event:message("p378-off-message",O.VISITOR,"Intake disabled"),precondition:{idempotencyKey:randomUUID(),expectedVersion:offVersion}};
  assert.equal((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,offEvent)).body.autoCaseId,undefined);
  const configure={sourceId:groupSource,enabled:true,autoCaseQueueId:intakeQueue,precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatSourceEnabled,admin,{...configure,autoCaseQueueId:"missing-queue"})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.setWebChatSourceEnabled,admin,{...configure,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,configure)).body.receipt?.resourceVersion,3n);
  assert.equal((await settings()).body.sources.find(s=>s.sourceId===groupSource)?.autoCaseQueueId,intakeQueue);
  const onVersion=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread!.version;
  const onEvent={...incoming,sourceVersion:3n,providerEventId:"p378-on-event",providerSequence:6n,
    event:message("p378-on-message",O.VISITOR,"Intake enabled again"),precondition:{idempotencyKey:randomUUID(),expectedVersion:onVersion}};
  assert.ok((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,onEvent)).body.autoCaseId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_source_id=?","tenant-a",groupSource),[{n:2}]);
  const recoveryVersion=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread!.version;
  const recoveryEvent={...onEvent,providerEventId:"p378-recovery-event",providerSequence:7n,
    event:message("p378-recovery-message",O.VISITOR,"Recovery without another source request"),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:recoveryVersion}};
  await sql("CREATE TRIGGER fixture_fail_web_intake BEFORE INSERT ON crm_support_cases WHEN NEW.communication_channel='web_chat' BEGIN SELECT RAISE(ABORT,'fixture Support intake unavailable'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,recoveryEvent)).status,503);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant=? AND source_id=?","tenant-a",groupSource),[{n:1}]);
    await runScheduled();
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant=? AND source_id=?","tenant-a",groupSource),[{n:1}]);
  }finally{await sql("DROP TRIGGER fixture_fail_web_intake");}
  await runScheduled();await runScheduled();
  const recovered=(await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId:groupId,page:{pageSize:100}})).body.entries.find(e=>e.providerEventId===recoveryEvent.providerEventId);
  assert.ok(recovered?.autoCaseId,"Scheduled recovery without source replay");
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_source_id=?","tenant-a",groupSource),[{n:3}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_events WHERE tenant=? AND case_id=?","tenant-a",recovered.autoCaseId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_communication_intake_pending WHERE tenant=? AND source_id=?","tenant-a",groupSource),[{n:0}]);
  const recoveredReplay=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,recoveryEvent);
  assert.equal(recoveredReplay.body.autoCaseId,recovered.autoCaseId);
  assert.equal(recoveredReplay.body.autoCaseOriginalRequestId,recoveredReplay.body.receipt?.originalRequestId,"Recovery preserves original ingress correlation");
  assert.equal(recoveredReplay.body.receipt?.replayed,true);
  // A later customer link may not create an intake from a previously unlinked observation.
  const unlinkedPins=await sql("SELECT COUNT(*) n FROM crm_web_chat_events WHERE tenant=? AND source_id=? AND provider_event_id IN ('group-event-1','group-event-2','group-handoff') AND intake_contact_version IS NOT NULL","tenant-a",groupSource);
  assert.deepEqual(unlinkedPins,[{n:0}]);
  const beforeHandoff=(await fixtureRpc(dispatch,rpc.getWebChatThread,viewer,{threadId:groupId})).body.thread!.version;
  const verifiedHandoff={...recoveryEvent,providerEventId:"p378-handoff-verified",providerSequence:8n,
    event:{case:"handoff" as const,value:{}},precondition:{idempotencyKey:randomUUID(),expectedVersion:beforeHandoff}};
  const handoffCase=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,verifiedHandoff);
  assert.ok(handoffCase.body.autoCaseId);
  assert.equal((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,verifiedHandoff)).body.autoCaseId,handoffCase.body.autoCaseId);
  const handedOff=(await fixtureRpc(dispatch,CaseService.method.getCase,viewer,{caseId:handoffCase.body.autoCaseId})).body.case;
  assert.equal(handedOff?.partyId,partyId);assert.equal(handedOff?.queueId,intakeQueue);
  const otherHandoff={...verifiedHandoff,participantSourceId:"visitor-1",providerEventId:"p378-handoff-unlinked",providerSequence:9n,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:handoffCase.body.receipt!.resourceVersion}};
  assert.equal((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,otherHandoff)).body.autoCaseId,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_cases WHERE tenant=? AND communication_source_id=?","tenant-a",groupSource),[{n:4}]);
  console.log(JSON.stringify({event:"crm.wave10.p378-handoff-intake",result:"PASS",exact_participant:true,original_handoff:true,replay_one_case:true,unlinked_denied:true,physical_provider:false}));
  console.log(JSON.stringify({event:"crm.wave10.p378-web-chat-intake",result:"PASS",original_case_owner:true,original_message:true,replay_one_case:true,source_queue:true,versioned_configuration:true,scheduled_recovery:true,no_retroactive_link:true,physical_provider:false}));
  console.log(JSON.stringify({event:"crm.wave10.p379-web-chat-group",result:"PASS",same_thread:true,distinct_participants:true,immutable_mode:true,scoped_history:true,unaddressed_group_reply_denied:true,addressed_reply:true,physical_provider:false}));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-web-chat-ingress",result:"PASS",signed_site:true,encrypted_transcript:true,dedup:true,out_of_order:true,handoff:true,assignment:true,read:true,common_inbox:true,search:true,rollback:true,source_revoke:true,physical_provider:false}));
  // P220: real signed Workflow -> existing Web Chat reply queue -> mapped
  // adapter permit -> original provider confirmation. Independent endpoint
  // verification alone is fixture-seeded; positive consent is a signed RPC.
  const automation=AutomationService.method, consent=ConsentAuthorizationService.method;
  const k=()=>({idempotencyKey:randomUUID()});
  const templateId="p220-template-"+randomUUID(),templateBody="Your requested support follow-up.";
  await fixtureRpc(dispatch,CaseService.method.saveCaseReplyTemplate,admin,{
    templateId,name:"P220 support follow-up",text:templateBody,steps:[],active:true,precondition:k(),
  });
  const employeeVersion=BigInt(String((await sql("SELECT CAST(version AS TEXT) version FROM crm_users WHERE tenant_id=? AND email=?","tenant-a",employeeIdentity))[0]?.version));
  const prepare=async(label:string)=>{
    const source="p220-source-"+randomUUID(),site=`https://${source}.example.test`;
    const person="p220-person-"+randomUUID(),account="p220-account-"+randomUUID(),email="p220-email-"+randomUUID(),contact="p220-contact-"+randomUUID();
    await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:person,kind:1,displayName:label,precondition:k()});
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId:account,primaryPartyId:person,name:label,precondition:k()});
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId:person,contactPointId:email,kind:1,value:"native-a@example.test",preferred:false,precondition:k()});
    await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId:email,precondition:{...k(),expectedVersion:1n}});
    await fixtureRpc(dispatch,rpc.registerWebChatSource,admin,{...register,sourceId:source,siteOrigin:site,label,precondition:k()});
    const observation={...first,sourceId:source,siteOrigin:site,providerThreadId:"p220-thread",participantSourceId:"p220-visitor",providerEventId:"p220-message",event:message("p220-inbound",O.VISITOR,"Support requested"),precondition:k()};
    const observed=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,observation);
    const thread=observed.body.threadId;
    await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,{...observation,providerEventId:"p220-handoff",providerSequence:2n,event:{case:"handoff",value:{}},precondition:{...k(),expectedVersion:1n}});
    await fixtureRpc(dispatch,rpc.setWebChatReplyGrant,admin,{...grant,sourceId:source,precondition:k()});
    await fixtureRpc(dispatch,rpc.assignWebChatThread,admin,{threadId:thread,employeeIdentity,precondition:{...k(),expectedVersion:2n}});
    const fingerprint=createHash("sha256");
    for(const field of ["tenant-a",source,"p220-visitor"]){const bytes=Buffer.from(field),size=Buffer.alloc(8);size.writeBigUInt64BE(BigInt(bytes.length));fingerprint.update(size);fingerprint.update(bytes);}
    await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{partyId:person,contactPointId:contact,kind:ContactPointKind.MESSAGING,value:"webchat:participant-"+fingerprint.digest("hex"),preferred:false,precondition:k()});
    await sql("UPDATE crm_contact_point_records SET state=json_set(state,'$.verification',json_object('state','verified','evidence_ref','fixture:p220-provider-verification','verified_at_unix_nanos',json_extract(state,'$.updated_at_unix_nanos')),'$.version',2),version=2,idem_key=?,idem_digest=?,request_id=?,last_action='contact_points.verify' WHERE tenant='tenant-a' AND id=?",randomUUID(),randomUUID(),"fixture-p220-verified",contact);
    const linked=await fixtureRpc(dispatch,rpc.linkWebChatParticipant,admin,{threadId:thread,partyId:person,contactPointId:contact,precondition:{...k(),expectedVersion:3n}});
    const target={accountId:account,partyId:person,contactPointId:contact,threadId:thread,threadVersion:linked.body.receipt!.resourceVersion,sourceVersion:1n,grantVersion:1n,employeeIdentity,membershipVersion:employeeVersion,templateId,templateVersion:1n};
    const grantInput={authorizationId:"p220-consent-"+randomUUID(),partyId:person,contactPointId:contact,identityEmailContactPointId:email,purpose:"customer_support",jurisdiction:"eu",precondition:k()};
    const rule={ruleId:"p220-workflow-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",scheduleAccountId:account,scheduleStartMillis:BigInt(Date.now()+120000),scheduleIntervalSeconds:0n,draftActions:[{kind:AutomationActionKind.SEND_WEB_CHAT,key:"send",subject:"",dependsOn:[],sendWebChat:target}]};
    return {thread,target,grantInput,rule};
  };
  const allowed=await prepare("P220 allowed");
  const withdrawn=await prepare("P220 withdrawn");
  const lateWithdrawn=await prepare("P220 withdrawn after queue");
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...allowed.rule,precondition:k()})).status,403,"No positive messaging grant is not proactive consent");
  for(const item of [allowed,withdrawn,lateWithdrawn]){
    await fixtureRpc(dispatch,consent.grantVerifiedMessagingConsent,admin,item.grantInput);
    await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...item.rule,precondition:k()});
    const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:item.rule.ruleId,version:1n,scheduleOccurrenceMillis:item.rule.scheduleStartMillis})).body;
    assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.communications.v2.WebChatService/QueueWebChatReply");
  }
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:withdrawn.grantInput.authorizationId,precondition:{...k(),expectedVersion:1n}});
  await runScheduled(180001);await runScheduled(180001);
  // Observe the actual durable execution phases before the signed history RPC.
  // Emit only aggregate statuses/counts from the isolated synthetic test tenant.
  for(const [scenario,item] of [["allowed",allowed],["withdrawn",withdrawn],["late_withdrawn",lateWithdrawn]] as const){
    const stages=await sql(
      "SELECT a.status,a.attempt_count,COUNT(DISTINCT i.action_number) AS actions,COUNT(DISTINCT d.request_id) AS admissions,COUNT(DISTINCT c.action_number) AS confirmations FROM crm_activity_automation_runs a LEFT JOIN crm_activity_automation_action_intents i ON i.tenant=a.tenant AND i.run_seq=a.seq LEFT JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq AND d.action_number=i.action_number LEFT JOIN crm_activity_automation_action_confirmations c ON c.tenant=i.tenant AND c.run_seq=i.run_seq AND c.action_number=i.action_number WHERE a.tenant=? AND a.rule_id=? GROUP BY a.seq,a.status,a.attempt_count",
      "tenant-a",item.rule.ruleId,
    );
    const replies=await sql("SELECT state,COUNT(*) AS n FROM crm_web_chat_replies WHERE tenant=? AND thread_id=? GROUP BY state","tenant-a",item.thread);
    console.log(JSON.stringify({event:"crm.native-p220-durable-stages",scenario,stages,replies}));
  }
  const sentRun=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:allowed.rule.ruleId,page:{pageSize:10}})).body.runs[0];
  assert.equal(sentRun?.status,AutomationRunStatus.COMMITTED);
  const effect=sentRun?.actionEvidence.find(node=>node.kind===AutomationActionKind.SEND_WEB_CHAT);
  assert.ok(effect);
  // The Workflow proof must expose the exact, immutable original Web Chat
  // command digest, not a new hash or a stripped prefix.
  const ownerReceipt=await sql("SELECT command_digest,original_request_id FROM crm_web_chat_receipts WHERE tenant=? AND idem_key=? AND operation='queue_reply'","tenant-a",effect.taskId);
  assert.equal(ownerReceipt.length,1);
  assert.match(effect.confirmedInputDigest,/^web-chat-command-[0-9a-f]{64}$/);
  assert.equal(effect.confirmedInputDigest,ownerReceipt[0]?.command_digest);
  const rows=await sql("SELECT reply_id,state,actor_identity FROM crm_web_chat_replies WHERE tenant=? AND thread_id=?","tenant-a",allowed.thread);
  assert.deepEqual(rows,[{reply_id:effect.taskId,state:"queued",actor_identity:"service:crm-automation"}]);
  assert.deepEqual(await sql("SELECT reply_id FROM crm_web_chat_replies WHERE tenant=? AND thread_id=?","tenant-a",withdrawn.thread),[]);
  const lateRun=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:lateWithdrawn.rule.ruleId,page:{pageSize:10}})).body.runs[0];
  assert.equal(lateRun?.status,AutomationRunStatus.COMMITTED);
  const lateEffect=lateRun?.actionEvidence.find(node=>node.kind===AutomationActionKind.SEND_WEB_CHAT);
  assert.ok(lateEffect);
  await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{authorizationId:lateWithdrawn.grantInput.authorizationId,precondition:{...k(),expectedVersion:1n}});
  const deniedBegin=begin(lateEffect.taskId);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,deniedBegin)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionWebChatReply,knownService,deniedBegin)).status,403);
  assert.deepEqual(await sql("SELECT state FROM crm_web_chat_replies WHERE tenant=? AND reply_id=?","tenant-a",lateEffect.taskId),[{state:"queued"}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_contact_attempt_starts WHERE tenant=? AND operation_id=?","tenant-a",lateEffect.taskId),[{n:0}]);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,viewer,cancel(lateEffect.taskId));
  const permitInput=begin(effect.taskId);
  const permit=(await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,permitInput)).body;
  assert.equal(permit.mayInvokeProvider,true);
  assert.equal(permit.permit?.replyId,effect.taskId);
  assert.equal(permit.permit?.participantSourceId,"p220-visitor");
  assert.equal(permit.permit?.body,templateBody);
  assert.equal((await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,permitInput)).body.permit,undefined);
  await fixtureRpc(dispatch,rpc.transitionWebChatReply,knownService,{replyId:effect.taskId,transition:{case:"confirm",value:{providerReceiptId:"p220-fixture-receipt",providerMessageId:"p220-fixture-message"}},precondition:{...k(),expectedVersion:2n}});
  assert.deepEqual(await sql("SELECT state,provider_receipt_id FROM crm_web_chat_replies WHERE tenant=? AND reply_id=?","tenant-a",effect.taskId),[{state:"confirmed",provider_receipt_id:"p220-fixture-receipt"}]);
  await runScheduled(180001);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_web_chat_replies WHERE tenant=? AND thread_id=?","tenant-a",allowed.thread),[{n:1}]);
  for(const item of [allowed,withdrawn,lateWithdrawn])await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...item.rule,enabled:false,precondition:{...k(),expectedVersion:1n}});
  console.log(JSON.stringify({event:"crm.wave10.p220-web-chat-workflow",result:"PASS",signed_personal_consent:true,original_workflow:true,service_actor:true,exact_template:true,withdrawn_denied:true,withdrawn_after_queue_denied:true,one_provider_permit:true,adapter_fixture_confirmation:true,physical_provider:false}));
}
