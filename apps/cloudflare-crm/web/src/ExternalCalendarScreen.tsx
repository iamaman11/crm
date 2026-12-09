import {useCallback,useState} from "react";
import {Button,Card,FeedbackPanel,PageHeader} from "@ultimate-crm/ui";
import {ExternalCalendarObservationDisposition,MemberRole,
  type ExternalCalendarEvent,type ExternalCalendarSource,type ExternalCalendarTime} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {externalCalendarHref,type ExternalCalendarSelection} from "./routes";
import styles from "./TelegramScreen.module.css";
import {CalendarChanges,CalendarActivityLink} from "./ExternalCalendarChanges";

const dispositionLabels:Partial<Record<ExternalCalendarObservationDisposition,string>>={
  [ExternalCalendarObservationDisposition.ADVANCE]:"Принято",
  [ExternalCalendarObservationDisposition.REPLAY]:"Повтор",
  [ExternalCalendarObservationDisposition.OLDER]:"Устаревшее наблюдение",
  [ExternalCalendarObservationDisposition.CONFLICT]:"Конфликт — требуется сверка",
};

function localTime(time:ExternalCalendarTime|undefined):string{
  if(!time)return "—";
  // Render the verified source-local wall clock, not the browser timezone.
  const instant=new Date((Number(time.utcSeconds)+time.offsetMinutes*60)*1000);
  const local=new Intl.DateTimeFormat("ru",{dateStyle:"medium",timeStyle:"short",timeZone:"UTC"}).format(instant);
  const sign=time.offsetMinutes<0?"−":"+";
  const minutes=Math.abs(time.offsetMinutes);
  const offset=sign+String(Math.floor(minutes/60)).padStart(2,"0")+":"+String(minutes%60).padStart(2,"0");
  return local+" · "+time.timezone+" (UTC"+offset+")";
}

function EventSummary({event}:{event:ExternalCalendarEvent}){
  const value=event.snapshot?.value;
  return <>
    <p>Ревизия источника: {event.providerRevision.toString()}</p>
    {value?.case==="cancellation"?<p role="status">Отменено внешним источником</p>:
      value?.case==="schedule"?<>
        <p>Начало: {localTime(value.value.start)}</p>
        <p>Окончание: {localTime(value.value.end)}</p>
        <p>Участников источника: {value.value.participantSourceIds.length}</p>
      </>:<p>Состояние не подтверждено</p>}
  </>;
}

async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.externalCalendar.getExternalCalendarMutationReceipt({idempotencyKey:key},{signal});
  return result.sourceId===resourceId?result.confirmedMutation:undefined;
}

function SourceEditor({refresh}:{refresh:()=>Promise<unknown>}){
  const members=useQuery(useCallback(allMembers,[]));
  const [id,setId]=useState(newId);
  const [label,setLabel]=useState("");
  const [adapter,setAdapter]=useState("");
  const mutation=useMutation({storageKey:"crm.calendar.register.pending.v1",readOnlyRecovery:true,lookup,refresh});
  const disabled=mutation.busy||mutation.pending;
  const services=members.data?.filter(item=>item.active&&item.role===MemberRole.ADMIN&&item.email.startsWith("service:"))??[];
  return <Card title="Добавить источник внешнего календаря">
    <p>Выберите существующую авторизованную сервисную учётную запись. Это локальная настройка, не подключение провайдера.</p>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();
      if(disabled||!label.trim()||!services.some(item=>item.email===adapter))return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.externalCalendar.registerExternalCalendarSource>[0])=>api.externalCalendar.registerExternalCalendarSource(input),{
        sourceId:id,label:label.trim(),adapterIdentity:adapter,precondition:{idempotencyKey:mutation.key}
      },id),async()=>{setId(newId());setLabel("");setAdapter("");await refresh();});
    }}>
      <label>Название источника<input aria-label="Название источника" required maxLength={120} value={label}
        disabled={disabled} onChange={event=>{setLabel(event.target.value);mutation.changed();}}/></label>
      <label>Сервисная учётная запись<select aria-label="Сервисная учётная запись" required value={adapter}
        disabled={disabled||members.busy||members.stale||!!members.error}
        onChange={event=>{setAdapter(event.target.value);mutation.changed();}}>
        <option value="">Выберите источник</option>
        {services.map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      {!members.busy&&!members.error&&services.length===0&&<p>Нет авторизованного сервиса. Внешний обмен недоступен.</p>}
      <Button type="submit" disabled={disabled||!label.trim()||!adapter}>Добавить источник</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function SourceControl({source,refresh}:{source:ExternalCalendarSource;refresh:()=>Promise<unknown>}){
  const mutation=useMutation({storageKey:"crm.calendar.source.pending.v1:"+source.sourceId,readOnlyRecovery:true,lookup,refresh});
  return <>
    <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.externalCalendar.setExternalCalendarSourceEnabled>[0])=>api.externalCalendar.setExternalCalendarSourceEnabled(input),{
        sourceId:source.sourceId,enabled:!source.enabled,precondition:{idempotencyKey:mutation.key,expectedVersion:source.version}
      },source.sourceId),refresh);
    }}>{source.enabled?"Остановить приём наблюдений":"Разрешить приём наблюдений"}</Button>
    <MutationNotice state={mutation}/>
  </>;
}

function EventDetail({sourceId,eventId,source,admin}:{sourceId:string;eventId:string;source:ExternalCalendarSource|undefined;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const event=useQuery(useCallback((signal:AbortSignal)=>api.externalCalendar.getExternalCalendarEvent({
    sourceId,externalEventId:eventId
  },{signal}),[sourceId,eventId]));
  const history=useQuery(useCallback((signal:AbortSignal)=>api.externalCalendar.listExternalCalendarObservations({
    sourceId,externalEventId:eventId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[sourceId,eventId,cursor]));
  const refresh=useCallback(async()=>{await Promise.all([event.reload(),history.reload()]);},[event.reload,history.reload]);
  const selected=!event.error&&!event.busy&&!event.stale?event.data?.event:undefined;
  return <><Card title="Событие внешнего календаря">
    <QueryNotice query={event}/>
    {!event.error&&!event.busy&&!event.stale&&event.data?.event&&<EventSummary event={event.data.event}/>}
    <Button variant="secondary" onClick={()=>{void refresh();}}>Обновить наблюдения</Button>
    <h3>История наблюдений</h3>
    <QueryNotice query={history}/>
    <ul className={styles.dialogs}>{!history.error&&!history.busy&&!history.stale&&history.data?.observations.map(item=>item.event&&
      <li key={item.event.observationId}><strong>{dispositionLabels[item.disposition]??"Неизвестное состояние"}</strong>
        <EventSummary event={item.event}/></li>)}</ul>
    <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(history.data?.pageInfo?.nextPageToken??"")}/>
  </Card>
    {selected&&<><CalendarActivityLink event={selected} admin={admin}/><CalendarChanges event={selected} source={source} admin={admin} refresh={refresh}/></>}
  </>;
}

function SourceEvents({sourceId,eventId,source,admin}:{sourceId:string;eventId:string;source:ExternalCalendarSource|undefined;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const events=useQuery(useCallback((signal:AbortSignal)=>api.externalCalendar.listExternalCalendarEvents({
    sourceId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[sourceId,cursor]));
  return <>
    <Card title="Наблюдаемые события">
      <QueryNotice query={events}/>
      <ul className={styles.dialogs}>{!events.error&&!events.busy&&!events.stale&&events.data?.events.map(item=><li key={item.externalEventId}>
        <a href={externalCalendarHref(sourceId,item.externalEventId)} aria-current={item.externalEventId===eventId?"page":undefined}>
          {item.snapshot?.value.case==="cancellation"?"Отменённое событие":"Событие календаря"} · {item.externalEventId}
        </a><EventSummary event={item}/>
      </li>)}</ul>
      {!events.busy&&!events.error&&events.data?.events.length===0&&<p>Нет подтверждённых наблюдений источника.</p>}
      <Paging next={events.data?.pageInfo?.nextPageToken??""} busy={events.busy}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(events.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {eventId&&<EventDetail key={eventId} sourceId={sourceId} eventId={eventId} source={source} admin={admin}/>}
  </>;
}

export function ExternalCalendarScreen({selection}:{selection:ExternalCalendarSelection}){
  const {sourceId,eventId}=selection;
  const [cursor,setCursor]=useState("");
  const [settings,setSettings]=useState(false);
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!!me.data?.active&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email)&&!me.stale&&!me.error;
  const sources=useQuery(useCallback((signal:AbortSignal)=>api.externalCalendar.listExternalCalendarSources({
    page:{pageSize:50,pageToken:cursor}
  },{signal}),[cursor]));
  const sourceDetail=useQuery(useCallback((signal:AbortSignal)=>sourceId?
    api.externalCalendar.listExternalCalendarSources({sourceId,page:{pageSize:1}},{signal}):Promise.resolve(undefined),
  [sourceId]));
  const selected=(!sourceDetail.error&&!sourceDetail.busy&&!sourceDetail.stale)?sourceDetail.data?.sources[0]:undefined;
  const refreshSources=useCallback(async()=>{await Promise.all([sources.reload(),sourceDetail.reload()]);},[sources.reload,sourceDetail.reload]);
  return <>
    <PageHeader title="Внешний календарь" description="Наблюдения из настроенных источников. Внутренние задачи не изменяются."
      actions={admin&&<Button variant="secondary" onClick={()=>setSettings(value=>!value)}>{settings?"К календарю":"Настройки источников"}</Button>}/>
    <FeedbackPanel tone="warning" title="Внешний обмен не подтверждён">
      Включённый источник разрешает приём подписанных наблюдений. CRM не выполняет прямые запросы к календарным провайдерам.
    </FeedbackPanel>
    <QueryNotice query={me}/>
    {settings&&admin&&<SourceEditor refresh={sources.reload}/>}
    <div className={styles.layout}>
      <Card title="Источники">
        <QueryNotice query={sources}/>
        <ul className={styles.dialogs}>{!sources.error&&!sources.busy&&!sources.stale&&sources.data?.sources.map(item=><li key={item.sourceId}>
          <a href={externalCalendarHref(item.sourceId)} aria-current={item.sourceId===sourceId?"page":undefined}>
            <strong>{item.label}</strong><small>{item.enabled?"Приём разрешён":"Приём остановлен"}</small>
          </a>
        </li>)}</ul>
        {!sources.error&&!sources.busy&&sources.data?.sources.length===0&&<p>Источники не настроены.</p>}
        <Paging next={sources.data?.pageInfo?.nextPageToken??""} busy={sources.busy}
          onFirst={()=>setCursor("")} onNext={()=>setCursor(sources.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
      <div>
        {!sourceId&&<FeedbackPanel tone="warning" title="Выберите источник"/>}
        {sourceId&&<QueryNotice query={sourceDetail}/>}
        {sourceId&&!sourceDetail.busy&&!sourceDetail.error&&!selected&&<p>Источник недоступен.</p>}
        {settings&&admin&&selected&&<Card title={selected.label}>
          <SourceControl key={selected.sourceId} source={selected} refresh={refreshSources}/>
        </Card>}
        {sourceId&&<SourceEvents key={sourceId} sourceId={sourceId} eventId={eventId} source={selected} admin={admin}/>}
      </div>
    </div>
  </>;
}
