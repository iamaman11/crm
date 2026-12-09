import {useCallback,useState} from "react";
import {Button,Card} from "@ultimate-crm/ui";
import {ExternalCalendarIntentState as S,type ExternalCalendarChangeIntent,
  type ExternalCalendarEvent,type ExternalCalendarSource,type ExternalCalendarTime} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {automationHref,taskHref} from "./routes";
import styles from "./TelegramScreen.module.css";

async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.externalCalendar.getExternalCalendarMutationReceipt({idempotencyKey:key},{signal});
  return result.sourceId===resourceId?result.confirmedMutation:undefined;
}

const labels:Partial<Record<S,string>>={
  [S.QUEUED]:"Ожидает внешнего источника",
  [S.STARTED]:"Начато источником, результат не подтверждён",
  [S.UNKNOWN]:"Результат неизвестен — требуется сверка",
  [S.CONFIRMED]:"Подтверждено источником",
  [S.REJECTED]:"Источник подтвердил отказ",
  [S.CANCELLED]:"Локальная заявка отменена",
};
type Refresh=()=>Promise<unknown>;

function utcInput(time:ExternalCalendarTime|undefined):string{
  return time?new Date(Number(time.utcSeconds)*1000).toISOString().slice(0,19):"";
}
function sourceInstant(utc:string,timezone:string):{utcSeconds:bigint;offsetMinutes:number;timezone:string}{
  if(!utc)throw Error("Укажите время.");
  const ms=Date.parse(utc+"Z");
  if(!Number.isFinite(ms))throw Error("Некорректное время UTC.");
  const offset=new Intl.DateTimeFormat("en",{timeZone:timezone,timeZoneName:"longOffset"})
    .formatToParts(new Date(ms)).find(part=>part.type==="timeZoneName")?.value;
  if(offset==="GMT")return {utcSeconds:BigInt(ms/1000),offsetMinutes:0,timezone};
  const match=offset?.match(/^GMT([+-])(\d{2}):(\d{2})$/);
  if(!match)throw Error("Смещение источника не определено.");
  return {utcSeconds:BigInt(ms/1000),offsetMinutes:(match[1]==="-"?-1:1)*(Number(match[2])*60+Number(match[3])),timezone};
}

function ChangeComposer({event,source,refresh}:{event:ExternalCalendarEvent;source:ExternalCalendarSource;refresh:Refresh}){
  const snapshot=event.snapshot?.value;
  const schedule=snapshot?.case==="schedule"?snapshot.value:undefined;
  const [id,setId]=useState(newId);
  const [kind,setKind]=useState<"move"|"cancel">("move");
  const [start,setStart]=useState(()=>utcInput(schedule?.start));
  const [end,setEnd]=useState(()=>utcInput(schedule?.end));
  const mutation=useMutation({storageKey:"crm.calendar.change.queue.v1:"+source.sourceId+":"+encodeURIComponent(event.externalEventId),readOnlyRecovery:true,lookup,refresh});
  const disabled=mutation.busy||mutation.pending||!source.enabled;
  const valid=kind==="cancel"||!!start&&!!end&&end>start;
  if(!schedule||!schedule.start||!schedule.end)return null;
  const scheduleStart=schedule.start,scheduleEnd=schedule.end;
  return <Card title="Запросить изменение">
    <p>Заявка не изменяет внешнее событие до подтверждения источником. Участники остаются прежними.</p>
    <form className={styles.settingsForm} onSubmit={eventForm=>{
      eventForm.preventDefault();if(disabled||!valid)return;
      void mutation.runIntent(()=>{
        const desired:NonNullable<Parameters<typeof api.externalCalendar.queueExternalCalendarChange>[0]["desired"]>=kind==="cancel"?{value:{case:"cancellation",value:{}}}:{value:{case:"schedule",value:{
          start:sourceInstant(start,scheduleStart.timezone),end:sourceInstant(end,scheduleEnd.timezone),
          participantSourceIds:schedule.participantSourceIds,
        }}};
        return prepareMutation((input:Parameters<typeof api.externalCalendar.queueExternalCalendarChange>[0])=>api.externalCalendar.queueExternalCalendarChange(input),{
          sourceId:source.sourceId,externalEventId:event.externalEventId,intentId:id,
          baseProviderRevision:event.providerRevision,sourceVersion:source.version,desired,
          precondition:{idempotencyKey:mutation.key},
        },source.sourceId);
      },async()=>{setId(newId());await refresh();});
    }}>
      <label>Действие<select aria-label="Изменение внешнего события" value={kind} disabled={disabled}
        onChange={e=>{setKind(e.target.value==="cancel"?"cancel":"move");mutation.changed();}}>
        <option value="move">Перенести событие</option><option value="cancel">Отменить событие</option>
      </select></label>
      {kind==="move"&&<>
        <p>Ввод в UTC исключает неоднозначность при смене часового пояса. Часовой пояс источника: {scheduleStart.timezone}.</p>
        <label>Начало (UTC)<input type="datetime-local" step="1" required value={start} disabled={disabled}
          onChange={e=>{setStart(e.target.value);mutation.changed();}}/></label>
        <label>Окончание (UTC)<input type="datetime-local" step="1" required value={end} disabled={disabled}
          onChange={e=>{setEnd(e.target.value);mutation.changed();}}/></label>
      </>}
      <Button type="submit" disabled={disabled||!valid}>Создать заявку на изменение</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function ChangeControl({item,refresh}:{item:ExternalCalendarChangeIntent;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.calendar.change.transition.v1:"+item.sourceId+":"+item.intentId,readOnlyRecovery:true,lookup,refresh});
  const cancel=item.state===S.QUEUED,unknown=item.state===S.STARTED;
  if(!cancel&&!unknown)return <MutationNotice state={mutation}/>;
  return <>
    <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.externalCalendar.transitionExternalCalendarChange>[0])=>api.externalCalendar.transitionExternalCalendarChange(input),{
        sourceId:item.sourceId,intentId:item.intentId,
        transition:cancel?{case:"cancel",value:{}}:{case:"markUnknown",value:{}},
        precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },item.sourceId),refresh);
    }}>{cancel?"Отменить локальную заявку":"Отметить неизвестный результат"}</Button>
    <MutationNotice state={mutation}/>
  </>;
}

export function CalendarChanges({event,source,admin,refresh}:{event:ExternalCalendarEvent;source:ExternalCalendarSource|undefined;admin:boolean;refresh:Refresh}){
  const [cursor,setCursor]=useState("");
  const changes=useQuery(useCallback((signal:AbortSignal)=>api.externalCalendar.listExternalCalendarChanges({
    sourceId:event.sourceId,externalEventId:event.externalEventId,page:{pageSize:25,pageToken:cursor},
  },{signal}),[event.sourceId,event.externalEventId,cursor]));
  const reload=useCallback(async()=>{await Promise.all([changes.reload(),refresh()]);},[changes.reload,refresh]);
  return <>
    <Card title="Заявки на изменение">
      <QueryNotice query={changes}/>
      <Button variant="secondary" onClick={()=>{void reload();}}>Сверить сохранённые результаты</Button>
      <ul className={styles.dialogs}>{!changes.error&&!changes.busy&&!changes.stale&&changes.data?.intents.map(item=><li key={item.intentId}>
        <strong>{labels[item.state]??"Неизвестное состояние"}</strong>
        <p>{item.desired?.value.case==="cancellation"?"Отмена":"Перенос"} · исходная ревизия {item.baseProviderRevision.toString()}</p>
        {item.desired?.value.case==="schedule"&&<p>{utcInput(item.desired.value.value.start).replace("T"," ")} — {utcInput(item.desired.value.value.end).replace("T"," ")} UTC</p>}
        {item.state===S.UNKNOWN&&<p>Повторная отправка запрещена. Требуется ответ исходного источника.</p>}
        {admin&&<ChangeControl item={item} refresh={reload}/>}
      </li>)}</ul>
      {!changes.error&&!changes.busy&&changes.data?.intents.length===0&&<p>Нет заявок.</p>}
      <Paging next={changes.data?.pageInfo?.nextPageToken??""} busy={changes.busy}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(changes.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {admin&&source&&source.enabled&&event.snapshot?.value.case==="schedule"&&
      <ChangeComposer key={event.providerRevision.toString()+":"+source.version.toString()} event={event} source={source} refresh={reload}/>}
  </>;
}

type Choice={id:string;label:string;href:string};
function ActivityPicker({kind,select}:{kind:"task"|"interaction";select:(id:string)=>void}){
  const [cursor,setCursor]=useState("");
  const [input,setInput]=useState("");
  const [search,setSearch]=useState("");
  const [picked,setPicked]=useState("");
  const query=useQuery(useCallback(async(signal:AbortSignal):Promise<{items:Choice[];next:string}>=>{
    if(kind==="task"){
      const result=await api.tasks.listTasks({search,page:{pageSize:25,pageToken:cursor}},{signal});
      return {items:result.tasks.map(item=>({id:item.taskId,label:item.subject+" · "+(result.accountNames[item.accountId]??"Клиент"),href:taskHref(item.taskId,item.accountId)})),next:result.pageInfo?.nextPageToken??""};
    }
    const result=await api.interactions.listInteractions({recentAcrossAccounts:true,page:{pageSize:25,pageToken:cursor}},{signal});
    return {items:result.interactions.map(item=>({id:item.interactionId,label:item.text.slice(0,90)+" · "+(result.accountNames[item.accountId]??"Клиент"),href:automationHref(item.interactionId)})),next:result.pageInfo?.nextPageToken??""};
  },[kind,search,cursor]));
  const choose=(id:string)=>{setPicked(id);select(id);};
  return <>
    {kind==="task"&&<form className={styles.search} onSubmit={e=>{e.preventDefault();setSearch(input.trim());setCursor("");choose("");}}>
      <input aria-label="Поиск задачи для связи" value={input} maxLength={120} onChange={e=>setInput(e.target.value)}/>
      <Button type="submit" variant="secondary">Найти задачу</Button>
    </form>}
    <QueryNotice query={query}/>
    <label>{kind==="task"?"Задача":"Взаимодействие"}<select aria-label="Выберите связанную запись" value={picked}
      disabled={query.busy||query.stale||!!query.error} onChange={e=>choose(e.target.value)}>
      <option value="">Выберите запись</option>
      {query.data?.items.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
    </select></label>
    <Paging next={query.data?.next??""} busy={query.busy} onFirst={()=>{setCursor("");choose("");}}
      onNext={()=>{setCursor(query.data?.next??"");choose("");}}/>
  </>;
}

export function CalendarActivityLink({event,admin}:{event:ExternalCalendarEvent;admin:boolean}){
  const sourceId=event.sourceId,externalEventId=event.externalEventId;
  const link=useQuery(useCallback((signal:AbortSignal)=>api.externalCalendar.getExternalCalendarActivityLink({
    sourceId,externalEventId,
  },{signal}),[sourceId,externalEventId]));
  const target=link.data?.link?.target;
  const detail=useQuery(useCallback(async(signal:AbortSignal):Promise<Choice|undefined>=>{
    if(target?.case==="taskId"){
      const result=await api.tasks.getTask({taskId:target.value},{signal});
      const item=result.task;
      return item?{id:item.taskId,label:item.subject,href:taskHref(item.taskId,item.accountId)}:undefined;
    }
    if(target?.case==="interactionId"){
      const result=await api.interactions.getInteraction({interactionId:target.value},{signal});
      const item=result.interaction;
      return item?{id:item.interactionId,label:item.text.slice(0,120),href:automationHref(item.interactionId)}:undefined;
    }
    return undefined;
  },[target?.case,target?.value]));
  const [kind,setKind]=useState<"task"|"interaction">("task");
  const [id,setId]=useState("");
  const mutation=useMutation({storageKey:"crm.calendar.activity.link.v1:"+sourceId+":"+encodeURIComponent(externalEventId),readOnlyRecovery:true,lookup,refresh:link.reload});
  const disabled=mutation.busy||mutation.pending||link.busy||link.stale||!!link.error;
  const save=(clear:boolean)=>{
    if(disabled||(!clear&&!id))return;
    const version=link.data?.version??0n;
    void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.externalCalendar.setExternalCalendarActivityLink>[0])=>api.externalCalendar.setExternalCalendarActivityLink(input),{
      sourceId,externalEventId,
      ...(clear?{}:{link:{target:kind==="task"?{case:"taskId",value:id}:{case:"interactionId",value:id}}}),
      precondition:{idempotencyKey:mutation.key,...(version>0n?{expectedVersion:version}:{})},
    },sourceId),async()=>{setId("");await link.reload();});
  };
  return <Card title="Связь с CRM">
    <QueryNotice query={link}/>
    <QueryNotice query={detail}/>
    {!link.error&&!link.busy&&!link.stale&&!detail.error&&!detail.busy&&!detail.stale&&detail.data&&
      <p><a href={detail.data.href}>{detail.data.label}</a></p>}
    {!link.error&&!link.busy&&!target&&<p>Событие не связано с задачей или взаимодействием.</p>}
    {admin&&<>
      <label>Тип связи<select aria-label="Тип связи календаря" value={kind} disabled={disabled}
        onChange={e=>{setKind(e.target.value==="interaction"?"interaction":"task");setId("");mutation.changed();}}>
        <option value="task">Задача</option><option value="interaction">Взаимодействие</option>
      </select></label>
      <ActivityPicker key={kind+":"+String(link.data?.version??0n)} kind={kind} select={value=>{setId(value);mutation.changed();}}/>
      <Button disabled={disabled||!id} onClick={()=>save(false)}>Связать событие</Button>
      {target&&<Button variant="secondary" disabled={disabled} onClick={()=>save(true)}>Удалить связь</Button>}
      <MutationNotice state={mutation}/>
    </>}
  </Card>;
}
