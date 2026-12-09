import {useCallback,useState} from "react";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {CaseStatus,FeedbackMeasurement,FeedbackEvidenceOutcome,PortalKnowledgeOutcomeKind} from "@ultimate-crm/client/cloudflare";
import type {Case,PortalSurvey,PortalKnowledgeArticle} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {navigateTo} from "./navigation";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";
import {ContactPointPicker,PartyPicker} from "./Pickers";
import {caseStatusLabels} from "./businessPresentation";

type Scope={grantId:string;caseId:string};
function portalLink(scope:Scope){
  return "#service-portal?"+new URLSearchParams(scope).toString();
}

export function CasePortalGrants({record,parentLocked}:{record:Case;parentLocked:boolean}){
  const [partyId,setPartyId]=useState(record.partyId??"");
  const [contactId,setContactId]=useState("");
  const [days,setDays]=useState("30");
  const [allowIntake,setAllowIntake]=useState(false);
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listCasePortalGrants({
    caseId:record.caseId,page:{pageSize:25,pageToken:cursor},
  },{signal}),[record.caseId,cursor]));
  const refresh=async()=>{setCursor("");await query.reload();};
  const mutation=useMutation({
    storageKey:"crm.service.portal-grant.pending.v1."+record.caseId,
    lookup:async({resourceId,key},signal)=>(await api.support.listCasePortalGrants({
      caseId:resourceId,receiptIdempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh,
  });
  const busy=parentLocked||mutation.busy||mutation.pending||query.busy||query.stale;
  return <section aria-label="Доступ клиента к обращению">
    <h3>Доступ клиента к обращению</h3>
    <p>Разрешение действует только для указанного обращения и входа с адресом выбранного контакта. Оно не создаёт участника команды CRM. Изменение контакта или отзыв закрывает доступ.</p>
    <QueryNotice query={query}/>
    {query.data?.grants.map(grant=><Card key={grant.grantId} title={grant.subjectIdentity}>
      <p>{grant.revoked?"Отозвано":grant.effective?"Действует":"Недоступно"} · до {dateText(grant.expiresAt)} · v{grant.version.toString()} · {grant.allowIntake?"Может подать новое обращение":"Только это обращение"}</p>
      {!grant.revoked&&<><a href={portalLink({grantId:grant.grantId,caseId:grant.caseId})}>Ссылка для клиента</a>{" "}
        <Button variant="secondary" disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.support.revokeCasePortalGrant,{
          caseId:record.caseId,grantId:grant.grantId,precondition:{idempotencyKey:mutation.key,expectedVersion:grant.version},
        },record.caseId),refresh)}>Отозвать доступ</Button></>}
    </Card>)}
    {!query.busy&&!query.error&&query.data?.grants.length===0&&<p>Клиентский доступ не выдан.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.support.issueCasePortalGrant,{
        caseId:record.caseId,grantId:newId(),contactPointId:contactId,expectedCaseVersion:record.version,
        expiresAt:{seconds:BigInt(Math.floor(Date.now()/1000)+Number(days)*86400),nanos:0},
        allowIntake,precondition:{idempotencyKey:mutation.key},
      },record.caseId),refresh);
    }}>
      <FormGrid>
        {!record.partyId&&<PartyPicker label="Связанный участник" value={partyId} onSelect={id=>{mutation.changed();setPartyId(id);setContactId("");}}/>}
        <ContactPointPicker key={partyId} partyId={partyId} label="Email клиента" emailOnly required onSelect={id=>{mutation.changed();setContactId(id);}}/>
        <SelectField label="Срок доступа" value={days} onChange={event=>{mutation.changed();setDays(event.target.value);}}>
          <option value="7">7 дней</option><option value="30">30 дней</option><option value="90">90 дней</option>
        </SelectField>
        <label><input type="checkbox" checked={allowIntake} onChange={event=>{mutation.changed();setAllowIntake(event.target.checked);}}/>Разрешить клиенту создавать новые обращения</label>
      </FormGrid>
      <Button type="submit" disabled={busy||!!query.error||!contactId}>Выдать доступ к обращению</Button>
    </form>
    <MutationNotice state={mutation}/>
  </section>;
}

export function ServicePortalScreen({scope}:{scope:Scope}){
  const [cursor,setCursor]=useState("");
  const [reply,setReply]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.getPortalCase({
    scope,page:{pageSize:25,pageToken:cursor},
  },{signal}),[scope.grantId,scope.caseId,cursor]));
  const refresh=async()=>{setReply("");setCursor("");await query.reload();};
  const mutation=useMutation({
    storageKey:"crm.service.portal-reply.pending.v1."+scope.grantId,
    lookup:async({key},signal)=>(await api.support.getPortalCase({scope,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh,
  });
  const data=query.error||query.stale?undefined:query.data;
  const busy=query.busy||mutation.busy||mutation.pending;
  return <>
    <a className="crm-skip-link" href="#main-content" onClick={event=>{event.preventDefault();document.getElementById("main-content")?.focus();}}>Перейти к основному содержимому</a>
    <main id="main-content" tabIndex={-1} style={{maxWidth:"52rem",margin:"0 auto",padding:"1rem"}}>
    <PageHeader title="Поддержка клиентов" description="Ваше обращение и опубликованные материалы поддержки."/>
    <QueryNotice query={query}/>
    {data&&<PortalIntake scope={scope}/>}
    {data&&<Card title={data.subject}>
      <p>Статус: {caseStatusLabels[data.status]}</p>
      <h3>Переписка</h3>
      {data.replies.map(item=><div key={item.version.toString()}>
        <strong>{item.fromCustomer?"Клиент":"Поддержка"}</strong> · {dateText(item.occurredAt)}
        <p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{item.text}</p>
      </div>)}
      {!data.replies.length&&<p>Ответов пока нет.</p>}
      <Paging next={data.pageInfo?.nextPageToken??""} busy={busy}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(data.pageInfo?.nextPageToken??"")}/>
      <form onSubmit={event=>{
        event.preventDefault();
        void mutation.runIntent(()=>prepareMutation(api.support.replyPortalCase,{
          scope,expectedCaseVersion:data.caseVersion,text:reply,
          precondition:{idempotencyKey:mutation.key,...(data.conversationVersion>0n?{expectedVersion:data.conversationVersion}:{})},
        },scope.caseId),refresh);
      }}>
        <label>Ваш ответ<textarea required maxLength={16000} value={reply} disabled={busy}
          onChange={event=>{mutation.changed();setReply(event.target.value);}}/></label>
        <Button type="submit" disabled={busy||!reply.trim()}>Сохранить ответ</Button>
      </form>
      <MutationNotice state={mutation}/>
    </Card>}
    {data&&data.status===CaseStatus.RESOLVED&&<PortalSurveys scope={scope} caseVersion={data.caseVersion}/>}
    {data&&<PortalKnowledge scope={scope}/>}
    {!data&&!query.busy&&!query.error&&<p>Обращение недоступно.</p>}
    </main>
  </>;
}

function PortalKnowledge({scope}:{scope:Scope}){
  const [draft,setDraft]=useState("");
  const [search,setSearch]=useState("");
  const [locale,setLocale]=useState("");
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.searchPortalKnowledge({
    scope,query:search,locale,page:{pageSize:10,pageToken:cursor},
  },{signal}),[scope.grantId,scope.caseId,search,locale,cursor]));
  return <Card title="База знаний">
    <form onSubmit={event=>{event.preventDefault();setCursor("");setSearch(draft.trim());}}>
      <FormGrid>
        <TextField label="Найти статью" value={draft} maxLength={200} onChange={event=>setDraft(event.target.value)}/>
        <SelectField label="Язык" value={locale} onChange={event=>{setCursor("");setLocale(event.target.value);}}>
          <option value="">Все языки</option><option value="ru">Русский</option><option value="en">English</option>
        </SelectField>
      </FormGrid>
      <Button type="submit" disabled={query.busy}>Найти</Button>
    </form>
    <QueryNotice query={query}/>
    {!query.error&&!query.stale&&query.data?.articles.map(article=><details key={article.revisionId}>
      <summary>{article.title} · {article.locale} · редакция {article.revisionNumber.toString()}</summary>
      <p>{article.summary}</p><p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{article.body}</p>
      <PortalArticleOutcome scope={scope} article={article}/>
    </details>)}
    {!query.busy&&!query.error&&query.data?.articles.length===0&&<p>Опубликованных статей не найдено.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
  </Card>;
}

function PortalIntake({scope}:{scope:Scope}){
  const [cursor,setCursor]=useState("");
  const [subject,setSubject]=useState("");
  const [description,setDescription]=useState("");
  const [id,setId]=useState(newId);
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listPortalCases({scope,page:{pageSize:25,pageToken:cursor}},{signal}),[scope.grantId,scope.caseId,cursor]));
  const refresh=async({resourceId}:{resourceId:string})=>{
    setSubject("");setDescription("");setId(newId());setCursor("");
    await query.reload();
    navigateTo(portalLink({grantId:scope.grantId,caseId:resourceId}));
  };
  const mutation=useMutation({storageKey:"crm.service.portal-intake.pending.v1."+scope.grantId,
    lookup:async({resourceId,key},signal)=>(await api.support.getPortalCase({scope:{grantId:scope.grantId,caseId:resourceId},receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh,
  });
  const busy=query.busy||query.stale||mutation.busy||mutation.pending;
  return <Card title="Мои обращения">
    <QueryNotice query={query}/>
    {!query.error&&!query.stale&&query.data?.cases.map(item=><p key={item.caseId}><a href={portalLink({grantId:scope.grantId,caseId:item.caseId})}>{item.subject}</a> · {caseStatusLabels[item.status]} · {dateText(item.createdAt)}</p>)}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {query.data?.canSubmit&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.support.submitPortalCase,{scope,newCaseId:id,subject,description,precondition:{idempotencyKey:mutation.key}},id),()=>refresh({resourceId:id}));
    }}>
      <h3>Новое обращение</h3>
      <FormGrid>
        <TextField label="Тема нового обращения" value={subject} maxLength={240} required onChange={event=>{mutation.changed();setSubject(event.target.value);}}/>
        <label>Опишите вопрос<textarea required maxLength={16000} value={description} onChange={event=>{mutation.changed();setDescription(event.target.value);}}/></label>
      </FormGrid>
      <Button type="submit" disabled={busy||!subject.trim()||!description.trim()}>Подать обращение</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </Card>;
}

const measurementLabels:Readonly<Record<number,string>>={[FeedbackMeasurement.CSAT]:"CSAT (1–5)",[FeedbackMeasurement.NPS]:"NPS (0–10)",[FeedbackMeasurement.CES]:"CES (1–7)"};
function PortalSurveys({scope,caseVersion}:{scope:Scope;caseVersion:bigint}){
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listPortalSurveys({scope,page:{pageSize:10,pageToken:cursor}},{signal}),[scope.grantId,scope.caseId,cursor]));
  return <Card title="Оцените поддержку">
    <QueryNotice query={query}/>
    {!query.error&&!query.stale&&query.data?.surveys.map(survey=><PortalSurveyForm key={survey.surveyId} scope={scope} caseVersion={caseVersion} survey={survey} canAnswer={query.data?.canAnswer===true} reload={query.reload}/>)}
    {!query.busy&&!query.error&&!query.data?.surveys.length&&<p>Опросов пока нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
  </Card>;
}
function PortalSurveyForm({scope,caseVersion,survey,canAnswer,reload}:{scope:Scope;caseVersion:bigint;survey:PortalSurvey;canAnswer:boolean;reload:()=>Promise<unknown>}){
  const [score,setScore]=useState("");
  const [comment,setComment]=useState("");
  const [decline,setDecline]=useState(false);
  const mutation=useMutation({storageKey:"crm.service.portal-survey.pending.v1."+scope.grantId+"."+scope.caseId+"."+survey.surveyId,
    lookup:async({key},signal)=>(await api.support.getPortalCase({scope,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:reload,
  });
  const min=survey.measurement===FeedbackMeasurement.NPS?0:1,max=survey.measurement===FeedbackMeasurement.NPS?10:survey.measurement===FeedbackMeasurement.CES?7:5;
  return <section><h4>{survey.question} · {measurementLabels[survey.measurement]}</h4>
    {survey.answer?<p>{survey.answer.outcome===FeedbackEvidenceOutcome.NO_RESPONSE?"Вы отказались отвечать":"Ваша оценка: "+survey.answer.score} · {dateText(survey.answer.occurredAt)}</p>:canAnswer&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>prepareMutation(api.support.submitPortalFeedback,{
        scope,expectedCaseVersion:caseVersion,surveyId:survey.surveyId,surveyVersion:survey.version,
        outcome:decline?FeedbackEvidenceOutcome.NO_RESPONSE:FeedbackEvidenceOutcome.ANSWER,
        ...(decline?{}:{score:Number(score)}),comment,precondition:{idempotencyKey:mutation.key},
      },scope.caseId),reload);
    }}>
      <label><input type="checkbox" checked={decline} onChange={event=>{mutation.changed();setDecline(event.target.checked);}}/>Предпочитаю не отвечать</label>
      {!decline&&<SelectField label="Оценка" value={score} required onChange={event=>{mutation.changed();setScore(event.target.value);}}><option value="">Выберите оценку</option>{Array.from({length:max-min+1},(_,i)=>min+i).map(value=><option key={value} value={value}>{value}</option>)}</SelectField>}
      <TextField label="Комментарий (необязательно)" value={comment} maxLength={4000} onChange={event=>{mutation.changed();setComment(event.target.value);}}/>
      <Button type="submit" disabled={mutation.busy||mutation.pending||(!decline&&score==="")}>Сохранить оценку</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
function PortalArticleOutcome({scope,article}:{scope:Scope;article:PortalKnowledgeArticle}){
  const [saved,setDone]=useState(false);
  const done=saved||!!article.ownOutcome;
  const [opened,setOpened]=useState("");
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listPortalCases({scope,page:{pageSize:25,pageToken:cursor}},{signal}),[scope.grantId,scope.caseId,cursor]));
  const mutation=useMutation({storageKey:"crm.service.portal-knowledge.pending.v1."+scope.grantId+"."+scope.caseId+"."+article.revisionId,
    lookup:async({key},signal)=>(await api.support.getPortalCase({scope,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{setDone(true);},
  });
  const save=(outcome:PortalKnowledgeOutcomeKind)=>void mutation.runIntent(()=>prepareMutation(api.support.recordPortalKnowledgeOutcome,{
    scope,articleId:article.articleId,revisionId:article.revisionId,locale:article.locale,revisionVersion:article.version,outcome,
    ...(outcome===PortalKnowledgeOutcomeKind.NEW_CASE_OPENED?{openedCaseId:opened}:{}),precondition:{idempotencyKey:mutation.key},
  },scope.caseId),async()=>{setDone(true);});
  return <div><p>Помогла ли именно эта редакция статьи решить новый вопрос?</p>
    {!done&&<><Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>save(PortalKnowledgeOutcomeKind.SOLVED_WITHOUT_NEW_CASE)}>Решено без нового обращения</Button>
      <QueryNotice query={query}/>
      <SelectField label="Или выберите созданное вами обращение" value={opened} disabled={query.busy||mutation.busy||mutation.pending} onChange={event=>{mutation.changed();setOpened(event.target.value);}}>
        <option value="">Выберите обращение</option>{query.data?.cases.filter(c=>c.submittedUnderGrant&&c.caseId!==scope.caseId).map(c=><option key={c.caseId} value={c.caseId}>{c.subject}</option>)}
      </SelectField>
      <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" disabled={!opened||mutation.busy||mutation.pending} onClick={()=>save(PortalKnowledgeOutcomeKind.NEW_CASE_OPENED)}>Подтвердить созданное обращение</Button></>}
    {done&&<p>Результат сохранён.</p>}<MutationNotice state={mutation}/>
  </div>;
}
