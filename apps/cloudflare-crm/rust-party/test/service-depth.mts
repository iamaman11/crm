import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {expect} from "playwright/test";
import type {Page,Locator,Response} from "playwright";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {TaskPriority,TaskService} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService,CaseDepthService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {KnowledgeService,ArticleRevisionStatus} from "../../../../packages/client/gen/crm/knowledge/v2/article_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath,fixtureRpcRace,decodeFixtureRpcOutput} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {BrowserSql} from "./browser-boundaries.mts";

const d=CaseDepthService.method,c=CaseService.method,k=KnowledgeService.method,m=MemberService.method;
const pre=(expectedVersion?:bigint)=>expectedVersion===undefined
  ?{idempotencyKey:randomUUID()}:{idempotencyKey:randomUUID(),expectedVersion};
type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;jwt:(email:string)=>string;
};
export async function verifyServiceDepth({dispatch,sql,admin,viewer,tenantB,jwt}:Fixture){
  const identity=(await fixtureRpc(dispatch,m.getMyMembership,admin,{})).body.member?.email;
  const foreignIdentity=(await fixtureRpc(dispatch,m.getMyMembership,tenantB,{})).body.member?.email;
  assert.ok(identity&&foreignIdentity);
  const tenant=String((await sql("SELECT tenant_id FROM crm_users WHERE email=?",identity))[0]?.tenant_id);
  const suffix=randomUUID(),subject="Depth KB "+suffix;
  const reviewer="depth-reviewer-"+suffix+"@example.test";
  await fixtureRpc(dispatch,m.provisionMember,admin,{email:reviewer,role:MemberRole.ADMIN,precondition:pre()});
  const teamId=randomUUID(),queueId=randomUUID(),partyId=randomUUID();
  await fixtureRpc(dispatch,m.createTeam,admin,{teamId,name:"Depth "+suffix,roster:{memberEmails:[identity]},precondition:pre()});
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,displayName:"Depth "+suffix,kind:PartyKind.ORGANIZATION,precondition:pre()});
  await fixtureRpc(dispatch,c.createQueue,admin,{queueId,teamId,name:"Depth "+suffix,precondition:pre()});
  const accountId=randomUUID(),taskId=randomUUID(),otherAccountId=randomUUID(),otherTaskId=randomUUID();
  const taskOwner={owner:{case:"assigneeIdentity" as const,value:identity}};
  const taskDue={seconds:BigInt(Date.parse("2030-01-11T12:00:00Z")/1000),nanos:0};
  for(const [id,task] of [[accountId,taskId],[otherAccountId,otherTaskId]] as const){
    await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId:id,primaryPartyId:partyId,name:"Depth "+id,precondition:pre()});
    await fixtureRpc(dispatch,TaskService.method.createTask,admin,{taskId:task,accountId:id,subject:"Depth next action "+task,priority:TaskPriority.NORMAL,owner:taskOwner,dueAt:taskDue,precondition:pre()});
  }
  const caseId=randomUUID(),parent=randomUUID(),major=randomUUID();
  for(const id of [caseId,parent,major]){
    assert.equal((await fixtureRpc(dispatch,c.createCase,admin,{
      caseId:id,partyId,accountId,queueId,subject,description:"Depth fixture",priority:CasePriority.NORMAL,precondition:pre(),
    })).body.case?.version,1n);
  }
  const originalCases=await Promise.all([caseId,parent,major].map(async id=>(await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case));
  const link={caseId,relatedCaseId:parent,kind:"parent",caseVersion:1n,relatedCaseVersion:1n,active:true,reason:"Parent reason",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,d.setCaseRelationship,viewer,link)).status,403);
  assert.equal((await fixtureRpcError(dispatch,d.setCaseRelationship,tenantB,link)).status,404);
  assert.equal((await fixtureRpcError(dispatch,d.setCaseRelationship,admin,{...link,relatedCaseId:caseId,precondition:pre()})).status,400);
  const linked=(await fixtureRpc(dispatch,d.setCaseRelationship,admin,link)).body;
  assert.equal(linked.record?.version,1n);
  assert.equal((await fixtureRpc(dispatch,d.setCaseRelationship,admin,link)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,d.setCaseRelationship,admin,{...link,reason:"Different"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,d.setCaseRelationship,admin,{...link,caseId:parent,relatedCaseId:caseId,precondition:pre()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,d.setCaseRelationship,admin,{...link,caseVersion:2n,precondition:pre()})).status,409);
  for(const kind of ["duplicate","major_incident"]){
    assert.equal((await fixtureRpc(dispatch,d.setCaseRelationship,admin,{...link,relatedCaseId:major,kind,precondition:pre()})).body.record?.kind,kind);
  }
  // C112: both original case coordinates remain intact, and the main
  // incident is independently readable from either side of the relationship.
  const linkedCases=(await fixtureRpc(dispatch,d.listCaseRelationships,viewer,{caseId:major})).body.records;
  for(const kind of ["duplicate","major_incident"]){
    const records=linkedCases.filter(e=>e.kind===kind);
    assert.equal(records.length,1);
    assert.equal(records[0]?.caseId,caseId);
    assert.equal(records[0]?.relatedCaseId,major);
    assert.equal(records[0]?.caseVersion,1n);
    assert.equal(records[0]?.relatedCaseVersion,1n);
    assert.equal(records[0]?.active,true);
  }
  assert.deepEqual(await Promise.all([caseId,parent,major].map(async id=>(await fixtureRpc(dispatch,c.getCase,viewer,{caseId:id})).body.case)),originalCases);
  console.log(JSON.stringify({event:"crm.native-w10c-case-duplicate-incident",result:"PASS",original_cases_unchanged:true,
    duplicate_and_major_links:true,original_versions:true}));
  const detached={...link,active:false,reason:"Detach",precondition:pre(1n)};
  assert.equal((await fixtureRpc(dispatch,d.setCaseRelationship,admin,detached)).body.record?.active,false);
  assert.equal((await fixtureRpc(dispatch,d.listCaseRelationships,viewer,{caseId:parent})).body.records.length,2);
  assert.equal((await fixtureRpcError(dispatch,d.listCaseRelationships,tenantB,{caseId})).status,404);
  const evidence=(await fixtureRpc(dispatch,d.getCaseDepthReceipt,viewer,{resourceId:caseId,receiptIdempotencyKey:link.precondition.idempotencyKey})).body.confirmedMutation;
  assert.equal(evidence?.originalRequestId,linked.receipt?.originalRequestId);
  assert.equal((await fixtureRpc(dispatch,d.getCaseDepthReceipt,tenantB,{resourceId:caseId,receiptIdempotencyKey:link.precondition.idempotencyKey})).body.confirmedMutation,undefined);

  const join={caseId,caseVersion:1n,kind:"join",participantIdentity:identity.toUpperCase(),teamId,role:"expert",reason:"Expert consultation",nextAction:"",precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,d.changeCaseSwarm,viewer,join)).status,403);
  assert.equal((await fixtureRpcError(dispatch,d.changeCaseSwarm,admin,{...join,participantIdentity:foreignIdentity,precondition:pre()})).status,404,
    "foreign-tenant participant is not visible through Access GetMember");
  assert.equal((await fixtureRpcError(dispatch,d.changeCaseSwarm,admin,{...join,participantIdentity:reviewer,precondition:pre()})).status,409,
    "an active Access member outside the selected team cannot join the swarm");
  const joined=(await fixtureRpc(dispatch,d.changeCaseSwarm,admin,join)).body;
  assert.equal(joined.record?.version,1n);
  assert.equal(joined.record?.participantIdentity,identity,"Access canonical identity is persisted");
  assert.equal((await fixtureRpc(dispatch,d.changeCaseSwarm,admin,join)).body.receipt?.replayed,true);
  const escalated={...join,kind:"escalate",reason:"Escalate to expert",nextAction:"Check next step",taskId,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,d.changeCaseSwarm,admin,{...escalated,taskId:otherTaskId,precondition:pre(1n)})).status,403);
  const escalation=(await fixtureRpc(dispatch,d.changeCaseSwarm,admin,escalated)).body.record;
  assert.equal(escalation?.kind,"escalate");assert.equal(escalation?.taskId,taskId);
  const escalationTask=(await fixtureRpc(dispatch,TaskService.method.getTask,viewer,{taskId})).body.task;
  assert.equal(escalationTask?.version,1n);
  assert.deepEqual(escalationTask?.owner?.owner,taskOwner.owner);
  assert.equal(escalationTask?.dueAt?.seconds,taskDue.seconds);
  assert.equal(escalationTask?.dueAt?.nanos,taskDue.nanos);
  const escalationRead=(await fixtureRpc(dispatch,d.listCaseSwarmEvents,viewer,{caseId})).body.records;
  assert.deepEqual(escalationRead.map(e=>e.kind),["join","escalate"]);
  assert.equal(escalationRead[0]?.participantIdentity,identity);
  assert.deepEqual(escalationRead[1],escalation);
  console.log(JSON.stringify({event:"crm.native-w10c-escalation-owner-due",result:"PASS",original_task:true,
    participant:true,owner:true,due_at:true}));
  assert.equal((await fixtureRpc(dispatch,d.changeCaseSwarm,admin,{...join,kind:"leave",reason:"Done",precondition:pre(2n)})).body.record?.version,3n);
  assert.deepEqual((await fixtureRpc(dispatch,d.listCaseSwarmEvents,viewer,{caseId})).body.records.map(e=>e.kind),["join","escalate","leave"]);
  assert.equal((await fixtureRpcError(dispatch,d.listCaseSwarmEvents,tenantB,{caseId})).status,404);

  const articles=await Promise.all([0,1,2].map(async i=>{
    const ref={articleId:randomUUID(),revisionId:randomUUID(),locale:"en"};
    await fixtureRpc(dispatch,k.createArticleRevision,admin,{...ref,content:{title:subject+" "+i,summary:"Answer",body:"Depth article body",category:"Help",tags:["depth"],source:"Internal"},expectedPreviousRevision:0n,precondition:pre()});
    if(i<2){
      await fixtureRpc(dispatch,k.submitArticleReview,admin,{...ref,precondition:pre(1n)});
      assert.equal((await fixtureRpc(dispatch,k.publishArticleRevision,jwt(reviewer),{...ref,precondition:pre(2n)})).body.revision?.status,ArticleRevisionStatus.PUBLISHED);
    }
    return ref;
  }));
  const search=(await fixtureRpc(dispatch,d.searchCaseKnowledge,viewer,{caseId,locale:"en"})).body;
  assert.deepEqual(search.revisions.map(r=>r.revisionId).sort(),articles.slice(0,2).map(r=>r.revisionId).sort());
  assert.equal((await fixtureRpcError(dispatch,d.searchCaseKnowledge,tenantB,{caseId,locale:"en"})).status,404);
  const suggestion=(article:typeof articles[number])=>({caseId,caseVersion:1n,suggestionId:randomUUID(),...article,precondition:pre()});
  assert.equal((await fixtureRpcError(dispatch,d.recordKnowledgeSuggestion,admin,suggestion(articles[2]!))).status,404);
  const beforeMetrics=(await fixtureRpc(dispatch,d.getDeflectionMetrics,viewer,{})).body;
  const first=suggestion(articles[0]!),second=suggestion(articles[1]!);
  assert.equal((await fixtureRpcError(dispatch,d.recordKnowledgeSuggestion,viewer,first)).status,403);
  assert.equal((await fixtureRpc(dispatch,d.recordKnowledgeSuggestion,admin,first)).body.record?.revisionId,first.revisionId);
  assert.equal((await fixtureRpc(dispatch,d.recordKnowledgeSuggestion,admin,first)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,d.recordKnowledgeSuggestion,admin,{...first,suggestionId:randomUUID(),precondition:pre()})).status,409);
  await fixtureRpc(dispatch,d.recordKnowledgeSuggestion,admin,second);
  const outcome=(suggestionId:string,value:string,version:bigint)=>({caseId,caseVersion:1n,suggestionId,outcome:value,precondition:pre(version)});
  const open=outcome(first.suggestionId,"opened",1n),helpful=outcome(first.suggestionId,"helpful",2n),solved=outcome(first.suggestionId,"solved",3n);
  assert.equal((await fixtureRpcError(dispatch,d.recordKnowledgeOutcome,viewer,open)).status,403);
  await fixtureRpc(dispatch,d.recordKnowledgeOutcome,admin,open);
  await fixtureRpc(dispatch,d.recordKnowledgeOutcome,admin,helpful);
  const race=await Promise.all([fixtureRpcRace(dispatch,d.recordKnowledgeOutcome,admin,solved),fixtureRpcRace(dispatch,d.recordKnowledgeOutcome,admin,solved)]);
  assert.ok(race.every(r=>r.status===200));assert.deepEqual(race.map(r=>r.body?.receipt?.replayed).sort(),[false,true]);
  await fixtureRpc(dispatch,d.recordKnowledgeOutcome,admin,outcome(second.suggestionId,"case_needed",1n));
  assert.equal((await fixtureRpcError(dispatch,d.recordKnowledgeOutcome,admin,outcome(first.suggestionId,"case_needed",4n))).status,400);
  const history=(await fixtureRpc(dispatch,d.listKnowledgeSuggestionEvents,viewer,{caseId})).body.records;
  assert.equal(history.length,6);
  assert.equal((await fixtureRpcError(dispatch,d.listKnowledgeSuggestionEvents,tenantB,{caseId})).status,404);
  const metrics=(await fixtureRpc(dispatch,d.getDeflectionMetrics,viewer,{})).body;
  assert.equal(metrics.suggested,beforeMetrics.suggested+2n);
  assert.equal(metrics.solved,beforeMetrics.solved+1n);
  assert.equal(metrics.caseNeeded,beforeMetrics.caseNeeded+1n);

  for(const [kind,min,max] of [["csat",1,5],["nps",0,10],["ces",1,7]] as const){
    const survey={surveyId:randomUUID(),kind,question:"Depth "+kind+" "+suffix,active:true,precondition:pre()};
    assert.equal((await fixtureRpcError(dispatch,d.saveFeedbackSurvey,viewer,survey)).status,403);
    const v1=(await fixtureRpc(dispatch,d.saveFeedbackSurvey,admin,survey)).body;
    assert.equal(v1.record?.version,1n);
    assert.equal((await fixtureRpc(dispatch,d.saveFeedbackSurvey,admin,survey)).body.receipt?.replayed,true);
    const answer={caseId,caseVersion:1n,surveyId:survey.surveyId,surveyVersion:1n,respondentKey:"respondent-"+suffix,score:min,comment:"Manual answer",consentEvidence:"Recorded consent",precondition:pre()};
    assert.equal((await fixtureRpcError(dispatch,d.captureCaseFeedback,viewer,answer)).status,403);
    assert.equal((await fixtureRpcError(dispatch,d.captureCaseFeedback,admin,{...answer,score:max+1,precondition:pre()})).status,400);
    assert.equal((await fixtureRpcError(dispatch,d.captureCaseFeedback,admin,{...answer,consentEvidence:"",precondition:pre()})).status,400);
    const captured=(await fixtureRpc(dispatch,d.captureCaseFeedback,admin,answer)).body;
    assert.equal(captured.record?.score,min);
    assert.equal((await fixtureRpc(dispatch,d.captureCaseFeedback,admin,answer)).body.receipt?.replayed,true);
    assert.equal((await fixtureRpc(dispatch,d.saveFeedbackSurvey,admin,{...survey,question:"New question",precondition:pre(1n)})).body.record?.version,2n);
    assert.equal((await fixtureRpcError(dispatch,d.captureCaseFeedback,admin,{...answer,surveyVersion:2n,score:max,precondition:pre()})).status,409);
    assert.equal((await fixtureRpc(dispatch,d.captureCaseFeedback,admin,answer)).body.record?.surveyVersion,1n);
  }
  const surveys=(await fixtureRpc(dispatch,d.listFeedbackSurveys,viewer,{page:{pageSize:100}})).body;
  assert.ok(surveys.records.filter(s=>s.question.includes(suffix)).length>=3);
  assert.equal(surveys.canWrite,false);
  const responses=(await fixtureRpc(dispatch,d.listCaseFeedback,viewer,{caseId})).body;
  assert.equal(responses.records.length,3);assert.ok(responses.records.every(r=>r.consentEvidence==="Recorded consent"&&r.surveyVersion===1n));
  assert.equal((await fixtureRpcError(dispatch,d.listCaseFeedback,tenantB,{caseId})).status,404);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_depth_receipts WHERE tenant=? AND resource_id=?",tenant,caseId))[0]?.n,16);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=? AND id IN (?,?,?)",tenant,caseId,parent,major))[0]?.n,3);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native-service-depth",result:"PASS",tenant_negative:true,viewer_negative:true,replay:true,cycle_rejected:true,feedback_immutable:true,deflection:true}));
}

type BrowserFixture={
  page:Page;sql:BrowserSql;tenantA:string;caseId:string;adminIdentity:string;
  checkpoint:(label:string)=>void;reloadDocument:()=>Promise<unknown>;
  assertMutation:(response:Response,method:string,options?:{replay?:boolean})=>Promise<void>;
};
export async function verifyBrowserServiceDepth({page,sql,tenantA,caseId,adminIdentity,checkpoint,reloadDocument,assertMutation}:BrowserFixture){
  const panel=page.getByRole("region",{name:"Связи, сотрудничество и обратная связь"});
  const mutate=async(button:Locator,method:Parameters<typeof fixtureRpcPath>[0])=>{
    const pending=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(method)&&response.request().method()==="POST");
    await button.click();await assertMutation(await pending,method.name);
  };
  const target=String((await sql("SELECT id FROM crm_support_cases WHERE tenant=? AND id<>? ORDER BY id LIMIT 1",tenantA,caseId))[0]?.id);
  await expect(panel.getByLabel("Связанное обращение",{exact:true})).toBeVisible();
  await panel.getByLabel("Связанное обращение",{exact:true}).selectOption(target);
  await panel.getByLabel("Причина связи",{exact:true}).fill("Browser depth relationship");
  await mutate(panel.getByRole("button",{name:"Сохранить связь",exact:true}),d.setCaseRelationship);
  await expect(panel.getByText(/Browser depth relationship/).first()).toBeVisible();
  const team=String((await sql("SELECT team_id FROM crm_support_cases WHERE tenant=? AND id=?",tenantA,caseId))[0]?.team_id);
  await panel.getByLabel("Команда участника",{exact:true}).selectOption(team);
  await panel.getByLabel("Участник сотрудничества",{exact:true}).selectOption(adminIdentity);
  await panel.getByLabel("Причина участия или эскалации",{exact:true}).fill("Browser depth expert");
  await mutate(panel.getByRole("button",{name:"Сохранить участие",exact:true}),d.changeCaseSwarm);
  await expect(panel.getByText(/Browser depth expert/)).toBeVisible();
  await panel.getByLabel("Действие участника",{exact:true}).selectOption("escalate");
  await panel.getByLabel("Участник сотрудничества",{exact:true}).selectOption(adminIdentity);
  const taskSelect=panel.getByLabel("Связанная задача клиента",{exact:true});
  const taskOption=taskSelect.locator("option").filter({hasText:/Browser Task/}).first();
  await expect(taskOption).toHaveCount(1);
  const linkedTaskId=await taskOption.getAttribute("value");assert.ok(linkedTaskId);
  await taskSelect.selectOption(linkedTaskId);
  await panel.getByLabel("Причина участия или эскалации",{exact:true}).fill("Browser depth escalation");
  await panel.getByLabel("Следующее действие",{exact:true}).fill("Complete linked task");
  await mutate(panel.getByRole("button",{name:"Сохранить участие",exact:true}),d.changeCaseSwarm);
  const escalationRow=panel.getByRole("listitem").filter({hasText:"Browser depth escalation"});
  await expect(escalationRow.getByRole("link",{name:/Browser Task/})).toHaveAttribute("href",new RegExp("taskId="+linkedTaskId+"$"));
  await expect(escalationRow).toContainText(adminIdentity);
  await expect(escalationRow).toContainText("Ответственный:");
  await expect(escalationRow).toContainText("срок");
  await expect(escalationRow).not.toContainText("не подтверждены");
  assert.equal((await sql("SELECT task_id FROM crm_support_swarm_events WHERE tenant=? AND case_id=? AND kind='escalate'",tenantA,caseId))[0]?.task_id,linkedTaskId);
  await panel.getByLabel("Поиск по контексту обращения",{exact:true}).fill("Depth KB");
  await panel.getByLabel("Язык статьи",{exact:true}).fill("en");
  await panel.getByRole("button",{name:"Найти статьи",exact:true}).click();
  const suggestionReply=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(d.recordKnowledgeSuggestion)&&response.request().method()==="POST");
  await mutate(panel.getByRole("button",{name:"Записать рекомендацию",exact:true}).first(),d.recordKnowledgeSuggestion);
  const original=decodeFixtureRpcOutput(d.recordKnowledgeSuggestion,new Uint8Array(await (await suggestionReply).body())).record;
  assert.ok(original&&original.caseId===caseId);
  const originalHref="#knowledge?"+new URLSearchParams({articleId:original.articleId,locale:original.locale,revisionId:original.revisionId}).toString();
  const recommendation=panel.getByRole("link",{name:"Открыть рекомендованную редакцию",exact:true}).and(panel.locator("a[href="+JSON.stringify(originalHref)+"]"));
  await expect(recommendation).toBeVisible();
  const readAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
  const articleRead=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(k.getArticleRevision)&&response.request().method()==="POST");
  await recommendation.click();
  const articleResponse=await articleRead;
  assert.equal(articleResponse.status(),200);
  const article=decodeFixtureRpcOutput(k.getArticleRevision,new Uint8Array(await articleResponse.body())).revision;
  assert.ok(article?.content&&article.revisionId===original.revisionId&&article.articleId===original.articleId&&article.locale===original.locale);
  assert.equal(article.status,ArticleRevisionStatus.PUBLISHED);
  await expect(page.getByText("ID редакции: "+original.revisionId,{exact:true})).toBeVisible();
  await expect(page.getByText(article.content.body,{exact:true})).toBeVisible();
  await reloadDocument();
  await expect(page.getByText("ID редакции: "+original.revisionId,{exact:true})).toBeVisible();
  await page.goBack();
  await expect(recommendation).toBeVisible();
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),readAudit);
  checkpoint("W10C P383 saved suggestion opens exact published revision, reload and Back, no read audit");
  await expect(panel.getByRole("button",{name:"Сохранить результат статьи",exact:true})).toBeVisible();
  await panel.getByLabel(/^Результат Depth KB/).selectOption("solved");
  await mutate(panel.getByRole("button",{name:"Сохранить результат статьи",exact:true}),d.recordKnowledgeOutcome);
  await expect(panel.getByText(/Статья решила вопрос/).first()).toBeVisible();
  const surveyQuestion="Browser depth survey "+randomUUID();
  await page.getByLabel("Вопрос опроса",{exact:true}).fill(surveyQuestion);
  await mutate(page.getByRole("button",{name:"Сохранить версию опроса",exact:true}),d.saveFeedbackSurvey);
  await expect(page.getByText(/Browser depth survey.*версия 1/)).toBeVisible();
  await panel.getByRole("button",{name:"Обновить расширенную карточку",exact:true}).click();
  const surveySelect=panel.getByLabel("Активный опрос",{exact:true});
  await surveySelect.selectOption({label:"CSAT (1–5) · "+surveyQuestion});
  const surveyId=await surveySelect.inputValue();assert.ok(surveyId);
  await panel.getByLabel("Ключ респондента",{exact:true}).fill("Browser respondent");
  await panel.getByLabel("Оценка ответа",{exact:true}).fill("5");
  await panel.getByLabel("Комментарий ответа",{exact:true}).fill("Browser depth feedback");
  await panel.getByLabel("Подтверждение согласия",{exact:true}).fill("Browser recorded consent");
  await mutate(panel.getByRole("button",{name:"Записать обратную связь",exact:true}),d.captureCaseFeedback);
  await expect(panel.getByText(/Browser depth feedback/)).toBeVisible();
  await reloadDocument();
  for(const text of ["Browser depth relationship","Browser depth expert","Статья решила вопрос","Browser depth feedback","Browser recorded consent"]){
    await expect(panel.getByText(text,{exact:false}).first()).toBeVisible();
  }
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_feedback_responses WHERE tenant=? AND case_id=? AND survey_id=?",tenantA,caseId,surveyId))[0]?.n,1);
  await expect(escalationRow).toContainText("Ответственный:");
  await expect(escalationRow).toContainText("срок");
  await expect(escalationRow).not.toContainText("не подтверждены");
  checkpoint("service-depth-relationship-swarm-knowledge-feedback-reload");
  return surveyId;
}
export async function verifyBrowserServiceDepthViewer(page:Page,base:string,caseId:string){
  await page.goto(base+"/#service?caseId="+encodeURIComponent(caseId));
  const panel=page.getByRole("region",{name:"Связи, сотрудничество и обратная связь"});
  await expect(panel.getByText(/Browser depth feedback/)).toBeVisible();
  await expect(panel.getByText(/Статья решила вопрос/).first()).toBeVisible();
  for(const name of ["Сохранить связь","Сохранить участие","Записать рекомендацию","Сохранить результат статьи","Сохранить версию опроса","Записать обратную связь"]){
    await expect(page.getByRole("button",{name,exact:true})).toHaveCount(0);
  }
  await page.reload();
  await expect(panel.getByText(/Browser depth feedback/)).toBeVisible();
}
