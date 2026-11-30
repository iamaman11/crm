import {useCallback,useEffect,useState} from "react";
import {navigateTo} from "./navigation";
import {Button,Card,FormGrid,PageHeader,RecordPanel,SelectField,TextField} from "@ultimate-crm/ui";
import {CasePriority,CaseStatus,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {Case,SupportQueue,Team,Member} from "@ultimate-crm/client/cloudflare";
import {api,dateText,field,newId} from "./api";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";
import {AccountPicker,PartyPicker,PartyName,AccountName} from "./Pickers";
import {enumValue} from "./enumFields";
import {allMembers,humanMember} from "./memberCatalog";
import {allTeams} from "./teamCatalog";

const statuses=[CaseStatus.OPEN,CaseStatus.IN_PROGRESS,CaseStatus.RESOLVED] as const;
const priorities=[CasePriority.LOW,CasePriority.NORMAL,CasePriority.HIGH,CasePriority.URGENT] as const;
const statusLabels:Record<CaseStatus,string>={
  [CaseStatus.UNSPECIFIED]:"—",[CaseStatus.OPEN]:"Открыто",
  [CaseStatus.IN_PROGRESS]:"В работе",[CaseStatus.RESOLVED]:"Решено",
};
const priorityLabels:Record<CasePriority,string>={
  [CasePriority.UNSPECIFIED]:"—",[CasePriority.LOW]:"Низкий",[CasePriority.NORMAL]:"Обычный",
  [CasePriority.HIGH]:"Высокий",[CasePriority.URGENT]:"Срочный",
};
const eventLabels:Readonly<Record<string,string>>={
  create:"Создание",assign:"Назначение",priority:"Приоритет",start:"В работу",
  resolve:"Решение",reopen:"Повторное открытие",note:"Внутренняя заметка",
};
const optionalField=(data:FormData,name:string)=>{
  const value=data.get(name);return typeof value==="string"&&value?value:undefined;
};

async function allQueues(signal:AbortSignal) {
  const queues:SupportQueue[]=[];
  const seen=new Set<string>();
  let next="";
  do {
    const page=await api.support.listQueues({page:{pageSize:100,pageToken:next}},{signal});
    queues.push(...page.queues);
    next=page.pageInfo?.nextPageToken??"";
    if(next&&seen.has(next))throw Error("Повторный курсор очередей");
    if(next)seen.add(next);
  }while(next);
  return queues;
}

type CaseEditor={kind:"create";id:string}|{kind:"assign"|"priority"|"start"|"resolve"|"reopen"|"note";record:Case};
type QueueEditor={kind:"create";id:string}|{kind:"update";queue:SupportQueue};

export function ServiceScreen({initialPartyId="",initialAccountId="",focusedCaseId=""}:{
  initialPartyId?:string;initialAccountId?:string;focusedCaseId?:string;
}={}) {
  const [cursor,setCursor]=useState("");
  const [eventCursor,setEventCursor]=useState("");
  const [focused,setFocused]=useState(focusedCaseId);
  useEffect(()=>{setFocused(focusedCaseId);setEventCursor("");},[focusedCaseId,initialPartyId,initialAccountId]);
  const [queueFilter,setQueueFilter]=useState("");
  const [statusFilter,setStatusFilter]=useState("");
  const [priorityFilter,setPriorityFilter]=useState("");
  const [teamFilter,setTeamFilter]=useState("");
  const [assigneeFilter,setAssigneeFilter]=useState("");
  const [editor,setEditor]=useState<CaseEditor>();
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
    return {record:record.case,history};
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
  const open=(next:CaseEditor)=>{caseMutation.changed();setEditor(next);};
  const openQueue=(next:QueueEditor)=>{queueMutation.changed();setQueueEditor(next);};
  const focus=(id:string)=>{setFocused(id);setEventCursor("");};
  const openRecord=(id:string)=>{navigateTo("#service?caseId="+encodeURIComponent(id));};
  const closeRecord=()=>{
    if(focusedCaseId){navigateTo("#service");return;}
    focus("");
  };
  const filter=(setter:(value:string)=>void,value:string)=>{setCursor("");setter(value);};
  const teamName=(id:string)=>catalog.teams.find(t=>t.teamId===id)?.name??id;
  const queueName=(id:string)=>catalog.queues.find(q=>q.queueId===id)?.name??id;
  const record=detail.data?.record;
  return <>
    <PageHeader title="Обращения" description="Ручной приём и внутренняя работа с обращениями клиентов."
      actions={canWrite&&<Button disabled={locked||!eligibleQueue} onClick={()=>open({kind:"create",id:newId()})}>Новое обращение</Button>}/>
    {(initialPartyId||initialAccountId)&&<p>Обращения выбранного клиента. <a href="#service">Все обращения</a></p>}
    <QueryNotice query={queues}/><QueryNotice query={teams}/><QueryNotice query={members}/>
    <Card title="Очереди поддержки">
      {canWrite&&<Button disabled={locked} onClick={()=>openQueue({kind:"create",id:newId()})}>Новая очередь</Button>}
      {catalog.queues.map(q=><div key={q.queueId}>
        <strong>{q.name}</strong>{" · "}{teamName(q.teamId)}{" · "}{q.active?"Активна":"Неактивна"}{" · "}
        <Button variant="secondary" onClick={()=>filter(setQueueFilter,q.queueId)}>Обращения очереди</Button>{" "}
        {canWrite&&<Button variant="secondary" disabled={locked} onClick={()=>openQueue({kind:"update",queue:q})}>Изменить очередь</Button>}
      </div>)}
      {!queues.busy&&!catalog.queues.length&&<p>Нет очередей поддержки.</p>}
    </Card>
    <SlaConfiguration queues={catalog.queues} parentLocked={locked}/>
    <Card title="Фильтры обращений">
      <FormGrid>
        <SelectField label="Очередь" value={queueFilter} onChange={e=>filter(setQueueFilter,e.target.value)}>
          <option value="">Все очереди</option>
          {catalog.queues.map(q=><option key={q.queueId} value={q.queueId}>{q.name}</option>)}
        </SelectField>
        <SelectField label="Статус" value={statusFilter} onChange={e=>filter(setStatusFilter,e.target.value)}>
          <option value="">Все статусы</option>
          {statuses.map(s=><option key={s} value={s}>{statusLabels[s]}</option>)}
        </SelectField>
        <SelectField label="Приоритет" value={priorityFilter} onChange={e=>filter(setPriorityFilter,e.target.value)}>
          <option value="">Все приоритеты</option>
          {priorities.map(p=><option key={p} value={p}>{priorityLabels[p]}</option>)}
        </SelectField>
        <SelectField label="Команда" value={teamFilter} onChange={e=>filter(setTeamFilter,e.target.value)}>
          <option value="">Все команды</option>
          {catalog.teams.map(t=><option key={t.teamId} value={t.teamId}>{t.name}</option>)}
        </SelectField>
        <SelectField label="Ответственный" value={assigneeFilter} onChange={e=>filter(setAssigneeFilter,e.target.value)}>
          <option value="">Все ответственные</option>
          {catalog.members.filter(m=>humanMember(m.email)).map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
        </SelectField>
      </FormGrid>
    </Card>
    <QueryNotice query={query}/>
    {query.data?.cases.map(c=><Card key={c.caseId} title={c.subject}>
      <p>{statusLabels[c.status]}{" · "}{priorityLabels[c.priority]}{" · "}{queueName(c.queueId)}</p>
      <p>{c.assigneeIdentity??teamName(c.teamId)}</p>
      <Button variant="secondary" onClick={()=>openRecord(c.caseId)}>Открыть обращение</Button>
    </Card>)}
    {!query.busy&&!query.error&&query.data?.cases.length===0&&<p>Обращений нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {focused&&<Card title="Карточка обращения">
      <QueryNotice query={detail}/>
      {record&&<>
        <h3>{record.subject}</h3>
        {!focusedCaseId&&<a href={"#service?caseId="+encodeURIComponent(record.caseId)}>Постоянная ссылка на обращение</a>}
        <p>{record.description}</p>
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
          <Button disabled={locked} onClick={()=>open({kind:"note",record})}>Добавить внутреннюю заметку</Button>
        </>}
        <SlaCasePanel record={record} queues={catalog.queues} members={catalog.members}
          parentLocked={locked} refreshCase={refresh}/>
        <h3>История обращения</h3>
        <ol>{detail.data?.history.events.map(e=><li key={e.version.toString()}>
          <strong>{eventLabels[e.kind]??e.kind}</strong>{" · "}{dateText(e.occurredAt)}{" · "}{e.actor}
          {e.fromStatus!==e.toStatus&&<p>{statusLabels[e.fromStatus]} → {statusLabels[e.toStatus]}</p>}
          {e.reason&&<p>{e.reason}</p>}
          {e.kind==="assign"&&e.snapshot&&<p>Очередь: {queueName(e.snapshot.queueId)} · Команда: {teamName(e.snapshot.teamId)} · {e.snapshot.assigneeIdentity??"Назначено команде"}</p>}
          {e.kind==="priority"&&e.snapshot&&<p>Приоритет: {priorityLabels[e.snapshot.priority]}</p>}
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
            return prepareMutation(api.support.createCase,{
              caseId:id,subject:field(data,"subject"),description:field(data,"description"),
              priority:enumValue(field(data,"priority"),priorities,"Приоритет"),
              queueId:field(data,"queueId"),...(partyId?{partyId}:{}),...(accountId?{accountId}:{}),
              ...(assigneeIdentity?{assigneeIdentity}:{}),precondition:{idempotencyKey},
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
            case "note":return prepareMutation(api.support.addInternalNote,{caseId:id,text:field(data,"note"),precondition},id);
          }
        },async()=>{focus(id);await refresh();});
      }}>
        <FormGrid>
          {editor.kind==="create"&&<>
            <PartyPicker initialPartyId={initialPartyId} required={false}/>
            <AccountPicker initialAccountId={initialAccountId} required={false}/>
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
  </>;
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
      <strong>{p.policyId}</strong> · версия {p.version.toString()} · {p.active?"Активна":"Неактивна"}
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
            <SelectField name="queueId" label="Очередь" required>
              <option value="">Выберите очередь</option>
              {queues.map(q=><option value={q.queueId} key={q.queueId}>{q.name}</option>)}
            </SelectField>
            <SelectField name="priority" label="Приоритет" defaultValue={CasePriority.NORMAL}>
              {priorities.map(p=><option key={p} value={p}>{priorityLabels[p]}</option>)}
            </SelectField></>:<p>Область: {policyEditor.record.queueId} · {priorityLabels[policyEditor.record.priority]}</p>}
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
    <p>{clock.breached?"Просрочено":clock.completedAt?"Завершено":clock.pausedAt?"Пауза":"В работе"} · остаток (рабочие секунды): {clock.remainingSeconds.toString()}</p>
    {clock.completedAt&&<p>Завершено: {dateText(clock.completedAt)}</p>}
    {clock.pausedAt&&<p>Пауза с: {dateText(clock.pausedAt)}</p>}
  </div>;
}

function SlaCasePanel({record,queues,members,parentLocked,refreshCase}:{
  record:Case;queues:SupportQueue[];members:Member[];parentLocked:boolean;refreshCase:()=>Promise<void>;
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
  },[record.caseId,record.version,cursor]));
  const refresh=async()=>{setEditor(undefined);setCursor("");await Promise.all([query.reload(),refreshCase()]);};
  const mutation=useMutation({
    storageKey:"crm.support.sla.case.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.supportSla.getCaseSla({
      caseId:resourceId,receiptIdempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh,
  });
  const state=query.data?.state;
  const snapshot=state?.snapshot;
  const locked=parentLocked||mutation.busy||mutation.pending;
  const open=(kind:"attach"|"pause"|"resume"|"escalate")=>{
    mutation.changed();setTarget("priority");
    setEditor({kind,caseVersion:record.version,slaVersion:snapshot?.version??0n});
  };
  const canWrite=state?.canWrite===true&&!query.stale;
  const labels={attach:"Назначить SLA",pause:"Приостановить SLA",resume:"Возобновить SLA",escalate:"Ручная эскалация"};
  return <section aria-label="SLA обращения">
    <h3>SLA обращения</h3>
    <QueryNotice query={query}/>
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload()}>Обновить SLA</Button>
    {snapshot?<div>
      <p>Политика {snapshot.policy?.policyId} · версия {snapshot.policy?.version.toString()} · календарь {snapshot.calendar?.calendarId} · версия {snapshot.calendar?.version.toString()} · {snapshot.calendar?.timezone}</p>
      <p>Версия SLA {snapshot.version.toString()} · рассчитано {dateText(snapshot.evaluatedAt)}</p>
      <ClockProjection label="Первый ответ" clock={snapshot.firstResponse}/>
      <ClockProjection label="Решение" clock={snapshot.resolution}/>
    </div>:!query.busy&&!query.error&&<p>SLA не назначен.</p>}
    {canWrite&&<>
      {state?.canAttach&&<Button disabled={locked} onClick={()=>open("attach")}>{labels.attach}</Button>}{" "}
      {state?.canPause&&<Button disabled={locked} onClick={()=>open("pause")}>{labels.pause}</Button>}{" "}
      {state?.canResume&&<Button disabled={locked} onClick={()=>open("resume")}>{labels.resume}</Button>}{" "}
      {state?.canEscalate&&<Button disabled={locked} onClick={()=>open("escalate")}>{labels.escalate}</Button>}
    </>}
    <h4>История SLA</h4>
    <ol>{query.data?.history.events.map(e=><li key={e.snapshot?.version.toString()??e.requestId}>
      {e.kind} · {dateText(e.occurredAt)} · {e.actor} · запрос {e.requestId}
      {e.reason&&<p>{e.reason}</p>}
      <p>Политика {e.snapshot?.policy?.policyId}, версия {e.snapshot?.policy?.version.toString()} · решение до {dateText(e.snapshot?.resolution?.dueAt)}</p>
    </li>)}</ol>
    <Paging next={query.data?.history.pageInfo?.nextPageToken??""} busy={query.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.history.pageInfo?.nextPageToken??"")}/>
    {editor&&canWrite&&<RecordPanel open title={labels[editor.kind]} onClose={()=>{if(!locked)setEditor(undefined);}}>
      <form onChange={mutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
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
        <Button type="submit" disabled={locked}>Подтвердить</Button>
      </form>
      <MutationNotice state={mutation}/>
    </RecordPanel>}
    {!editor&&<MutationNotice state={mutation}/>}
  </section>;
}
