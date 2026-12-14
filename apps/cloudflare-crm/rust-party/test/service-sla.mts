import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {expect} from "playwright/test";
import type {Page,Locator,Response} from "playwright";
import {AutomationActionKind,AutomationRunStatus,AutomationService,AutomationSlaClock,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService,SlaService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import type {GetCaseSlaResponse} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {BrowserSql} from "./browser-boundaries.mts";

const s=SlaService.method,c=CaseService.method;
const pre=(expectedVersion?:bigint)=>expectedVersion===undefined
  ?{idempotencyKey:randomUUID()}:{idempotencyKey:randomUUID(),expectedVersion};
type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;
  runScheduled:(offsetMs?:number)=>Promise<void>;sourceSha:string;
};
export async function verifyServiceSla({dispatch,sql,admin,viewer,tenantB,runScheduled,sourceSha}:Fixture){
  const identity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
  assert.ok(identity);
  const teamId=randomUUID(),partyId=randomUUID(),queueId=randomUUID(),nextQueue=randomUUID(),calendarId=randomUUID();
  assert.equal((await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{
    teamId,name:"SLA "+teamId,description:"SLA fixture",roster:{memberEmails:[identity]},precondition:pre(),
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
    partyId,displayName:"SLA "+partyId,kind:PartyKind.ORGANIZATION,precondition:pre(),
  })).status,200);
  for(const id of [queueId,nextQueue]){
    assert.equal((await fixtureRpc(dispatch,c.createQueue,admin,{queueId:id,name:"SLA "+id,teamId,precondition:pre()})).status,200);
  }
  const calendar={calendarId,active:true,timezone:"Europe/Warsaw",weekly:Array.from({length:5},(_,i)=>({
    weekday:i+1,windows:[{startMinute:540,endMinute:1020}],
  })),exceptions:[{localDate:"2030-01-01",windows:[]}],precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,s.saveBusinessCalendar,viewer,calendar)).status,403);
  assert.equal((await fixtureRpcError(dispatch,s.saveBusinessCalendar,admin,{...calendar,timezone:"Invalid/Zone"})).status,400);
  assert.equal((await fixtureRpcError(dispatch,s.saveBusinessCalendar,admin,{...calendar,weekly:[{weekday:1,windows:[{startMinute:600,endMinute:500}]}]})).status,400);
  const savedCalendar=(await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,calendar)).body;
  assert.equal(savedCalendar.calendar?.version,1n);
  assert.equal((await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,calendar)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,s.getBusinessCalendar,tenantB,{calendarId})).status,404);
  const calendarRead=(await fixtureRpc(dispatch,s.getBusinessCalendar,viewer,{calendarId,receiptIdempotencyKey:calendar.precondition.idempotencyKey})).body;
  assert.equal(calendarRead.calendar?.version,1n);
  assert.equal(calendarRead.confirmedMutation?.originalRequestId,savedCalendar.receipt?.requestId);
  assert.ok((await fixtureRpc(dispatch,s.listBusinessCalendars,viewer,{page:{pageSize:100}})).body.calendars.some(c=>c.calendarId===calendarId));
  const legacyCaseId=randomUUID();
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{caseId:legacyCaseId,partyId,subject:"SLA legacy "+legacyCaseId,description:"",priority:CasePriority.NORMAL,queueId,precondition:pre()})).status,200);
  assert.equal((await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:legacyCaseId})).body.snapshot,undefined);
  const normal={policyId:randomUUID(),active:true,queueId,priority:CasePriority.NORMAL,calendarId,calendarVersion:1n,firstResponseSeconds:3600n,resolutionSeconds:7200n,precondition:pre()};
  const urgent={...normal,policyId:randomUUID(),priority:CasePriority.URGENT,firstResponseSeconds:1800n,precondition:pre()};
  const destination={...urgent,policyId:randomUUID(),queueId:nextQueue,precondition:pre()};
  for(const policy of [normal,urgent,destination]){
    assert.equal((await fixtureRpc(dispatch,s.saveSlaPolicy,admin,policy)).body.policy?.version,1n);
  }
  const contractBasic={...normal,policyId:randomUUID(),contractualOnly:true,firstResponseSeconds:1800n,resolutionSeconds:5400n,precondition:pre()};
  const contractPremium={...contractBasic,policyId:randomUUID(),firstResponseSeconds:900n,resolutionSeconds:3600n,precondition:pre()};
  for(const policy of [contractBasic,contractPremium]){
    assert.equal((await fixtureRpcError(dispatch,s.saveSlaPolicy,viewer,policy)).status,403);
    const saved=(await fixtureRpc(dispatch,s.saveSlaPolicy,admin,policy)).body;
    assert.equal(saved.policy?.contractualOnly,true);
    assert.equal((await fixtureRpc(dispatch,s.saveSlaPolicy,admin,policy)).body.receipt?.replayed,true);
    const read=(await fixtureRpc(dispatch,s.getSlaPolicy,viewer,{policyId:policy.policyId})).body.policy;
    assert.equal(read?.firstResponseSeconds,policy.firstResponseSeconds);
    assert.equal(read?.contractualOnly,true);
    assert.equal((await fixtureRpcError(dispatch,s.getSlaPolicy,tenantB,{policyId:policy.policyId})).status,404);
  }
  assert.equal((await fixtureRpcError(dispatch,s.saveSlaPolicy,admin,{...contractBasic,contractualOnly:false,precondition:pre(1n)})).status,400);
  assert.equal((await fixtureRpcError(dispatch,s.saveSlaPolicy,admin,{...normal,policyId:randomUUID(),precondition:pre()})).status,409);
  assert.equal((await fixtureRpc(dispatch,s.getSlaPolicy,viewer,{policyId:normal.policyId})).body.policy?.version,1n);
  assert.ok((await fixtureRpc(dispatch,s.listSlaPolicies,viewer,{page:{pageSize:100}})).body.policies.some(p=>p.policyId===normal.policyId));
  const attach={caseId:legacyCaseId,expectedCaseVersion:1n,reason:"Apply current policy to legacy case",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,s.attachCaseSla,viewer,attach)).status,403);
  const attached=(await fixtureRpc(dispatch,s.attachCaseSla,admin,attach)).body;
  assert.equal(attached.snapshot?.version,1n);
  assert.equal((await fixtureRpc(dispatch,s.attachCaseSla,admin,attach)).body.receipt?.replayed,true);
  const caseId=randomUUID();
  const tenant=String((await sql("SELECT tenant_id FROM crm_users WHERE email=?",identity))[0]?.tenant_id);
  assert.ok(tenant&&tenant!=="undefined");
  const create={caseId,partyId,subject:"SLA "+caseId,description:"",priority:CasePriority.NORMAL,queueId,precondition:pre()};
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,create)).body.case?.version,1n);
  const read=async()=>(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId})).body;
  const initial=await read();
  assert.equal(initial.canWrite,false);
  assert.equal(initial.snapshot?.version,1n);
  assert.equal(initial.snapshot?.policy?.version,1n);
  assert.equal(initial.snapshot?.policy?.policyId,normal.policyId);
  assert.equal(initial.snapshot?.policy?.contractualOnly,false);
  assert.equal(initial.snapshot?.calendar?.version,1n);
  assert.ok(initial.snapshot?.firstResponse?.dueAt&&initial.snapshot?.resolution?.dueAt);
  // Independent minute-boundary reference using the fixture calendar,
  // not the Rust SLA algorithm or its stored result.
  const localClock=new Intl.DateTimeFormat("en-GB",{timeZone:"Europe/Warsaw",weekday:"short",year:"numeric",
    month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
  const controlDeadline=(start:bigint,target:bigint)=>{
    let second=Number(start),left=Number(target);
    const stop=second+14*86400;
    while(left>0&&second<stop){
      const parts=Object.fromEntries(localClock.formatToParts(new Date(second*1000)).map(p=>[p.type,p.value]));
      const localMinute=Number(parts.hour)*60+Number(parts.minute);
      const holiday=parts.year+"-"+parts.month+"-"+parts.day==="2030-01-01";
      const open=!holiday&&["Mon","Tue","Wed","Thu","Fri"].includes(parts.weekday??"")&&localMinute>=540&&localMinute<1020;
      const span=60-second%60;
      const elapsed=open?Math.min(span,left):span;
      second+=elapsed;if(open)left-=elapsed;
    }
    assert.equal(left,0,"control calendar bound");
    return BigInt(second);
  };
  for(const clock of [initial.snapshot.firstResponse,initial.snapshot.resolution]){
    assert.ok(clock.runningSince&&clock.dueAt);
    assert.equal(clock.dueAt.seconds,controlDeadline(clock.runningSince.seconds,clock.targetSeconds));
  }
  console.log(JSON.stringify({event:"crm.native-w10c-sla-control-calendar",result:"PASS",independent_reference:true,
    actual_case_start:true,policy_version:true,calendar_version:true}));
  const physicalInitial=(await sql("SELECT policy_version,calendar_version,first_response_due,resolution_due,first_response_remaining,resolution_remaining,first_response_state,resolution_state FROM crm_support_case_sla_current WHERE tenant=? AND case_id=?",tenant,caseId))[0];
  assert.deepEqual(physicalInitial,{policy_version:1,calendar_version:1,
    first_response_due:Number(initial.snapshot.firstResponse.dueAt.seconds),
    resolution_due:Number(initial.snapshot.resolution.dueAt.seconds),
    first_response_remaining:3600,resolution_remaining:7200,first_response_state:"running",resolution_state:"running"});
  assert.equal((await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{...normal,resolutionSeconds:10800n,precondition:pre(1n)})).body.policy?.version,2n);
  assert.equal((await read()).snapshot?.policy?.version,1n);
  const newer=randomUUID();
  assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{...create,caseId:newer,precondition:pre()})).status,200);
  assert.equal((await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:newer})).body.snapshot?.policy?.version,2n);
  const pause={caseId,expectedCaseVersion:1n,reason:"Waiting for customer",precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,s.pauseCaseSla,viewer,pause)).status,403);
  const paused=(await fixtureRpc(dispatch,s.pauseCaseSla,admin,pause)).body;
  assert.equal(paused.snapshot?.version,2n);
  assert.ok(paused.snapshot?.resolution?.pausedAt);
  assert.equal((await fixtureRpc(dispatch,s.pauseCaseSla,admin,pause)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,s.pauseCaseSla,admin,{...pause,precondition:pre(1n)})).status,409);
  const resumed=(await fixtureRpc(dispatch,s.resumeCaseSla,admin,{...pause,reason:"Customer answered",precondition:pre(2n)})).body;
  assert.equal(resumed.snapshot?.version,3n);
  assert.ok(resumed.snapshot?.resolution?.runningSince);
  const escalation={caseId,expectedCaseVersion:1n,reason:"Manual urgent escalation",priority:CasePriority.URGENT,precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,s.escalateCase,viewer,escalation)).status,403);
  assert.equal((await fixtureRpcError(dispatch,s.escalateCase,tenantB,escalation)).status,404);
  assert.equal((await fixtureRpcError(dispatch,s.escalateCase,admin,{...escalation,expectedCaseVersion:9n})).status,409);
  const escalated=(await fixtureRpc(dispatch,s.escalateCase,admin,escalation)).body;
  assert.equal(escalated.case?.version,2n);
  assert.equal(escalated.case?.priority,CasePriority.URGENT);
  assert.equal(escalated.snapshot?.version,4n);
  assert.equal(escalated.snapshot?.policy?.policyId,urgent.policyId);
  assert.equal((await fixtureRpc(dispatch,s.escalateCase,admin,escalation)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,s.escalateCase,admin,{...escalation,reason:"Other intent"})).status,409);
  const confirmed=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId,receiptIdempotencyKey:escalation.precondition.idempotencyKey})).body;
  assert.equal(confirmed.confirmedMutation?.originalRequestId,escalated.receipt?.requestId);
  assert.equal((await fixtureRpc(dispatch,c.startCase,admin,{caseId,precondition:pre(2n)})).status,200);
  const started=await read();
  assert.ok(started.snapshot?.firstResponse?.completedAt);
  assert.equal((await fixtureRpc(dispatch,c.resolveCase,admin,{caseId,resolutionReason:"Resolved",precondition:pre(3n)})).status,200);
  assert.ok((await read()).snapshot?.resolution?.completedAt);
  assert.equal((await fixtureRpc(dispatch,c.reopenCase,admin,{caseId,reopenReason:"Reopened",precondition:pre(4n)})).status,200);
  assert.ok((await read()).snapshot?.resolution?.runningSince);
  assert.equal((await fixtureRpc(dispatch,c.startCase,admin,{caseId,precondition:pre(5n)})).status,200);
  assert.deepEqual((await read()).snapshot?.firstResponse?.completedAt,started.snapshot?.firstResponse?.completedAt);
  assert.equal((await fixtureRpc(dispatch,c.assignCase,admin,{caseId,queueId:nextQueue,precondition:pre(6n)})).status,200);
  assert.equal((await read()).snapshot?.policy?.policyId,destination.policyId);
  const history=(await fixtureRpc(dispatch,s.listCaseSlaEvents,viewer,{caseId,page:{pageSize:25}})).body.events;
  assert.equal(history.length,9);
  assert.equal(history.filter(e=>e.kind==="escalate").length,1);
  const receipts=await sql("SELECT original_request_id FROM crm_support_sla_receipts WHERE tenant=? AND key=?",tenant,escalation.precondition.idempotencyKey);
  assert.equal(receipts.length,1);
  assert.equal(receipts[0]?.original_request_id,escalated.receipt?.requestId);
  const audit=await sql("SELECT action FROM crm_audit WHERE tenant_id=? AND request_id=?",tenant,String(escalated.receipt?.requestId));
  assert.equal(audit.length,2);
  assert.ok(audit.some(row=>row.action==="support.sla.escalate"));

  // Prove all manual escalation targets, not just priority, through the same owner.
  const transfer={caseId,expectedCaseVersion:7n,reason:"Manual queue escalation",queueId,precondition:pre(9n)};
  assert.equal((await fixtureRpcError(dispatch,s.escalateCase,viewer,transfer)).status,403);
  const moved=(await fixtureRpc(dispatch,s.escalateCase,admin,transfer)).body;
  assert.equal(moved.case?.version,8n);
  assert.equal(moved.case?.queueId,queueId);
  assert.equal(moved.snapshot?.version,10n);
  assert.equal(moved.snapshot?.policy?.policyId,urgent.policyId);
  assert.equal((await fixtureRpc(dispatch,s.escalateCase,admin,transfer)).body.receipt?.replayed,true);
  const delegate={caseId,expectedCaseVersion:8n,reason:"Manual assignee escalation",assigneeIdentity:identity,precondition:pre(10n)};
  const delegated=(await fixtureRpc(dispatch,s.escalateCase,admin,delegate)).body;
  assert.equal(delegated.case?.version,9n);
  assert.equal(delegated.case?.assigneeIdentity,identity);
  assert.equal(delegated.snapshot?.version,11n);
  assert.equal((await fixtureRpc(dispatch,s.escalateCase,admin,delegate)).body.receipt?.replayed,true);
  for(const [command,receipt] of [[transfer,moved.receipt],[delegate,delegated.receipt]] as const){
    const rows=await sql("SELECT original_request_id FROM crm_support_sla_receipts WHERE tenant=? AND key=?",tenant,command.precondition.idempotencyKey);
    assert.deepEqual(rows,[{original_request_id:receipt?.requestId}]);
    assert.equal((await sql("SELECT action FROM crm_audit WHERE tenant_id=? AND request_id=?",tenant,String(receipt?.requestId))).length,2);
  }
  assert.deepEqual((await sql("SELECT kind,reason FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND version>=10 ORDER BY version",tenant,caseId)),[
    {kind:"escalate",reason:transfer.reason},{kind:"escalate",reason:delegate.reason},
  ]);

  // Combined C106/P376: use a real owner-created 24-hour calendar and
  // policy. Construct historical fixture inputs under original D1 guards
  // instead of sleeping or changing immutable rows. The scheduler and every
  // escalation/receipt below execute through the actual owner.
  const automation=AutomationService.method;
  const autoCalendar=randomUUID(),autoQueue=randomUUID(),autoNextQueue=randomUUID(),autoAccount=randomUUID();
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId:autoAccount,primaryPartyId:partyId,name:"SLA automation account",precondition:pre()});
  await fixtureRpc(dispatch,c.createQueue,admin,{queueId:autoQueue,name:"SLA automation",teamId,precondition:pre()});
  await fixtureRpc(dispatch,c.createQueue,admin,{queueId:autoNextQueue,name:"SLA automation destination",teamId,precondition:pre()});
  await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,{calendarId:autoCalendar,active:true,timezone:"UTC",weekly:Array.from({length:7},(_,i)=>({weekday:i+1,windows:[{startMinute:0,endMinute:1440}]})),precondition:pre()});
  const autoNormal={policyId:randomUUID(),active:true,queueId:autoQueue,priority:CasePriority.NORMAL,calendarId:autoCalendar,calendarVersion:1n,firstResponseSeconds:3600n,resolutionSeconds:7200n,precondition:pre()};
  const autoUrgent={...autoNormal,policyId:randomUUID(),priority:CasePriority.URGENT,precondition:pre()};
  const autoDestination={...autoNormal,policyId:randomUUID(),queueId:autoNextQueue,precondition:pre()};
  for(const policy of [autoNormal,autoUrgent,autoDestination])await fixtureRpc(dispatch,s.saveSlaPolicy,admin,policy);
  const fresh=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{caseId:fresh,partyId,accountId:autoAccount,subject:"SLA not due",description:"",priority:CasePriority.NORMAL,queueId:autoQueue,precondition:pre()});
  const historic=async(label:string,sourceCase=fresh)=>{
    const id=randomUUID(),request=randomUUID(),key=randomUUID();
    await sql("INSERT INTO crm_support_cases(tenant,id,party_id,account_id,subject,description,priority,status,queue_id,team_id,assignee,version,created_at,updated_at,event_kind,reason,note_text,idem_key,idem_digest,request_id,actor,commercial_scope,portal_intake_grant_id) SELECT tenant,?,party_id,account_id,?,description,priority,status,queue_id,team_id,assignee,version,created_at-10800,updated_at-10800,event_kind,reason,note_text,?,?,?,actor,commercial_scope,portal_intake_grant_id FROM crm_support_cases WHERE tenant=? AND id=?",id,label,key,key,request,tenant,sourceCase);
    await sql("INSERT INTO crm_support_case_sla_events(tenant,case_id,version,case_version,policy_id,policy_version,calendar_id,calendar_version,calculation_version,kind,reason,actor,occurred_at,snapshot,first_response_due,resolution_due,first_response_remaining,resolution_remaining,first_response_state,resolution_state,idem_key,idem_digest,request_id) SELECT tenant,?,version,case_version,policy_id,policy_version,calendar_id,calendar_version,calculation_version,kind,reason,actor,occurred_at-10800,json_set(snapshot,'$.case_id',?,'$.evaluated_at',occurred_at-10800,'$.snapshot.first_response.running_since',json_extract(snapshot,'$.snapshot.first_response.running_since')-10800,'$.snapshot.first_response.deadline',first_response_due-10800,'$.snapshot.resolution.running_since',json_extract(snapshot,'$.snapshot.resolution.running_since')-10800,'$.snapshot.resolution.deadline',resolution_due-10800),first_response_due-10800,resolution_due-10800,first_response_remaining,resolution_remaining,first_response_state,resolution_state,NULL,NULL,? FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND version=1",id,id,request,tenant,sourceCase);
    const original=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:id})).body.snapshot;
    assert.equal(original?.version,1n);
    assert.ok(original?.firstResponse?.dueAt&&original.firstResponse.dueAt.seconds<BigInt(Math.floor(Date.now()/1000)));
    return id;
  };
  const automaticCase=await historic("SLA automatic overdue"),raceCase=await historic("SLA manual versus automation");
  const resolutionCase=await historic("SLA automatic resolution transfer"),assigneeCase=await historic("SLA automatic assignment");
  const start=Date.now()+120000;
  const ruleFor=(id:string)=>({
    ruleId:"sla-automation-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
    omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:identity,
    scheduleAccountId:autoAccount,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:60n,
    draftActions:[{kind:AutomationActionKind.ESCALATE_SLA,key:"escalate",subject:"",dependsOn:[],
      escalateSla:{accountId:autoAccount,caseId:id,caseVersion:1n,slaVersion:1n,policyId:autoNormal.policyId,policyVersion:1n,
        calendarId:autoCalendar,calendarVersion:1n,clock:AutomationSlaClock.FIRST_RESPONSE,priority:CasePriority.URGENT,reason:"Overdue original SLA"}}]
  });
  const autoRule=ruleFor(automaticCase),raceRule=ruleFor(raceCase),freshRule=ruleFor(fresh);
  const resolutionBase=ruleFor(resolutionCase),assigneeBase=ruleFor(assigneeCase);
  const resolutionRule={...resolutionBase,draftActions:resolutionBase.draftActions.map(node=>({
    ...node,escalateSla:{...node.escalateSla,clock:AutomationSlaClock.RESOLUTION,priority:undefined,
      queueId:autoNextQueue,reason:"Overdue resolution transfer"}
  }))};
  const assigneeRule={...assigneeBase,draftActions:assigneeBase.draftActions.map(node=>({
    ...node,escalateSla:{...node.escalateSla,priority:undefined,assigneeIdentity:identity,
      reason:"Overdue first response assignment"}
  }))};
  const automaticRules=[autoRule,raceRule,freshRule,resolutionRule,assigneeRule];
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...autoRule,precondition:pre()})).status,403);
  const invalidRule={...autoRule,ruleId:"sla-invalid-"+randomUUID(),draftActions:[{...autoRule.draftActions[0]!,escalateSla:{...autoRule.draftActions[0]!.escalateSla,policyVersion:99n}}]};
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...invalidRule,precondition:pre()})).status,400);
  for(const rule of automaticRules){
    const published=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:pre()})).body.rule;
    assert.equal(published?.draftActions[0]?.escalateSla?.policyVersion,1n);
  }
  const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:autoRule.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)})).body;
  assert.equal(preview.hypotheticalEffects[0]?.resourceId,automaticCase);
  assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.support.v2.SlaService/EscalateCase");
  const manual={caseId:raceCase,expectedCaseVersion:1n,priority:CasePriority.URGENT,reason:"Manual competing escalation",precondition:pre(1n)};
  const [manualResult]=await Promise.all([fixtureRpcRace(dispatch,s.escalateCase,admin,manual),runScheduled(180001)]);
  assert.ok([200,409].includes(manualResult.status));
  await runScheduled(180001);await runScheduled(240001);
  const runs=async(ruleId:string)=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId,page:{pageSize:50}})).body.runs;
  const done=(await runs(autoRule.ruleId)).filter(run=>run.status===AutomationRunStatus.COMMITTED);
  assert.equal(done.length,1);
  const effect=done[0]!.actionEvidence[0];
  assert.ok(effect?.confirmedRequestId);
  assert.equal(effect.resourceId,automaticCase);
  const ownerRead=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:automaticCase,receiptIdempotencyKey:effect.taskId})).body;
  assert.equal(ownerRead.snapshot?.version,2n);
  assert.equal(ownerRead.confirmedMutation?.originalRequestId,effect.confirmedRequestId);
  const ownerRows=()=>sql("SELECT e.case_id,e.request_id,e.actor,r.key,r.digest FROM crm_support_case_sla_events e JOIN crm_support_sla_receipts r ON r.tenant=e.tenant AND r.resource_id=e.case_id AND r.version=e.version AND r.original_request_id=e.request_id JOIN crm_support_receipts c ON c.tenant=r.tenant AND c.key=r.key AND c.digest=r.digest AND c.original_request_id=r.original_request_id WHERE e.tenant=? AND e.case_id IN (?,?) AND e.kind='escalate' ORDER BY e.case_id",tenant,automaticCase,raceCase);
  const before=await ownerRows();
  assert.equal(before.length,2);
  assert.equal(before.find(row=>row.case_id===automaticCase)?.request_id,effect.confirmedRequestId);
  assert.equal(before.find(row=>row.case_id===automaticCase)?.actor,"service:crm-automation");
  if(manualResult.status===200)assert.equal(before.find(row=>row.case_id===raceCase)?.request_id,manualResult.body?.receipt?.requestId);
  else assert.equal(before.find(row=>row.case_id===raceCase)?.actor,"service:crm-automation");
  for(const id of [automaticCase,raceCase]){
    assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case?.version,2n);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.sla.escalate'",tenant,id),[{n:1}]);
  }
  for(const [rule,id] of [[resolutionRule,resolutionCase],[assigneeRule,assigneeCase]] as const){
    const committed=(await runs(rule.ruleId)).filter(run=>run.status===AutomationRunStatus.COMMITTED);
    assert.equal(committed.length,1);
    const confirmedEffect=committed[0]!.actionEvidence[0];
    assert.ok(confirmedEffect?.confirmedRequestId);
    assert.equal(confirmedEffect.resourceId,id);
    const current=(await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case;
    assert.equal(current?.version,2n);
    assert.equal(current?.priority,CasePriority.NORMAL);
    if(id===resolutionCase){
      assert.equal(current?.queueId,autoNextQueue);
      assert.equal(confirmedEffect.escalateSla?.clock,AutomationSlaClock.RESOLUTION);
    }else{
      assert.equal(current?.queueId,autoQueue);
      assert.equal(current?.assigneeIdentity,identity);
      assert.equal(confirmedEffect.escalateSla?.clock,AutomationSlaClock.FIRST_RESPONSE);
    }
    const proof:GetCaseSlaResponse=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:id,receiptIdempotencyKey:confirmedEffect.taskId})).body;
    assert.equal(proof.snapshot?.version,2n);
    assert.equal(proof.confirmedMutation?.originalRequestId,confirmedEffect.confirmedRequestId);
    assert.equal(proof.snapshot?.policy?.policyId,id===resolutionCase?autoDestination.policyId:autoNormal.policyId);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND kind='escalate'",tenant,id),[{n:1}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.sla.escalate'",tenant,id),[{n:1}]);
  }
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:fresh})).body.case?.version,1n);
  assert.equal((await runs(freshRule.ruleId)).some(run=>run.status===AutomationRunStatus.COMMITTED),false);
  assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id IN (?,?)",tenant,done[0]!.taskId,effect.taskId),[]);
  assert.equal((await fixtureRpcError(dispatch,s.getCaseSla,tenantB,{caseId:automaticCase})).status,404);
  await runScheduled(300001);assert.deepEqual(await ownerRows(),before);
  for(const id of [resolutionCase,assigneeCase]){
    assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case?.version,2n);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND kind='escalate'",tenant,id),[{n:1}]);
  }
  for(const rule of automaticRules)await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:pre(1n)});
  const selectionParty=randomUUID(),selectionAccount=randomUUID(),selectionFresh=randomUUID();
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:selectionParty,displayName:"SLA selection party",kind:PartyKind.ORGANIZATION,precondition:pre()});
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId:selectionAccount,primaryPartyId:selectionParty,name:"SLA selection account",precondition:pre()});
  await fixtureRpc(dispatch,c.createCase,admin,{caseId:selectionFresh,partyId:selectionParty,accountId:selectionAccount,subject:"SLA selection not due",description:"",priority:CasePriority.NORMAL,queueId:autoQueue,precondition:pre()});
  const firstPolicyCase=await historic("SLA selection one",selectionFresh),secondPolicyCase=await historic("SLA selection two",selectionFresh);
  const policyBase=ruleFor(firstPolicyCase);
  const policyStart=Date.now()+120000;
  const policyRule={...policyBase,scheduleAccountId:selectionAccount,scheduleStartMillis:BigInt(policyStart),draftActions:policyBase.draftActions.map(node=>({
    ...node,escalateSla:{...node.escalateSla,accountId:selectionAccount,policyScope:true,caseId:"",caseVersion:0n,slaVersion:0n}
  }))};
  const policyPublished=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...policyRule,precondition:pre()})).body.rule;
  assert.equal(policyPublished?.draftActions[0]?.escalateSla?.policyScope,true);
  const previewPolicy=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:policyRule.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(policyStart)})).body;
  assert.equal(previewPolicy.actionPlanned,true);
  const previewEffect=previewPolicy.hypotheticalEffects[0];
  assert.ok(previewEffect?.escalateSla);
  assert.ok([firstPolicyCase,secondPolicyCase].some(caseId=>caseId===previewEffect.resourceId));
  assert.equal(previewEffect.escalateSla.policyScope,false);
  assert.equal(previewEffect.escalateSla.caseVersion,1n);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:previewEffect.resourceId})).body.case?.version,1n);
  await runScheduled(120001);await runScheduled(180001);await runScheduled(240001);await runScheduled(240001);
  const selected=(await runs(policyRule.ruleId)).filter(run=>run.status===AutomationRunStatus.COMMITTED);
  assert.equal(selected.length,2);
  assert.deepEqual(new Set(selected.map(run=>run.actionEvidence[0]?.resourceId)),new Set([firstPolicyCase,secondPolicyCase]));
  for(const run of selected){
    const action=run.actionEvidence[0];
    assert.ok(action?.confirmedRequestId);
    const id=action.resourceId;
    assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case?.version,2n);
    const selectionProof:GetCaseSlaResponse=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:id,receiptIdempotencyKey:action.taskId})).body;
    assert.equal(selectionProof.confirmedMutation?.originalRequestId,action.confirmedRequestId);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND kind='escalate'",tenant,id),[{n:1}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='support.sla.escalate'",tenant,id),[{n:1}]);
  }
  const emptyPreview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:policyRule.ruleId,version:1n,scheduleOccurrenceMillis:BigInt(policyStart+120000)})).body;
  assert.equal(emptyPreview.actionPlanned,false);
  assert.equal(emptyPreview.hypotheticalEffects.length,0);
  assert.equal((await fixtureRpc(dispatch,c.getCase,viewer,{caseId:selectionFresh})).body.case?.version,1n);
  await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...policyRule,enabled:false,precondition:pre(1n)});
  console.log(JSON.stringify({event:"crm.wave10.c106-p376-sla-owner",result:"PASS",source_sha:sourceSha,original_calendar_policy:true,historical_fixture_inputs:true,actual_scheduler:true,manual_cas_race:true,original_linked_receipts:true,one_escalation_per_case:true,not_due_denied:true,both_clocks:true,all_escalation_targets:true,policy_scope_selection:true,policy_scope_no_action:true}));

  // Calendar revisions must never rewrite existing snapshots. A policy pointing
  // at an obsolete calendar revision cannot silently start a new SLA.
  const disabled=(await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,{...calendar,active:false,precondition:pre(1n)})).body;
  assert.equal(disabled.calendar?.version,2n);
  assert.equal(disabled.calendar?.active,false);
  assert.equal((await fixtureRpcError(dispatch,s.saveBusinessCalendar,admin,{...calendar,precondition:pre(1n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,s.saveSlaPolicy,admin,{...normal,calendarVersion:2n,precondition:pre(2n)})).status,400);
  const rejectedCase=randomUUID();
  assert.equal((await fixtureRpcError(dispatch,c.createCase,admin,{...create,caseId:rejectedCase,precondition:pre()})).status,409);
  assert.equal((await sql("SELECT id FROM crm_support_cases WHERE tenant=? AND id=?",tenant,rejectedCase)).length,0);
  assert.equal((await read()).snapshot?.calendar?.version,1n);
  assert.equal((await read()).snapshot?.calendar?.active,true);
  assert.equal((await fixtureRpc(dispatch,s.getBusinessCalendar,viewer,{calendarId,version:1n})).body.calendar?.active,true);
}

type BrowserFixture={
  page:Page;sql:BrowserSql;tenantA:string;caseId:string;
  checkpoint:(label:string)=>void;reloadDocument:()=>Promise<unknown>;
  assertMutation:(response:Response,method:string,options?:{replay?:boolean})=>Promise<void>;
};
// Called after the existing browser case fixture reopens its high-priority case.
export async function verifyBrowserServiceSla({page,sql,tenantA,caseId,checkpoint,reloadDocument,assertMutation}:BrowserFixture){
  const mutate=async(button:Locator,method:Parameters<typeof fixtureRpcPath>[0])=>{
    const pending=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(method)&&response.request().method()==="POST");
    await button.click();await assertMutation(await pending,method.name);
    await page.getByRole("heading",{name:/^Сохранено/}).last().waitFor();
  };
  const queueId=String((await sql("SELECT queue_id FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0]?.queue_id);
  const calendarId=randomUUID();
  await page.getByRole("button",{name:"Новый календарь",exact:true}).click();
  await page.getByLabel("ID календаря",{exact:true}).fill(calendarId);
  await mutate(page.getByRole("button",{name:"Сохранить версию календаря",exact:true}),s.saveBusinessCalendar);
  checkpoint("service-sla-browser-calendar");
  for(const priority of [CasePriority.HIGH,CasePriority.URGENT]){
    await page.getByRole("button",{name:"Новая политика SLA",exact:true}).click();
    const policyForm=page.locator("form").filter({has:page.getByRole("button",{name:"Сохранить версию политики",exact:true})});
    await expect(policyForm).toBeVisible();
    await policyForm.getByLabel("Очередь",{exact:true}).selectOption(queueId);
    await policyForm.getByLabel("Приоритет",{exact:true}).selectOption(String(priority));
    await policyForm.getByLabel("Календарь и версия",{exact:true}).selectOption({label:calendarId+" · 1 · Europe/Warsaw"});
    await mutate(policyForm.getByRole("button",{name:"Сохранить версию политики",exact:true}),s.saveSlaPolicy);
    checkpoint("service-sla-browser-policy-"+priority);
  }
  const panel=page.getByRole("region",{name:"SLA обращения"});
  const command=async(label:string,reason:string,method:Parameters<typeof fixtureRpcPath>[0])=>{
    await panel.getByRole("button",{name:label,exact:true}).click();
    const commandForm=panel.locator("form").filter({has:page.getByRole("button",{name:"Подтвердить",exact:true})});
    await commandForm.getByLabel("Причина",{exact:true}).fill(reason);
    await mutate(commandForm.getByRole("button",{name:"Подтвердить",exact:true}),method);
    checkpoint("service-sla-browser-"+method.name);
  };
  await command("Назначить SLA","Browser attach",s.attachCaseSla);
  await command("Приостановить SLA","Browser pause",s.pauseCaseSla);
  await command("Возобновить SLA","Browser resume",s.resumeCaseSla);
  await command("Ручная эскалация","Browser escalate",s.escalateCase);
  await reloadDocument();
  await expect(panel.getByText("Browser escalate",{exact:true})).toBeVisible();
  await expect(panel.getByText(/Версия SLA 4/)).toBeVisible();
  const rows=await sql("SELECT kind FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? ORDER BY version",tenantA,caseId);
  assert.deepEqual(rows.map(r=>r.kind),["attach","pause","resume","escalate"]);
  checkpoint("service-sla-calendar-policy-attach-pause-resume-escalate-reload");
  const auditBefore=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
  for(const method of [s.getCaseSla,s.listCaseSlaEvents]){
    const path="**"+fixtureRpcPath(method);
    await page.route(path,route=>route.abort("failed"));
    try{
      await panel.getByRole("button",{name:"Обновить SLA",exact:true}).click();
      await expect(panel.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
      await expect(panel.getByText(/Версия SLA 4/)).toHaveCount(0);
      await expect(panel.getByText("Browser escalate",{exact:true})).toHaveCount(0);
      await expect(panel.getByText("SLA не назначен.",{exact:true})).toHaveCount(0);
      for(const name of ["Назначить SLA","Приостановить SLA","Возобновить SLA","Ручная эскалация"])
        await expect(panel.getByRole("button",{name,exact:true})).toHaveCount(0);
    }finally{await page.unroute(path);}
    await panel.getByRole("button",{name:"Повторить чтение",exact:true}).click();
    await expect(panel.getByText(/Версия SLA 4/)).toBeVisible();
    await expect(panel.getByText("Browser escalate",{exact:true})).toBeVisible();
    await expect(panel.getByRole("button",{name:"Ручная эскалация",exact:true})).toBeEnabled();
  }
  assert.deepEqual(await sql("SELECT kind FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? ORDER BY version",tenantA,caseId),rows);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),auditBefore);
  checkpoint("W10C SLA snapshot and history fail closed independently; retry restores exact revision/actions without read audit");
}
export async function verifyBrowserServiceSlaViewer(page:Page,base:string,caseId:string){
  await page.goto(base+"/#service?caseId="+encodeURIComponent(caseId));
  await expect(page.getByRole("region",{name:"SLA обращения"}).getByText("Browser escalate",{exact:true})).toBeVisible();
  for(const name of ["Новый календарь","Новая версия календаря","Новая политика SLA","Новая версия политики","Назначить SLA","Приостановить SLA","Возобновить SLA","Ручная эскалация"]){
    await expect(page.getByRole("button",{name,exact:true})).toHaveCount(0);
  }
}
