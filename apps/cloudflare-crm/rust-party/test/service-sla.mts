import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {expect} from "playwright/test";
import type {Page,Locator,Response} from "playwright";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService,SlaService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {BrowserSql} from "./browser-boundaries.mts";

const s=SlaService.method,c=CaseService.method;
const pre=(expectedVersion?:bigint)=>expectedVersion===undefined
  ?{idempotencyKey:randomUUID()}:{idempotencyKey:randomUUID(),expectedVersion};
type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;
};
export async function verifyServiceSla({dispatch,sql,admin,viewer,tenantB}:Fixture){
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
