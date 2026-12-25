import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {expect} from "playwright/test";
import type {Locator,Page,Response} from "playwright";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {dealCreationInput} from "../../../../packages/client/test/cloudflare-deal-fixture.ts";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {IdentityResolutionService,UnmergeLinkKind} from "../../../../packages/client/gen/crm/identity_resolution/v2/identity_pb.js";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountStatus,AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseStatus,CaseReplyMacroAction,CaseService,CaseDepthService,FeedbackEvidenceOutcome,PortalKnowledgeOutcomeKind} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {ContactPointKind,ContactPointStatus,ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {KnowledgeService} from "../../../../packages/client/gen/crm/knowledge/v2/article_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {BrowserSql} from "./browser-boundaries.mts";
import {verifyBrowserServiceRouting,verifyBrowserServiceRoutingViewer} from "./service-routing.mts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;knownService:string;jwt:(email:string)=>string;
};
const pre=(expectedVersion?:bigint)=>expectedVersion===undefined
  ?{idempotencyKey:randomUUID()}:{idempotencyKey:randomUUID(),expectedVersion};
const c=CaseService.method;
const m=MemberService.method;

export async function verifyServiceCases({dispatch,sql,admin,viewer,tenantB,knownService,jwt}:Fixture){
  const identity=(await fixtureRpc(dispatch,m.getMyMembership,admin,{})).body.member?.email;
  const viewerIdentity=(await fixtureRpc(dispatch,m.getMyMembership,viewer,{})).body.member?.email;
  const foreignIdentity=(await fixtureRpc(dispatch,m.getMyMembership,tenantB,{})).body.member?.email;
  const serviceIdentity=(await fixtureRpc(dispatch,m.getMyMembership,knownService,{})).body.member?.email;
  assert.ok(identity&&viewerIdentity&&foreignIdentity&&serviceIdentity);
  const second="support-"+randomUUID()+"@example.test";
  const other="support-"+randomUUID()+"@example.test";
  const inactive="support-"+randomUUID()+"@example.test";
  for(const email of [second,other,inactive]){
    assert.equal((await fixtureRpc(dispatch,m.provisionMember,admin,{
      email,role:MemberRole.ADMIN,precondition:pre(),
    })).status,200);
  }
  const teamA=randomUUID(),teamB=randomUUID(),foreignTeam=randomUUID();
  for(const [teamId,roster,token] of [
    [teamA,[identity,second,inactive,viewerIdentity],admin],
    [teamB,[other],admin],
    [foreignTeam,[foreignIdentity],tenantB],
  ] as const){
    assert.equal((await fixtureRpc(dispatch,m.createTeam,token,{
      teamId,name:"Support "+teamId,description:"Support case acceptance fixture",
      roster:{memberEmails:[...roster]},precondition:pre(),
    })).status,200);
  }
  assert.equal((await fixtureRpc(dispatch,m.updateMember,admin,{
    email:inactive,active:false,precondition:pre(1n),
  })).status,200);
  const party=randomUUID(),otherParty=randomUUID(),foreignParty=randomUUID();
  for(const [partyId,token] of [[party,admin],[otherParty,admin],[foreignParty,tenantB]] as const){
    assert.equal((await fixtureRpc(dispatch,PartyService.method.createParty,token,{
      partyId,displayName:"Support party "+partyId,kind:PartyKind.ORGANIZATION,precondition:pre(),
    })).status,200);
  }
  const account=randomUUID(),foreignAccount=randomUUID(),inactiveAccount=randomUUID();
  for(const [accountId,primaryPartyId,token] of [
    [account,party,admin],[foreignAccount,foreignParty,tenantB],[inactiveAccount,party,admin],
  ] as const){
    assert.equal((await fixtureRpc(dispatch,AccountService.method.createAccount,token,{
      accountId,primaryPartyId,name:"Support account "+accountId,precondition:pre(),
    })).status,200);
  }
  assert.equal((await fixtureRpc(dispatch,AccountService.method.updateAccount,admin,{
    accountId:inactiveAccount,name:"Inactive support account",status:AccountStatus.INACTIVE,precondition:pre(1n),
  })).status,200);
  const queueId=randomUUID(),otherQueue=randomUUID(),foreignQueue=randomUUID();
  const queue={queueId,name:"Support queue "+queueId,teamId:teamA,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.createQueue,viewer,queue)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.createQueue,admin,{...queue,teamId:foreignTeam})).status,400);
  const createdQueue=await fixtureRpc(dispatch,c.createQueue,admin,queue);
  assert.equal(createdQueue.status,200);
  assert.equal(createdQueue.body.queue?.version,1n);
  assert.equal((await fixtureRpc(dispatch,c.createQueue,admin,queue)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.createQueue,admin,{...queue,name:"Changed"})).status,409);
  for(const [id,teamId,token] of [[otherQueue,teamB,admin],[foreignQueue,foreignTeam,tenantB]] as const){
    assert.equal((await fixtureRpc(dispatch,c.createQueue,token,{
      queueId:id,name:"Support queue "+id,teamId,precondition:pre(),
    })).status,200);
  }
  assert.equal((await fixtureRpcError(dispatch,c.getQueue,tenantB,{queueId})).status,404);
  const queueRead=(await fixtureRpc(dispatch,c.getQueue,viewer,{
    queueId,receiptIdempotencyKey:queue.precondition.idempotencyKey,
  })).body;
  assert.deepEqual(queueRead.queue,createdQueue.body.queue);
  assert.equal(queueRead.confirmedMutation?.originalRequestId,createdQueue.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,c.listQueues,viewer,{page:{pageSize:1}})).body.queues.length,1);
  const queueUpdate={queueId,name:queue.name+" renamed",active:true,teamId:teamA,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,c.updateQueue,viewer,queueUpdate)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.updateQueue,admin,{...queueUpdate,teamId:foreignTeam})).status,400);
  assert.equal((await fixtureRpc(dispatch,c.updateQueue,admin,queueUpdate)).body.queue?.version,2n);
  assert.equal((await fixtureRpc(dispatch,c.updateQueue,admin,queueUpdate)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.updateQueue,admin,{...queueUpdate,precondition:pre(1n)})).status,409);

  const caseId=randomUUID(),accountCase=randomUUID(),partyCase=randomUUID();
  const create={caseId,partyId:party,accountId:account,subject:"Manual Support "+caseId,
    description:"Private description",priority:CasePriority.NORMAL,queueId,assigneeIdentity:identity,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.createCase,viewer,create)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.createCase,tenantB,create)).status,400);
  for(const links of [{partyId:otherParty,accountId:account},{partyId:party,accountId:inactiveAccount},
      {partyId:foreignParty,accountId:account},{partyId:party,accountId:foreignAccount},
      {partyId:randomUUID(),accountId:account}]){
    assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{
      ...create,...links,caseId:randomUUID(),precondition:pre(),
    })).status,400);
  }
  const common={subject:"Support links",description:"",priority:CasePriority.NORMAL,queueId};
  assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{...common,caseId:randomUUID(),precondition:pre()})).status,400);
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{...common,caseId:accountCase,accountId:account,precondition:pre()})).status,200);
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{...common,caseId:partyCase,partyId:party,precondition:pre()})).status,200);
  for(const assigneeIdentity of [viewerIdentity,inactive,other,foreignIdentity,serviceIdentity]){
    assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{
      ...create,caseId:randomUUID(),assigneeIdentity,precondition:pre(),
    })).status,400);
  }
  const created=await fixtureRpc(dispatch,c.createCase,admin,create);
  assert.equal(created.status,200);
  assert.equal(created.body.case?.status,CaseStatus.OPEN);
  assert.equal(created.body.case?.partyId,party);
  assert.equal(created.body.case?.accountId,account);
  assert.equal(created.body.case?.teamId,teamA);
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,create)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{...create,subject:"conflicting intent"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.getCase,tenantB,{caseId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.listCaseEvents,tenantB,{caseId})).status,404);
  const read=(await fixtureRpc(dispatch,c.getCase,viewer,{caseId,receiptIdempotencyKey:create.precondition.idempotencyKey})).body;
  assert.deepEqual(read.case,created.body.case);
  assert.equal(read.confirmedMutation?.originalRequestId,created.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:partyCase})).body.case?.accountId,undefined);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:accountCase})).body.case?.partyId,undefined);

  const assign={caseId,queueId,assigneeIdentity:second,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,c.assignCase,viewer,assign)).status,403);
  for(const assigneeIdentity of [inactive,viewerIdentity,other,foreignIdentity,serviceIdentity]){
    assert.equal((await fixtureRpcError(dispatch,c.assignCase,admin,{...assign,assigneeIdentity,precondition:pre(1n)})).status,400);
  }
  assert.equal((await fixtureRpcError(dispatch,c.assignCase,admin,{...assign,queueId:foreignQueue,precondition:pre(1n)})).status,400);
  const assigned=await fixtureRpc(dispatch,c.assignCase,admin,assign);
  assert.equal(assigned.status,200);
  assert.equal(assigned.body.case?.assigneeIdentity,second);
  assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,assign)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.assignCase,admin,{...assign,assigneeIdentity:identity,precondition:pre(1n)})).status,409);
  const prio={caseId,priority:CasePriority.URGENT,precondition:pre(2n)};
  assert.equal((await fixtureRpcError(dispatch,c.changeCasePriority,viewer,prio)).status,403);
  assert.equal((await fixtureRpc(dispatch,c.changeCasePriority,admin,prio)).body.case?.priority,CasePriority.URGENT);
  const note={caseId,text:"Internal-only fixture",precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,c.addInternalNote,viewer,note)).status,403);
  assert.equal((await fixtureRpc(dispatch,c.addInternalNote,admin,note)).body.case?.version,4n);
  assert.equal((await fixtureRpc(dispatch,c.addInternalNote,admin,note)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.reopenCase,admin,{caseId,reopenReason:"bad",precondition:pre(4n)})).status,409);
  const start={caseId,precondition:pre(4n)};
  assert.equal((await fixtureRpcError(dispatch,c.startCase,viewer,start)).status,403);
  assert.equal((await fixtureRpc(dispatch,c.startCase,admin,start)).body.case?.status,CaseStatus.IN_PROGRESS);
  assert.equal((await fixtureRpcError(dispatch,c.startCase,admin,{caseId,precondition:pre(5n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.reopenCase,admin,{caseId,reopenReason:"bad",precondition:pre(5n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.resolveCase,admin,{caseId,resolutionReason:" ",precondition:pre(5n)})).status,400);
  const resolve={caseId,resolutionReason:"Solved internally",precondition:pre(5n)};
  assert.equal((await fixtureRpcError(dispatch,c.resolveCase,viewer,resolve)).status,403);
  assert.equal((await fixtureRpc(dispatch,c.resolveCase,admin,resolve)).body.case?.status,CaseStatus.RESOLVED);
  assert.equal((await fixtureRpcError(dispatch,c.startCase,admin,{caseId,precondition:pre(6n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.resolveCase,admin,{...resolve,precondition:pre(6n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.reopenCase,admin,{caseId,reopenReason:" ",precondition:pre(6n)})).status,400);
  const reopen={caseId,reopenReason:"Customer reported recurrence",precondition:pre(6n)};
  assert.equal((await fixtureRpcError(dispatch,c.reopenCase,viewer,reopen)).status,403);
  assert.equal((await fixtureRpc(dispatch,c.reopenCase,admin,reopen)).body.case?.status,CaseStatus.OPEN);
  assert.equal((await fixtureRpc(dispatch,c.resolveCase,admin,{caseId:partyCase,resolutionReason:"Direct resolve",precondition:pre(1n)})).body.case?.status,CaseStatus.RESOLVED);
  const replay=(await fixtureRpc(dispatch,c.resolveCase,admin,resolve)).body;
  assert.equal(replay.receipt?.replayed,true);
  assert.equal(replay.case?.status,CaseStatus.RESOLVED);
  assert.equal(replay.case?.version,6n);

  const events=(await fixtureRpc(dispatch,c.listCaseEvents,viewer,{caseId})).body.events;
  assert.deepEqual(events,(await fixtureRpc(dispatch,c.listCaseEvents,admin,{caseId})).body.events);
  assert.equal(events.length,7);
  assert.deepEqual(events.map(e=>e.kind),["create","assign","priority","note","start","resolve","reopen"]);
  assert.equal(events[1]?.snapshot?.assigneeIdentity,second);
  assert.equal(events[2]?.snapshot?.priority,CasePriority.URGENT);
  assert.equal(events[3]?.visibility,"internal");
  assert.equal(events[3]?.internalNote,note.text);
  assert.equal(events[5]?.fromStatus,CaseStatus.IN_PROGRESS);
  assert.equal(events[5]?.toStatus,CaseStatus.RESOLVED);
  assert.equal(events[5]?.reason,resolve.resolutionReason);
  assert.equal(events[6]?.reason,reopen.reopenReason);
  assert.ok(events.every(e=>e.actor===identity&&e.requestId&&e.occurredAt));
  const eventPage=(await fixtureRpc(dispatch,c.listCaseEvents,viewer,{caseId,page:{pageSize:2}})).body;
  assert.equal(eventPage.events.length,2);
  assert.equal((await fixtureRpc(dispatch,c.listCaseEvents,viewer,{caseId,page:{pageSize:2,pageToken:eventPage.pageInfo?.nextPageToken??""}})).body.events[0]?.version,3n);
  const filtered=(await fixtureRpc(dispatch,c.listCases,viewer,{queueId,status:CaseStatus.OPEN,
    priority:CasePriority.URGENT,assigneeIdentity:second,teamId:teamA})).body;
  assert.deepEqual(filtered.cases.map(x=>x.caseId),[caseId]);
  assert.equal(filtered.canWrite,false);
  assert.equal((await fixtureRpc(dispatch,c.listCases,admin,{})).body.canWrite,true);
  const page1=(await fixtureRpc(dispatch,c.listCases,viewer,{queueId,page:{pageSize:1}})).body;
  assert.equal(page1.cases.length,1);assert.ok(page1.pageInfo?.nextPageToken);
  const page2=(await fixtureRpc(dispatch,c.listCases,viewer,{queueId,page:{pageSize:1,pageToken:page1.pageInfo.nextPageToken}})).body;
  assert.notEqual(page1.cases[0]?.caseId,page2.cases[0]?.caseId);
  assert.deepEqual((await fixtureRpc(dispatch,c.listCases,tenantB,{queueId})).body.cases,[]);
  const exactLinks=await fixtureRpc(dispatch,c.listCases,viewer,{partyId:party,accountId:account});
  assert.deepEqual(exactLinks.body.cases.map(x=>x.caseId),[caseId]);
  const byParty=await fixtureRpc(dispatch,c.listCases,viewer,{partyId:party});
  assert.deepEqual(byParty.body.cases.map(x=>x.caseId).sort(),[caseId,partyCase].sort());
  const byAccount=await fixtureRpc(dispatch,c.listCases,viewer,{accountId:account});
  assert.deepEqual(byAccount.body.cases.map(x=>x.caseId).sort(),[caseId,accountCase].sort());
  assert.deepEqual((await fixtureRpc(dispatch,c.listCases,tenantB,{partyId:party,accountId:account})).body.cases,[]);
  assert.equal((await fixtureRpcError(dispatch,c.listCases,viewer,{partyId:"invalid/id"})).status,400);

  const tenant=(await sql("SELECT tenant_id FROM crm_users WHERE email=?",identity))[0]?.tenant_id;
  assert.equal(typeof tenant,"string");
  const tenantId=String(tenant);
  // Both original read paths must preserve exact link membership across keyset
  // pages, including cases with only one link, and remain tenant-scoped.
  const linkAuditBefore=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantId);
  const reportTo=BigInt(Math.floor(Date.now()/1000))-1n;
  const reportInterval={fromUnixSeconds:reportTo-60n,toUnixSeconds:reportTo};
  for(const [scope,expected] of [
    [{partyId:party},[caseId,partyCase]],
    [{accountId:account},[caseId,accountCase]],
    [{partyId:party,accountId:account},[caseId]],
    [{partyId:otherParty,accountId:account},[]],
  ] as const){
    const listed:string[]=[],reported:string[]=[];
    for(const mode of ["list","report"] as const){
      let cursor="";
      for(let i=0;i<=expected.length;i++){
        const page={pageSize:1,pageToken:cursor};
        const body=mode==="list"
          ? (await fixtureRpc(dispatch,c.listCases,viewer,{...scope,page})).body
          : (await fixtureRpc(dispatch,c.getServiceReport,viewer,{...reportInterval,...scope,page})).body;
        assert.ok(body.cases.length<=1);
        (mode==="list"?listed:reported).push(...body.cases.map(row=>row.caseId));
        cursor=body.pageInfo?.nextPageToken??"";
        if(!cursor)break;
      }
      assert.equal(cursor,"");
    }
    assert.deepEqual(listed,[...expected].sort());
    assert.deepEqual(reported,listed);
    assert.deepEqual((await fixtureRpc(dispatch,c.listCases,tenantB,scope)).body.cases,[]);
    assert.deepEqual((await fixtureRpc(dispatch,c.getServiceReport,tenantB,{...reportInterval,...scope})).body.cases,[]);
  }
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantId),linkAuditBefore);
  const counts=async()=>({
    current:(await sql("SELECT * FROM crm_support_cases WHERE tenant=? AND id=?",tenantId,caseId))[0],
    events:await sql("SELECT * FROM crm_support_case_events WHERE tenant=? AND case_id=? ORDER BY version",tenantId,caseId),
    receipts:await sql("SELECT * FROM crm_support_receipts WHERE tenant=? AND resource_id=? ORDER BY version",tenantId,caseId),
    audit:await sql("SELECT * FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY request_id",tenantId,caseId),
  });
  const before=await counts();
  assert.equal(before.events.length,7);assert.equal(before.receipts.length,7);assert.equal(before.audit.length,7);
  for(const event of events){
    const receipt=before.receipts.find(r=>String(r.version)===String(event.version));
    assert.equal(receipt?.original_request_id,event.requestId);
    assert.ok(before.audit.some(row=>row.request_id===event.requestId&&row.actor===event.actor));
  }
  for(const [table,predicate] of [["crm_support_case_events","case_id"],["crm_support_receipts","resource_id"]] as const){
    await assert.rejects(sql("UPDATE "+table+" SET version=version WHERE tenant=? AND "+predicate+"=?",tenantId,caseId));
    await assert.rejects(sql("DELETE FROM "+table+" WHERE tenant=? AND "+predicate+"=?",tenantId,caseId));
  }
  assert.deepEqual(await counts(),before);
  assert.equal((await fixtureRpcError(dispatch,c.addInternalNote,tenantB,{caseId,text:"foreign mutation",precondition:pre(7n)})).status,404);
  assert.deepEqual(await counts(),before);
  assert.equal((await fixtureRpcError(dispatch,c.changeCasePriority,admin,{...prio,precondition:pre(1n)})).status,409);
  assert.deepEqual(await counts(),before);
  await sql("CREATE TRIGGER fixture_support_abort BEFORE INSERT ON crm_audit WHEN NEW.action='support.case.note' BEGIN SELECT RAISE(ABORT,'fixture atomic rollback'); END");
  const rollback={caseId,text:"Rollback must not persist",precondition:pre(7n)};
  try {
    assert.equal((await fixtureRpcError(dispatch,c.addInternalNote,admin,rollback)).status,503);
    assert.deepEqual(await counts(),before);
  } finally {await sql("DROP TRIGGER fixture_support_abort");}
  assert.equal((await fixtureRpc(dispatch,c.addInternalNote,admin,rollback)).body.case?.version,8n);

  const raceKey=pre(8n);
  const race={caseId,text:"One note under retry",precondition:raceKey};
  const results=await Promise.all([fixtureRpcRace(dispatch,c.addInternalNote,admin,race),fixtureRpcRace(dispatch,c.addInternalNote,admin,race)]);
  assert.ok(results.every(r=>r.status===200));
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_receipts WHERE tenant=? AND key=?",tenantId,raceKey.idempotencyKey))[0]?.n,1);
  assert.deepEqual(results.map(r=>r.body?.receipt?.replayed).sort(),[false,true]);
  assert.equal(results[0]?.body?.receipt?.originalRequestId,results[1]?.body?.receipt?.originalRequestId);
  const competing=await Promise.all(["CAS A","CAS B"].map(text=>fixtureRpcRace(dispatch,c.addInternalNote,admin,{caseId,text,precondition:pre(9n)})));
  assert.deepEqual(competing.map(r=>r.status).sort(),[200,409]);
  const afterRace=await counts();
  assert.equal(afterRace.events.length,10);assert.equal(afterRace.receipts.length,10);assert.equal(afterRace.audit.length,10);

  assert.equal((await fixtureRpc(dispatch,c.updateQueue,admin,{
    queueId,name:queueUpdate.name,active:false,teamId:teamA,precondition:pre(2n),
  })).body.queue?.active,false);
  assert.equal((await fixtureRpcError(dispatch,c.assignCase,admin,{caseId,queueId,precondition:pre(10n)})).status,400);
  assert.equal((await fixtureRpc(dispatch,c.updateQueue,admin,{
    queueId,name:queueUpdate.name,active:true,teamId:teamA,precondition:pre(3n),
  })).body.queue?.active,true);
  assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,{caseId,queueId:otherQueue,assigneeIdentity:other,precondition:pre(10n)})).body.case?.teamId,teamB);
  assert.equal((await fixtureRpc(dispatch,m.updateTeam,admin,{teamId:teamB,active:false,precondition:pre(1n)})).status,200);
  assert.equal((await fixtureRpcError(dispatch,c.assignCase,admin,{caseId,queueId:otherQueue,precondition:pre(11n)})).status,400);
  assert.equal((await fixtureRpcError(dispatch,c.updateQueue,admin,{queueId:otherQueue,name:"Inactive team",active:true,teamId:teamB,precondition:pre(1n)})).status,400);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.teamId,teamB);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  // Restore the active queue for subsequent customer intake acceptance.
  assert.equal((await fixtureRpc(dispatch,m.updateTeam,admin,{teamId:teamB,active:true,precondition:pre(2n)})).status,200);
  // A staff exception records a decision, not a financial or SLA effect.
  const exceptionInput={caseId,expectedCaseVersion:11n,kind:1,reason:"Continue support without confirmed entitlement",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.recordCaseServiceException,viewer,exceptionInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.recordCaseServiceException,tenantB,exceptionInput)).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.recordCaseServiceException,admin,{...exceptionInput,reason:" "})).status,400);
  const exception=(await fixtureRpc(dispatch,c.recordCaseServiceException,admin,exceptionInput)).body;
  assert.equal(exception.exception?.version,1n);
  assert.equal(exception.exception?.caseVersion,11n);
  assert.equal(exception.exception?.contractId,undefined);
  assert.equal((await fixtureRpc(dispatch,c.recordCaseServiceException,admin,exceptionInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.recordCaseServiceException,admin,{...exceptionInput,reason:"Changed"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,c.recordCaseServiceException,admin,{...exceptionInput,expectedCaseVersion:10n,precondition:pre(1n)})).status,409);
  const exceptionRead=(await fixtureRpc(dispatch,c.listCaseServiceExceptions,viewer,{caseId,receiptIdempotencyKey:exceptionInput.precondition.idempotencyKey})).body;
  assert.equal(exceptionRead.exceptionVersion,1n);
  assert.equal(exceptionRead.canWrite,false);
  assert.equal(exceptionRead.confirmedMutation?.originalRequestId,exception.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,c.listCaseServiceExceptions,tenantB,{caseId})).status,404);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.version,11n);
  await assert.rejects(sql("UPDATE crm_support_service_exceptions SET reason='tampered' WHERE tenant=? AND case_id=?",tenantId,caseId));
  console.log(JSON.stringify({event:"crm.service.manual-exception.native",result:"PASS",signed_staff:true,case_version:true,immutable:true,replay:true,case_unchanged:true}));
  // Public replies are immutable, separately projected and never transport effects.
  const replyInput={caseId,expectedCaseVersion:11n,text:"Public answer",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,viewer,replyInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,tenantB,replyInput)).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.listCasePublicReplies,tenantB,{caseId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...replyInput,text:" "})).status,400);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...replyInput,expectedCaseVersion:10n})).status,409);
  const added=await fixtureRpc(dispatch,c.addCasePublicReply,admin,replyInput);
  assert.equal(added.body.reply?.version,1n);
  assert.equal(added.body.reply?.text,"Public answer");
  assert.equal((await fixtureRpc(dispatch,c.addCasePublicReply,admin,replyInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...replyInput,text:"Changed replay"})).status,409);
  const visible=(await fixtureRpc(dispatch,c.listCasePublicReplies,viewer,{caseId,receiptIdempotencyKey:replyInput.precondition.idempotencyKey})).body;
  assert.equal(visible.canWrite,false);
  assert.equal(visible.conversationVersion,1n);
  assert.deepEqual(visible.replies.map(r=>r.text),["Public answer"]);
  assert.equal(visible.confirmedMutation?.originalRequestId,added.body.receipt?.originalRequestId);
  const competingReplies=await Promise.all(["Second A","Second B"].map(text=>fixtureRpcRace(dispatch,c.addCasePublicReply,admin,{caseId,expectedCaseVersion:11n,text,precondition:pre(1n)})));
  assert.deepEqual(competingReplies.map(result=>result.status).sort(),[200,409]);
  const first=(await fixtureRpc(dispatch,c.listCasePublicReplies,viewer,{caseId,page:{pageSize:1}})).body;
  assert.equal(first.replies.length,1);
  assert.ok(first.pageInfo?.nextPageToken);
  const secondPage=(await fixtureRpc(dispatch,c.listCasePublicReplies,viewer,{caseId,page:{pageSize:1,pageToken:first.pageInfo.nextPageToken}})).body;
  assert.equal(secondPage.replies[0]?.version,2n);
  const failureInput={caseId,expectedCaseVersion:11n,text:"Atomic rollback",precondition:pre(2n)};
  await sql("CREATE TRIGGER fixture_reply_abort BEFORE INSERT ON crm_audit WHEN NEW.action='support.case.public_reply' BEGIN SELECT RAISE(ABORT,'fixture reply rollback'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,failureInput)).status,503);
    assert.equal((await fixtureRpc(dispatch,c.listCasePublicReplies,viewer,{caseId})).body.conversationVersion,2n);
  }finally{await sql("DROP TRIGGER fixture_reply_abort");}
  assert.equal((await fixtureRpc(dispatch,c.addCasePublicReply,admin,failureInput)).body.reply?.version,3n);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_public_replies WHERE tenant=? AND case_id=?",tenantId,caseId))[0]?.n,3);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.case.public_reply'",tenantId,caseId))[0]?.n,3);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.version,11n);
  await assert.rejects(sql("UPDATE crm_support_public_replies SET body='tampered' WHERE tenant=? AND case_id=?",tenantId,caseId));
  await assert.rejects(sql("DELETE FROM crm_support_public_replies WHERE tenant=? AND case_id=?",tenantId,caseId));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.service.public-replies.native",result:"PASS",role_tenant:true,receipt_recovery:true,replay_conflict:true,cas_race:true,rollback:true,public_only:true,pagination:true}));
  // A signed human from a different workspace gets only the granted case.
  const contactId=randomUUID(),unrelatedContactId=randomUUID();
  const contact=ContactPointService.method;
  for(const [contactPointId,partyId] of [[contactId,party],[unrelatedContactId,otherParty]] as const){
    await fixtureRpc(dispatch,contact.createContactPoint,admin,{contactPointId,partyId,kind:ContactPointKind.EMAIL,value:foreignIdentity,preferred:false,precondition:pre()});
  }
  const grantId=randomUUID(),scope={grantId,caseId};
  const grantInput={caseId,grantId,contactPointId:contactId,expectedCaseVersion:11n,expiresAt:{seconds:BigInt(Math.floor(Date.now()/1000)+86400),nanos:0},precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,tenantB,{scope})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.issueCasePortalGrant,viewer,grantInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.issueCasePortalGrant,admin,{...grantInput,contactPointId:unrelatedContactId})).status,400);
  const grant=(await fixtureRpc(dispatch,c.issueCasePortalGrant,admin,grantInput)).body;
  assert.equal(grant.grant?.subjectIdentity,foreignIdentity);
  assert.equal(grant.grant?.effective,true);
  assert.equal((await fixtureRpc(dispatch,c.issueCasePortalGrant,admin,grantInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,c.listPortalCases,tenantB,{scope})).body.cases.length,1);
  const intake={scope,newCaseId:randomUUID(),subject:"Customer submitted question",description:"Own request",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.submitPortalCase,tenantB,intake)).status,403);
  const intakeGrantId=randomUUID(),intakeScope={grantId:intakeGrantId,caseId};
  await fixtureRpc(dispatch,c.issueCasePortalGrant,admin,{...grantInput,grantId:intakeGrantId,allowIntake:true,precondition:pre()});
  const intakeRequest={...intake,scope:intakeScope};
  assert.equal((await fixtureRpcError(dispatch,c.submitPortalCase,viewer,intakeRequest)).status,404);
  const submitted=(await fixtureRpc(dispatch,c.submitPortalCase,tenantB,intakeRequest)).body;
  assert.equal(submitted.case?.caseId,intake.newCaseId);
  assert.equal(submitted.case?.status,CaseStatus.OPEN);
  assert.equal((await fixtureRpc(dispatch,c.submitPortalCase,tenantB,intakeRequest)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.submitPortalCase,tenantB,{...intakeRequest,subject:"Changed request"})).status,409);
  const childScope={grantId:intakeGrantId,caseId:intake.newCaseId};
  assert.equal((await fixtureRpc(dispatch,c.getPortalCase,tenantB,{scope:childScope,receiptIdempotencyKey:intake.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,submitted.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,tenantB,{scope:{...scope,caseId:intake.newCaseId}})).status,404);
  const firstOwnPage=(await fixtureRpc(dispatch,c.listPortalCases,tenantB,{scope:intakeScope,page:{pageSize:1}})).body;
  assert.equal(firstOwnPage.canSubmit,true);
  const secondOwnPage=(await fixtureRpc(dispatch,c.listPortalCases,tenantB,{scope:intakeScope,page:{pageSize:1,pageToken:firstOwnPage.pageInfo?.nextPageToken??""}})).body;
  assert.deepEqual([...firstOwnPage.cases,...secondOwnPage.cases].map(item=>item.caseId).sort(),[caseId,intake.newCaseId].sort());
  assert.equal((await fixtureRpc(dispatch,c.getCase,admin,{caseId:intake.newCaseId})).body.case?.accountId,account);
  assert.equal((await fixtureRpcError(dispatch,c.getCase,tenantB,{caseId:intake.newCaseId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.issueCasePortalGrant,admin,{...grantInput,expiresAt:{seconds:grantInput.expiresAt.seconds+1n,nanos:0}})).status,409);
  const grants=(await fixtureRpc(dispatch,c.listCasePortalGrants,admin,{caseId,receiptIdempotencyKey:grantInput.precondition.idempotencyKey})).body;
  assert.equal(grants.grants.length,2);
  assert.equal(grants.confirmedMutation?.originalRequestId,grant.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,c.listCasePortalGrants,viewer,{caseId})).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,viewer,{scope})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,knownService,{scope})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,tenantB,{scope:{...scope,caseId:accountCase}})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.getCase,tenantB,{caseId})).status,404);
  const projected=(await fixtureRpc(dispatch,c.getPortalCase,tenantB,{scope})).body;
  assert.equal(projected.caseId,caseId);
  assert.equal(projected.caseVersion,11n);
  assert.equal(projected.conversationVersion,3n);
  assert.equal(projected.replies.length,3);
  assert.equal(projected.replies[0]?.text,"Public answer");
  assert.ok(!JSON.stringify(projected,(_,value)=>typeof value==="bigint"?String(value):value).includes("Private description"));
  const customerReply={scope,expectedCaseVersion:11n,text:"Customer follow-up",precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,c.replyPortalCase,viewer,customerReply)).status,404);
  const reply=(await fixtureRpc(dispatch,c.replyPortalCase,tenantB,customerReply)).body;
  assert.equal(reply.reply?.fromCustomer,true);
  assert.equal(reply.reply?.version,4n);
  assert.equal((await fixtureRpc(dispatch,c.replyPortalCase,tenantB,customerReply)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,c.getPortalCase,tenantB,{scope,receiptIdempotencyKey:customerReply.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,reply.receipt?.originalRequestId);
  assert.equal((await fixtureRpc(dispatch,c.getPortalCase,tenantB,{scope,receiptIdempotencyKey:replyInput.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpc(dispatch,c.listCasePublicReplies,admin,{caseId})).body.replies.at(-1)?.fromCustomer,true);
  const articleId=randomUUID(),revisionId=randomUUID(),locale="en";
  await fixtureRpc(dispatch,KnowledgeService.method.createArticleRevision,admin,{articleId,revisionId,locale,content:{title:"Portal draft "+articleId,body:"Never visible",summary:"",category:"Help",tags:[],source:"Internal"},expectedPreviousRevision:0n,precondition:pre()});
  assert.equal((await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId})).body.articles.length,0);
  assert.equal((await fixtureRpcError(dispatch,c.searchPortalKnowledge,viewer,{scope,query:articleId})).status,404);
  const reviewer=jwt(second);
  await fixtureRpc(dispatch,KnowledgeService.method.submitArticleReview,admin,{articleId,revisionId,locale,precondition:pre(1n)});
  assert.equal((await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId})).body.articles.length,0);
  await fixtureRpc(dispatch,KnowledgeService.method.publishArticleRevision,reviewer,{articleId,revisionId,locale,precondition:pre(2n)});
  const published=(await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId,locale})).body.articles;
  assert.equal(published.length,1);
  assert.equal(published[0]?.revisionId,revisionId);
  assert.equal(published[0]?.version,3n);
  // C114: a translation really exists, but neither a draft nor its review
  // revision may be disclosed through the signed customer grant.
  const ruRevision={articleId,revisionId:randomUUID(),locale:"ru"};
  const hiddenTitle="Unpublished translation "+articleId;
  await fixtureRpc(dispatch,KnowledgeService.method.createArticleRevision,admin,{...ruRevision,
    content:{title:hiddenTitle,body:"Never visible in translation",summary:"Hidden summary",category:"Help",tags:[],source:"Internal"},
    expectedPreviousRevision:0n,precondition:pre()});
  assert.equal((await fixtureRpc(dispatch,KnowledgeService.method.getArticleRevision,admin,ruRevision)).body.revision?.revisionId,ruRevision.revisionId);
  for(const phase of ["draft","review"]){
    if(phase==="review")await fixtureRpc(dispatch,KnowledgeService.method.submitArticleReview,admin,{...ruRevision,precondition:pre(1n)});
    assert.equal((await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId,locale:"ru"})).body.articles.length,0);
    assert.equal((await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:hiddenTitle})).body.articles.length,0);
    const visible=(await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId,locale})).body.articles;
    assert.deepEqual(visible.map(a=>a.revisionId),[revisionId]);
    assert.ok(!JSON.stringify(visible,(_,value)=>typeof value==="bigint"?String(value):value).includes(hiddenTitle));
    assert.equal((await fixtureRpcError(dispatch,KnowledgeService.method.getArticleRevision,tenantB,ruRevision)).status,404);
    assert.equal((await fixtureRpcError(dispatch,c.recordPortalKnowledgeOutcome,tenantB,{scope,...ruRevision,revisionVersion:phase==="draft"?1n:2n,
      outcome:PortalKnowledgeOutcomeKind.SOLVED_WITHOUT_NEW_CASE,precondition:pre()})).status,404);
  }
  console.log(JSON.stringify({event:"crm.native-w10c-portal-translation",result:"PASS",actual_translation:true,draft_hidden:true,review_hidden:true,
    published_locale_preserved:true,direct_outcome_denied:true}));
  const knowledgeOutcome={scope,articleId,revisionId,locale,revisionVersion:3n,outcome:PortalKnowledgeOutcomeKind.SOLVED_WITHOUT_NEW_CASE,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.recordPortalKnowledgeOutcome,viewer,knowledgeOutcome)).status,404);
  const recordedOutcome=(await fixtureRpc(dispatch,c.recordPortalKnowledgeOutcome,tenantB,knowledgeOutcome)).body;
  assert.equal(recordedOutcome.outcome?.outcome,PortalKnowledgeOutcomeKind.SOLVED_WITHOUT_NEW_CASE);
  assert.equal((await fixtureRpc(dispatch,c.recordPortalKnowledgeOutcome,tenantB,knowledgeOutcome)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,c.getPortalCase,tenantB,{scope,receiptIdempotencyKey:knowledgeOutcome.precondition.idempotencyKey})).body.confirmedMutation?.originalRequestId,recordedOutcome.receipt?.originalRequestId);
  assert.equal((await fixtureRpc(dispatch,c.listCaseCustomerOutcomes,viewer,{caseId})).body.solvedWithoutNewCase,1);
  assert.equal((await fixtureRpcError(dispatch,c.listCaseCustomerOutcomes,tenantB,{caseId})).status,404);
  await fixtureRpc(dispatch,KnowledgeService.method.retireArticleRevision,reviewer,{articleId,revisionId,locale,precondition:pre(3n)});
  assert.equal((await fixtureRpcError(dispatch,c.recordPortalKnowledgeOutcome,tenantB,{...knowledgeOutcome,precondition:pre()})).status,404);
  assert.equal((await fixtureRpc(dispatch,c.recordPortalKnowledgeOutcome,tenantB,knowledgeOutcome)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId})).body.articles.length,0);
  const openedArticle=randomUUID(),openedRevision=randomUUID();
  await fixtureRpc(dispatch,KnowledgeService.method.createArticleRevision,admin,{articleId:openedArticle,revisionId:openedRevision,locale,content:{title:"Follow-up "+openedArticle,body:"Contact support",summary:"Follow-up",category:"Help",tags:[],source:"Internal"},expectedPreviousRevision:0n,precondition:pre()});
  await fixtureRpc(dispatch,KnowledgeService.method.submitArticleReview,admin,{articleId:openedArticle,revisionId:openedRevision,locale,precondition:pre(1n)});
  await fixtureRpc(dispatch,KnowledgeService.method.publishArticleRevision,reviewer,{articleId:openedArticle,revisionId:openedRevision,locale,precondition:pre(2n)});
  const openedOutcome={scope:intakeScope,articleId:openedArticle,revisionId:openedRevision,locale,revisionVersion:3n,outcome:PortalKnowledgeOutcomeKind.NEW_CASE_OPENED,openedCaseId:intake.newCaseId,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.recordPortalKnowledgeOutcome,tenantB,{...openedOutcome,openedCaseId:accountCase})).status,404);
  const offered=(await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope:intakeScope,query:openedArticle})).body.articles;
  assert.equal(offered.length,1);
  const opened=await fixtureRpc(dispatch,c.recordPortalKnowledgeOutcome,tenantB,openedOutcome);
  assert.equal(opened.body.outcome?.openedCaseId,intake.newCaseId);
  assert.ok(opened.body.receipt?.requestId);
  const openedReplay=await fixtureRpc(dispatch,c.recordPortalKnowledgeOutcome,tenantB,openedOutcome);
  assert.equal(openedReplay.body.receipt?.replayed,true);
  assert.equal(openedReplay.body.receipt?.originalRequestId,opened.body.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,c.searchPortalKnowledge,tenantB,{scope:intakeScope,query:openedArticle})).body.articles[0]?.ownOutcome?.openedCaseId,intake.newCaseId);
  const outcomeCounts=(await fixtureRpc(dispatch,c.listCaseCustomerOutcomes,viewer,{caseId})).body;
  assert.equal(outcomeCounts.newCaseOpened,1);
  assert.equal(outcomeCounts.solvedWithoutNewCase,1);
  await fixtureRpc(dispatch,c.revokeCasePortalGrant,admin,{caseId,grantId:intakeGrantId,precondition:pre(1n)});
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,tenantB,{scope:childScope})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.listPortalCases,tenantB,{scope:intakeScope})).status,404);
  console.log(JSON.stringify({event:"crm.service.portal-intake.native",result:"PASS",explicit_permission:true,canonical_case:true,own_scope:true,original_receipt:true,revocation:true,pagination:true}));
  const revoke={caseId,grantId,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,c.revokeCasePortalGrant,viewer,revoke)).status,403);
  assert.equal((await fixtureRpc(dispatch,c.revokeCasePortalGrant,admin,revoke)).body.grant?.revoked,true);
  assert.equal((await fixtureRpc(dispatch,c.revokeCasePortalGrant,admin,revoke)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,tenantB,{scope})).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.replyPortalCase,tenantB,customerReply)).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.searchPortalKnowledge,tenantB,{scope,query:articleId})).status,404);
  const secondGrantId=randomUUID(),secondScope={...scope,grantId:secondGrantId};
  await fixtureRpc(dispatch,c.issueCasePortalGrant,admin,{...grantInput,grantId:secondGrantId,precondition:pre()});
  await fixtureRpc(dispatch,contact.updateContactPoint,admin,{contactPointId:contactId,value:foreignIdentity,status:ContactPointStatus.INACTIVE,preferred:false,precondition:pre(1n)});
  assert.equal((await fixtureRpcError(dispatch,c.getPortalCase,tenantB,{scope:secondScope})).status,404);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_users WHERE email=? AND tenant_id=?",foreignIdentity,tenantId))[0]?.n,0);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_public_replies WHERE tenant=? AND case_id=?",tenantId,caseId))[0]?.n,4);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.service.portal.native",result:"PASS",cross_workspace_scope:true,contact_revocation:true,staff_denial:true,draft_hidden:true,reply_replay:true,no_membership:true}));
  // Template application uses the existing public reply and original receipt.
  const templateId=randomUUID();
  const template={templateId,name:"Contract follow-up",text:"Template answer",steps:["Check coverage","Confirm resolution"],active:true,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.saveCaseReplyTemplate,viewer,template)).status,403);
  const createdTemplate=(await fixtureRpc(dispatch,c.saveCaseReplyTemplate,admin,template)).body;
  assert.equal(createdTemplate.template?.version,1n);
  assert.equal((await fixtureRpc(dispatch,c.saveCaseReplyTemplate,admin,template)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.saveCaseReplyTemplate,admin,{...template,name:"Changed"})).status,409);
  assert.equal((await fixtureRpc(dispatch,c.listCaseReplyTemplates,tenantB,{templateId})).body.templates.length,0);
  const tplRead=(await fixtureRpc(dispatch,c.listCaseReplyTemplates,viewer,{templateId,receiptIdempotencyKey:template.precondition.idempotencyKey})).body;
  assert.equal(tplRead.confirmedMutation?.originalRequestId,createdTemplate.receipt?.originalRequestId);
  const templated={caseId,expectedCaseVersion:11n,text:"Edited template answer",templateUse:{templateId,templateVersion:1n,completedSteps:template.steps},precondition:pre(4n)};
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...templated,templateUse:{...templated.templateUse,completedSteps:[template.steps[0]!]}})).status,400);
  const applied=(await fixtureRpc(dispatch,c.addCasePublicReply,admin,templated)).body;
  assert.equal(applied.reply?.version,5n);
  assert.deepEqual(applied.reply?.templateUse?.completedSteps,template.steps);
  const update={...template,text:"New version",steps:["New check"],active:false,precondition:pre(1n)};
  assert.equal((await fixtureRpc(dispatch,c.saveCaseReplyTemplate,admin,update)).body.template?.version,2n);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...templated,precondition:pre(5n)})).status,409);
  assert.equal((await fixtureRpc(dispatch,c.addCasePublicReply,admin,templated)).body.receipt?.replayed,true);
  const history=(await fixtureRpc(dispatch,c.listCaseReplyTemplates,viewer,{templateId,includeHistory:true,page:{pageSize:1}})).body;
  assert.equal(history.templates[0]?.version,2n);
  assert.equal((await fixtureRpc(dispatch,c.listCaseReplyTemplates,viewer,{templateId,includeHistory:true,page:{pageSize:1,pageToken:history.pageInfo?.nextPageToken??""}})).body.templates[0]?.version,1n);
  const afterTemplates=(await fixtureRpc(dispatch,c.listCasePublicReplies,viewer,{caseId})).body;
  assert.equal(afterTemplates.firstPublicResponseVersion,1n);
  assert.deepEqual(afterTemplates.firstPublicResponseAt,added.body.reply?.occurredAt);
  assert.deepEqual(afterTemplates.replies.at(-1)?.templateUse?.completedSteps,template.steps);
  await assert.rejects(sql("UPDATE crm_support_reply_template_versions SET name='tampered' WHERE tenant=? AND template_id=?",tenantId,templateId));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.service.reply-templates.native",result:"PASS",cas:true,immutable:true,guide_confirmation:true,retired_template_denied:true,original_reply_replay:true,first_public_response:true,tenant:true}));
  // A bounded macro executes original lifecycle and reply atomically.
  const macroCaseId=randomUUID(),macroTemplateId=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{caseId:macroCaseId,partyId:party,queueId,subject:"Macro fixture",priority:CasePriority.NORMAL,precondition:pre()});
  await fixtureRpc(dispatch,c.saveCaseReplyTemplate,admin,{...template,templateId:macroTemplateId,precondition:pre()});
  const macroUse={templateId:macroTemplateId,templateVersion:1n,completedSteps:template.steps,macroAction:CaseReplyMacroAction.START};
  const macroInput={caseId:macroCaseId,expectedCaseVersion:1n,text:"Working on this",templateUse:macroUse,precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,viewer,macroInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,tenantB,macroInput)).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...macroInput,templateUse:{...macroUse,completedSteps:[]}})).status,400);
  const started=(await fixtureRpc(dispatch,c.addCasePublicReply,admin,macroInput)).body;
  assert.equal(started.reply?.templateUse?.macroAction,CaseReplyMacroAction.START);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:macroCaseId})).body.case?.status,CaseStatus.IN_PROGRESS);
  assert.equal((await fixtureRpc(dispatch,c.addCasePublicReply,admin,macroInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...macroInput,text:"Conflicting replay"})).status,409);
  const resolveMacro={...macroInput,expectedCaseVersion:2n,text:"Resolved",templateUse:{...macroUse,macroAction:CaseReplyMacroAction.RESOLVE,macroReason:"Verified correction"},precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...resolveMacro,templateUse:{...resolveMacro.templateUse,macroReason:""}})).status,400);
  assert.equal((await fixtureRpcError(dispatch,c.addCasePublicReply,admin,{...resolveMacro,templateUse:macroUse})).status,409);
  const resolvedMacro=(await fixtureRpc(dispatch,c.addCasePublicReply,admin,resolveMacro)).body;
  assert.equal(resolvedMacro.reply?.templateUse?.macroAction,CaseReplyMacroAction.RESOLVE);
  const macroCase=(await fixtureRpc(dispatch,c.getCase,viewer,{caseId:macroCaseId})).body.case;
  assert.equal(macroCase?.status,CaseStatus.RESOLVED);
  assert.equal(macroCase?.version,3n);
  assert.equal((await fixtureRpc(dispatch,c.listCasePublicReplies,viewer,{caseId:macroCaseId})).body.conversationVersion,2n);
  assert.deepEqual((await sql("SELECT kind,version FROM crm_support_case_events WHERE tenant=? AND case_id=? ORDER BY version",tenantId,macroCaseId)).map(row=>[row.kind,row.version]),[["create",1],["start",2],["resolve",3]]);
  console.log(JSON.stringify({event:"crm.service.reply-macros.native",result:"PASS",original_lifecycle:true,role_tenant:true,replay:true,versioned_guide:true}));
  // Use a fresh active contact and a resolved case; feedback is signed, not
  // a staff claim. CSAT and explicit decline are distinct facts.
  const feedbackContact=contactId,feedbackGrant=randomUUID(),feedbackScope={grantId:feedbackGrant,caseId};
  await fixtureRpc(dispatch,contact.updateContactPoint,admin,{contactPointId:feedbackContact,value:foreignIdentity,status:ContactPointStatus.ACTIVE,preferred:false,precondition:pre(2n)});
  await fixtureRpc(dispatch,c.resolveCase,admin,{caseId,resolutionReason:"Customer feedback fixture",precondition:pre(11n)});
  await fixtureRpc(dispatch,c.issueCasePortalGrant,admin,{...grantInput,grantId:feedbackGrant,contactPointId:feedbackContact,expectedCaseVersion:12n,precondition:pre()});
  const surveyId=randomUUID(),declineSurveyId=randomUUID();
  await fixtureRpc(dispatch,CaseDepthService.method.saveFeedbackSurvey,admin,{surveyId,kind:"csat",question:"Satisfied?",active:true,precondition:pre()});
  await fixtureRpc(dispatch,CaseDepthService.method.saveFeedbackSurvey,admin,{surveyId:declineSurveyId,kind:"nps",question:"Recommend?",active:true,precondition:pre()});
  const feedback={scope:feedbackScope,expectedCaseVersion:12n,surveyId,surveyVersion:1n,outcome:FeedbackEvidenceOutcome.ANSWER,score:5,comment:"Actual fixture response",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,c.submitPortalFeedback,viewer,feedback)).status,404);
  assert.equal((await fixtureRpcError(dispatch,c.submitPortalFeedback,tenantB,{...feedback,score:0})).status,400);
  const response=(await fixtureRpc(dispatch,c.submitPortalFeedback,tenantB,feedback)).body;
  assert.equal(response.feedback?.score,5);
  assert.equal((await fixtureRpc(dispatch,c.submitPortalFeedback,tenantB,feedback)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,c.submitPortalFeedback,tenantB,{...feedback,precondition:pre()})).status,409);
  const {score:_score,...decline}=feedback;
  await fixtureRpc(dispatch,c.submitPortalFeedback,tenantB,{...decline,surveyId:declineSurveyId,outcome:FeedbackEvidenceOutcome.NO_RESPONSE,comment:"Declined",precondition:pre()});
  const customerSurveys=(await fixtureRpc(dispatch,c.listPortalSurveys,tenantB,{scope:feedbackScope})).body;
  assert.equal(customerSurveys.surveys.find(s=>s.surveyId===surveyId)?.answer?.score,5);
  assert.equal(customerSurveys.surveys.find(s=>s.surveyId===declineSurveyId)?.answer?.score,undefined);
  const staffOutcomes=(await fixtureRpc(dispatch,c.listCaseCustomerOutcomes,viewer,{caseId})).body;
  assert.equal(staffOutcomes.feedback.length,2);
  assert.equal(staffOutcomes.feedbackSummary.find(s=>s.measurement===1)?.metricMilli,100000n);
  assert.equal(staffOutcomes.feedbackSummary.find(s=>s.measurement===2)?.noResponse,1);
  assert.equal(staffOutcomes.feedbackSummary.find(s=>s.measurement===2)?.metricMilli,undefined);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.service.portal-outcomes.native",result:"PASS",explicit_feedback:true,explicit_decline:true,knowledge_exact_revision:true,immutable_receipt:true,role_scope:true}));
  // A new original Case created while the parties are canonically linked
  // must be explicitly reviewed; the original owner is never reassigned.
  const ir=IdentityResolutionService.method,operationId=randomUUID();
  const consent=ConsentAuthorizationService.method;
  const consentContactId=randomUUID(),authorizationId=randomUUID();
  await fixtureRpc(dispatch,contact.createContactPoint,admin,{contactPointId:consentContactId,partyId:party,
    kind:ContactPointKind.EMAIL,value:identity,preferred:false,precondition:pre()});
  await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{contactPointId:consentContactId,precondition:pre(1n)});
  const consentScope={partyId:party,contactPointId:consentContactId,purpose:"identity.unmerge.fixture",channel:1};
  await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,{
    authorizationId,partyId:party,contactPointId:consentContactId,purpose:consentScope.purpose,jurisdiction:"eu",precondition:pre()});
  assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,viewer,consentScope)).body.allowed,true);
  const oldAccount=(await fixtureRpc(dispatch,AccountService.method.getAccount,viewer,{accountId:account})).body.account;
  const deals=DealService.method;
  const createLinkedDeal=async(name:string)=>{
    const payload={...dealCreationInput(randomUUID(),account,consentContactId),name,precondition:pre()};
    const result=(await fixtureRpc(dispatch,deals.createDeal,admin,payload)).body;
    assert.ok(result.deal&&result.receipt?.requestId);
    return {payload,deal:result.deal,requestId:result.receipt.requestId};
  };
  const oldDeal=await createLinkedDeal("AR02 original commercial reference");
  await fixtureRpc(dispatch,ir.mergeParty,admin,{operationId,sourcePartyId:party,survivorPartyId:otherParty,
    sourcePartyVersion:1n,survivorPartyVersion:1n,reason:"manual_identity_review",precondition:pre()});
  const originalSnapshot=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId})).body.originalReferenceSnapshot;
  assert.ok(originalSnapshot);
  const withdrawn=(await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,knownService,{
    authorizationId,precondition:pre(1n)})).body.authorization;
  assert.equal(withdrawn?.status,2);
  assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,viewer,consentScope)).body.allowed,false);
  const newCaseId=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{...common,caseId:newCaseId,partyId:party,accountId:account,precondition:pre()});
  const beforeReview=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'");
  const review=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId})).body.linkReview;
  assert.ok(review?.complete&&!review.committed&&review.originalSnapshotAvailable);
  assert.deepEqual(review.links.map(row=>[row.resourceId,row.partyId,row.accountId,row.resourceVersion]),[[newCaseId,party,account,1n]]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='tenant-a'"),beforeReview);
  assert.equal((await fixtureRpcError(dispatch,ir.getMergeOperation,tenantB,{operationId})).status,404);
  const undo={operationId,sourcePartyVersion:1n,survivorPartyVersion:1n,reason:"incorrect_merge",precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,ir.unmergeParty,admin,undo)).status,409);
  await assert.rejects(async()=>sql("UPDATE crm_identity_merge_records SET status='unmerged',version=2 WHERE tenant=? AND id=?","tenant-a",operationId),/IDENTITY_UNMERGE_LINK_REVIEW_CHANGED/);
  assert.equal((await fixtureRpcError(dispatch,ir.unmergeParty,viewer,{...undo,reviewedLinks:review.links})).status,403);
  const secondCaseId=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{...common,caseId:secondCaseId,partyId:otherParty,precondition:pre()});
  assert.equal((await fixtureRpcError(dispatch,ir.unmergeParty,admin,{...undo,reviewedLinks:review.links})).status,409);
  const indirectCaseId=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{...common,caseId:indirectCaseId,accountId:account,precondition:pre()});
  const firstRead=(await fixtureRpc(dispatch,ir.getMergeOperation,admin,{operationId,page:{pageSize:1}})).body;
  const firstPage=firstRead.linkReview;
  assert.ok(firstPage&&!firstPage.complete&&firstRead.pageInfo?.nextPageToken);
  assert.equal(firstPage.links[0]?.kind,UnmergeLinkKind.ACCOUNT_CASE);
  assert.equal(firstPage.links[0]?.resourceId,indirectCaseId);
  const rest=(await fixtureRpc(dispatch,ir.getMergeOperation,admin,{operationId,page:{pageSize:2,pageToken:firstRead.pageInfo.nextPageToken}})).body.linkReview;
  assert.ok(rest?.complete&&rest.links.length===2);
  const current=(await fixtureRpc(dispatch,ir.getMergeOperation,admin,{operationId})).body.linkReview;
  assert.ok(current?.complete&&current.links.length===3);
  assert.deepEqual([...firstPage.links,...rest.links],current.links);
  assert.equal((await fixtureRpcError(dispatch,ir.unmergeParty,admin,{...undo,reviewedLinks:firstPage.links})).status,409);
  // A new commercial owner write invalidates the previously complete Case review.
  const newDeal=await createLinkedDeal("AR02 new commercial reference");
  assert.equal((await fixtureRpcError(dispatch,ir.unmergeParty,admin,{...undo,reviewedLinks:current.links})).status,409);
  const combined=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId})).body.linkReview;
  assert.ok(combined?.complete&&combined.links.length===4);
  const commercialLink=combined.links.find(row=>row.resourceId===newDeal.deal.dealId);
  assert.ok(commercialLink);
  assert.equal(commercialLink.kind,UnmergeLinkKind.ACCOUNT_DEAL);
  assert.equal(commercialLink.partyId,party);
  assert.equal(commercialLink.accountId,account);
  assert.equal(commercialLink.resourceVersion,1n);
  assert.ok(!combined.links.some(row=>row.resourceId===oldDeal.deal.dealId));
  assert.deepEqual(combined.links.filter(row=>row.resourceId!==newDeal.deal.dealId),current.links);
  const reviewedUndo={...undo,reviewedLinks:combined.links};
  const undone=(await fixtureRpc(dispatch,ir.unmergeParty,admin,reviewedUndo)).body;
  assert.equal(undone.operation?.active,false);
  assert.equal((await fixtureRpc(dispatch,ir.unmergeParty,admin,reviewedUndo)).body.receipt?.replayed,true);
  const saved=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId})).body.linkReview;
  assert.equal(saved?.committed,true);
  assert.deepEqual(saved?.links,combined.links);
  assert.deepEqual((await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId})).body.originalReferenceSnapshot,originalSnapshot);
  for(const entry of [oldDeal,newDeal]){
    const recovered=(await fixtureRpc(dispatch,deals.getDeal,viewer,{dealId:entry.deal.dealId,
      receiptIdempotencyKey:entry.payload.precondition.idempotencyKey})).body;
    assert.deepEqual(recovered.deal,entry.deal);
    assert.equal(recovered.confirmedMutation?.originalRequestId,entry.requestId);
    assert.equal(recovered.confirmedMutation?.resourceVersion,1n);
    assert.equal((await fixtureRpcError(dispatch,deals.getDeal,tenantB,{dealId:entry.deal.dealId})).status,404);
  }
  for(const [id,owner,client] of [[newCaseId,party,account],[secondCaseId,otherParty,undefined],[indirectCaseId,undefined,account]] as const){
    const value=(await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case;
    assert.equal(value?.partyId,owner);assert.equal(value?.accountId,client);assert.equal(value?.version,1n);
  }
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId})).body.case?.partyId,party);
  assert.equal((await fixtureRpc(dispatch,ir.resolveCanonicalParty,viewer,{partyId:party})).body.canonicalPartyId,party);
  assert.deepEqual((await fixtureRpc(dispatch,AccountService.method.getAccount,viewer,{accountId:account})).body.account,oldAccount);
  assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,viewer,consentScope)).body.allowed,false);
  assert.deepEqual((await fixtureRpc(dispatch,consent.getConsentAuthorization,viewer,{authorizationId})).body.authorization,withdrawn);
  console.log(JSON.stringify({event:"crm.native-w10c-unmerge-case-review",result:"PASS",new_cases:true,
    stale_review_denied:true,d1_guard:true,explicit_original_mapping:true,tenant_isolation:true,
    immutable_readback:true,original_account_preserved:true,withdrawn_consent_still_denied:true,replay:true,
    original_and_new_deals_preserved:true,commercial_change_invalidates_review:true,original_deal_receipts:true}));
  return {foreignAccount:{id:foreignAccount,name:"Support account "+foreignAccount},webChatCaseFixture:{partyId:party,caseId,accountCaseId:accountCase}};
}

type BrowserFixture={
  page:Page;sql:BrowserSql;tenantA:string;partyId:string;accountId:string;adminIdentity:string;runId:string;
  navigate:(hash:string,title:string)=>Promise<void>;
  reloadDocument:()=>Promise<unknown>;
  checkpoint:(label:string)=>void;
  selectPagedPicker:(scope:Page|Locator,label:string,id:string,kind?:string)=>Promise<void>;
  assertMutation:(response:Response,method:string,options?:{replay?:boolean})=>Promise<void>;
};

export async function verifyBrowserServiceCases({page,sql,tenantA,partyId,accountId,adminIdentity,runId,
  navigate,reloadDocument,checkpoint,selectPagedPicker,assertMutation}:BrowserFixture){
  const mutate=async(button:Locator,method:Parameters<typeof fixtureRpcPath>[0])=>{
    const pending=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(method)&&response.request().method()==="POST");
    await button.click();await assertMutation(await pending,method.name);
    await page.getByRole("heading",{name:/^Сохранено/}).last().waitFor();
  };
  // Use the existing Access Team UI; this is the same native signed human
  // admin fixture, not a fabricated Support roster or service assignee.
  const teamName="Browser support team "+runId;
  await navigate("team","Команда и распределение работы");
  await page.getByRole("button",{name:"Создать команду",exact:true}).click();
  await page.getByLabel("Название команды",{exact:true}).fill(teamName);
  const teamForm=page.getByRole("form",{name:"Настройка команды"});
  await teamForm.getByLabel(adminIdentity,{exact:true}).check();
  await mutate(teamForm.getByRole("button",{name:"Сохранить команду",exact:true}),m.createTeam);
  const teamId=(await sql("SELECT id FROM crm_access_teams WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,teamName))[0]?.id;
  assert.equal(typeof teamId,"string");
  await navigate("service?partyId="+encodeURIComponent(partyId)+"&accountId="+encodeURIComponent(accountId),"Обращения");
  const queueName="Browser support queue "+runId;
  await page.getByRole("button",{name:"Новая очередь",exact:true}).click();
  await page.getByLabel("Название очереди",{exact:true}).fill(queueName);
  await page.getByLabel("Команда очереди",{exact:true}).selectOption(String(teamId));
  await mutate(page.getByRole("button",{name:"Сохранить очередь",exact:true}),c.createQueue);
  const queueId=String((await sql("SELECT id FROM crm_support_queues WHERE tenant=? AND name=?",tenantA,queueName))[0]?.id);
  assert.ok(queueId&&queueId!=="undefined");
  const subject="Browser support case "+runId;
  await page.getByRole("button",{name:"Новое обращение",exact:true}).click();
  await selectPagedPicker(page,"Участник",partyId);
  await selectPagedPicker(page,"Клиент",accountId,"account");
  await page.getByLabel("Тема обращения",{exact:true}).fill(subject);
  await page.getByLabel("Описание",{exact:true}).fill("Browser internal description");
  await page.getByLabel("Очередь обращения",{exact:true}).selectOption(queueId);
  const save=()=>page.getByRole("button",{name:"Сохранить",exact:true});
  await mutate(save(),c.createCase);
  const caseId=String((await sql("SELECT id FROM crm_support_cases WHERE tenant=? AND subject=?",tenantA,subject))[0]?.id);
  assert.ok(caseId&&caseId!=="undefined");
  const supervisorHash="workday?teamId="+encodeURIComponent(String(teamId))+"&view=exceptions";
  const beforeRead=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
  await navigate(supervisorHash,"Очередь исключений руководителя");
  const supervisorCases=page.getByRole("region",{name:"Обращения и SLA",exact:true});
  await expect(supervisorCases.getByRole("link",{name:subject,exact:true})).toBeVisible();
  await reloadDocument();
  await expect(supervisorCases.getByRole("link",{name:subject,exact:true})).toBeVisible();
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),beforeRead);
  await supervisorCases.getByRole("link",{name:subject,exact:true}).click();
  await page.getByRole("heading",{name:"История обращения",exact:true}).waitFor();
  await page.getByRole("button",{name:"Назначить",exact:true}).click();
  await page.getByLabel("Ответственный сотрудник",{exact:true}).selectOption(adminIdentity);
  await mutate(save(),c.assignCase);
  await navigate(supervisorHash,"Очередь исключений руководителя");
  await expect(supervisorCases.getByText("На этой странице исключений нет.",{exact:true})).toBeVisible();
  await expect(supervisorCases.getByRole("link",{name:subject,exact:true})).toHaveCount(0);
  await navigate("service?caseId="+encodeURIComponent(caseId),"Обращения");
  await page.getByRole("heading",{name:"История обращения",exact:true}).waitFor();
  checkpoint("W10C supervisor original unassigned Case, reload, no read audit, original assignment, exception removed");
  await page.getByRole("button",{name:"Изменить приоритет",exact:true}).click();
  await page.getByLabel("Приоритет",{exact:true}).last().selectOption(String(CasePriority.HIGH));
  await mutate(save(),c.changeCasePriority);
  await page.getByRole("button",{name:"В работу",exact:true}).click();
  await mutate(save(),c.startCase);
  await page.getByRole("button",{name:"Добавить внутреннюю заметку",exact:true}).click();
  await page.getByLabel("Текст внутренней заметки",{exact:true}).fill("Browser internal note "+runId);
  await mutate(save(),c.addInternalNote);
  await page.getByRole("button",{name:"Решить",exact:true}).click();
  await page.getByLabel("Причина",{exact:true}).fill("Browser resolution");
  await mutate(save(),c.resolveCase);
  await page.getByRole("button",{name:"Открыть повторно",exact:true}).click();
  await page.getByLabel("Причина",{exact:true}).fill("Browser reopen");
  await mutate(save(),c.reopenCase);
  // Filtered list, original record, Back and reload share the native route.
  const navigationBefore=await sql("SELECT * FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId);
  const navigationAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
  await navigate("service?partyId="+encodeURIComponent(partyId)+"&accountId="+encodeURIComponent(accountId),"Обращения");
  const filters=page.locator("section").filter({has:page.getByRole("heading",{name:"Фильтры обращений",exact:true})});
  await filters.getByLabel("Очередь",{exact:true}).selectOption(queueId);
  await filters.getByLabel("Статус",{exact:true}).selectOption(String(CaseStatus.OPEN));
  await filters.getByLabel("Приоритет",{exact:true}).selectOption(String(CasePriority.HIGH));
  await filters.getByLabel("Команда",{exact:true}).selectOption(String(teamId));
  await filters.getByLabel("Ответственный",{exact:true}).selectOption(adminIdentity);
  const openFromList=page.locator("section").filter({has:page.getByRole("heading",{name:subject,exact:true})}).getByRole("button",{name:"Открыть обращение",exact:true});
  await expect(openFromList).toBeVisible();
  const listUrl=page.url();
  const assertFilters=async()=>{
    const route=new URLSearchParams((page.url().split("#")[1]??"").split("?")[1]);
    assert.equal(route.get("partyId"),partyId);assert.equal(route.get("accountId"),accountId);
    assert.equal(route.get("queueId"),queueId);assert.equal(route.get("status"),String(CaseStatus.OPEN));
    assert.equal(route.get("priority"),String(CasePriority.HIGH));assert.equal(route.get("assigneeIdentity"),adminIdentity);
    assert.equal(route.get("teamId"),teamId);
    await expect(filters.getByLabel("Очередь",{exact:true})).toHaveValue(queueId);
    await expect(filters.getByLabel("Статус",{exact:true})).toHaveValue(String(CaseStatus.OPEN));
    await expect(filters.getByLabel("Приоритет",{exact:true})).toHaveValue(String(CasePriority.HIGH));
    await expect(filters.getByLabel("Команда",{exact:true})).toHaveValue(String(teamId));
    await expect(filters.getByLabel("Ответственный",{exact:true})).toHaveValue(adminIdentity);
    return route;
  };
  assert.equal((await assertFilters()).has("caseId"),false);
  await openFromList.click();
  await expect(page.getByRole("link",{name:"Постоянная ссылка на обращение",exact:true})).toHaveCount(0);
  await expect(page.getByText("ID обращения: "+caseId,{exact:true})).toBeVisible();
  assert.equal((await assertFilters()).get("caseId"),caseId);
  const recordUrl=page.url();
  await reloadDocument();
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  assert.equal((await assertFilters()).get("caseId"),caseId);
  await expect(page.getByText("ID обращения: "+caseId,{exact:true})).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await expect(openFromList).toBeVisible();
  assert.equal((await assertFilters()).has("caseId"),false);
  await expect(page.getByText("ID обращения: "+caseId,{exact:true})).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(recordUrl);
  await expect(page.getByText("ID обращения: "+caseId,{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Закрыть карточку",exact:true}).click();
  await expect(page).toHaveURL(listUrl);
  await expect(openFromList).toBeVisible();
  assert.equal((await assertFilters()).has("caseId"),false);
  await openFromList.click();
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  assert.equal((await assertFilters()).get("caseId"),caseId);
  const listRegion=page.getByRole("region",{name:"Список обращений",exact:true});
  const detailCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Карточка обращения",exact:true})});
  // Fail real signed owner reads independently. No retry before observing
  // the failed UI, and no fabricated empty result or forced click.
  const listPath="**"+fixtureRpcPath(c.listCases);
  await page.route(listPath,route=>route.abort());
  try{
    await reloadDocument();
    await expect(listRegion.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
    await expect(listRegion.getByRole("heading",{name:subject,exact:true})).toHaveCount(0);
    await expect(listRegion.getByText("Обращений нет.",{exact:true})).toHaveCount(0);
    await expect(detailCard.getByText("ID обращения: "+caseId,{exact:true})).toBeVisible();
  }finally{await page.unroute(listPath);}
  await listRegion.getByRole("button",{name:"Повторить чтение",exact:true}).click();
  await expect(listRegion.getByRole("heading",{name:subject,exact:true})).toBeVisible();
  const detailPath="**"+fixtureRpcPath(c.getCase);
  await page.route(detailPath,route=>route.abort());
  try{
    await reloadDocument();
    await expect(detailCard.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
    await expect(detailCard.getByText("ID обращения: "+caseId,{exact:true})).toHaveCount(0);
    await expect(detailCard.getByRole("button",{name:"Решить",exact:true})).toHaveCount(0);
    await expect(listRegion.getByRole("heading",{name:subject,exact:true})).toBeVisible();
  }finally{await page.unroute(detailPath);}
  await detailCard.getByRole("button",{name:"Повторить чтение",exact:true}).click();
  await expect(detailCard.getByText("ID обращения: "+caseId,{exact:true})).toBeVisible();
  assert.equal((await assertFilters()).get("caseId"),caseId);
  await filters.getByRole("button",{name:"Сбросить фильтры обращений",exact:true}).click();
  const reset=new URLSearchParams((page.url().split("#")[1]??"").split("?")[1]);
  assert.equal(reset.get("caseId"),caseId);assert.equal(reset.get("accountId"),accountId);assert.equal(reset.get("partyId"),partyId);
  for(const key of ["queueId","status","priority","teamId","assigneeIdentity","cursor"])assert.equal(reset.has(key),false);
  await page.goBack();
  await expect(page).toHaveURL(recordUrl);
  assert.equal((await assertFilters()).get("caseId"),caseId);
  await expect(detailCard.getByText("ID обращения: "+caseId,{exact:true})).toBeVisible();
  assert.deepEqual(await sql("SELECT * FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId),navigationBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),navigationAudit);
  checkpoint("W10C F17-01 Service original Case and scope/queue/status/priority/team/assignee across Back, Forward, close, reload, failed read retry and reset; no write");
  await expect(page.getByText("Внутренняя заметка: Browser internal note "+runId,{exact:true})).toBeVisible();
  await expect(page.getByText("Browser resolution",{exact:true})).toBeVisible();
  await expect(page.getByText("Browser reopen",{exact:true})).toBeVisible();
  const row=(await sql("SELECT party_id,account_id,queue_id,assignee,status,priority,version FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0];
  assert.deepEqual(row,{party_id:partyId,account_id:accountId,queue_id:queueId,assignee:adminIdentity,status:"open",priority:"high",version:7});
  checkpoint("service-cases-create-assign-note-resolve-reopen-reload");
  const replyPanel=page.getByRole("region",{name:"Ответы клиенту"});
  await replyPanel.getByLabel("Текст ответа клиенту",{exact:true}).fill("Browser public answer");
  await mutate(replyPanel.getByRole("button",{name:"Сохранить ответ клиенту",exact:true}),c.addCasePublicReply);
  await expect(replyPanel.getByText("Browser public answer",{exact:true})).toBeVisible();
  await expect(replyPanel.getByText("Browser internal note "+runId,{exact:true})).toHaveCount(0);
  await reloadDocument();
  await expect(replyPanel.getByText("Browser public answer",{exact:true})).toBeVisible();
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_public_replies WHERE tenant=? AND case_id=?",tenantA,caseId))[0]?.n,1);
  checkpoint("service-public-reply-reload");
  // Distinct accessible labels preserve the case lifecycle editor and let staff
  // record a manual decision without mutating the case or commercial owner.
  const exceptionReason="Browser manual service decision "+runId;
  await page.getByLabel("Причина ручного решения",{exact:true}).fill(exceptionReason);
  await mutate(page.getByRole("button",{name:"Записать ручное решение",exact:true}),c.recordCaseServiceException);
  await expect(page.getByText(exceptionReason,{exact:false})).toBeVisible();
  await reloadDocument();
  await expect(page.getByText(exceptionReason,{exact:false})).toBeVisible();
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_service_exceptions WHERE tenant=? AND case_id=? AND reason=?",tenantA,caseId,exceptionReason))[0]?.n,1);
  assert.equal((await sql("SELECT version FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0]?.version,7);
  checkpoint("service-manual-exception-reload");
  await navigate("contacts?partyId="+encodeURIComponent(partyId),"Контакты");
  const existingContact=(await sql("SELECT id FROM crm_contact_point_records WHERE tenant=? AND party_id=? AND json_extract(state,'$.normalized_value')=? AND json_extract(state,'$.status')='active' LIMIT 1",tenantA,partyId,adminIdentity))[0]?.id;
  let portalContactId=typeof existingContact==="string"?existingContact:"";
  if(!portalContactId){
    await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
    await selectPagedPicker(page,"Участник",partyId);
    await page.getByLabel("Тип контакта",{exact:true}).selectOption(String(ContactPointKind.EMAIL));
    await page.getByLabel("Значение контакта",{exact:true}).fill(adminIdentity);
    await mutate(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.createContactPoint);
    portalContactId=String((await sql("SELECT id FROM crm_contact_point_records WHERE tenant=? AND party_id=? AND json_extract(state,'$.normalized_value')=? AND json_extract(state,'$.status')='active' LIMIT 1",tenantA,partyId,adminIdentity))[0]?.id);
  }
  assert.ok(portalContactId&&portalContactId!=="undefined");
  await navigate("service?caseId="+encodeURIComponent(caseId),"Обращения");
  const grantPanel=page.getByRole("region",{name:"Доступ клиента к обращению"});
  await grantPanel.getByLabel("Email клиента",{exact:true}).selectOption(portalContactId);
  await mutate(grantPanel.getByRole("button",{name:"Выдать доступ к обращению",exact:true}),c.issueCasePortalGrant);
  const portalHref=await grantPanel.getByRole("link",{name:"Ссылка для клиента",exact:true}).getAttribute("href");
  assert.ok(portalHref);
  await grantPanel.getByRole("link",{name:"Ссылка для клиента",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Поддержка клиентов",exact:true})).toBeVisible();
  await expect(page.getByText("Browser public answer",{exact:true})).toBeVisible();
  await expect(page.getByText("Browser internal description",{exact:true})).toHaveCount(0);
  await expect(page.getByText("Browser internal note "+runId,{exact:true})).toHaveCount(0);
  await page.getByLabel("Ваш ответ",{exact:true}).fill("Browser customer reply");
  await mutate(page.getByRole("button",{name:"Сохранить ответ",exact:true}),c.replyPortalCase);
  await reloadDocument();
  await expect(page.getByText("Browser customer reply",{exact:true})).toBeVisible();
  checkpoint("service-portal-customer-reply-reload");
  await navigate("service?caseId="+encodeURIComponent(caseId),"Обращения");
  await expect(page.getByText("Browser customer reply",{exact:true})).toBeVisible();
  await mutate(grantPanel.getByRole("button",{name:"Отозвать доступ",exact:true}),c.revokeCasePortalGrant);
  const deniedRead=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(c.getPortalCase)&&response.request().method()==="POST");
  await page.goto(new URL(portalHref,page.url()).toString());
  assert.equal((await deniedRead).status(),404);
  await expect(page.getByRole("heading",{name:"Поддержка клиентов",exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Сохранить ответ",exact:true})).toHaveCount(0);
  await expect(page.getByText("Browser customer reply",{exact:true})).toHaveCount(0);
  checkpoint("service-portal-revoked-direct-link-denied");
  await navigate("service?caseId="+encodeURIComponent(caseId),"Обращения");
  await verifyBrowserServiceRouting({page,sql,tenantA,caseId,queueId,adminIdentity,runId,reloadDocument,checkpoint,assertMutation});
  return {caseId,subject};
}

export async function verifyBrowserServiceCasesViewer(page:Page,base:string,caseId:string,subject:string) {
  await page.goto(base+"/#service?caseId="+encodeURIComponent(caseId));
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  await expect(page.getByRole("heading",{name:subject,exact:true}).last()).toBeVisible();
  await expect(page.getByText("Browser resolution",{exact:true})).toBeVisible();
  for(const name of ["Новое обращение","Новая очередь","Назначить","Изменить приоритет","В работу","Решить","Добавить внутреннюю заметку"]){
    await expect(page.getByRole("button",{name,exact:true})).toHaveCount(0);
  }
  await page.reload();
  await expect(page.getByText("Browser reopen",{exact:true})).toBeVisible();
  const replyPanel=page.getByRole("region",{name:"Ответы клиенту"});
  await expect(replyPanel.getByText("Browser public answer",{exact:true})).toBeVisible();
  await expect(replyPanel.getByRole("button",{name:"Сохранить ответ клиенту",exact:true})).toHaveCount(0);
  await expect(page.getByText(/^Продолжить обслуживание · Browser manual service decision /)).toBeVisible();
  await expect(page.getByRole("button",{name:"Записать ручное решение",exact:true})).toHaveCount(0);
  await verifyBrowserServiceRoutingViewer(page);
  await page.goto(base+"/#workday?view=exceptions");
  await expect(page.getByText("Рабочее место руководителя доступно активному администратору.",{exact:false})).toBeVisible();
  await expect(page.getByRole("region",{name:"Обращения и SLA",exact:true})).toHaveCount(0);
}
