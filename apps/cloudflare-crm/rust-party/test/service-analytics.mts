import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {expect} from "playwright/test";
import type {Page,Response} from "playwright";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService,CaseDepthService,SlaService,ReportObservationState,ReportClockState,FeedbackEvidenceSource,FeedbackEvidenceOutcome,FeedbackMeasurement} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {BrowserSql} from "./browser-boundaries.mts";
const c=CaseService.method,d=CaseDepthService.method,s=SlaService.method,m=MemberService.method;
const pre=(expectedVersion?:bigint)=>({idempotencyKey:randomUUID(),...(expectedVersion===undefined?{}:{expectedVersion})});
type Fixture={dispatch:RpcDispatch;sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;admin:string;viewer:string;tenantB:string};
export async function verifyServiceAnalytics({dispatch,sql,admin,viewer,tenantB}:Fixture){
  const actor=(await fixtureRpc(dispatch,m.getMyMembership,admin,{})).body.member?.email;
  assert.ok(actor);
  const tenant=String((await sql("SELECT tenant_id FROM crm_users WHERE email=?",actor))[0]?.tenant_id);
  const partyId=randomUUID(),teamId=randomUUID(),queueId=randomUUID(),queueB=randomUUID(),calendarId=randomUUID();
  await fixtureRpc(dispatch,m.createTeam,admin,{teamId,name:"Analytics team",roster:{memberEmails:[actor]},precondition:pre()});
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.ORGANIZATION,displayName:"Analytics fixture "+partyId,precondition:pre()});
  for(const id of [queueId,queueB])await fixtureRpc(dispatch,c.createQueue,admin,{queueId:id,teamId,name:"Analytics "+id,precondition:pre()});
  await fixtureRpc(dispatch,s.saveBusinessCalendar,admin,{calendarId,active:true,timezone:"Europe/Warsaw",weekly:Array.from({length:7},(_,i)=>({weekday:i+1,windows:[{startMinute:0,endMinute:1440}]})),precondition:pre()});
  await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{policyId:randomUUID(),active:true,queueId,priority:CasePriority.NORMAL,calendarId,calendarVersion:1n,firstResponseSeconds:3600n,resolutionSeconds:7200n,precondition:pre()});
  const create=async(queue:string)=>{const caseId=randomUUID();await fixtureRpc(dispatch,c.createCase,admin,{caseId,partyId,queueId:queue,subject:"Analytics "+caseId,priority:CasePriority.NORMAL,precondition:pre()});return caseId;};
  const closed=await create(queueId),reopened=await create(queueId),paused=await create(queueId),unknown=await create(queueB);
  for(const id of [closed,reopened]){
    await fixtureRpc(dispatch,c.startCase,admin,{caseId:id,precondition:pre(1n)});
    await fixtureRpc(dispatch,c.resolveCase,admin,{caseId:id,resolutionReason:"Resolved",precondition:pre(2n)});
  }
  await fixtureRpc(dispatch,c.reopenCase,admin,{caseId:reopened,reopenReason:"Reopened",precondition:pre(3n)});
  await fixtureRpc(dispatch,s.pauseCaseSla,admin,{caseId:paused,expectedCaseVersion:1n,reason:"Waiting",precondition:pre(1n)});
  const beforeReply=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:closed})).body;
  assert.ok(beforeReply.snapshot?.firstResponse?.completedAt);
  assert.ok(beforeReply.publicResponse);
  assert.equal(beforeReply.publicResponse.completedAt,undefined,"internal resolve is not a public reply");
  const replyInput={caseId:closed,expectedCaseVersion:3n,text:"Published customer answer",precondition:pre()};
  const reply=(await fixtureRpc(dispatch,c.addCasePublicReply,admin,replyInput)).body.reply;
  assert.ok(reply?.occurredAt);
  const actual=(await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:closed})).body.publicResponse;
  assert.ok(actual?.completedAt);
  assert.deepEqual(actual.completedAt,reply.occurredAt);
  assert.equal((await fixtureRpc(dispatch,c.addCasePublicReply,admin,replyInput)).body.receipt?.replayed,true);
  await fixtureRpc(dispatch,c.addCasePublicReply,admin,{...replyInput,text:"Later response",precondition:pre(1n)});
  assert.deepEqual((await fixtureRpc(dispatch,s.getCaseSla,viewer,{caseId:closed})).body.publicResponse,actual);
  const physical=await sql("SELECT id,created_at,status FROM crm_support_cases WHERE tenant=? AND party_id=? ORDER BY id",tenant,partyId);
  const from=BigInt(Math.min(...physical.map(row=>Number(row.created_at))))-1n;
  const maxEvent=Math.max(Number(reply.occurredAt.seconds),Number((await sql("SELECT MAX(e.occurred_at) n FROM crm_support_case_events e JOIN crm_support_cases c ON e.tenant=c.tenant AND e.case_id=c.id WHERE c.tenant=? AND c.party_id=?",tenant,partyId))[0]?.n));
  // Half-open upper boundary must be in the past; wait only within this local test.
  while(Math.floor(Date.now()/1000)<=maxEvent)await new Promise(resolve=>setTimeout(resolve,25));
  const req={partyId,fromUnixSeconds:from,toUnixSeconds:BigInt(maxEvent+1),page:{pageSize:100}};
  const auditBefore=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenant);
  const report=(await fixtureRpc(dispatch,c.getServiceReport,viewer,req)).body;
  const adminReport=(await fixtureRpc(dispatch,c.getServiceReport,admin,req)).body;
  assert.deepEqual(adminReport.cases.map(r=>r.caseId),report.cases.map(r=>r.caseId));
  assert.equal(report.completeScope,true);assert.equal(report.summary?.cases,4);assert.equal(report.summary?.backlog,3);assert.equal(report.summary?.resolved,1);
  assert.equal(report.summary?.reopenedCases,1);assert.equal(report.summary?.firstResponse?.samples,2);assert.equal(report.summary?.firstResolution?.samples,2);
  assert.equal(report.summary?.firstPublicResponse?.samples,1);
  assert.equal(report.summary?.firstPublicResponse?.unknown,3);
  assert.equal(report.summary?.firstPublicResponse?.slaSamples,1);
  const publicFact=report.cases.find(row=>row.caseId===closed);
  assert.equal(publicFact?.firstPublicReplyVersion,1n);
  assert.equal(publicFact?.firstPublicResponse?.occurredAtUnixSeconds,reply.occurredAt.seconds);
  assert.equal(publicFact?.firstPublicResponse?.businessSeconds,actual.consumedSeconds);
  assert.equal(publicFact?.firstPublicResponse?.breached,actual.breached);
  assert.equal(report.summary?.firstResponse?.unknown,2);assert.equal(report.summary?.firstResolution?.unknown,2);
  assert.equal(report.summary?.responseClock?.completed,2);assert.equal(report.summary?.resolutionClock?.paused,1);
  assert.equal(report.summary?.resolutionClock?.unknown,1);
  assert.equal(report.summary?.groups.reduce((n,g)=>n+g.count,0),3);
  assert.equal(report.summary?.firstResponse?.slaBreached,0);
  // Same current cohort, preceding half-open event interval: the known
  // response/resolution events must not appear in both periods.
  const baselineReq={...req,fromUnixSeconds:from-(req.toUnixSeconds-from),toUnixSeconds:from};
  const baseline=(await fixtureRpc(dispatch,c.getServiceReport,viewer,baselineReq)).body;
  assert.equal(baseline.completeScope,true);
  assert.deepEqual(baseline.cases.map(r=>[r.caseId,r.caseVersion]),report.cases.map(r=>[r.caseId,r.caseVersion]));
  assert.equal(baseline.summary?.firstResponse?.samples,0);
  assert.equal(baseline.summary?.firstResolution?.samples,0);
  assert.equal(baseline.summary?.firstPublicResponse?.samples,0);
  assert.equal(baseline.summary?.reopenedCases,0);
  // Backlog is deliberately current in both reports, not a reconstructed historical count.
  assert.equal(baseline.summary?.backlog,report.summary?.backlog);
  assert.equal((await fixtureRpc(dispatch,c.getServiceReport,tenantB,baselineReq)).body.summary?.cases,0);
  assert.equal(report.summary?.ageSamples,3);
  const ages=physical.filter(r=>r.status!=="resolved").map(r=>Number(report.capturedAtUnixSeconds)-Number(r.created_at));
  assert.equal(report.summary?.ageMeanMillis,BigInt(ages.reduce((a,b)=>a+b,0))*1000n/BigInt(ages.length));
  for(const id of [closed,reopened]){
    const row=report.cases.find(r=>r.caseId===id);assert.ok(row);
    const events=await sql("SELECT kind,version,occurred_at FROM crm_support_case_events WHERE tenant=? AND case_id=? ORDER BY version",tenant,id);
    const created=Number(physical.find(r=>r.id===id)?.created_at);
    for(const [kind,fact] of [["start",row.firstResponse],["resolve",row.firstResolution]] as const){
      const event=events.find(e=>e.kind===kind);assert.ok(event&&fact);
      assert.equal(fact.state,ReportObservationState.RECORDED);
      assert.equal(fact.wallSeconds,BigInt(Number(event.occurred_at)-created));
      assert.equal(fact.caseEventVersion,BigInt(Number(event.version)));
      assert.ok(fact.slaEventVersion);
    }
  }
  assert.equal(report.cases.find(r=>r.caseId===paused)?.resolutionClock?.state,ReportClockState.PAUSED);
  assert.equal(report.cases.find(r=>r.caseId===unknown)?.responseClock?.state,ReportClockState.UNKNOWN);
  assert.equal(report.cases.find(r=>r.caseId===unknown)?.responseClock?.breached,undefined);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenant),auditBefore);
  assert.equal((await fixtureRpc(dispatch,c.getServiceReport,tenantB,req)).body.cases.length,0);
  assert.equal((await fixtureRpcError(dispatch,c.getServiceReport,viewer,{...req,toUnixSeconds:from})).status,400);
  assert.equal((await fixtureRpcError(dispatch,c.getServiceReport,viewer,{...req,page:{pageSize:101}})).status,400);
  if(BigInt(maxEvent)>from){
    const edge=(await fixtureRpc(dispatch,c.getServiceReport,viewer,{...req,toUnixSeconds:BigInt(maxEvent)})).body;
    assert.ok(edge.cases.every(r=>r.firstResolution?.occurredAtUnixSeconds!==BigInt(maxEvent)));
  }
  const filtered=(await fixtureRpc(dispatch,c.getServiceReport,viewer,{...req,queueId:queueB})).body;
  assert.deepEqual(filtered.cases.map(r=>r.caseId),[unknown]);
  const queueExpected=report.cases.filter(r=>r.caseId!==unknown).map(r=>r.caseId);
  const queuePages:string[]=[];let queueCursor="";
  for(let i=0;i<queueExpected.length;i++){
    const page=(await fixtureRpc(dispatch,c.getServiceReport,viewer,{...req,queueId,page:{pageSize:1,pageToken:queueCursor}})).body;
    assert.equal(page.cases.length,1);
    queuePages.push(...page.cases.map(r=>r.caseId));
    queueCursor=page.pageInfo?.nextPageToken??"";
    if(!queueCursor)break;
  }
  assert.deepEqual(queuePages,queueExpected);assert.equal(queueCursor,"");
  assert.equal((await fixtureRpc(dispatch,c.getServiceReport,viewer,{...req,queueId:queueB,priority:CasePriority.URGENT})).body.cases.length,0);
  assert.equal((await fixtureRpc(dispatch,c.getServiceReport,tenantB,{...req,queueId})).body.cases.length,0);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenant),auditBefore);
  // A deliberately tiny SLA exercises a persisted breach against a 24h Warsaw calendar.
  await fixtureRpc(dispatch,s.saveSlaPolicy,admin,{policyId:randomUUID(),active:true,queueId:queueB,priority:CasePriority.URGENT,calendarId,calendarVersion:1n,firstResponseSeconds:1n,resolutionSeconds:1n,precondition:pre()});
  const overdue=randomUUID();
  await fixtureRpc(dispatch,c.createCase,admin,{caseId:overdue,partyId,queueId:queueB,subject:"Analytics breach",priority:CasePriority.URGENT,precondition:pre()});
  const createdAt=Number((await sql("SELECT created_at FROM crm_support_cases WHERE tenant=? AND id=?",tenant,overdue))[0]?.created_at);
  while(Math.floor(Date.now()/1000)<=createdAt+1)await new Promise(resolve=>setTimeout(resolve,25));
  await fixtureRpc(dispatch,c.resolveCase,admin,{caseId:overdue,resolutionReason:"Breach fixture",precondition:pre(1n)});
  const resolvedAt=Number((await sql("SELECT occurred_at FROM crm_support_case_events WHERE tenant=? AND case_id=? AND kind='resolve'",tenant,overdue))[0]?.occurred_at);
  while(Math.floor(Date.now()/1000)<=resolvedAt)await new Promise(resolve=>setTimeout(resolve,25));
  const breachReport=(await fixtureRpc(dispatch,c.getServiceReport,viewer,{...req,queueId:queueB,priority:CasePriority.URGENT,toUnixSeconds:BigInt(resolvedAt+1)})).body;
  assert.equal(breachReport.summary?.firstResolution?.samples,1);
  assert.equal(breachReport.summary?.firstResolution?.slaBreached,1);
  assert.equal(breachReport.cases[0]?.firstResolution?.businessSeconds,BigInt(resolvedAt-createdAt));
  assert.equal(breachReport.cases[0]?.resolutionClock?.breached,true);
  // Populate beyond the UI page size, then prove keyset membership against D1.
  for(let i=0;i<27;i++)await create(queueB);
  const expected=(await sql("SELECT id FROM crm_support_cases WHERE tenant=? AND party_id=? ORDER BY id",tenant,partyId)).map(r=>r.id);
  const all:string[]=[];let cursor="";
  do{
    const page=(await fixtureRpc(dispatch,c.getServiceReport,viewer,{...req,page:{pageSize:7,pageToken:cursor}})).body;
    assert.equal(page.completeScope,false);assert.equal(page.summary?.cases,page.cases.length);
    all.push(...page.cases.map(r=>r.caseId));cursor=page.pageInfo?.nextPageToken??"";
  }while(cursor);
  assert.deepEqual(all,expected);assert.equal(new Set(all).size,expected.length);
  const surveyId=randomUUID();
  await fixtureRpc(dispatch,d.saveFeedbackSurvey,admin,{surveyId,kind:"csat",question:"Documented feedback",active:true,precondition:pre()});
  const input={caseId:closed,caseVersion:3n,surveyId,surveyVersion:1n,reference:"note-1",source:FeedbackEvidenceSource.CONTACT_NOTE,outcome:FeedbackEvidenceOutcome.ANSWER,score:5,evidence:"Recorded answer",correction:"",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,viewer,input)).status,403);
  assert.equal((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,tenantB,input)).status,404);
  assert.equal((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,admin,{...input,score:6})).status,400);
  assert.ok((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,admin,{...input,caseId:paused,caseVersion:1n})).status>=400);
  const first=(await fixtureRpc(dispatch,d.recordCaseFeedbackEvidence,admin,input)).body;
  assert.equal(first.record?.version,1n);assert.equal(first.record?.actor,actor);
  assert.equal((await fixtureRpc(dispatch,d.recordCaseFeedbackEvidence,admin,input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,admin,{...input,score:4})).status,409);
  assert.equal((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,admin,{...input,precondition:pre()})).status,409);
  const noResponse={...input,reference:"note-2",outcome:FeedbackEvidenceOutcome.NO_RESPONSE,score:undefined,precondition:pre()};
  await fixtureRpc(dispatch,d.recordCaseFeedbackEvidence,admin,noResponse);
  const corrected={...input,score:2,evidence:"Corrected score",correction:"Transcription error",precondition:pre(1n)};
  const race=await Promise.all([fixtureRpcRace(dispatch,d.recordCaseFeedbackEvidence,admin,corrected),fixtureRpcRace(dispatch,d.recordCaseFeedbackEvidence,admin,{...corrected,precondition:pre(1n)})]);
  assert.equal(race.filter(r=>r.status===200).length,1);assert.equal(race.filter(r=>r.status===409).length,1);
  const result=(await fixtureRpc(dispatch,d.listCaseFeedbackEvidence,viewer,{caseId:closed})).body;
  assert.equal(result.canWrite,false);assert.equal(result.records.length,2);
  assert.deepEqual(result.records.map(r=>[r.reference,r.version,r.score]),[["note-1",2n,2],["note-2",1n,undefined]]);
  const csat=result.summary.find(r=>r.measurement===FeedbackMeasurement.CSAT);
  assert.equal(csat?.metricMilli,0n);assert.equal(csat?.attempts,2);assert.equal(csat?.responses,1);assert.equal(csat?.noResponse,1);
  assert.equal((await fixtureRpc(dispatch,d.listCaseFeedbackEvidence,viewer,{caseId:closed,includeHistory:true})).body.records.length,3);
  assert.equal((await fixtureRpcError(dispatch,d.listCaseFeedbackEvidence,tenantB,{caseId:closed})).status,404);
  const receipt=(await fixtureRpc(dispatch,d.getCaseDepthReceipt,viewer,{resourceId:closed,receiptIdempotencyKey:input.precondition.idempotencyKey})).body;
  assert.equal(receipt.confirmedMutation?.originalRequestId,first.receipt?.requestId);
  const fault={...input,reference:"fault",precondition:pre()};
  await sql("CREATE TRIGGER test_fail_557 BEFORE INSERT ON crm_audit WHEN NEW.action='support.depth.feedback_evidence' BEGIN SELECT RAISE(ABORT,'injected 557 failure'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,d.recordCaseFeedbackEvidence,admin,fault)).status,503);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_feedback_evidence_versions WHERE tenant=? AND case_id=? AND reference='fault'",tenant,closed))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_depth_receipts WHERE tenant=? AND key=?",tenant,fault.precondition.idempotencyKey))[0]?.n,0);
  }finally{await sql("DROP TRIGGER test_fail_557");}
  assert.equal((await fixtureRpc(dispatch,d.recordCaseFeedbackEvidence,admin,fault)).body.record?.version,1n);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-service-analytics",result:"PASS",page_count:all.length,tenant_viewer:true,source_drilldown:true,receipt:true,cas_race:true,rollback:true}));
}

type BrowserFixture={page:Page;sql:BrowserSql;tenantA:string;caseId:string;surveyId:string;checkpoint:(label:string)=>void;reloadDocument:()=>Promise<unknown>;assertMutation:(response:Response,method:string,options?:{replay?:boolean})=>Promise<void>};
export async function verifyBrowserServiceAnalytics({page,sql,tenantA,caseId,surveyId,checkpoint,reloadDocument,assertMutation}:BrowserFixture){
  const row=(await sql("SELECT queue_id,subject,status FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0];
  assert.ok(row);
  // Start without a focused case; the report link must actually open it.
  await page.getByRole("link",{name:"Обращения",exact:true}).first().click();
  await expect(page).toHaveURL(/#service$/);
  const report=page.getByRole("region",{name:"Аналитика обращений"});
  await report.getByLabel("Отчёт: очередь",{exact:true}).selectOption(String(row.queue_id));
  await report.getByRole("checkbox",{name:"Сравнить события с предшествующим периодом той же длительности"}).check();
  const reportResponse=page.waitForResponse(r=>new URL(r.url()).pathname===fixtureRpcPath(c.getServiceReport)&&r.request().method()==="POST");
  await report.getByRole("button",{name:"Сформировать отчёт",exact:true}).click();
  assert.equal((await reportResponse).status(),200);
  await expect(report.getByRole("region",{name:"Сравнение периодов обращений",exact:true})).toBeVisible();
  const bookmark=await report.getByRole("link",{name:"Постоянная ссылка на фильтр обращений",exact:true}).getAttribute("href");
  assert.ok(bookmark?.includes("report=1")&&bookmark.includes("compare=1"));
  await report.getByRole("link",{name:"Постоянная ссылка на фильтр обращений",exact:true}).click();
  await page.waitForURL(url=>url.hash===bookmark);
  await expect(report.getByRole("region",{name:"Сравнение периодов обращений",exact:true})).toBeVisible();
  await reloadDocument();
  await expect(report.getByRole("region",{name:"Сравнение периодов обращений",exact:true})).toBeVisible();
  await expect(report.getByLabel("Отчёт: очередь",{exact:true})).toHaveValue(String(row.queue_id));
  await expect(report.getByRole("checkbox",{name:"Сравнить события с предшествующим периодом той же длительности"})).toBeChecked();
  checkpoint("service-analytics-bookmark-reload-current-policy");
  const link=report.getByRole("link",{name:"Источник: "+String(row.subject),exact:true});
  await expect(link).toBeVisible();await expect(link).toHaveAttribute("href","#service?caseId="+encodeURIComponent(caseId));
  await link.click();
  await expect(page).toHaveURL(new RegExp("#service\\?caseId="+caseId+"$"));
  await expect(page.getByRole("heading",{name:"История обращения",exact:true})).toBeVisible();
  checkpoint("service-analytics-filter-typed-report-source-link");
  const mutate=async(name:string,method:Parameters<typeof fixtureRpcPath>[0])=>{
    const pending=page.waitForResponse(r=>new URL(r.url()).pathname===fixtureRpcPath(method)&&r.request().method()==="POST");
    await page.getByRole("button",{name,exact:true}).click();await assertMutation(await pending,method.name);
  };
  if(row.status!=="resolved"){
    await page.getByRole("button",{name:"Решить",exact:true}).click();
    await page.getByLabel("Причина",{exact:true}).fill("Analytics browser resolved");
    await mutate("Сохранить",c.resolveCase);
  }
  const panel=page.getByRole("region",{name:"Документированная обратная связь"});
  const surveyRow=(await sql("SELECT survey_id,kind FROM crm_support_survey_current WHERE tenant=? AND survey_id=?",tenantA,surveyId))[0];
  assert.ok(surveyRow,"Expected the exact survey created by the Service depth fixture");
  assert.equal(surveyRow.kind,"csat");assert.equal(surveyRow.survey_id,surveyId);
  checkpoint("service-analytics-exact-depth-survey");
  await panel.getByLabel("Опрос для документирования",{exact:true}).selectOption(surveyId);
  await panel.getByLabel("Ссылка на источник",{exact:true}).fill("browser-evidence");
  await panel.getByLabel("Результат обратной связи",{exact:true}).selectOption(String(FeedbackEvidenceOutcome.NO_RESPONSE));
  await panel.getByLabel("Описание свидетельства",{exact:true}).fill("Browser documented attempt");
  await mutate("Сохранить свидетельство",d.recordCaseFeedbackEvidence);
  const current=panel.getByRole("region",{name:"Текущие свидетельства",exact:true});
  const metric=panel.getByRole("region",{name:"Текущие показатели обратной связи",exact:true});
  const history=panel.getByRole("region",{name:"Версии свидетельств",exact:true});
  await expect(current.getByText(/browser-evidence.*запись v1.*Без ответа/)).toBeVisible();
  await expect(metric.getByText("CSAT (%): — · ответов 0 из 1 документированных попыток; без ответа 1.",{exact:true})).toBeVisible();
  checkpoint("service-analytics-browser-no-response");
  await current.getByRole("button",{name:"Исправить browser-evidence",exact:true}).click();
  await panel.getByLabel("Результат обратной связи",{exact:true}).selectOption(String(FeedbackEvidenceOutcome.ANSWER));
  await panel.getByLabel("Документированная оценка",{exact:true}).fill("5");
  await panel.getByLabel("Причина исправления",{exact:true}).fill("Browser response received");
  await mutate("Сохранить свидетельство",d.recordCaseFeedbackEvidence);
  const versions=await sql("SELECT version,outcome,score,correction FROM crm_support_feedback_evidence_versions WHERE tenant=? AND case_id=? AND reference='browser-evidence' ORDER BY version",tenantA,caseId);
  assert.deepEqual(versions,[{version:1,outcome:"no_response",score:null,correction:""},{version:2,outcome:"answer",score:5,correction:"Browser response received"}]);
  checkpoint("service-analytics-browser-correction-d1");
  await reloadDocument();
  await expect(current.getByText("Причина исправления: Browser response received",{exact:true})).toBeVisible();
  await expect(current.getByText(/browser-evidence.*запись v2.*Оценка 5/)).toBeVisible();
  checkpoint("service-analytics-browser-current-reload");
  await expect(metric.getByText("CSAT (%): 100.0 · ответов 1 из 1 документированных попыток; без ответа 0.",{exact:true})).toBeVisible();
  await expect(history.getByText(/browser-evidence.*запись v1.*Без ответа/)).toBeVisible();
  await expect(history.getByText(/browser-evidence.*запись v2.*Оценка 5/)).toBeVisible();
  checkpoint("service-analytics-browser-metric-history-reload");
  const viewport=page.viewportSize();
  await page.setViewportSize({width:390,height:844});
  await expect(panel).toBeVisible();
  // Exercise the populated report at mobile width as well as the feedback panel.
  const mobileReport=page.getByRole("region",{name:"Аналитика обращений",exact:true});
  await mobileReport.getByLabel("Отчёт: очередь",{exact:true}).selectOption(String(row.queue_id));
  await mobileReport.getByRole("button",{name:"Сформировать отчёт",exact:true}).click();
  await expect(mobileReport.getByRole("link",{name:"Источник: "+String(row.subject),exact:true})).toBeVisible();
  await expect(current.getByText(/browser-evidence.*запись v2.*Оценка 5/)).toBeVisible();
  const mobile=await page.evaluate(()=>{
    const viewport=window.innerWidth,documentWidth=document.documentElement.scrollWidth;
    const overflow=Array.from(document.querySelectorAll("main *")).filter(element=>{
      // A wide table inside its own scroll container is intentional; option
      // popup geometry is not the geometry of the closed control.
      if(element.tagName==="OPTION"||element.closest(".crm-table-scroll"))return false;
      const rect=element.getBoundingClientRect();
      return rect.width>0&&rect.right>viewport+1;
    }).slice(0,12).map(element=>({tag:element.tagName,width:Math.round(element.getBoundingClientRect().width)}));
    const selects=Array.from(document.querySelectorAll("main select")).filter(element=>element.getBoundingClientRect().width>0);
    const overflowingSelects=selects.filter(element=>element.getBoundingClientRect().right>viewport+1).length;
    return {viewport,documentWidth,overflow,visibleSelects:selects.length,overflowingSelects};
  });
  // Only geometry and tags, never customer data, in the safe CI diagnostics.
  console.log(JSON.stringify({event:"crm.service-analytics.mobile-layout",...mobile}));
  assert.ok(mobile.documentWidth<=mobile.viewport+1,"Service analytics mobile overflow");
  assert.ok(mobile.visibleSelects>0,"Service mobile form controls absent");
  assert.equal(mobile.overflowingSelects,0,"Service mobile form controls exceed viewport");
  if(viewport)await page.setViewportSize(viewport);
  checkpoint("service-analytics-report-drilldown-feedback-correction-reload-mobile");
}
export async function verifyBrowserServiceAnalyticsViewer(page:Page,base:string,caseId:string){
  await page.goto(base+"/#service?caseId="+encodeURIComponent(caseId));
  const panel=page.getByRole("region",{name:"Документированная обратная связь"});
  await expect(panel.getByRole("region",{name:"Текущие свидетельства",exact:true}).getByText("Причина исправления: Browser response received",{exact:true})).toBeVisible();
  await expect(panel.getByRole("region",{name:"Текущие показатели обратной связи",exact:true}).getByText("CSAT (%): 100.0 · ответов 1 из 1 документированных попыток; без ответа 0.",{exact:true})).toBeVisible();
  await expect(panel.getByRole("button",{name:"Сохранить свидетельство"})).toHaveCount(0);
  await expect(panel.getByRole("button",{name:"Исправить browser-evidence"})).toHaveCount(0);
  await page.getByRole("region",{name:"Аналитика обращений"}).getByRole("button",{name:"Сформировать отчёт",exact:true}).click();
  await expect(page.getByText(/Снимок:/).first()).toBeVisible();
}
