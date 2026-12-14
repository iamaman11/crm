import {contractStateLabel,caseStatusLabels as statusLabels,casePriorityLabels as priorityLabels} from "./businessPresentation";
import {useCallback,useEffect,useState} from "react";
import {navigateTo} from "./navigation";
import {Button,Card,FormGrid,PageHeader,RecordPanel,SelectField,TextField} from "@ultimate-crm/ui";
import {CasePriority,CaseStatus,CaseReplyMacroAction,MemberRole,WarrantyCoverageStatus,CommercialTermsSource,CaseCommunicationChannel} from "@ultimate-crm/client/cloudflare";
import type {Case,SupportQueue,Team,Member,CaseCommunicationSource} from "@ultimate-crm/client/cloudflare";
import {api,dateText,field,newId} from "./api";
import {allQueues} from "./supportQueueCatalog";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";
import {ServiceAnalytics,CaseFeedbackEvidencePanel} from "./ServiceAnalytics";
import styles from "./ServiceScreen.module.css";
import {ServiceRouting} from "./ServiceRouting";
import {CasePortalGrants} from "./ServicePortalScreen";
import {ReplyTemplatePanel} from "./ReplyTemplatePanel";
import {CaseCustomerOutcomes} from "./CaseCustomerOutcomes";
import type {CaseReplyTemplate} from "@ultimate-crm/client/cloudflare";
import {CaseCoveragePanel} from "./CaseCoveragePanel";
import {CaseServiceExceptions} from "./CaseServiceExceptions";
import {CaseWorkOrders} from "./FieldWorkScreen";
import {AccountPicker,PartyPicker,PartyName,AccountName} from "./Pickers";
import {enumValue} from "./enumFields";
import {allMembers,humanMember} from "./memberCatalog";
import {allTeams} from "./teamCatalog";
import {allPages} from "./projectFields";
import {ownerChoices,ownerLabel} from "./ownerCatalog";
import {taskHref,knowledgeRevisionHref,serviceHref,webChatHref,phoneHref,telegramHref,emailHref,emptyServiceFilters,serviceCaseStatuses as statuses,serviceCasePriorities as priorities} from "./routes";
import type {ServiceFilters} from "./routes";
import {CaseCommercialSource} from "./CaseCommercialSource";

function communicationHref(source:CaseCommunicationSource):string|undefined {
  switch(source.channel){
    case CaseCommunicationChannel.WEB_CHAT:return source.threadId?webChatHref({sourceId:source.sourceId,threadId:source.threadId,entryId:source.recordId}):undefined;
    case CaseCommunicationChannel.SMS:
    case CaseCommunicationChannel.TELEPHONY:return source.threadId?phoneHref({sourceId:source.sourceId,threadId:source.threadId,recordId:source.recordId}):undefined;
    case CaseCommunicationChannel.TELEGRAM:return source.threadId?telegramHref({conversationId:source.threadId,entryKey:"message:"+source.recordId}):undefined;
    case CaseCommunicationChannel.EMAIL:return emailHref({accountId:source.sourceId,observationId:source.recordId});
    default:return undefined;
  }
}
const eventLabels:Readonly<Record<string,string>>={
  create:"Создание",assign:"Назначение",priority:"Приоритет",start:"В работу",
  resolve:"Решение",reopen:"Повторное открытие",note:"Внутренняя заметка",commercial_correction:"Коррекция договорной привязки",
};
const optionalField=(data:FormData,name:string)=>{
  const value=data.get(name);return typeof value==="string"&&value?value:undefined;
};


type CaseEditor={kind:"create";id:string}|{kind:"assign"|"priority"|"start"|"resolve"|"reopen"|"note"|"commercial_correction";record:Case};
type QueueEditor={kind:"create";id:string}|{kind:"update";queue:SupportQueue};

export function ServiceScreen({initialPartyId="",initialAccountId="",focusedCaseId="",filters=emptyServiceFilters,initialReport}:{
  initialPartyId?:string;initialAccountId?:string;focusedCaseId?:string;filters?:ServiceFilters;initialReport?:import("./routes").ServiceReportSelection;
}={}) {
  const {cursor,queueId:queueFilter,status:statusFilter,priority:priorityFilter,teamId:teamFilter,assigneeIdentity:assigneeFilter}=filters;
  const [eventCursor,setEventCursor]=useState("");
  const [publicReplyRevision,setPublicReplyRevision]=useState(0);
  const [focused,setFocused]=useState(focusedCaseId);
  useEffect(()=>{setFocused(focusedCaseId);setEventCursor("");},[focusedCaseId,initialPartyId,initialAccountId]);
  const [editor,setEditor]=useState<CaseEditor>();
  const [createAccount,setCreateAccount]=useState(initialAccountId);
  const [queueEditor,setQueueEditor]=useState<QueueEditor>();

  const teams=useQuery(useCallback(allTeams,[]));
  const members=useQuery(useCallback(allMembers,[]));
  const queues=useQuery(useCallback(allQueues,[]));
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listCases({
    page:{pageSize:25,pageToken:cursor},
    ...(queueFilter?{queueId:queueFilter}:{}),
    ...(statusFilter?{status:enumValue(statusFilter,statuses,"Статус")}:{}),
    ...(priorityFilter?{priority:enumValue(priorityFilter,priorities,"Приоритет")}:{}),
    ...(teamFilter?{teamId:teamFilter}:{}),
    ...(assigneeFilter?{assigneeIdentity:assigneeFilter}:{}),
    ...(initialPartyId?{partyId:initialPartyId}:{}),
    ...(initialAccountId?{accountId:initialAccountId}:{}),
  },{signal}),[cursor,queueFilter,statusFilter,priorityFilter,teamFilter,assigneeFilter,initialPartyId,initialAccountId]));
  const detail=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!focused)return undefined;
    const [record,history]=await Promise.all([
      api.support.getCase({caseId:focused},{signal}),
      api.support.listCaseEvents({caseId:focused,page:{pageSize:25,pageToken:eventCursor}},{signal}),
    ]);
    return {record:record.case,history,communicationSource:record.communicationSource};
  },[focused,eventCursor]));
  const refresh=async()=>{setEditor(undefined);await Promise.all([query.reload(),detail.reload()]);};
  const caseMutation=useMutation({
    storageKey:"crm.support.case.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.support.getCase({
      caseId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async({resourceId})=>{setFocused(resourceId);setEventCursor("");await refresh();},
  });
  const queueMutation=useMutation({
    storageKey:"crm.support.queue.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.support.getQueue({
      queueId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{setQueueEditor(undefined);await queues.reload();await query.reload();},
  });
  const locked=caseMutation.busy||caseMutation.pending||queueMutation.busy||queueMutation.pending;
  const canWrite=query.data?.canWrite===true&&!query.stale;
  const catalog={queues:queues.data??[],teams:teams.data??[],members:members.data??[]};
  const eligibleQueue=catalog.queues.some(q=>q.active&&catalog.teams.some(t=>t.active&&t.teamId===q.teamId));
  const open=(next:CaseEditor)=>{caseMutation.changed();if(next.kind==="create")setCreateAccount(initialAccountId);setEditor(next);};
  const openQueue=(next:QueueEditor)=>{queueMutation.changed();setQueueEditor(next);};
  const focus=(id:string)=>{setFocused(id);setEventCursor("");};
  const scopedHref=(patch:Partial<ServiceFilters>&{caseId?:string}={})=>serviceHref({
    partyId:initialPartyId,accountId:initialAccountId,caseId:focusedCaseId,...filters,...patch
  });
  const openRecord=(id:string)=>{navigateTo(scopedHref({caseId:id}));};
  const closeRecord=()=>{
    if(focusedCaseId){navigateTo(scopedHref({caseId:""}));return;}
    focus("");
  };
  const filter=(field:Exclude<keyof ServiceFilters,"cursor">,value:string)=>{
    navigateTo(scopedHref({[field]:value,cursor:""}));
  };
  const teamName=(id:string)=>catalog.teams.find(t=>t.teamId===id)?.name??id;
  const queueName=(id:string)=>catalog.queues.find(q=>q.queueId===id)?.name??id;
  const record=!detail.error&&detail.data?.record?.caseId===focused?detail.data?.record:undefined;
  const sourceHref=record&&!detail.stale&&detail.data?.communicationSource?communicationHref(detail.data.communicationSource):undefined;
  const list=query.error?undefined:query.data;
  return <div className={styles.screen}>
    <PageHeader title="Обращения" description="Ручной приём и внутренняя работа с обращениями клиентов."
      actions={canWrite&&<Button disabled={locked||!eligibleQueue} onClick={()=>open({kind:"create",id:newId()})}>Новое обращение</Button>}/>
    {(initialPartyId||initialAccountId)&&<p>Обращения выбранного клиента. <a href="#service">Все обращения</a></p>}
    <QueryNotice query={queues}/><QueryNotice query={teams}/><QueryNotice query={members}/>
    <Card title="Очереди поддержки">
      {canWrite&&<Button disabled={locked} onClick={()=>openQueue({kind:"create",id:newId()})}>Новая очередь</Button>}
      {catalog.queues.map(q=><div key={q.queueId}>
        <strong>{q.name}</strong>{" · "}{teamName(q.teamId)}{" · "}{q.active?"Активна":"Неактивна"}{" · "}
        <Button variant="secondary" onClick={()=>filter("queueId",q.queueId)}>Обращения очереди</Button>{" "}
        {canWrite&&<Button variant="secondary" disabled={locked} onClick={()=>openQueue({kind:"update",queue:q})}>Изменить очередь</Button>}
      </div>)}
      {!queues.busy&&!catalog.queues.length&&<p>Нет очередей поддержки.</p>}
    </Card>
    <SlaConfiguration queues={catalog.queues} parentLocked={locked}/>
    <ServiceRouting queues={catalog.queues} members={catalog.members} record={record}
      canWrite={canWrite} parentLocked={locked||detail.stale} refreshCase={refresh}/>
    <FeedbackConfiguration parentLocked={locked}/>
    <ServiceAnalytics queues={catalog.queues} members={catalog.members} partyId={initialPartyId} accountId={initialAccountId} initial={initialReport}/>
    <Card title="Фильтры обращений">
      <FormGrid>
        <SelectField label="Очередь" value={queueFilter} onChange={e=>filter("queueId",e.target.value)}>
          <option value="">Все очереди</option>
          {queueFilter&&!catalog.queues.some(q=>q.queueId===queueFilter)&&<option value={queueFilter}>Очередь не подтверждена: {queueFilter}</option>}
          {catalog.queues.map(q=><option key={q.queueId} value={q.queueId}>{q.name}</option>)}
        </SelectField>
        <SelectField label="Статус" value={statusFilter} onChange={e=>filter("status",e.target.value)}>
          <option value="">Все статусы</option>
          {statuses.map(s=><option key={s} value={s}>{statusLabels[s]}</option>)}
        </SelectField>
        <SelectField label="Приоритет" value={priorityFilter} onChange={e=>filter("priority",e.target.value)}>
          <option value="">Все приоритеты</option>
          {priorities.map(p=><option key={p} value={p}>{priorityLabels[p]}</option>)}
        </SelectField>
        <SelectField label="Команда" value={teamFilter} onChange={e=>filter("teamId",e.target.value)}>
          <option value="">Все команды</option>
          {teamFilter&&!catalog.teams.some(t=>t.teamId===teamFilter)&&<option value={teamFilter}>Команда не подтверждена: {teamFilter}</option>}
          {catalog.teams.map(t=><option key={t.teamId} value={t.teamId}>{t.name}</option>)}
        </SelectField>
        <SelectField label="Ответственный" value={assigneeFilter} onChange={e=>filter("assigneeIdentity",e.target.value)}>
          <option value="">Все ответственные</option>
          {assigneeFilter&&!catalog.members.some(m=>humanMember(m.email)&&m.email===assigneeFilter)&&<option value={assigneeFilter}>Ответственный не подтверждён: {assigneeFilter}</option>}
          {catalog.members.filter(m=>humanMember(m.email)).map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
        </SelectField>
      </FormGrid>
      <Button variant="secondary" disabled={locked||!Object.values(filters).some(Boolean)}
        onClick={()=>navigateTo(scopedHref(emptyServiceFilters))}>Сбросить фильтры обращений</Button>
    </Card>
    <div role="region" aria-label="Список обращений">
    <QueryNotice query={query.error?{...query,stale:false}:query}/>
    {list?.cases.map(c=><Card key={c.caseId} title={c.subject}>
      <p>{statusLabels[c.status]}{" · "}{priorityLabels[c.priority]}{" · "}{queueName(c.queueId)}</p>
      <p>{c.assigneeIdentity??teamName(c.teamId)}</p>
      <Button variant="secondary" onClick={()=>openRecord(c.caseId)}>Открыть обращение</Button>
    </Card>)}
    {!query.busy&&!query.error&&list?.cases.length===0&&<p>Обращений нет.</p>}
    <Paging next={list?.pageInfo?.nextPageToken??""} busy={query.busy||locked}
      onFirst={()=>navigateTo(scopedHref({cursor:""}))} onNext={()=>navigateTo(scopedHref({cursor:list?.pageInfo?.nextPageToken??""}))}/>
    </div>
    {focused&&<Card title="Карточка обращения">
      <QueryNotice query={detail.error?{...detail,stale:false}:detail}/>
      {record&&<>
        <h3>{record.subject}</h3>
        <p>ID обращения: {record.caseId}</p>
        {!focusedCaseId&&<a href={scopedHref({caseId:record.caseId})}>Постоянная ссылка на обращение</a>}
        <p>{record.description}</p>
        {sourceHref&&<p><a href={sourceHref}>Исходное сообщение или звонок</a></p>}
        <p>Статус: {statusLabels[record.status]} · Приоритет: {priorityLabels[record.priority]}</p>
        <p>Очередь: {queueName(record.queueId)} · Команда: {teamName(record.teamId)} · Ответственный: {record.assigneeIdentity??"Не назначен"}</p>
        {record.partyId&&<p><PartyName partyId={record.partyId}/></p>}
        {record.accountId&&<p><AccountName accountId={record.accountId}/></p>}
        <p>Создано: {dateText(record.createdAt)} · Изменено: {dateText(record.updatedAt)} · Версия: {record.version.toString()}</p>
        {canWrite&&!detail.stale&&<>
          <Button disabled={locked||!eligibleQueue} onClick={()=>open({kind:"assign",record})}>Назначить</Button>{" "}
          <Button disabled={locked} onClick={()=>open({kind:"priority",record})}>Изменить приоритет</Button>{" "}
          {record.status===CaseStatus.OPEN&&<Button disabled={locked} onClick={()=>open({kind:"start",record})}>В работу</Button>}{" "}
          {record.status!==CaseStatus.RESOLVED&&<Button disabled={locked} onClick={()=>open({kind:"resolve",record})}>Решить</Button>}{" "}
          {record.status===CaseStatus.RESOLVED&&<Button disabled={locked} onClick={()=>open({kind:"reopen",record})}>Открыть повторно</Button>}{" "}
          <Button disabled={locked} onClick={()=>open({kind:"note",record})}>Добавить внутреннюю заметку</Button>{" "}
          {record.accountId&&record.status!==CaseStatus.RESOLVED&&<Button disabled={locked} onClick={()=>open({kind:"commercial_correction",record})}>Уточнить договорную привязку</Button>}
        </>}
        {record.commercialScope&&<section aria-label="Договорная позиция обращения" style={{overflowWrap:"anywhere"}}>
          <h3>Договорная позиция обращения</h3>
          <p><a href={"#contracts?accountId="+encodeURIComponent(record.commercialScope.accountId)+"&contractId="+encodeURIComponent(record.commercialScope.contractId)}>Договор {record.commercialScope.contractId}</a> · версия {record.commercialScope.contractVersion.toString()} · редакция {record.commercialScope.contractRevision?.toString()??"—"}</p>
          <p>Позиция {(record.commercialScope.line?.lineIndex??0)+1} · {record.commercialScope.line?.catalogItemId} · {record.commercialScope.serviceCode} · {contractStateLabel(record.commercialScope.contractState)}</p>
          <p>{record.commercialScope.sla?"Применяются договорные политики SLA":"Договорной SLA не применяется: обычная политика очереди, если настроена."} · на {dateText(record.commercialScope.asOf)}</p>
          <p>Источник SLA: {commercialSourceLabel(record.commercialScope.slaSource)} · источник гарантийных условий: {commercialSourceLabel(record.commercialScope.warrantySource)}</p>
          <p>Версия каталога: {record.commercialScope.line?.catalogItemVersionId??"—"} · версия прайс-листа: {record.commercialScope.line?.priceBookVersionId??"—"}</p>
          <CaseCommercialSource key={record.caseId+":"+record.version.toString()} scope={record.commercialScope}/>
          {record.commercialScope.agreedPlan&&<p>Согласованный тариф {record.commercialScope.agreedPlan.planId} · версия {record.commercialScope.agreedPlan.version.toString()}</p>}
          {record.commercialScope.instanceWarranty?<section aria-label="Гарантийное покрытие">
            <h4>Гарантия на дату проверки привязки</h4>
            <p>Экземпляр {record.commercialScope.instanceWarranty.instance?.instanceId} · v{record.commercialScope.instanceWarranty.instance?.version.toString()} · серийный номер {record.commercialScope.instanceWarranty.serial??"—"}</p>
            <p>{warrantyStatusLabel(record.commercialScope.instanceWarranty.status)} · {dateText(record.commercialScope.instanceWarranty.startsAt)} — {dateText(record.commercialScope.instanceWarranty.expiresAt)}</p>
            <p>Редакция при регистрации: {record.commercialScope.instanceWarranty.contractRevision.toString()} · проверено {dateText(record.commercialScope.instanceWarranty.asOf)}</p>
            <p>Источник гарантии экземпляра: {instanceWarrantySourceLabel(record.commercialScope.instanceWarranty.warrantySource)}</p>
            {record.commercialScope.instanceWarranty.extension&&<p>Продление по редакции {record.commercialScope.instanceWarranty.extension.contractRevision.toString()} · до {dateText(record.commercialScope.instanceWarranty.extension.extendedEnd)} · {record.commercialScope.instanceWarranty.extension.reason}</p>}
          </section>:record.commercialScope.warranty&&<p>Согласованные гарантийные условия найдены. Наличие покрытия для конкретного экземпляра ещё не подтверждено.</p>}
        </section>}
        <CaseCoveragePanel key={"coverage:"+record.caseId} record={record} canWrite={canWrite&&!detail.stale}
          parentLocked={locked||detail.stale}/>
        <CaseServiceExceptions key={"exception:"+record.caseId} record={record} parentLocked={locked||detail.stale}/>
        <CaseWorkOrders key={"work-orders:"+record.caseId} caseId={record.caseId}/>
        <SlaCasePanel record={record} queues={catalog.queues} members={catalog.members}
          publicReplyRevision={publicReplyRevision} parentLocked={locked||detail.stale} refreshCase={refresh}/>
        <CaseDepthPanel key={"depth:"+record.caseId} record={record} teams={catalog.teams} members={catalog.members} parentLocked={locked||detail.stale}/>
        <CasePublicReplies key={"replies:"+record.caseId} record={record} canWrite={canWrite&&!detail.stale} parentLocked={locked||detail.stale} onReplySaved={async()=>{setPublicReplyRevision(old=>old+1);await refresh();}}/>
        <CaseCustomerOutcomes key={"outcomes:"+record.caseId} caseId={record.caseId}/>
        {canWrite&&<CasePortalGrants key={"portal:"+record.caseId} record={record} parentLocked={locked||detail.stale}/>}
        <h3>История обращения</h3>
        <ol>{detail.data?.history.events.map(e=><li key={e.version.toString()}>
          <strong>{eventLabels[e.kind]??e.kind}</strong>{" · "}{dateText(e.occurredAt)}{" · "}{e.actor}
          {e.fromStatus!==e.toStatus&&<p>{statusLabels[e.fromStatus]} → {statusLabels[e.toStatus]}</p>}
          {e.reason&&<p>{e.reason}</p>}
          {e.kind==="assign"&&e.snapshot&&<p>Очередь: {queueName(e.snapshot.queueId)} · Команда: {teamName(e.snapshot.teamId)} · {e.snapshot.assigneeIdentity??"Назначено команде"}</p>}
          {e.kind==="priority"&&e.snapshot&&<p>Приоритет: {priorityLabels[e.snapshot.priority]}</p>}
          {e.kind==="commercial_correction"&&<p>{e.snapshot?.commercialScope?"Договор "+e.snapshot.commercialScope.contractId+" · позиция "+((e.snapshot.commercialScope.line?.lineIndex??0)+1)+" · "+e.snapshot.commercialScope.serviceCode:"Привязка снята"}</p>}
          {e.visibility==="internal"&&<p>Внутренняя заметка: {e.internalNote}</p>}
          <p>Версия {e.version.toString()} · Запрос {e.requestId}</p>
        </li>)}</ol>
        <Paging next={detail.data?.history.pageInfo?.nextPageToken??""} busy={detail.busy}
          onFirst={()=>setEventCursor("")} onNext={()=>setEventCursor(detail.data?.history.pageInfo?.nextPageToken??"")}/>
      </>}
      <Button variant="secondary" onClick={closeRecord}>Закрыть карточку</Button>
    </Card>}
    {editor&&canWrite&&<RecordPanel open title={editor.kind==="create"?"Новое обращение":eventLabels[editor.kind]??"Обращение"}
      onClose={()=>{if(!locked)setEditor(undefined);}}>
      <form onChange={caseMutation.changed} onSubmit={event=>{
        event.preventDefault();
        const data=new FormData(event.currentTarget);
        const id=editor.kind==="create"?editor.id:editor.record.caseId;
        void caseMutation.runIntent(()=>{
          const idempotencyKey=caseMutation.key;
          if(editor.kind==="create"){
            const partyId=optionalField(data,"partyId"),accountId=optionalField(data,"accountId");
            const assigneeIdentity=optionalField(data,"assigneeIdentity");
            const commercialScope=readCommercialSelection(data);
            return prepareMutation(api.support.createCase,{
              caseId:id,subject:field(data,"subject"),description:field(data,"description"),
              priority:enumValue(field(data,"priority"),priorities,"Приоритет"),
              queueId:field(data,"queueId"),...(partyId?{partyId}:{}),...(accountId?{accountId}:{}),
              ...(assigneeIdentity?{assigneeIdentity}:{}),...(commercialScope?{commercialScope}:{}),precondition:{idempotencyKey},
            },id);
          }
          const precondition={idempotencyKey,expectedVersion:editor.record.version};
          switch(editor.kind){
            case "assign":{
              const assigneeIdentity=optionalField(data,"assigneeIdentity");
              return prepareMutation(api.support.assignCase,{caseId:id,queueId:field(data,"queueId"),
                ...(assigneeIdentity?{assigneeIdentity}:{}),precondition},id);
            }
            case "priority":return prepareMutation(api.support.changeCasePriority,{caseId:id,
              priority:enumValue(field(data,"priority"),priorities,"Приоритет"),precondition},id);
            case "start":return prepareMutation(api.support.startCase,{caseId:id,precondition},id);
            case "resolve":return prepareMutation(api.support.resolveCase,{caseId:id,resolutionReason:field(data,"reason"),precondition},id);
            case "reopen":return prepareMutation(api.support.reopenCase,{caseId:id,reopenReason:field(data,"reason"),precondition},id);
            case "commercial_correction":{
              const selection=readCommercialSelection(data);
              if(!selection&&field(data,"clearScope")!=="true")throw Error("Выберите новую договорную позицию или подтвердите снятие привязки");
              if(selection&&field(data,"clearScope")==="true")throw Error("Нельзя одновременно выбрать и снять привязку");
              return prepareMutation(api.support.correctCaseCommercialScope,{caseId:id,...(selection?{selection}:{clearScope:true}),reason:field(data,"reason"),precondition},id);
            }
            case "note":return prepareMutation(api.support.addInternalNote,{caseId:id,text:field(data,"note"),precondition},id);
          }
        },async()=>{focus(id);await refresh();});
      }}>
        <FormGrid>
          {editor.kind==="create"&&<>
            <PartyPicker initialPartyId={initialPartyId} required={false}/>
            <AccountPicker value={createAccount} onSelect={id=>{setCreateAccount(id);caseMutation.changed();}} required={false}/>
            <CommercialSelection key={createAccount} accountId={createAccount} changed={caseMutation.changed}/>
            <p>Выберите участника, клиента или оба связанных объекта.</p>
            <TextField name="subject" label="Тема обращения" required maxLength={240}/>
            <label>Описание<textarea name="description" maxLength={16000}/></label>
          </>}
          {(editor.kind==="create"||editor.kind==="priority")&&<SelectField name="priority" label="Приоритет"
            defaultValue={editor.kind==="create"?CasePriority.NORMAL:editor.record.priority}>
            {priorities.map(p=><option key={p} value={p}>{priorityLabels[p]}</option>)}
          </SelectField>}
          {(editor.kind==="create"||editor.kind==="assign")&&<AssignmentFields
            {...catalog} initialQueue={editor.kind==="assign"?editor.record.queueId:""}
            initialAssignee={editor.kind==="assign"?editor.record.assigneeIdentity??"":""}/>}
          {(editor.kind==="resolve"||editor.kind==="reopen")&&<TextField name="reason" label="Причина" required maxLength={4000}/>}
          {editor.kind==="commercial_correction"&&<>
            <p>Выберите актуальную договорную позицию и экземпляр. Исходная привязка и предыдущие решения сохраняются в истории. Уже учтённое время SLA не сбрасывается; если SLA не существовал, он назначается с момента уточнения.</p>
            <CommercialSelection key={editor.record.caseId+":"+editor.record.version.toString()} accountId={editor.record.accountId??""} changed={caseMutation.changed}/>
            <SelectField name="clearScope" label="Снять договорную привязку" defaultValue="false"><option value="false">Нет</option><option value="true">Да, снять</option></SelectField>
            <TextField name="reason" label="Основание коррекции" required maxLength={4000}/>
          </>}
          {editor.kind==="start"&&<p>Перевести обращение в работу.</p>}
          {editor.kind==="note"&&<label>Текст внутренней заметки<textarea name="note" required maxLength={16000}/></label>}
        </FormGrid>
        <Button type="submit" disabled={locked}>Сохранить</Button>
      </form>
      <MutationNotice state={caseMutation}/>
    </RecordPanel>}
    {!editor&&<MutationNotice state={caseMutation}/>}
    {queueEditor&&canWrite&&<RecordPanel open title={queueEditor.kind==="create"?"Новая очередь":"Изменить очередь"}
      onClose={()=>{if(!locked)setQueueEditor(undefined);}}>
      <form onChange={queueMutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
        const id=queueEditor.kind==="create"?queueEditor.id:queueEditor.queue.queueId;
        void queueMutation.runIntent(()=>{
          const idempotencyKey=queueMutation.key;
          const base={queueId:id,name:field(data,"name"),teamId:field(data,"teamId")};
          if(queueEditor.kind==="create")return prepareMutation(api.support.createQueue,{...base,precondition:{idempotencyKey}},id);
          return prepareMutation(api.support.updateQueue,{...base,active:field(data,"active")==="true",
            precondition:{idempotencyKey,expectedVersion:queueEditor.queue.version}},id);
        },async()=>{setQueueEditor(undefined);await queues.reload();await query.reload();});
      }}>
        <FormGrid>
          <TextField label="Название очереди" name="name" required maxLength={200}
            defaultValue={queueEditor.kind==="update"?queueEditor.queue.name:""}/>
          <SelectField label="Команда очереди" name="teamId" required defaultValue={queueEditor.kind==="update"?queueEditor.queue.teamId:""}>
            <option value="">Выберите команду</option>
            {catalog.teams.map(t=><option key={t.teamId} value={t.teamId} disabled={!t.active}>{t.name}{t.active?"":" (неактивна)"}</option>)}
          </SelectField>
          {queueEditor.kind==="update"&&<SelectField label="Активность очереди" name="active" defaultValue={String(queueEditor.queue.active)}>
            <option value="true">Активна</option><option value="false">Неактивна</option>
          </SelectField>}
        </FormGrid>
        <Button type="submit" disabled={locked}>Сохранить очередь</Button>
      </form>
      <MutationNotice state={queueMutation}/>
    </RecordPanel>}
    {!queueEditor&&<MutationNotice state={queueMutation}/>}
  </div>;
}

function readCommercialSelection(data:FormData){
  const contractId=optionalField(data,"commercialContractId");
  if(!contractId)return undefined;
  const version=optionalField(data,"commercialContractVersion");
  const rawLine=optionalField(data,"commercialLineIndex");
  const serviceCode=optionalField(data,"commercialServiceCode")?.trim();
  if(!version||!/^\d+$/.test(version)||rawLine===undefined||!/^\d+$/.test(rawLine)||!serviceCode)
    throw Error("Выберите актуальную версию договора, позицию и код услуги.");
  const instanceId=optionalField(data,"commercialInstanceId");
  const instanceVersion=optionalField(data,"commercialInstanceVersion");
  if(instanceId&&(!instanceVersion||!/^\d+$/.test(instanceVersion)))throw Error("Выберите актуальную версию экземпляра.");
  return {contractId,contractVersion:BigInt(version),lineIndex:Number(rawLine),serviceCode,
    ...(instanceId&&instanceVersion?{instance:{instanceId,version:BigInt(instanceVersion)}}:{})};
}

function CommercialSelection({accountId,changed}:{accountId:string;changed:()=>void}){
  const [cursor,setCursor]=useState("");
  const [contractId,setContractId]=useState("");
  const [lineIndex,setLineIndex]=useState("");
  const contracts=useQuery(useCallback((signal:AbortSignal)=>accountId?
    api.contracts.listContracts({accountId,page:{pageSize:50,pageToken:cursor}},{signal}):Promise.resolve(undefined),
  [accountId,cursor]));
  const selected=contracts.data?.contracts.find(c=>c.contractId===contractId&&c.source?.accountId===accountId);
  const ready=!!selected&&!contracts.stale&&!contracts.busy&&!contracts.error;
  const reset=(next:string)=>{setCursor(next);setContractId("");setLineIndex("");changed();};
  if(!accountId)return <p>Для договорной позиции сначала выберите клиента. Обращение без договора также доступно.</p>;
  return <section aria-label="Выбор договорной позиции">
    <SelectField name="commercialContractId" label="Договор обслуживания (необязательно)" value={contractId}
      onChange={e=>{setContractId(e.target.value);setLineIndex("");changed();}}>
      <option value="">Без договорной позиции</option>
      {contractId&&!selected&&<option value={contractId}>Выбранный договор недоступен</option>}
      {contracts.data?.contracts.filter(c=>c.source?.accountId===accountId).map(c=><option key={c.contractId} value={c.contractId}>
        {c.contractId} · {contractStateLabel(c.effectiveState)} · v{c.version.toString()}
      </option>)}
    </SelectField>
    <QueryNotice query={contracts}/>
    {cursor&&<Button type="button" variant="secondary" disabled={contracts.busy} onClick={()=>reset("")}>В начало договоров</Button>}
    {contracts.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" disabled={contracts.busy} onClick={()=>reset(contracts.data?.pageInfo?.nextPageToken??"")}>Другие договоры</Button>}
    {contractId&&<>
      <input type="hidden" name="commercialContractVersion" value={ready?selected.version.toString():""}/>
      <SelectField name="commercialLineIndex" label="Позиция договора" value={lineIndex} required
        onChange={e=>{setLineIndex(e.target.value);changed();}}>
        <option value="">Выберите продукт или услугу</option>
        {ready&&selected.source?.lines.map((line,i)=><option key={i} value={String(i)}>{i+1}. {line.itemName} · {line.catalogItemId}</option>)}
      </SelectField>
      {ready&&lineIndex!==""&&<InstanceSelection key={contractId+":"+lineIndex} contractId={contractId} accountId={accountId} lineIndex={Number(lineIndex)} changed={changed}/>}
      <TextField name="commercialServiceCode" label="Код запрошенной услуги" required maxLength={200}/>
      <p>Сервер применит согласованные условия выбранной позиции. Договор, не действующий на дату обращения, не даёт договорного SLA.</p>
    </>}
  </section>;
}

function commercialSourceLabel(source:CommercialTermsSource){
  switch(source){
    case CommercialTermsSource.CONTRACT_LINE:return "Индивидуальные условия позиции";
    case CommercialTermsSource.CONTRACT_DEFAULT:return "Общие условия договора";
    case CommercialTermsSource.AGREED_PLAN:return "Согласованный тариф";
    case CommercialTermsSource.CATALOG_DEFAULT:return "Стандарт закреплённой версии каталога";
    default:return "Не определён";
  }
}
function instanceWarrantySourceLabel(source:string){
  switch(source){
    case "contract_line":return "Индивидуальные условия позиции";
    case "contract_default":return "Общие условия договора";
    case "agreed_plan":return "Согласованный тариф";
    case "catalog_default":return "Стандарт закреплённой версии каталога";
    default:return "Не определён";
  }
}
function warrantyStatusLabel(status:WarrantyCoverageStatus){
  switch(status){
    case WarrantyCoverageStatus.AWAITING_EVIDENCE:return "Ожидает подтверждения начала гарантии";
    case WarrantyCoverageStatus.NOT_STARTED:return "Гарантия ещё не началась";
    case WarrantyCoverageStatus.ACTIVE:return "Гарантия действует";
    case WarrantyCoverageStatus.EXPIRED:return "Гарантия истекла";
    case WarrantyCoverageStatus.EXCLUDED:return "Услуга исключена из гарантии";
    case WarrantyCoverageStatus.UNCOVERED:return "Услуга не покрывается гарантией";
    case WarrantyCoverageStatus.AGREEMENT_INACTIVE:return "Договор не действует; гарантия не сохраняется";
    default:return "Покрытие не определено";
  }
}
function InstanceSelection({contractId,accountId,lineIndex,changed}:{contractId:string;accountId:string;lineIndex:number;changed:()=>void}){
  const [cursor,setCursor]=useState("");
  const [id,setId]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.contracts.listServiceInstances({contractId,lineIndex,page:{pageSize:50,pageToken:cursor}},{signal}),[contractId,lineIndex,cursor]));
  const instances=query.data?.instances.filter(i=>i.contractId===contractId&&i.accountId===accountId&&i.line?.lineIndex===lineIndex)??[];
  const selected=instances.find(i=>i.instanceId===id);
  const ready=!!selected&&!query.stale&&!query.busy&&!query.error;
  const reset=(next:string)=>{setCursor(next);setId("");changed();};
  return <section aria-label="Выбор экземпляра">
    <SelectField name="commercialInstanceId" label="Обслуживаемый экземпляр (необязательно)" value={id} onChange={e=>{setId(e.target.value);changed();}}>
      <option value="">Без конкретного экземпляра</option>
      {id&&!selected&&<option value={id}>Экземпляр недоступен</option>}
      {instances.map(i=><option key={i.instanceId} value={i.instanceId}>{i.serial??i.instanceId} · v{i.version.toString()}</option>)}
    </SelectField>
    <input type="hidden" name="commercialInstanceVersion" value={ready?selected.version.toString():""}/>
    <QueryNotice query={query}/>
    {cursor&&<Button type="button" variant="secondary" disabled={query.busy} onClick={()=>reset("")}>В начало экземпляров</Button>}
    {query.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" disabled={query.busy} onClick={()=>reset(query.data?.pageInfo?.nextPageToken??"")}>Другие экземпляры</Button>}
    <p>Без выбора экземпляра гарантийное покрытие конкретного устройства не подтверждается.</p>
  </section>;
}

function AssignmentFields({queues,teams,members,initialQueue,initialAssignee}:{
  queues:SupportQueue[];teams:Team[];members:Member[];initialQueue:string;initialAssignee:string;
}) {
  const [queueId,setQueueId]=useState(initialQueue);
  const [assignee,setAssignee]=useState(initialAssignee);
  const team=teams.find(t=>t.teamId===queues.find(q=>q.queueId===queueId)?.teamId);
  const eligible=members.filter(m=>m.active&&m.role===MemberRole.ADMIN&&humanMember(m.email)&&team?.active&&team.memberEmails.includes(m.email));
  return <>
    <SelectField name="queueId" label="Очередь обращения" required value={queueId} onChange={e=>{setQueueId(e.target.value);setAssignee("");}}>
      <option value="">Выберите очередь</option>
      {queues.map(q=><option key={q.queueId} value={q.queueId} disabled={!q.active||!teams.some(t=>t.active&&t.teamId===q.teamId)}>{q.name}</option>)}
    </SelectField>
    <SelectField name="assigneeIdentity" label="Ответственный сотрудник" value={assignee} onChange={e=>setAssignee(e.target.value)}>
      <option value="">Назначить команде</option>
      {assignee&&!eligible.some(m=>m.email===assignee)&&<option value={assignee} disabled>{assignee} (недоступен)</option>}
      {eligible.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
    </SelectField>
  </>;
}

type SlaCalendar=NonNullable<Awaited<ReturnType<typeof api.supportSla.getBusinessCalendar>>["calendar"]>;
type SlaPolicyRecord=NonNullable<Awaited<ReturnType<typeof api.supportSla.getSlaPolicy>>["policy"]>;
type SlaRecord=NonNullable<Awaited<ReturnType<typeof api.supportSla.getCaseSla>>["snapshot"]>;
type SlaClockRecord=NonNullable<SlaRecord["resolution"]>;
type SlaWindow={startMinute:number;endMinute:number};

const weekdays=["Понедельник","Вторник","Среда","Четверг","Пятница","Суббота","Воскресенье"];
const minuteText=(value:number)=>String(Math.floor(value/60)).padStart(2,"0")+":"+String(value%60).padStart(2,"0");
const windowsText=(windows:SlaWindow[])=>windows.map(w=>minuteText(w.startMinute)+"-"+minuteText(w.endMinute)).join(", ");
function windowInput(raw:string):SlaWindow[] {
  if(!raw.trim())return [];
  const minute=(value:string)=>{
    const m=/^(\d{2}):(\d{2})$/.exec(value);
    if(!m)throw Error("Введите время в формате ЧЧ:ММ.");
    const hours=Number(m[1]),minutes=Number(m[2]);
    if(minutes>59||hours>24||(hours===24&&minutes!==0))throw Error("Некорректное время.");
    return hours*60+minutes;
  };
  return raw.split(",").map(part=>{
    const pair=part.trim().split("-");
    if(pair.length!==2)throw Error("Введите интервал ЧЧ:ММ-ЧЧ:ММ.");
    return {startMinute:minute(pair[0]!.trim()),endMinute:minute(pair[1]!.trim())};
  });
}
function exceptionInput(raw:string) {
  return raw.split(/\r?\n/).filter(line=>line.trim()).map(line=>{
    const [localDate,...rest]=line.split("=");
    if(!localDate||rest.length!==1)throw Error("Введите исключение ГГГГ-ММ-ДД=интервалы.");
    return {localDate:localDate.trim(),windows:windowInput(rest[0]!)};
  });
}
const calendarChoice=(id:string,version:bigint)=>JSON.stringify([id,version.toString()]);

function SlaConfiguration({queues,parentLocked}:{queues:SupportQueue[];parentLocked:boolean}) {
  const [calendarCursor,setCalendarCursor]=useState("");
  const [policyCursor,setPolicyCursor]=useState("");
  const [calendarEditor,setCalendarEditor]=useState<{id:string;record?:SlaCalendar}>();
  const [policyEditor,setPolicyEditor]=useState<{id:string;record?:SlaPolicyRecord}>();
  const calendars=useQuery(useCallback((signal:AbortSignal)=>api.supportSla.listBusinessCalendars({
    page:{pageSize:25,pageToken:calendarCursor},
  },{signal}),[calendarCursor]));
  const policies=useQuery(useCallback((signal:AbortSignal)=>api.supportSla.listSlaPolicies({
    page:{pageSize:25,pageToken:policyCursor},
  },{signal}),[policyCursor]));
  const calendarMutation=useMutation({
    storageKey:"crm.support.sla.calendar.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.supportSla.getBusinessCalendar({
      calendarId:resourceId,receiptIdempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh:async()=>{setCalendarEditor(undefined);await calendars.reload();},
  });
  const policyMutation=useMutation({
    storageKey:"crm.support.sla.policy.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.supportSla.getSlaPolicy({
      policyId:resourceId,receiptIdempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh:async()=>{setPolicyEditor(undefined);await policies.reload();},
  });
  const locked=parentLocked||calendarMutation.busy||calendarMutation.pending||policyMutation.busy||policyMutation.pending;
  const canCalendar=calendars.data?.canWrite===true&&!calendars.stale;
  const canPolicy=policies.data?.canWrite===true&&!policies.stale;
  const openCalendar=(record?:SlaCalendar)=>{
    calendarMutation.changed();
    setCalendarEditor(record?{id:record.calendarId,record}:{id:newId()});
  };
  const openPolicy=(record?:SlaPolicyRecord)=>{
    policyMutation.changed();
    setPolicyEditor(record?{id:record.policyId,record}:{id:newId()});
  };
  return <Card title="Рабочие календари и SLA">
    <QueryNotice query={calendars}/><QueryNotice query={policies}/>
    <h3>Бизнес-календари</h3>
    {canCalendar&&<Button disabled={locked} onClick={()=>openCalendar()}>Новый календарь</Button>}
    {calendars.data?.calendars.map(c=><div key={c.calendarId}>
      <strong>{c.calendarId}</strong> · {c.timezone} · версия {c.version.toString()} · {c.active?"Активен":"Неактивен"}
      <p>{c.weekly.map(d=>weekdays[d.weekday-1]+": "+(windowsText(d.windows)||"выходной")).join("; ")}</p>
      {c.exceptions.length>0&&<p>Исключения: {c.exceptions.map(d=>d.localDate+" "+(windowsText(d.windows)||"выходной")).join("; ")}</p>}
      <p>Версия расчёта: {c.calculationVersion}</p>
      {canCalendar&&<Button variant="secondary" disabled={locked} onClick={()=>openCalendar(c)}>Новая версия календаря</Button>}
    </div>)}
    <Paging next={calendars.data?.pageInfo?.nextPageToken??""} busy={calendars.busy}
      onFirst={()=>setCalendarCursor("")} onNext={()=>setCalendarCursor(calendars.data?.pageInfo?.nextPageToken??"")}/>
    <h3>SLA Policies</h3>
    {canPolicy&&<Button disabled={locked} onClick={()=>openPolicy()}>Новая политика SLA</Button>}
    {policies.data?.policies.map(p=><div key={p.policyId}>
      <strong>{p.policyId}</strong> · версия {p.version.toString()} · {p.active?"Активна":"Неактивна"} · {p.contractualOnly?"Договорная":"По умолчанию для очереди"}
      <p>{queues.find(q=>q.queueId===p.queueId)?.name??p.queueId} · {priorityLabels[p.priority]}</p>
      <p>Календарь {p.calendarId}, версия {p.calendarVersion.toString()} · первый ответ {p.firstResponseSeconds.toString()} с · решение {p.resolutionSeconds.toString()} с</p>
      {canPolicy&&<Button variant="secondary" disabled={locked} onClick={()=>openPolicy(p)}>Новая версия политики</Button>}
    </div>)}
    <Paging next={policies.data?.pageInfo?.nextPageToken??""} busy={policies.busy}
      onFirst={()=>setPolicyCursor("")} onNext={()=>setPolicyCursor(policies.data?.pageInfo?.nextPageToken??"")}/>
    {calendarEditor&&canCalendar&&<RecordPanel open title="Версия бизнес-календаря" onClose={()=>{if(!locked)setCalendarEditor(undefined);}}>
      <form onChange={calendarMutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
        void calendarMutation.runIntent(()=>{
          const record=calendarEditor.record;
          const calendarId=record?.calendarId??field(data,"calendarId");
          return prepareMutation(api.supportSla.saveBusinessCalendar,{
            calendarId,active:field(data,"active")==="true",timezone:field(data,"timezone"),
            weekly:weekdays.map((_,i)=>({weekday:i+1,windows:windowInput(field(data,"day"+i))})),
            exceptions:exceptionInput(field(data,"exceptions")),
            precondition:{idempotencyKey:calendarMutation.key,...(record?{expectedVersion:record.version}:{})},
          },calendarId);
        },async()=>{setCalendarEditor(undefined);await calendars.reload();});
      }}>
        <FormGrid>
          {!calendarEditor.record&&<TextField name="calendarId" label="ID календаря" required defaultValue={calendarEditor.id} maxLength={200}/>}
          <TextField name="timezone" label="Часовой пояс IANA" required defaultValue={calendarEditor.record?.timezone??"Europe/Warsaw"}/>
          <SelectField name="active" label="Активность" defaultValue={String(calendarEditor.record?.active??true)}>
            <option value="true">Активен</option><option value="false">Неактивен</option>
          </SelectField>
          <p>Интервалы через запятую (например 09:00-12:00, 13:00-17:00). Пустой день — выходной.</p>
          {weekdays.map((day,i)=><TextField key={day} label={day} name={"day"+i}
            defaultValue={calendarEditor.record?windowsText(calendarEditor.record.weekly.find(d=>d.weekday===i+1)?.windows??[]):i<5?"09:00-17:00":""}/>)}
          <label>Исключения (ГГГГ-ММ-ДД=интервалы; пусто после = означает праздник)
            <textarea name="exceptions" rows={4} defaultValue={calendarEditor.record?.exceptions.map(d=>d.localDate+"="+windowsText(d.windows)).join("\n")??""}/>
          </label>
        </FormGrid>
        <Button type="submit" disabled={locked}>Сохранить версию календаря</Button>
      </form>
      <MutationNotice state={calendarMutation}/>
    </RecordPanel>}
    {!calendarEditor&&<MutationNotice state={calendarMutation}/>}
    {policyEditor&&canPolicy&&<RecordPanel open title="Версия политики SLA" onClose={()=>{if(!locked)setPolicyEditor(undefined);}}>
      <form onChange={policyMutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
        void policyMutation.runIntent(()=>{
          const record=policyEditor.record;
          const policyId=record?.policyId??field(data,"policyId");
          const [calendarId,calendarVersion]=JSON.parse(field(data,"calendar")) as [string,string];
          return prepareMutation(api.supportSla.saveSlaPolicy,{
            policyId,active:field(data,"active")==="true",
            contractualOnly:record?.contractualOnly??(field(data,"contractualOnly")==="true"),
            queueId:record?.queueId??field(data,"queueId"),
            priority:record?.priority??enumValue(field(data,"priority"),priorities,"Приоритет"),
            calendarId,calendarVersion:BigInt(calendarVersion),
            firstResponseSeconds:BigInt(field(data,"firstResponseSeconds")),
            resolutionSeconds:BigInt(field(data,"resolutionSeconds")),
            precondition:{idempotencyKey:policyMutation.key,...(record?{expectedVersion:record.version}:{})},
          },policyId);
        },async()=>{setPolicyEditor(undefined);await policies.reload();});
      }}>
        <FormGrid>
          {!policyEditor.record?<><TextField name="policyId" label="ID политики" required defaultValue={policyEditor.id} maxLength={200}/>
            <SelectField name="contractualOnly" label="Область SLA" defaultValue="false">
              <option value="false">По умолчанию для очереди</option><option value="true">Договорная политика</option>
            </SelectField>
            <SelectField name="queueId" label="Очередь" required>
              <option value="">Выберите очередь</option>
              {queues.map(q=><option value={q.queueId} key={q.queueId}>{q.name}</option>)}
            </SelectField>
            <SelectField name="priority" label="Приоритет" defaultValue={CasePriority.NORMAL}>
              {priorities.map(p=><option key={p} value={p}>{priorityLabels[p]}</option>)}
            </SelectField></>:<p>Область: {policyEditor.record.contractualOnly?"Договорная":"По умолчанию для очереди"} · {policyEditor.record.queueId} · {priorityLabels[policyEditor.record.priority]}</p>}
          <SelectField name="calendar" label="Календарь и версия" required defaultValue={policyEditor.record?calendarChoice(policyEditor.record.calendarId,policyEditor.record.calendarVersion):""}>
            <option value="">Выберите календарь</option>
            {policyEditor.record&&!calendars.data?.calendars.some(c=>c.calendarId===policyEditor.record?.calendarId&&c.version===policyEditor.record?.calendarVersion)&&
              <option value={calendarChoice(policyEditor.record.calendarId,policyEditor.record.calendarVersion)}>{policyEditor.record.calendarId} · версия {policyEditor.record.calendarVersion.toString()}</option>}
            {calendars.data?.calendars.map(c=><option key={c.calendarId} value={calendarChoice(c.calendarId,c.version)}>{c.calendarId} · {c.version.toString()} · {c.timezone}</option>)}
          </SelectField>
          <SelectField name="active" label="Активность" defaultValue={String(policyEditor.record?.active??true)}>
            <option value="true">Активна</option><option value="false">Неактивна</option>
          </SelectField>
          <TextField name="firstResponseSeconds" label="Первый ответ, рабочих секунд" type="number" required defaultValue={policyEditor.record?.firstResponseSeconds.toString()??"3600"}/>
          <TextField name="resolutionSeconds" label="Решение, рабочих секунд" type="number" required defaultValue={policyEditor.record?.resolutionSeconds.toString()??"28800"}/>
        </FormGrid>
        <Button type="submit" disabled={locked}>Сохранить версию политики</Button>
      </form>
      <MutationNotice state={policyMutation}/>
    </RecordPanel>}
    {!policyEditor&&<MutationNotice state={policyMutation}/>}
  </Card>;
}

function ClockProjection({label,clock}:{label:string;clock:SlaClockRecord|undefined}) {
  if(!clock)return null;
  return <div>
    <strong>{label}</strong> · срок {dateText(clock.dueAt)}
    <p>{clock.completedAt?"Завершено":clock.pausedAt?"Пауза":clock.remainingSeconds<0n?"Просрочено":"В работе"} · остаток (рабочие секунды): {clock.remainingSeconds.toString()}</p>
    {clock.breached&&<p>Нарушение SLA зафиксировано: первоначальный нарушенный срок {dateText(clock.firstBreachedDeadline)}</p>}
    {clock.completedAt&&<p>Завершено: {dateText(clock.completedAt)}</p>}
    {clock.pausedAt&&<p>Пауза с: {dateText(clock.pausedAt)}</p>}
  </div>;
}

function SlaCasePanel({record,queues,members,publicReplyRevision,parentLocked,refreshCase}:{
  record:Case;queues:SupportQueue[];members:Member[];publicReplyRevision:number;parentLocked:boolean;refreshCase:()=>Promise<void>;
}) {
  const [cursor,setCursor]=useState("");
  const [editor,setEditor]=useState<{kind:"attach"|"pause"|"resume"|"escalate";caseVersion:bigint;slaVersion:bigint}>();
  const [target,setTarget]=useState("priority");
  useEffect(()=>{setCursor("");setEditor(undefined);},[record.caseId]);
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    const [state,history]=await Promise.all([
      api.supportSla.getCaseSla({caseId:record.caseId},{signal}),
      api.supportSla.listCaseSlaEvents({caseId:record.caseId,page:{pageSize:25,pageToken:cursor}},{signal}),
    ]);
    return {state,history};
  },[record.caseId,record.version,cursor,publicReplyRevision]));
  const refresh=async()=>{setEditor(undefined);setCursor("");await Promise.all([query.reload(),refreshCase()]);};
  const mutation=useMutation({
    storageKey:"crm.support.sla.case.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.supportSla.getCaseSla({
      caseId:resourceId,receiptIdempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh,
  });
  const confirmed=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  const state=confirmed?.state;
  const snapshot=state?.snapshot;
  const locked=parentLocked||mutation.busy||mutation.pending;
  const open=(kind:"attach"|"pause"|"resume"|"escalate")=>{
    mutation.changed();setTarget("priority");
    setEditor({kind,caseVersion:record.version,slaVersion:snapshot?.version??0n});
  };
  const canWrite=state?.canWrite===true&&!parentLocked;
  const showEditor=!!editor&&(canWrite||mutation.busy||mutation.pending);
  useEffect(()=>{if(editor&&!canWrite&&!mutation.pending&&!mutation.busy&&!query.busy)setEditor(undefined);},[editor,canWrite,mutation.pending,mutation.busy,query.busy]);
  const labels={attach:"Назначить SLA",pause:"Приостановить SLA",resume:"Возобновить SLA",escalate:"Ручная эскалация"};
  return <section aria-label="SLA обращения">
    <h3>SLA обращения</h3>
    <QueryNotice query={{...query,stale:false}}/>
    <Button variant="secondary" disabled={query.busy||locked||!!editor} onClick={()=>void query.reload().catch(()=>{})}>Обновить SLA</Button>
    {snapshot?<div>
      <p>Политика {snapshot.policy?.policyId} · версия {snapshot.policy?.version.toString()} · календарь {snapshot.calendar?.calendarId} · версия {snapshot.calendar?.version.toString()} · {snapshot.calendar?.timezone}</p>
      <p>Версия SLA {snapshot.version.toString()} · рассчитано {dateText(snapshot.evaluatedAt)}</p>
      <ClockProjection label="Внутренний этап ответа" clock={snapshot.firstResponse}/>
      {state?.publicResponse?<ClockProjection label="Первый опубликованный ответ" clock={state.publicResponse}/>:<p>SLA опубликованного ответа неизвестен.</p>}
      <ClockProjection label="Решение" clock={snapshot.resolution}/>
    </div>:confirmed&&<p>SLA не назначен.</p>}
    {canWrite&&<>
      {state?.canAttach&&<Button disabled={locked} onClick={()=>open("attach")}>{labels.attach}</Button>}{" "}
      {state?.canPause&&<Button disabled={locked} onClick={()=>open("pause")}>{labels.pause}</Button>}{" "}
      {state?.canResume&&<Button disabled={locked} onClick={()=>open("resume")}>{labels.resume}</Button>}{" "}
      {state?.canEscalate&&<Button disabled={locked} onClick={()=>open("escalate")}>{labels.escalate}</Button>}
    </>}
    <h4>История SLA</h4>
    <ol>{confirmed?.history.events.map(e=><li key={e.snapshot?.version.toString()??e.requestId}>
      {e.kind} · {dateText(e.occurredAt)} · {e.actor} · запрос {e.requestId}
      {e.reason&&<p>{e.reason}</p>}
      <p>Политика {e.snapshot?.policy?.policyId}, версия {e.snapshot?.policy?.version.toString()} · решение до {dateText(e.snapshot?.resolution?.dueAt)}</p>
      {e.snapshot?.firstResponse?.breached&&<p>Первый ответ: нарушенный срок {dateText(e.snapshot.firstResponse.firstBreachedDeadline)}</p>}
      {e.snapshot?.resolution?.breached&&<p>Решение: нарушенный срок {dateText(e.snapshot.resolution.firstBreachedDeadline)}</p>}
    </li>)}</ol>
    {confirmed&&<Paging next={confirmed.history.pageInfo?.nextPageToken??""} busy={locked||!!editor}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(confirmed.history.pageInfo?.nextPageToken??"")}/>}
    {editor&&showEditor&&<RecordPanel open title={labels[editor.kind]} onClose={()=>{if(!locked)setEditor(undefined);}}>
      <form onChange={mutation.changed} onSubmit={event=>{
        event.preventDefault();if(!canWrite||locked)return;const data=new FormData(event.currentTarget);
        void mutation.runIntent(()=>{
          const caseId=record.caseId,reason=field(data,"reason"),idempotencyKey=mutation.key;
          const expectedCaseVersion=editor.caseVersion;
          if(editor.kind==="attach")return prepareMutation(api.supportSla.attachCaseSla,{
            caseId,reason,expectedCaseVersion,precondition:{idempotencyKey},
          },caseId);
          const base={caseId,reason,expectedCaseVersion,precondition:{idempotencyKey,expectedVersion:editor.slaVersion}};
          if(editor.kind==="pause")return prepareMutation(api.supportSla.pauseCaseSla,base,caseId);
          if(editor.kind==="resume")return prepareMutation(api.supportSla.resumeCaseSla,base,caseId);
          const choice=target==="priority"?{priority:enumValue(field(data,"priority"),priorities,"Приоритет")}:
            target==="queue"?{queueId:field(data,"queueId")}:{assigneeIdentity:field(data,"assigneeIdentity")};
          return prepareMutation(api.supportSla.escalateCase,{...base,...choice},caseId);
        },refresh);
      }}>
        <FormGrid>
          <TextField name="reason" label="Причина" required maxLength={4000}/>
          {editor.kind==="escalate"&&<>
            <SelectField label="Вид эскалации" value={target} onChange={e=>{setTarget(e.target.value);mutation.changed();}}>
              <option value="priority">Приоритет</option><option value="queue">Очередь</option><option value="assignee">Ответственный</option>
            </SelectField>
            {target==="priority"&&<SelectField name="priority" label="Приоритет" defaultValue={CasePriority.URGENT}>
              {priorities.map(p=><option key={p} value={p}>{priorityLabels[p]}</option>)}
            </SelectField>}
            {target==="queue"&&<SelectField name="queueId" label="Очередь" required>
              <option value="">Выберите очередь</option>
              {queues.map(q=><option key={q.queueId} value={q.queueId}>{q.name}</option>)}
            </SelectField>}
            {target==="assignee"&&<SelectField name="assigneeIdentity" label="Ответственный" required>
              <option value="">Выберите сотрудника</option>
              {members.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
            </SelectField>}
          </>}
        </FormGrid>
        <Button type="submit" disabled={locked||!canWrite}>Подтвердить</Button>
      </form>
      <MutationNotice state={mutation}/>
    </RecordPanel>}
    {!showEditor&&<MutationNotice state={mutation}/>}
  </section>;
}

type DepthPage<T>={records:T[];pageInfo?:{nextPageToken:string}|undefined;canWrite:boolean};
async function depthPages<T>(load:(pageToken:string)=>Promise<DepthPage<T>>) {
  const records:T[]=[];const seen=new Set<string>();let next="",canWrite:boolean|undefined;
  do {
    const page=await load(next);
    if(canWrite!==undefined&&canWrite!==page.canWrite)throw Error("Полномочия изменились при чтении истории обращения");
    records.push(...page.records);canWrite=page.canWrite;
    next=page.pageInfo?.nextPageToken??"";
    if(next&&seen.has(next))throw Error("Повторный курсор истории");
    if(next)seen.add(next);
  }while(next);
  return {records,canWrite:canWrite===true};
}
function latestDepth<T extends {version:bigint}>(rows:readonly T[],key:(row:T)=>string):T[] {
  const current=new Map<string,T>();
  for(const row of rows)if((current.get(key(row))?.version??0n)<row.version)current.set(key(row),row);
  return [...current.values()];
}
const depthPre=(idempotencyKey:string,expectedVersion?:bigint)=>({
  idempotencyKey,...(expectedVersion&&expectedVersion>0n?{expectedVersion}:{}),
});
const depthLookup=async({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal)=>
  (await api.supportDepth.getCaseDepthReceipt({resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation;
const loadSurveys=(signal:AbortSignal)=>depthPages(pageToken=>
  api.supportDepth.listFeedbackSurveys({page:{pageSize:100,pageToken}},{signal}));
const surveyLabels:Readonly<Record<string,string>>={csat:"CSAT (1–5)",nps:"NPS (0–10)",ces:"CES (1–7)"};
const relationLabels:Readonly<Record<string,string>>={parent:"Родительское обращение",duplicate:"Дубликат",major_incident:"Крупный инцидент"};
const outcomeLabels:Readonly<Record<string,string>>={suggested:"Предложено",opened:"Открыто",helpful:"Полезно",solved:"Статья решила вопрос",case_needed:"Обращение всё ещё нужно"};

function FeedbackConfiguration({parentLocked}:{parentLocked:boolean}) {
  const surveys=useQuery(useCallback(loadSurveys,[]));
  const metrics=useQuery(useCallback((signal:AbortSignal)=>api.supportDepth.getDeflectionMetrics({}, {signal}),[]));
  const current=latestDepth(surveys.data?.records??[],s=>s.surveyId);
  const [selected,setSelected]=useState("");
  const [draftSurveyId,setDraftSurveyId]=useState(newId);
  const record=current.find(s=>s.surveyId===selected);
  const mutation=useMutation({storageKey:"crm.support.depth.survey.pending.v1",lookup:depthLookup,
    refresh:async()=>{await surveys.reload();await metrics.reload();}});
  const locked=parentLocked||mutation.busy||mutation.pending||surveys.stale;
  return <Card title="Опросы и результативность базы знаний">
    <QueryNotice query={surveys}/><QueryNotice query={metrics}/>
    {metrics.data&&<p>Предложений: {metrics.data.suggested.toString()} · Решено статьёй: {metrics.data.solved.toString()} · Требуется обращение: {metrics.data.caseNeeded.toString()}</p>}
    {current.map(s=><p key={s.surveyId}>{surveyLabels[s.kind]??s.kind} · {s.question} · версия {s.version.toString()} · {s.active?"Активен":"Неактивен"}</p>)}
    {surveys.data?.canWrite&&!surveys.stale&&<>
      <SelectField label="Опрос для изменения" value={selected} onChange={e=>{setSelected(e.target.value);mutation.changed();}}>
        <option value="">Новый опрос</option>
        {current.map(s=><option key={s.surveyId} value={s.surveyId}>{s.question}</option>)}
      </SelectField>
      <form key={selected+"/"+(record?.version.toString()??draftSurveyId)} onChange={mutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
        void mutation.runIntent(()=>{
          const surveyId=record?.surveyId??draftSurveyId;
          return prepareMutation(api.supportDepth.saveFeedbackSurvey,{
            surveyId,kind:record?.kind??field(data,"kind"),question:field(data,"question"),
            active:field(data,"active")==="true",precondition:depthPre(mutation.key,record?.version),
          },surveyId);
        },async()=>{setDraftSurveyId(newId());await surveys.reload();await metrics.reload();});
      }}>
        <FormGrid>
          {!record&&<><SelectField name="kind" label="Тип опроса">{Object.entries(surveyLabels).map(([v,label])=><option key={v} value={v}>{label}</option>)}</SelectField></>}
          <TextField name="question" label="Вопрос опроса" defaultValue={record?.question??""} required maxLength={4000}/>
          <SelectField name="active" label="Активность опроса" defaultValue={String(record?.active??true)}><option value="true">Активен</option><option value="false">Неактивен</option></SelectField>
        </FormGrid>
        <Button type="submit" disabled={locked}>Сохранить версию опроса</Button>
      </form>
    </>}
    <MutationNotice state={mutation}/>
    <Button variant="secondary" disabled={metrics.busy||surveys.busy} onClick={()=>{void Promise.all([surveys.reload(),metrics.reload()]);}}>Обновить опросы и метрики</Button>
  </Card>;
}

function CaseDepthPanel({record,teams,members,parentLocked}:{record:Case;teams:Team[];members:Member[];parentLocked:boolean}) {
  const caseId=record.caseId;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    const page=(pageToken:string)=>({caseId,page:{pageSize:100,pageToken}});
    const [relationships,swarm,suggestions,feedback,surveys]=await Promise.all([
      depthPages(token=>api.supportDepth.listCaseRelationships(page(token),{signal})),
      depthPages(token=>api.supportDepth.listCaseSwarmEvents(page(token),{signal})),
      depthPages(token=>api.supportDepth.listKnowledgeSuggestionEvents(page(token),{signal})),
      depthPages(token=>api.supportDepth.listCaseFeedback(page(token),{signal})),
      loadSurveys(signal),
    ]);
    const cases:Case[]=[];const seen=new Set<string>();let next="";
    do {
      const result=await api.support.listCases({page:{pageSize:100,pageToken:next}},{signal});
      cases.push(...result.cases);next=result.pageInfo?.nextPageToken??"";
      if(next&&seen.has(next))throw Error("Повторный курсор обращений");
      if(next)seen.add(next);
    }while(next);
    return {relationships,swarm,suggestions,feedback,surveys,cases};
  },[caseId,record.version]));
  const tasks=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!record.accountId)return [];
    return allPages(async(pageToken)=>{
      const result=await api.tasks.listTasks({accountId:record.accountId,page:{pageSize:100,pageToken}},{signal});
      return {rows:result.tasks,next:result.pageInfo?.nextPageToken??""};
    });
  },[record.accountId,record.version]));
  const [swarmTeam,setSwarmTeam]=useState(record.teamId);
  const [swarmKind,setSwarmKind]=useState("join");
  const [swarmParticipant,setSwarmParticipant]=useState("");
  const [search,setSearch]=useState({query:"",locale:"ru",pageToken:"",enabled:false});
  const found=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!search.enabled)return undefined;
    return api.supportDepth.searchCaseKnowledge({caseId,query:search.query,locale:search.locale,
      page:{pageSize:25,pageToken:search.pageToken}},{signal});
  },[caseId,search]));
  const refresh=async()=>{await Promise.all([query.reload(),tasks.reload()]);};
  const mutation=useMutation({storageKey:"crm.support.depth.case.pending.v1",lookup:depthLookup,refresh});
  const locked=parentLocked||mutation.busy||mutation.pending||query.stale;
  const canWrite=query.data?.relationships.canWrite===true&&!query.stale;
  const rel=latestDepth(query.data?.relationships.records??[],e=>JSON.stringify([e.caseId,e.relatedCaseId,e.kind]));
  const suggestions=latestDepth(query.data?.suggestions.records??[],e=>e.suggestionId);
  const surveys=latestDepth(query.data?.surveys.records??[],e=>e.surveyId).filter(s=>s.active);
  const swarm=query.data?.swarm.records??[];
  const swarmVersion=swarm.reduce((version,e)=>e.version>version?e.version:version,0n);
  const currentSwarm=latestDepth(swarm.filter(e=>e.kind!=="escalate"),e=>e.participantIdentity).filter(e=>e.kind==="join");
  const selectedTeam=teams.find(t=>t.active&&t.teamId===swarmTeam);
  const joined= currentSwarm.find(e=>e.participantIdentity===swarmParticipant&&e.teamId===swarmTeam);
  const eligible=members.filter(m=>m.active&&humanMember(m.email)&&selectedTeam?.memberEmails.includes(m.email)&&!currentSwarm.some(e=>e.participantIdentity===m.email));
  const participantOptions=swarmKind==="join"?eligible.map(m=>m.email):currentSwarm.filter(e=>e.teamId===swarmTeam).map(e=>e.participantIdentity);
  const taskOwnerChoices=ownerChoices(members,teams);
  return <section aria-label="Связи, сотрудничество и обратная связь">
    <QueryNotice query={query}/><MutationNotice state={mutation}/>
    <Button variant="secondary" disabled={query.busy} onClick={()=>void refresh()}>Обновить расширенную карточку</Button>
    <h3>Связи обращений</h3>
    {rel.filter(e=>e.active).map(e=><p key={e.requestId}>{relationLabels[e.kind]??e.kind} · <a href={"#service?caseId="+encodeURIComponent(e.caseId===caseId?e.relatedCaseId:e.caseId)}>{query.data?.cases.find(c=>c.caseId===(e.caseId===caseId?e.relatedCaseId:e.caseId))?.subject??"Открыть связанное обращение"}</a> · {e.reason}</p>)}
    {canWrite&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const relatedCaseId=field(data,"relatedCaseId"),kind=field(data,"kind");
        const related=query.data?.cases.find(c=>c.caseId===relatedCaseId);
        if(!related)throw Error("Выберите обращение");
        const old=rel.find(e=>e.caseId===caseId&&e.relatedCaseId===relatedCaseId&&e.kind===kind);
        return prepareMutation(api.supportDepth.setCaseRelationship,{
          caseId,relatedCaseId,kind,caseVersion:record.version,relatedCaseVersion:related.version,
          active:field(data,"active")==="true",reason:field(data,"reason"),
          precondition:depthPre(mutation.key,old?.version),
        },caseId);
      },refresh);
    }}>
      <FormGrid>
        <SelectField name="relatedCaseId" label="Связанное обращение" required><option value="">Выберите обращение</option>
          {query.data?.cases.filter(c=>c.caseId!==caseId).map(c=><option key={c.caseId} value={c.caseId}>{c.subject} · {c.caseId}</option>)}
        </SelectField>
        <SelectField name="kind" label="Вид связи">{Object.entries(relationLabels).map(([v,label])=><option key={v} value={v}>{label}</option>)}</SelectField>
        <SelectField name="active" label="Действие со связью"><option value="true">Связать</option><option value="false">Разорвать связь</option></SelectField>
        <TextField name="reason" label="Причина связи" required maxLength={4000}/>
      </FormGrid>
      <Button type="submit" disabled={locked}>Сохранить связь</Button>
    </form>}
    <h4>История связей</h4>
    <ol>{query.data?.relationships.records.map(e=><li key={e.requestId}>{e.caseId} → {e.relatedCaseId} · {e.kind} · {e.active?"Связано":"Разорвано"} · {e.reason} · {e.actor} · {dateText(e.occurredAt)}</li>)}</ol>
    <h3>Участники и эскалации</h3>
    {currentSwarm.map(e=><p key={e.participantIdentity}>{e.participantIdentity} · {e.role} · {teams.find(t=>t.teamId===e.teamId)?.name??e.teamId}</p>)}
    <QueryNotice query={tasks}/>
    {canWrite&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const taskId=optionalField(data,"taskId");
        if(!participantOptions.includes(swarmParticipant))throw Error("Выберите допустимого участника команды");
        if(swarmKind!=="join"&&!joined)throw Error("Участник не входит в сотрудничество");
        if(taskId&&(tasks.busy||tasks.error||!tasks.data?.some(task=>task.taskId===taskId)))throw Error("Выберите существующую задачу этого клиента");
        return prepareMutation(api.supportDepth.changeCaseSwarm,{
          caseId,caseVersion:record.version,kind:swarmKind,participantIdentity:swarmParticipant,
          teamId:swarmTeam,role:swarmKind==="join"?field(data,"role"):joined!.role,reason:field(data,"reason"),
          nextAction:field(data,"nextAction"),...(taskId?{taskId}:{}),
          precondition:depthPre(mutation.key,swarmVersion),
        },caseId);
      },refresh);
    }}>
      <FormGrid>
        <SelectField label="Действие участника" value={swarmKind} onChange={e=>{setSwarmKind(e.target.value);setSwarmParticipant("");mutation.changed();}}><option value="join">Добавить</option><option value="leave">Исключить</option><option value="escalate">Эскалировать</option></SelectField>
        <SelectField label="Команда участника" required value={swarmTeam} onChange={e=>{setSwarmTeam(e.target.value);setSwarmParticipant("");mutation.changed();}}><option value="">Выберите команду</option>{teams.filter(t=>t.active||currentSwarm.some(e=>e.teamId===t.teamId)).map(t=><option key={t.teamId} value={t.teamId}>{t.name}</option>)}</SelectField>
        <SelectField label="Участник сотрудничества" required value={swarmParticipant} onChange={e=>{setSwarmParticipant(e.target.value);mutation.changed();}}><option value="">Выберите сотрудника</option>
          {participantOptions.map(email=><option key={email} value={email}>{email}</option>)}
        </SelectField>
        {swarmKind==="join"?<SelectField name="role" label="Роль участника"><option value="lead">Координатор</option><option value="expert">Эксперт</option><option value="observer">Наблюдатель</option></SelectField>:<p>Роль: {joined?.role??"Выберите участника"}</p>}
        <TextField name="reason" label="Причина участия или эскалации" required maxLength={4000}/>
        <TextField name="nextAction" label="Следующее действие" maxLength={4000}/>
        <SelectField name="taskId" label="Связанная задача клиента" disabled={tasks.busy||!!tasks.error}><option value="">Без задачи</option>{tasks.data?.map(task=><option key={task.taskId} value={task.taskId}>{task.subject} · {dateText(task.dueAt)}</option>)}</SelectField>
      </FormGrid>
      <Button type="submit" disabled={locked||!participantOptions.includes(swarmParticipant)||tasks.busy||!!tasks.error}>Сохранить участие</Button>
    </form>}
    <h4>История участников</h4>
    <ol>{swarm.map(e=>{
      const task=!tasks.busy&&!tasks.error&&!tasks.stale?tasks.data?.find(t=>t.taskId===e.taskId):undefined;
      const owner=task?.owner?.owner;
      const responsible=owner?.case==="assigneeIdentity"&&!humanMember(owner.value)?"Технический агент":
        ownerLabel(task?.owner,taskOwnerChoices);
      return <li key={e.requestId}>{e.kind} · {e.participantIdentity} · {e.role} · {e.reason} · {e.nextAction}
        {e.taskId&&record.accountId&&<> · <a href={taskHref(e.taskId,record.accountId)}>{task?.subject??"Открыть связанную задачу"}</a>
          {task?<> · Ответственный: {responsible} · срок {dateText(task.dueAt)}</>:<> · Ответственный и срок не подтверждены</>}</>}
        {" · "}{e.actor} · {dateText(e.occurredAt)}</li>;
    })}</ol>
    <h3>Рекомендации базы знаний</h3>
    <form onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      setSearch({query:field(data,"query"),locale:field(data,"locale"),pageToken:"",enabled:true});
    }}>
      <FormGrid><TextField name="query" label="Поиск по контексту обращения" defaultValue={record.subject} maxLength={240}/>
      <TextField name="locale" label="Язык статьи" defaultValue="ru" required/></FormGrid>
      <Button type="submit" disabled={found.busy}>Найти статьи</Button>
    </form>
    <QueryNotice query={found}/>
    {!found.busy&&!found.error&&!found.stale&&found.data?.revisions.map(r=><div key={r.revisionId}>
      <strong>{r.content?.title}</strong><p>{r.content?.summary}</p><p>{r.locale} · ревизия {r.revisionId}</p>
      <p><a href={knowledgeRevisionHref(r)}>Читать статью</a></p>
      {canWrite&&<Button disabled={locked||found.stale||suggestions.some(s=>s.revisionId===r.revisionId&&s.locale===r.locale)} onClick={()=>{
        mutation.changed();
        void mutation.runIntent(()=>prepareMutation(api.supportDepth.recordKnowledgeSuggestion,{
          caseId,caseVersion:record.version,suggestionId:newId(),articleId:r.articleId,
          revisionId:r.revisionId,locale:r.locale,query:search.query,searchPageToken:search.pageToken,
          precondition:depthPre(mutation.key),
        },caseId),refresh);
      }}>Записать рекомендацию</Button>}
    </div>)}
    <Paging next={found.data?.pageInfo?.nextPageToken??""} busy={found.busy}
      onFirst={()=>setSearch(s=>({...s,pageToken:""}))}
      onNext={()=>setSearch(s=>({...s,pageToken:found.data?.pageInfo?.nextPageToken??""}))}/>
    {suggestions.map(s=><div key={s.suggestionId}><p>{s.title} · {s.revisionId} · {outcomeLabels[s.outcome]??s.outcome}</p>
      {!query.busy&&!query.error&&!query.stale&&<p><a href={knowledgeRevisionHref(s)}>Открыть рекомендованную редакцию</a></p>}
      {canWrite&&s.outcome!=="solved"&&s.outcome!=="case_needed"&&<form onChange={mutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
        void mutation.runIntent(()=>prepareMutation(api.supportDepth.recordKnowledgeOutcome,{
          caseId,caseVersion:record.version,suggestionId:s.suggestionId,outcome:field(data,"outcome"),
          precondition:depthPre(mutation.key,s.version),
        },caseId),refresh);
      }}>
        <SelectField name="outcome" label={"Результат "+s.title}>
          {s.outcome==="suggested"&&<option value="opened">Открыто</option>}
          {s.outcome!=="helpful"&&<option value="helpful">Полезно</option>}
          <option value="solved">Статья решила вопрос</option><option value="case_needed">Обращение всё ещё нужно</option>
        </SelectField><Button type="submit" disabled={locked}>Сохранить результат статьи</Button>
      </form>}
    </div>)}
    <h4>История рекомендаций</h4>
    <ol>{query.data?.suggestions.records.map(s=><li key={s.requestId}>{s.title} · {outcomeLabels[s.outcome]??s.outcome} · {s.actor} · {dateText(s.occurredAt)}</li>)}</ol>
    <h3>Обратная связь по обращению</h3>
    <CaseFeedbackEvidencePanel key={caseId} record={record} surveys={surveys} parentLocked={locked}/>
    <p>Оценки прежнего формата: источник ответа не подтверждён. Не входят в метрики документированной обратной связи.</p>
    {query.data?.feedback.records.map(f=><div key={f.requestId}>
      <p>{f.surveyId} · версия {f.surveyVersion.toString()} · {f.respondentKey} · оценка {f.score}</p>
      <p>{f.comment} · согласие: {f.consentEvidence} · {f.actor} · {dateText(f.occurredAt)}</p>
    </div>)}
    {canWrite&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const survey=surveys.find(s=>s.surveyId===field(data,"surveyId"));
        if(!survey)throw Error("Выберите активный опрос");
        const score=Number(field(data,"score"));
        if(!Number.isInteger(score))throw Error("Введите целую оценку");
        return prepareMutation(api.supportDepth.captureCaseFeedback,{
          caseId,caseVersion:record.version,surveyId:survey.surveyId,surveyVersion:survey.version,
          respondentKey:field(data,"respondentKey"),score,comment:field(data,"comment"),
          consentEvidence:field(data,"consentEvidence"),precondition:depthPre(mutation.key),
        },caseId);
      },refresh);
    }}>
      <FormGrid>
        <SelectField name="surveyId" label="Активный опрос" required><option value="">Выберите опрос</option>{surveys.map(s=><option key={s.surveyId} value={s.surveyId}>{surveyLabels[s.kind]} · {s.question}</option>)}</SelectField>
        <TextField name="respondentKey" label="Ключ респондента" required maxLength={200}/>
        <TextField name="score" label="Оценка ответа" type="number" required/>
        <TextField name="comment" label="Комментарий ответа" maxLength={4000}/>
        <TextField name="consentEvidence" label="Подтверждение согласия" required maxLength={4000}/>
      </FormGrid><Button type="submit" disabled={locked||!surveys.length}>Записать обратную связь</Button>
    </form>}
  </section>;
}

function CasePublicReplies({record,canWrite,parentLocked,onReplySaved}:{record:Case;canWrite:boolean;parentLocked:boolean;onReplySaved:()=>Promise<void>}){
  const [cursor,setCursor]=useState("");
  const [reply,setReply]=useState("");
  const [template,setTemplate]=useState<CaseReplyTemplate>();
  const [completed,setCompleted]=useState<string[]>([]);
  const [macroAction,setMacroAction]=useState(CaseReplyMacroAction.UNSPECIFIED);
  const [macroReason,setMacroReason]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listCasePublicReplies({
    caseId:record.caseId,page:{pageSize:25,pageToken:cursor},
  },{signal}),[record.caseId,cursor]));
  const refresh=async()=>{setReply("");setTemplate(undefined);setCompleted([]);setMacroAction(CaseReplyMacroAction.UNSPECIFIED);setMacroReason("");setCursor("");await query.reload();await onReplySaved();};
  const mutation=useMutation({
    storageKey:"crm.service.public-reply.pending.v1."+record.caseId,
    lookup:async({resourceId,key},signal)=>(await api.support.listCasePublicReplies({
      caseId:resourceId,receiptIdempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh,
  });
  const busy=parentLocked||mutation.busy||mutation.pending;
  return <section aria-label="Ответы клиенту">
    <h3>Ответы клиенту</h3>
    <p>Публичная переписка обращения. Внутренние заметки сюда не попадают. Сохранение ответа не означает доставку по внешнему каналу.</p>
    <QueryNotice query={query}/>
    <p>Первый опубликованный ответ: {query.data?.firstPublicResponseAt?dateText(query.data.firstPublicResponseAt):"ещё не опубликован"}. Это не внутренний переход «В работу» и не подтверждение внешней доставки.</p>
    {query.data?.replies.map(item=><div key={item.version.toString()}>
      <p>{item.text}</p>
      <p>{dateText(item.occurredAt)} · {item.fromCustomer?"Клиент":"Поддержка"} · {item.authorIdentity} · Ответ {item.version.toString()} · Обращение v{item.caseVersion.toString()}</p>
      {item.templateUse&&<details><summary>Шаблон {item.templateUse.templateId} · v{item.templateUse.templateVersion.toString()}</summary><ul>{item.templateUse.completedSteps.map(step=><li key={step}>{step}</li>)}</ul>
        {item.templateUse.macroAction===CaseReplyMacroAction.START&&<p>Макрос: взято в работу · обращение v{(item.caseVersion+1n).toString()}</p>}
        {item.templateUse.macroAction===CaseReplyMacroAction.RESOLVE&&<p>Макрос: решено · {item.templateUse.macroReason} · обращение v{(item.caseVersion+1n).toString()}</p>}
      </details>}
    </div>)}
    {!query.busy&&!query.error&&query.data?.replies.length===0&&<p>Ответов пока нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy||busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {canWrite&&query.data?.canWrite&&<ReplyTemplatePanel disabled={busy} onSelect={value=>{mutation.changed();setTemplate(value);setCompleted([]);setMacroAction(CaseReplyMacroAction.UNSPECIFIED);setMacroReason("");if(value)setReply(value.text);}}/>}
    {canWrite&&query.data?.canWrite&&<form onSubmit={event=>{
      event.preventDefault();
      const version=query.data?.conversationVersion;
      if(version===undefined)return;
      void mutation.runIntent(()=>prepareMutation(api.support.addCasePublicReply,{
        caseId:record.caseId,expectedCaseVersion:record.version,text:reply,
        ...(template?{templateUse:{templateId:template.templateId,templateVersion:template.version,completedSteps:template.steps.filter(step=>completed.includes(step)),macroAction,macroReason:macroAction===CaseReplyMacroAction.RESOLVE?macroReason.trim():""}}:{}),
        precondition:{idempotencyKey:mutation.key,...(version>0n?{expectedVersion:version}:{})},
      },record.caseId),refresh);
    }}>
      {template&&<div><p>Выбран шаблон «{template.name}» v{template.version.toString()}</p><Button variant="secondary" disabled={busy} onClick={()=>{mutation.changed();setTemplate(undefined);setCompleted([]);setMacroAction(CaseReplyMacroAction.UNSPECIFIED);setMacroReason("");}}>Убрать шаблон</Button>{template.steps.map(step=><label key={step}><input type="checkbox" checked={completed.includes(step)} disabled={busy} onChange={event=>{mutation.changed();setCompleted(old=>event.target.checked?[...old,step]:old.filter(value=>value!==step));}}/>{step}</label>)}</div>}
      {template&&<FormGrid>
        <SelectField label="Действие макроса" value={String(macroAction)} disabled={busy} onChange={event=>{mutation.changed();setMacroAction(enumValue(event.target.value,[CaseReplyMacroAction.UNSPECIFIED,CaseReplyMacroAction.START,CaseReplyMacroAction.RESOLVE],"Действие макроса"));setMacroReason("");}}>
          <option value={CaseReplyMacroAction.UNSPECIFIED}>Только опубликовать ответ</option>
          {record.status===CaseStatus.OPEN&&<option value={CaseReplyMacroAction.START}>Опубликовать и взять в работу</option>}
          {record.status!==CaseStatus.RESOLVED&&<option value={CaseReplyMacroAction.RESOLVE}>Опубликовать и решить</option>}
        </SelectField>
        {macroAction===CaseReplyMacroAction.RESOLVE&&<TextField label="Причина решения макросом" required maxLength={4000} value={macroReason} disabled={busy} onChange={event=>{mutation.changed();setMacroReason(event.target.value);}}/>}
        {macroAction!==CaseReplyMacroAction.UNSPECIFIED&&<p>Ответ и изменение статуса сохраняются одной операцией. Внешняя доставка не выполняется.</p>}
      </FormGrid>}
      <label>Текст ответа клиенту<textarea required maxLength={16000} value={reply}
        onChange={event=>{mutation.changed();setReply(event.target.value);}} disabled={busy}/></label>
      <Button type="submit" disabled={busy||query.busy||query.stale||!!query.error||!reply.trim()||!!template&&completed.length!==template.steps.length||macroAction===CaseReplyMacroAction.RESOLVE&&!macroReason.trim()||macroAction===CaseReplyMacroAction.START&&record.status!==CaseStatus.OPEN||macroAction===CaseReplyMacroAction.RESOLVE&&record.status===CaseStatus.RESOLVED}>{macroAction===CaseReplyMacroAction.START?"Опубликовать и взять в работу":macroAction===CaseReplyMacroAction.RESOLVE?"Опубликовать и решить":"Сохранить ответ клиенту"}</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
