import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {ExternalCalendarService,ExternalCalendarObservationDisposition as D,ExternalCalendarIntentState as S} from "../../../../packages/client/gen/crm/communications/v2/external_calendar_pb.js";
import {dispatchFixtureRpc,fixtureRpc,fixtureRpcError,type RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

export const calendarFixtureSource="w9-calendar-fixture";
export const calendarFixtureLabel="W9D calendar fixture";

type Fixture={
  dispatch:RpcDispatch;
  sql:(query:string,...params:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;unknownService:string;taskId:string;interactionId:string;
};

export async function verifyExternalCalendar({dispatch,sql,admin,viewer,tenantB,knownService,unknownService,taskId,interactionId}:Fixture){
  const rpc=ExternalCalendarService.method;
  const sourceId=calendarFixtureSource,externalEventId="external-event-1";
  const register={sourceId,label:calendarFixtureLabel,adapterIdentity:"service:ci-fixture.access",precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.registerExternalCalendarSource,viewer,register)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerExternalCalendarSource,knownService,register)).status,403);
  const registered=await fixtureRpc(dispatch,rpc.registerExternalCalendarSource,admin,register);
  assert.equal(registered.body.receipt?.resourceVersion,1n);
  const replay=await fixtureRpc(dispatch,rpc.registerExternalCalendarSource,admin,register);
  assert.equal(replay.body.receipt?.replayed,true);
  assert.equal(replay.body.receipt?.originalRequestId,registered.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.registerExternalCalendarSource,admin,{...register,label:"Different label"})).status,409);
  const listed=await fixtureRpc(dispatch,rpc.listExternalCalendarSources,viewer,{page:{pageSize:25}});
  assert.equal(listed.body.sources.find(s=>s.sourceId===sourceId)?.enabled,true);
  const foreign=await fixtureRpc(dispatch,rpc.listExternalCalendarSources,tenantB,{page:{pageSize:25}});
  assert.equal(foreign.body.sources.some(s=>s.sourceId===sourceId),false);
  assert.equal((await fixtureRpc(dispatch,rpc.listExternalCalendarSources,viewer,{sourceId,page:{pageSize:1}})).body.sources[0]?.sourceId,sourceId);
  assert.equal((await fixtureRpc(dispatch,rpc.listExternalCalendarSources,tenantB,{sourceId,page:{pageSize:1}})).body.sources.length,0);

  // The repeated 02:30 in Warsaw is two different instants, not a local-time key.
  const scheduled=(seconds:bigint,offsetMinutes:number)=>({value:{case:"schedule" as const,value:{
    start:{utcSeconds:seconds,offsetMinutes,timezone:"Europe/Warsaw"},
    end:{utcSeconds:seconds+900n,offsetMinutes,timezone:"Europe/Warsaw"},
    participantSourceIds:["source-participant-b","source-participant-a"],
  }}});
  const first={sourceId,sourceVersion:1n,externalEventId,observationId:"observation-2",
    providerRevision:2n,snapshot:scheduled(1792888200n,120),precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,admin,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,viewer,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,unknownService,first)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,knownService,{
    ...first,snapshot:scheduled(1792888200n,60),
  })).status,400);
  const created=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,first);
  assert.equal(created.body.disposition,D.ADVANCE);
  assert.equal(created.body.receipt?.resourceVersion,2n);
  const same=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,first);
  assert.equal(same.body.receipt?.replayed,true);
  const alias={...first,precondition:{idempotencyKey:randomUUID()}};
  const newKeyReplay=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,alias);
  assert.equal(newKeyReplay.body.receipt?.originalRequestId,created.body.receipt?.requestId);
  const aliasReceipt=await fixtureRpc(dispatch,rpc.getExternalCalendarMutationReceipt,knownService,{idempotencyKey:alias.precondition.idempotencyKey});
  assert.equal(aliasReceipt.body.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,knownService,{
    ...alias,observationId:"different-alias-observation",
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,knownService,{
    ...first,precondition:{idempotencyKey:randomUUID()},snapshot:scheduled(1792891800n,60),
  })).status,409);
  const get=()=>fixtureRpc(dispatch,rpc.getExternalCalendarEvent,viewer,{sourceId,externalEventId});
  const firstRead=(await get()).body.event;
  assert.equal(firstRead?.providerRevision,2n);
  assert.equal(firstRead?.snapshot?.value.case,"schedule");
  if(firstRead?.snapshot?.value.case!=="schedule")throw Error("schedule not observed");
  assert.deepEqual(firstRead.snapshot.value.value.participantSourceIds,["source-participant-a","source-participant-b"]);
  assert.equal(firstRead.snapshot.value.value.start?.utcSeconds,1792888200n);
  assert.equal(firstRead.snapshot.value.value.start?.offsetMinutes,120);

  const observed=(observationId:string,providerRevision:bigint,expectedVersion:bigint,
    snapshot:typeof first.snapshot|{value:{case:"cancellation";value:Record<string,never>}})=>
    ({...first,observationId,providerRevision,snapshot,precondition:{idempotencyKey:randomUUID(),expectedVersion}});
  const late=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,
    observed("observation-1",1n,2n,scheduled(1792888200n,120)));
  assert.equal(late.body.disposition,D.OLDER);
  const conflict=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,
    observed("observation-conflict",2n,2n,scheduled(1792891800n,60)));
  assert.equal(conflict.body.disposition,D.CONFLICT);
  assert.equal((await get()).body.event?.observationId,first.observationId);
  const move=observed("observation-3",3n,2n,scheduled(1792891800n,60));
  // Actual D1 trigger failure after state INSERT: state/receipt/audit must roll back.
  await sql("CREATE TRIGGER fixture_calendar_audit_rollback BEFORE INSERT ON crm_audit WHEN NEW.action='communications.calendar.observe' BEGIN SELECT RAISE(ABORT,'FIXTURE_CALENDAR_AUDIT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,knownService,move)).status,503);
    assert.equal((await get()).body.event?.providerRevision,2n);
    assert.equal((await fixtureRpc(dispatch,rpc.getExternalCalendarMutationReceipt,knownService,{idempotencyKey:move.precondition.idempotencyKey})).body.confirmedMutation,undefined);
    assert.deepEqual(await sql("SELECT observation_id FROM crm_external_calendar_observations WHERE tenant='tenant-a' AND observation_id='observation-3'"),[]);
  }finally{await sql("DROP TRIGGER fixture_calendar_audit_rollback");}
  const moved=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,move);
  assert.equal(moved.body.disposition,D.ADVANCE);
  // Recovery is the original receipt, not a second write or new request.
  const recovered=await fixtureRpc(dispatch,rpc.getExternalCalendarMutationReceipt,knownService,{idempotencyKey:move.precondition.idempotencyKey});
  assert.equal(recovered.body.sourceId,sourceId);
  assert.equal(recovered.body.confirmedMutation?.originalRequestId,moved.body.receipt?.requestId);
  assert.equal(recovered.body.confirmedMutation?.resourceVersion,3n);
  const movedRead=(await get()).body.event;
  assert.equal(movedRead?.snapshot?.value.case,"schedule");
  if(movedRead?.snapshot?.value.case!=="schedule")throw Error("move not observed");
  assert.equal(movedRead.snapshot.value.value.start?.utcSeconds,1792891800n);
  assert.equal(movedRead.snapshot.value.value.start?.offsetMinutes,60);
  const cancelled=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,
    observed("observation-4",4n,3n,{value:{case:"cancellation",value:{}}}));
  assert.equal(cancelled.body.disposition,D.ADVANCE);
  const resurrect=await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,
    observed("observation-5",5n,4n,scheduled(1792891800n,60)));
  assert.equal(resurrect.body.disposition,D.CONFLICT);
  assert.equal((await get()).body.event?.snapshot?.value.case,"cancellation");
  assert.equal((await get()).body.event?.providerRevision,4n);

  // Signed current-revision fence: only one of two competing updates may commit.
  const secondId="external-event-2";
  const second={...first,externalEventId:secondId,observationId:"second-first",providerRevision:1n,
    precondition:{idempotencyKey:randomUUID()}};
  await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,second);
  const raced=(id:string)=>({...second,observationId:id,providerRevision:2n,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}});
  const a=raced("second-a"),b=raced("second-b");
  const concurrent=await Promise.all([
    dispatchFixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,a),
    dispatchFixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,b),
  ]);
  assert.equal(concurrent.filter(item=>item.status===200).length,1,"only one revision CAS may commit");
  assert.ok(concurrent.every(item=>[200,409,503].includes(item.status)));
  const loser=concurrent[0]?.status===200?b:a;
  assert.equal((await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,knownService,loser)).status,409);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_external_calendar_observations WHERE tenant='tenant-a' AND source_id=? AND external_event_id=? AND provider_revision=2",sourceId,secondId),[{n:1}]);

  const counts=async()=>await sql("SELECT (SELECT COUNT(*) FROM crm_external_calendar_observations WHERE tenant='tenant-a' AND source_id=?) AS observations,(SELECT COUNT(*) FROM crm_external_calendar_receipts WHERE tenant='tenant-a' AND source_id=?) AS receipts,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id='tenant-a' AND action LIKE 'communications.calendar.%' AND subject_id=?) AS audits",sourceId,sourceId,sourceId);
  const before=await counts();
  const page=await fixtureRpc(dispatch,rpc.listExternalCalendarEvents,admin,{sourceId,page:{pageSize:1}});
  assert.equal(page.body.events.length,1);
  assert.ok(page.body.pageInfo?.nextPageToken);
  const secondPage=await fixtureRpc(dispatch,rpc.listExternalCalendarEvents,viewer,{sourceId,page:{pageSize:1,pageToken:page.body.pageInfo.nextPageToken}});
  assert.equal(secondPage.body.events[0]?.externalEventId,secondId);
  assert.equal(secondPage.body.pageInfo?.nextPageToken,"");
  const history=await fixtureRpc(dispatch,rpc.listExternalCalendarObservations,viewer,{sourceId,externalEventId,page:{pageSize:25}});
  assert.equal(history.body.observations.length,6);
  assert.equal(history.body.observations.filter(item=>item.disposition===D.CONFLICT).length,2);
  assert.equal((await fixtureRpcError(dispatch,rpc.getExternalCalendarEvent,tenantB,{sourceId,externalEventId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.listExternalCalendarEvents,tenantB,{sourceId,page:{pageSize:25}})).body.events.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.getExternalCalendarMutationReceipt,viewer,{idempotencyKey:move.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.deepEqual(await counts(),before,"reads must not create audit, observations or receipts");

  // Reuse the original Activities owners, not a calendar-specific Task store.
  const linkKey={sourceId,externalEventId};
  const getLink=()=>fixtureRpc(dispatch,rpc.getExternalCalendarActivityLink,viewer,linkKey);
  const taskBefore=await sql("SELECT * FROM crm_activity_task_records WHERE tenant='tenant-a' AND id=?",taskId);
  assert.equal(taskBefore.length,1);
  const taskLink={...linkKey,link:{target:{case:"taskId" as const,value:taskId}},precondition:{idempotencyKey:randomUUID()}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setExternalCalendarActivityLink,viewer,taskLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setExternalCalendarActivityLink,knownService,taskLink)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.setExternalCalendarActivityLink,tenantB,taskLink)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.setExternalCalendarActivityLink,admin,{...taskLink,
    link:{target:{case:"taskId",value:"missing-task"}}})).status,404);
  const linked=await fixtureRpc(dispatch,rpc.setExternalCalendarActivityLink,admin,taskLink);
  assert.equal(linked.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.setExternalCalendarActivityLink,admin,taskLink)).body.receipt?.replayed,true);
  assert.equal((await getLink()).body.link?.target.case,"taskId");
  assert.equal((await getLink()).body.link?.target.value,taskId);
  const interactionBefore=await sql("SELECT * FROM crm_activity_interactions WHERE tenant='tenant-a' AND id=?",interactionId);
  assert.equal(interactionBefore.length,1);
  const interactionLink={...linkKey,link:{target:{case:"interactionId" as const,value:interactionId}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  assert.equal((await fixtureRpc(dispatch,rpc.setExternalCalendarActivityLink,admin,interactionLink)).body.receipt?.resourceVersion,2n);
  assert.equal((await getLink()).body.link?.target.value,interactionId);
  const cleared=await fixtureRpc(dispatch,rpc.setExternalCalendarActivityLink,admin,{...linkKey,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}});
  assert.equal(cleared.body.receipt?.resourceVersion,3n);
  assert.equal((await getLink()).body.link,undefined);
  assert.equal((await getLink()).body.version,3n);
  const relink={...taskLink,precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}};
  assert.equal((await fixtureRpc(dispatch,rpc.setExternalCalendarActivityLink,admin,relink)).body.receipt?.resourceVersion,4n);
  assert.equal((await fixtureRpcError(dispatch,rpc.setExternalCalendarActivityLink,admin,{...interactionLink,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}})).status,409);
  assert.deepEqual(await sql("SELECT * FROM crm_activity_task_records WHERE tenant='tenant-a' AND id=?",taskId),taskBefore);
  assert.deepEqual(await sql("SELECT * FROM crm_activity_interactions WHERE tenant='tenant-a' AND id=?",interactionId),interactionBefore);

  // Local intent and provider observation are independent facts. A matched
  // observation without the original provider receipt does not confirm intent.
  const queue=(intentId:string,baseProviderRevision:bigint,desired:typeof first.snapshot)=>({
    sourceId,externalEventId:secondId,intentId,baseProviderRevision,sourceVersion:1n,desired,
    precondition:{idempotencyKey:randomUUID()},
  });
  const request=queue("calendar-move-1",2n,scheduled(1792891800n,60));
  assert.equal((await fixtureRpcError(dispatch,rpc.queueExternalCalendarChange,viewer,request)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueExternalCalendarChange,knownService,request)).status,403);
  const queued=await fixtureRpc(dispatch,rpc.queueExternalCalendarChange,admin,request);
  assert.equal(queued.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.queueExternalCalendarChange,admin,request)).body.receipt?.replayed,true);
  const allChanges=()=>fixtureRpc(dispatch,rpc.listExternalCalendarChanges,viewer,{sourceId,externalEventId:secondId,page:{pageSize:25}});
  const findChange=async(id:string)=>(await allChanges()).body.intents.find(item=>item.intentId===id);
  assert.equal((await findChange(request.intentId))?.state,S.QUEUED);
  assert.equal((await fixtureRpcError(dispatch,rpc.queueExternalCalendarChange,admin,queue("parallel-change",2n,scheduled(1792891800n,60)))).status,409);
  const begin={sourceId,intentId:request.intentId,transition:{case:"begin" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionExternalCalendarChange,admin,begin)).status,403);
  const started=await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,knownService,begin);
  assert.equal(started.body.receipt?.resourceVersion,2n);
  assert.equal(started.body.mayInvokeProvider,true);
  const beginReplay=await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,knownService,begin);
  assert.equal(beginReplay.body.receipt?.replayed,true);
  assert.equal(beginReplay.body.mayInvokeProvider,false);
  assert.equal(beginReplay.body.receipt?.originalRequestId,started.body.receipt?.requestId);
  // A replayed Begin is evidence of an earlier authorization only; adapter
  // must reconcile, not execute another provider call.
  const unknown={...begin,transition:{case:"markUnknown" as const,value:{}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  assert.equal((await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,admin,unknown)).body.receipt?.resourceVersion,3n);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionExternalCalendarChange,knownService,{...begin,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionExternalCalendarChange,admin,{...unknown,
    transition:{case:"cancel",value:{}},precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}})).status,409);
  const confirm={...begin,transition:{case:"confirm" as const,value:{providerReceiptId:"fixture-receipt-original",observationId:"second-result"}},
    precondition:{idempotencyKey:randomUUID(),expectedVersion:3n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionExternalCalendarChange,knownService,confirm)).status,409);
  const result={...second,providerRevision:3n,observationId:"second-result",snapshot:request.desired,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}};
  await fixtureRpc(dispatch,rpc.observeExternalCalendarEvent,knownService,result);
  assert.equal((await findChange(request.intentId))?.state,S.UNKNOWN);
  assert.equal((await fixtureRpcError(dispatch,rpc.transitionExternalCalendarChange,admin,confirm)).status,403);
  const confirmed=await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,knownService,confirm);
  assert.equal(confirmed.body.receipt?.resourceVersion,4n);
  assert.equal(confirmed.body.mayInvokeProvider,false);
  assert.equal((await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,knownService,confirm)).body.receipt?.replayed,true);
  assert.equal((await findChange(request.intentId))?.state,S.CONFIRMED);
  assert.equal((await findChange(request.intentId))?.providerReceiptId,"fixture-receipt-original");
  const proof=await fixtureRpc(dispatch,rpc.getExternalCalendarMutationReceipt,knownService,{idempotencyKey:confirm.precondition.idempotencyKey});
  assert.equal(proof.body.confirmedMutation?.originalRequestId,confirmed.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,rpc.listExternalCalendarChanges,tenantB,{sourceId,page:{pageSize:25}})).body.intents.length,0);

  const rejection=queue("calendar-move-rejected",3n,scheduled(1792888200n,120));
  await fixtureRpc(dispatch,rpc.queueExternalCalendarChange,admin,rejection);
  await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,knownService,{...begin,intentId:rejection.intentId,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}});
  await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,knownService,{...begin,intentId:rejection.intentId,
    transition:{case:"reject",value:{providerReceiptId:"fixture-rejection"}},precondition:{idempotencyKey:randomUUID(),expectedVersion:2n}});
  assert.equal((await findChange(rejection.intentId))?.state,S.REJECTED);
  const revoked=queue("calendar-move-revoked",3n,scheduled(1792888200n,120));
  await fixtureRpc(dispatch,rpc.queueExternalCalendarChange,admin,revoked);

  const disable={sourceId,enabled:false,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}};
  assert.equal((await fixtureRpcError(dispatch,rpc.setExternalCalendarSourceEnabled,viewer,disable)).status,403);
  const disabled=await fixtureRpc(dispatch,rpc.setExternalCalendarSourceEnabled,admin,disable);
  assert.equal(disabled.body.receipt?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.setExternalCalendarSourceEnabled,admin,disable)).body.receipt?.replayed,true);
  const afterDisable=await counts();
  const denied=await fixtureRpcError(dispatch,rpc.observeExternalCalendarEvent,knownService,
    {...first,observationId:"revoked-event",precondition:{idempotencyKey:randomUUID(),expectedVersion:4n}});
  assert.ok(denied.status===403||denied.status===404);
  assert.equal((await get()).body.event?.snapshot?.value.case,"cancellation");
  assert.equal((await fixtureRpc(dispatch,rpc.listExternalCalendarSources,knownService,{page:{pageSize:25}})).body.sources.length,0);
  const blockedBegin=await fixtureRpcError(dispatch,rpc.transitionExternalCalendarChange,knownService,{...begin,intentId:revoked.intentId,
    precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}});
  assert.ok(blockedBegin.status===403||blockedBegin.status===404);
  assert.equal((await findChange(revoked.intentId))?.state,S.QUEUED);
  assert.deepEqual(await counts(),afterDisable);
  const cancelledIntent=await fixtureRpc(dispatch,rpc.transitionExternalCalendarChange,admin,{...begin,intentId:revoked.intentId,
    transition:{case:"cancel",value:{}},precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}});
  assert.equal(cancelledIntent.body.receipt?.resourceVersion,2n);
  assert.equal((await findChange(revoked.intentId))?.state,S.CANCELLED);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-external-calendar-intents",result:"PASS",task_interaction_links:true,begin_fence:true,unknown_no_resend:true,provider_receipt_recovery:true,rejected:true,source_revoke:true,physical_provider:false}));
  console.log(JSON.stringify({event:"crm.native-external-calendar-observations",result:"PASS",signed_source:true,dst_fold:true,replay:true,rollback:true,stale_revision:true,source_revoke:true,read_only:true,physical_provider:false}));
}
