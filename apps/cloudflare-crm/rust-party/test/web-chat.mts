import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {WebChatService,WebChatHandling as H,WebChatMessageOrigin as O} from "../../../../packages/client/gen/crm/communications/v2/web_chat_pb.js";
import {TelegramInboxService} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export const webChatFixtureSource="w9-web-chat-fixture";
export const webChatFixtureLabel="W9D website fixture";
export const webChatFixtureBody="W9D fixture transcript searchable phrase";
type Fixture={
  dispatch:RpcDispatch;
  sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;unknownService:string;
};

export async function verifyWebChat({dispatch,sql,admin,viewer,tenantB,knownService,unknownService}:Fixture){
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
  const message=(id:string,origin:O,body:string)=>({case:"message" as const,value:{providerMessageId:id,origin,body}});
  const first={sourceId,sourceVersion:1n,siteOrigin,providerThreadId:"thread-1",participantSourceId:"visitor-1",
    providerEventId:"event-1",providerSequence:1n,occurredAtUnixNanos:stamp,event:message("message-1",O.VISITOR,webChatFixtureBody),
    precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,admin,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,viewer,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,unknownService,first)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...first,siteOrigin:"https://other.example.test"})).status,403);
  const created=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,first);
  const threadId=created.body.threadId;
  assert.ok(threadId.startsWith("web-chat-thread-"));
  assert.equal(created.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,first)).body.receipt?.replayed,true);
  const duplicate=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,{...first,precondition:{idempotencyKey:randomUUID()}});
  assert.equal(duplicate.body.threadId,threadId);
  assert.equal(duplicate.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...first,event:message("message-1",O.VISITOR,"altered body"),precondition:{idempotencyKey:randomUUID()}})).status,409);
  const get=()=>fixtureRpc(dispatch,rpc.getWebChatThread,admin,{threadId});
  assert.equal((await get()).body.thread?.handling,H.BOT);
  assert.equal((await get()).body.thread?.unread,true);
  const handoff={...first,providerEventId:"event-3",providerSequence:3n,event:{case:"handoff" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  const transfer=await fixtureRpc(dispatch,rpc.observeWebChatEvent,knownService,handoff);
  assert.equal(transfer.body.receipt?.resourceVersion,2n);
  assert.equal((await get()).body.thread?.handling,H.WAITING_FOR_HUMAN);
  const delayed={...first,providerEventId:"event-2",providerSequence:2n,event:message("message-2",O.BOT,"Earlier bot response"),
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
  const next={...first,providerEventId:"event-4",providerSequence:4n,event:message("message-4",O.VISITOR,"New visitor question"),
    precondition:{idempotencyKey:randomUUID(),expectedVersion:5n}};
  await sql("CREATE TRIGGER fixture_web_chat_audit_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.web_chat.observe' BEGIN SELECT RAISE(ABORT,'FIXTURE_WEB_CHAT_AUDIT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,next)).status,503);
    assert.equal((await get()).body.thread?.version,5n);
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
  const stored=await sql("SELECT body_ciphertext,nonce,key_version,payload_digest FROM crm_web_chat_events WHERE tenant='tenant-a' AND provider_event_id='event-1'");
  assert.equal(stored.length,1);
  assert.ok(stored[0]?.body_ciphertext);
  assert.equal(JSON.stringify(stored).includes(webChatFixtureBody),false);
  const disable={sourceId,enabled:false,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  const disabled=await fixtureRpc(dispatch,rpc.setWebChatSourceEnabled,admin,disable);
  assert.equal(disabled.body.receipt?.resourceVersion,2n);
  const denied=await fixtureRpcError(dispatch,rpc.observeWebChatEvent,knownService,{...first,providerEventId:"after-revoke",precondition:{idempotencyKey:randomUUID(),expectedVersion:9n}});
  assert.ok([403,404].includes(denied.status));
  assert.equal((await get()).body.thread?.sourceEnabled,false);
  assert.equal((await fixtureRpc(dispatch,rpc.listWebChatTimeline,viewer,{threadId,page:{pageSize:25}})).body.entries.length,5);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-web-chat-ingress",result:"PASS",signed_site:true,encrypted_transcript:true,dedup:true,out_of_order:true,handoff:true,assignment:true,read:true,common_inbox:true,search:true,rollback:true,source_revoke:true,physical_provider:false}));
}
