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
