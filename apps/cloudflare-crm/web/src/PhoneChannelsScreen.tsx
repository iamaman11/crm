import {useCallback,useState} from "react";
import {Button,Card,FeedbackPanel,PageHeader} from "@ultimate-crm/ui";
import {PhoneChannel as C,PhoneDirection as D,SmsProviderStatus as S,CallProviderStatus as K,PhoneObservationDisposition as E,MemberRole,
  type PhoneSource,type PhoneRecord,type PhoneTimelineEntry} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {telegramHref,phoneHref,serviceHref,type PhoneSelection} from "./routes";
import {allQueues} from "./supportQueueCatalog";
import {SourceIntakeEditor} from "./SourceIntakeEditor";
import {navigateTo} from "./navigation";
import styles from "./TelegramScreen.module.css";
import {GroupParticipantLink} from "./GroupParticipantLink";
import {CallMedia} from "./CallMedia";
import {SmsGrants,PhoneThreadControls,SmsReplyItem,SmsReplyComposer,PhoneCaseLink,PhoneReadMarker} from "./SmsReplies";

const smsLabels:Partial<Record<S,string>>={
  [S.ACCEPTED]:"Принято провайдером",[S.DELIVERED]:"Доставлено",[S.READ]:"Прочитано",
  [S.BOUNCED]:"Не доставлено",[S.FAILED]:"Ошибка доставки",
};
const callLabels:Partial<Record<K,string>>={
  [K.RINGING]:"Звонит",[K.ANSWERED]:"Отвечен",[K.ENDED]:"Завершён",[K.NO_ANSWER]:"Без ответа",
};
const evidenceLabels:Partial<Record<E,string>>={
  [E.ADVANCE]:"Принято",[E.REPLAY]:"Повтор",[E.OLDER]:"Запоздалое событие",[E.CONFLICT]:"Конфликт",
};
const channel=(value:C)=>value===C.SMS?"SMS":value===C.TELEPHONY?"Телефония":"Неизвестный канал";
const time=(n:bigint)=>new Date(Number(n/1000000n)).toLocaleString("ru");
type Refresh=()=>Promise<unknown>;

async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.phoneChannels.getPhoneMutationReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function SourceEditor({refresh}:{refresh:Refresh}){
  const [id,setId]=useState(newId);
  const [kind,setKind]=useState<C>(C.SMS);
  const [label,setLabel]=useState("");
  const [adapter,setAdapter]=useState("");
  const [intakeQueue,setIntakeQueue]=useState("");
  const queues=useQuery(useCallback(allQueues,[]));
  const members=useQuery(useCallback(allMembers,[]));
  const services=members.data?.filter(item=>item.active&&item.role===MemberRole.ADMIN&&item.email.startsWith("service:"))??[];
  const mutation=useMutation({storageKey:"crm.phone.source.create.v1",readOnlyRecovery:true,lookup,refresh});
  const disabled=mutation.busy||mutation.pending;
  return <Card title="Добавить источник SMS или звонков">
    <p>Выберите существующий авторизованный сервис. Настройка не подключает оператора связи автоматически.</p>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();
      if(disabled||!label.trim()||!services.some(item=>item.email===adapter)||
        (intakeQueue&&(queues.busy||queues.stale||queues.error||!queues.data?.some(item=>item.active&&item.queueId===intakeQueue))))return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.registerPhoneSource>[0])=>api.phoneChannels.registerPhoneSource(input),{
        sourceId:id,channel:kind,label:label.trim(),adapterIdentity:adapter,...(intakeQueue?{autoCaseQueueId:intakeQueue}:{}),precondition:{idempotencyKey:mutation.key},
      },id),async()=>{setId(newId());setLabel("");setAdapter("");setIntakeQueue("");await refresh();});
    }}>
      <label>Канал<select value={kind} disabled={disabled} onChange={event=>{setKind(event.target.value===String(C.TELEPHONY)?C.TELEPHONY:C.SMS);mutation.changed();}}>
        <option value={C.SMS}>SMS</option><option value={C.TELEPHONY}>Телефония</option>
      </select></label>
      <label>Название источника<input required maxLength={120} value={label} disabled={disabled}
        onChange={event=>{setLabel(event.target.value);mutation.changed();}}/></label>
      <label>Авторизованный источник<select required value={adapter} disabled={disabled||members.busy||members.stale||!!members.error}
        onChange={event=>{setAdapter(event.target.value);mutation.changed();}}>
        <option value="">Выберите сервис</option>
        {services.map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <QueryNotice query={queues}/>
      <label>Автоматическое создание обращений<select value={intakeQueue} disabled={disabled||queues.busy||queues.stale||!!queues.error}
        onChange={event=>{setIntakeQueue(event.target.value);mutation.changed();}}>
        <option value="">Не создавать автоматически</option>
        {queues.data?.filter(item=>item.active).map(item=><option key={item.queueId} value={item.queueId}>{item.name}</option>)}
      </select></label>
      <p>Одно обращение на входящее SMS или звонок участника с подтверждённым контактом CRM.</p>
      <Button type="submit" disabled={disabled||!label.trim()||!adapter||!!intakeQueue&&(queues.busy||queues.stale||!!queues.error)}>Добавить источник</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function SourceControl({source,refresh}:{source:PhoneSource;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.phone.source.toggle.v1:"+source.sourceId,readOnlyRecovery:true,lookup,refresh});
  return <>
    <p>{channel(source.channel)} · {source.enabled?"Приём разрешён":"Приём остановлен"}</p>
    <p>Автоматическое создание обращений: {source.autoCaseQueueId??"отключено"}</p>
    <SourceIntakeEditor key={source.version.toString()} queueId={source.autoCaseQueueId}
      locked={mutation.busy||mutation.pending} onChange={()=>mutation.changed()} onSave={queue=>{
        void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.setPhoneSourceEnabled>[0])=>api.phoneChannels.setPhoneSourceEnabled(input),{
          sourceId:source.sourceId,enabled:source.enabled,autoCaseQueueId:queue,
          precondition:{idempotencyKey:mutation.key,expectedVersion:source.version},
        },source.sourceId),refresh);
      }}/>
    <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.setPhoneSourceEnabled>[0])=>api.phoneChannels.setPhoneSourceEnabled(input),{
        sourceId:source.sourceId,enabled:!source.enabled,precondition:{idempotencyKey:mutation.key,expectedVersion:source.version},
      },source.sourceId),refresh);
    }}>{source.enabled?"Остановить приём событий":"Разрешить приём событий"}</Button>
    <MutationNotice state={mutation}/>
  </>;
}

function Evidence({threadId,recordId}:{threadId:string;recordId:string}){
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.listPhoneEventEvidence({threadId,recordId,page:{pageSize:25,pageToken:cursor}},{signal}),[threadId,recordId,cursor]));
  return <>
    <QueryNotice query={query}/>
    <ul className={styles.dialogs}>{!query.busy&&!query.error&&!query.stale&&query.data?.events.map(event=><li key={event.providerEventId}>
      <strong>{evidenceLabels[event.disposition]??"Неизвестное состояние"}</strong>
      <p>{event.status.case==="sms"?smsLabels[event.status.value]:event.status.case==="call"?callLabels[event.status.value]:"Неизвестный статус"}</p>
      <small>{time(event.occurredAtUnixNanos)} · ревизия {event.providerRevision.toString()}</small>
      <p>Участник по данным источника: {event.observedParticipantSourceId}</p>
    </li>)}</ul>
    {!query.busy&&!query.error&&query.data?.events.length===0&&<p>Событий нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")}
      onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
  </>;
}
function RecordItem({record,admin}:{record:PhoneRecord;admin:boolean}){
  const [open,setOpen]=useState(false);
  const value=record.value;
  return <div className={styles.bubble}>
    <strong>{record.direction===D.INBOUND?"Входящее":record.direction===D.OUTBOUND?"Исходящее":"Неизвестное направление"} · {value.case==="sms"?"SMS":"Звонок"}</strong>
    <p role="status">{value.case==="sms"?smsLabels[value.value.status]:value.case==="call"?callLabels[value.value.status]:"Неизвестное состояние"}</p>
    {value.case==="sms"&&<p>{value.value.body??"Текст не получен от источника."}</p>}
    {value.case==="call"&&<p>Отображается наблюдаемый статус звонка, а не его содержание.</p>}
    <small>Последнее принятое событие: {time(record.occurredAtUnixNanos)}</small>
    <p>Участник по данным источника: {record.observedParticipantSourceId}</p>
    {record.autoCaseId&&<p><a href={serviceHref({caseId:record.autoCaseId})}>Автоматически созданное обращение</a></p>}
    {record.hasConflict&&<p role="status">Есть противоречивые события источника — требуется сверка.</p>}
    <Button variant="secondary" onClick={()=>setOpen(v=>!v)}>{open?"Скрыть события":"История статусов"}</Button>
    {open&&<Evidence threadId={record.threadId} recordId={record.recordId}/>}
    {value.case==="call"&&value.value.status===K.ENDED&&<CallMedia threadId={record.threadId} recordId={record.recordId} admin={admin}/>}
  </div>;
}

function CorrelatedObservation({record,originalBody}:{record:PhoneRecord;originalBody:string|undefined}){
  const [open,setOpen]=useState(false);
  const value=record.value;
  if(value.case!=="sms")return <p>Неподходящий тип наблюдения источника.</p>;
  const differs=value.value.body!==undefined&&originalBody!==undefined&&value.value.body!==originalBody;
  return <section aria-label="Подтверждённое наблюдение SMS">
    <p>Статус провайдера: {smsLabels[value.value.status]??"Неизвестный статус"}</p>
    <small>Наблюдение: {time(record.occurredAtUnixNanos)}</small>
    {differs&&<><p role="status">Текст провайдера отличается от исходного ответа.</p><p>{value.value.body}</p></>}
    {record.hasConflict&&<p role="status">Есть противоречивые события источника — требуется сверка.</p>}
    <Button variant="secondary" onClick={()=>setOpen(v=>!v)}>{open?"Скрыть события":"История статусов"}</Button>
    {open&&<Evidence threadId={record.threadId} recordId={record.recordId}/>}
  </section>;
}
function TimelineItem({entry,identity,admin,refresh}:{entry:PhoneTimelineEntry;identity:string;admin:boolean;refresh:Refresh}){
  const value=entry.value;
  if(value.case==="observation")return <RecordItem record={value.value} admin={admin}/>;
  if(value.case==="smsReply"&&value.value.reply)return <SmsReplyItem item={value.value.reply} identity={identity} admin={admin} refresh={refresh}>
    {value.value.providerObservation&&<CorrelatedObservation record={value.value.providerObservation} originalBody={value.value.reply.body}/>}
  </SmsReplyItem>;
  return <p>Неизвестная запись.</p>;
}

function ThreadDetail({sourceId,threadId,recordId,refresh,identity,admin}:{sourceId:string;threadId:string;recordId:string;refresh:Refresh;identity:string;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const detail=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.getPhoneThread({threadId},{signal}),[threadId]));
  const query=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.listPhoneTimeline({threadId,page:{pageSize:25,pageToken:cursor}},{signal}),[threadId,cursor]));
  const hit=useQuery(useCallback((signal:AbortSignal)=>recordId?
    api.phoneChannels.listPhoneTimeline({threadId,entryId:recordId,page:{pageSize:1}},{signal}):Promise.resolve(undefined),
  [threadId,recordId]));
  const thread=!detail.busy&&!detail.error&&!detail.stale&&detail.data?.thread?.sourceId===sourceId?detail.data.thread:undefined;
  const reload=useCallback(async()=>{await Promise.all([detail.reload(),query.reload(),hit.reload(),refresh()]);},[detail.reload,query.reload,hit.reload,refresh]);
  return <Card title="История SMS и звонков">
    <QueryNotice query={detail}/>
    {thread&&<>
      <p>{channel(thread.channel)} · {thread.groupConversation?"Групповой диалог":"Участник источника: "+thread.participantSourceId}</p>
      {!thread.sourceEnabled&&<p>Приём событий остановлен. История сохранена.</p>}
      <PhoneThreadControls thread={thread} admin={admin} refresh={reload}/>
      {!thread.groupConversation&&<PhoneCaseLink thread={thread} admin={admin} refresh={reload}/>}
      <PhoneReadMarker thread={thread} refresh={reload}/>
      {thread.groupConversation&&!query.busy&&!query.error&&!query.stale&&[...new Map([...(query.data?.entries??[]),...(!hit.busy&&!hit.error&&!hit.stale?hit.data?.entries??[]:[])].flatMap(item=>item.value.case==="observation"?[[item.value.value.observedParticipantSourceId,item.value.value] as const]:[])).values()].map(item=><GroupParticipantLink key={item.observedParticipantSourceId} channel="phone" threadId={thread.threadId} version={thread.version} participant={item.observedParticipantSourceId} partyId={item.linkedPartyId} contactPointId={item.linkedContactPointId} caseId={item.linkedCaseId} {...(thread.channel===C.SMS?{smsAllowed:item.canQueueAddressedReply}:{})} admin={admin} refresh={reload}/>)}
      <Button variant="secondary" onClick={()=>{void reload().catch(()=>{});}}>Обновить историю</Button>
      {recordId&&<section aria-label="Найденное сообщение"><h3>Найденное сообщение</h3><QueryNotice query={hit}/>
        {!hit.busy&&!hit.error&&!hit.stale&&hit.data?.entries.map(item=><TimelineItem key={item.entryId} entry={item} identity={identity} admin={admin} refresh={reload}/>)}
        {!hit.busy&&!hit.error&&hit.data?.entries.length===0&&<p>Сообщение недоступно.</p>}</section>}
      <section aria-label="Записи диалога" aria-busy={query.busy||!!recordId&&hit.busy}>
        <h3>Записи диалога</h3><p>По времени события или постановки ответа в очередь.</p><QueryNotice query={query}/>
        {/* The exact read resolves provider aliases to canonical entry IDs. Wait
            before mounting history rows so a selected record cannot move between
            two component instances while the user is opening its controls. */}
        {(!recordId||!hit.busy)&&!query.busy&&!query.error&&!query.stale&&query.data?.entries.filter(item=>!hit.data?.entries.some(found=>found.entryId===item.entryId)).map(item=><TimelineItem key={item.entryId} entry={item} identity={identity} admin={admin} refresh={reload}/>)}
        {!query.busy&&!query.error&&query.data?.entries.length===0&&<p>Нет наблюдаемых записей.</p>}
        <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy||!!recordId&&hit.busy} onFirst={()=>setCursor("")}
          onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
      </section>
      {thread.channel===C.SMS&&!thread.groupConversation&&<SmsReplyComposer thread={thread} refresh={reload}/>}
    </>}
    {!detail.busy&&!thread&&<p>Диалог недоступен по текущим правам.</p>}
  </Card>;
}
function ThreadList({selection,admin,identity}:{selection:PhoneSelection;admin:boolean;identity:string}){
  const {sourceId,threadId,recordId}=selection;
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.listPhoneThreads({sourceId,page:{pageSize:25,pageToken:cursor}},{signal}),[sourceId,cursor]));
  return <>
    <Card title="Диалоги источника">
      <QueryNotice query={query}/>
      <ul className={styles.dialogs}>{!query.busy&&!query.error&&!query.stale&&query.data?.threads.map(item=><li key={item.threadId}>
        <a href={phoneHref({sourceId,threadId:item.threadId})} aria-current={threadId===item.threadId?"page":undefined}>
          <strong>{item.groupConversation?"Групповой диалог "+item.providerThreadId:"Участник "+item.participantSourceId}</strong><small>{channel(item.channel)} · {time(item.lastActivityUnixNanos)}{item.unread?" · Новые входящие":""}</small>
        </a>
      </li>)}</ul>
      {!query.busy&&!query.error&&query.data?.threads.length===0&&<p>Нет наблюдаемых диалогов.</p>}
      <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")}
        onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {threadId&&<ThreadDetail key={threadId+":"+recordId} sourceId={sourceId} threadId={threadId} recordId={recordId} refresh={query.reload} admin={admin} identity={identity}/>}
  </>;
}

export function PhoneChannelsScreen({selection}:{selection:PhoneSelection}){
  const {sourceId,manage}=selection;
  const [cursor,setCursor]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!!me.data?.active&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email)&&!me.stale&&!me.error;
  const query=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.listPhoneSources({page:{pageSize:50,pageToken:cursor}},{signal}),[cursor]));
  const exact=useQuery(useCallback((signal:AbortSignal)=>sourceId?
    api.phoneChannels.listPhoneSources({sourceId,page:{pageSize:1}},{signal}):Promise.resolve(undefined),[sourceId]));
  const selected=!exact.busy&&!exact.error&&!exact.stale?exact.data?.sources[0]:undefined;
  const refresh=useCallback(async()=>{await Promise.all([query.reload(),exact.reload()]);},[query.reload,exact.reload]);
  return <>
    <PageHeader title="SMS и звонки" description="Наблюдаемые события и статусы источников" actions={<>
      <Button variant="secondary" onClick={()=>navigateTo(telegramHref({inbox:true}))}>К общему Inbox</Button>
      {admin&&<Button variant="secondary" onClick={()=>navigateTo(phoneHref({sourceId,manage:!manage}))}>{manage?"К диалогам":"Настройки источников"}</Button>}
    </>}/>
    <FeedbackPanel tone="warning" title="Внешний транспорт не подтверждён">Отображаются сохранённые наблюдения. Реальные SMS и звонки не инициируются этим экраном.</FeedbackPanel>
    <QueryNotice query={me}/>
    {manage&&admin&&<SourceEditor refresh={refresh}/>}
    {manage&&!admin&&!me.busy&&<p>Управление источниками доступно администратору.</p>}
    <div className={styles.layout}>
      <Card title="Источники">
        <QueryNotice query={query}/>
        <ul className={styles.dialogs}>{!query.busy&&!query.error&&!query.stale&&query.data?.sources.map(item=><li key={item.sourceId}>
          <a href={phoneHref({sourceId:item.sourceId,manage})} aria-current={sourceId===item.sourceId?"page":undefined}>
            <strong>{item.label}</strong><small>{channel(item.channel)} · {item.enabled?"Приём разрешён":"Приём остановлен"}</small>
          </a>
        </li>)}</ul>
        {!query.busy&&!query.error&&query.data?.sources.length===0&&<p>Источники не настроены.</p>}
        <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")}
          onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
      <div>
        {!sourceId&&<FeedbackPanel tone="warning" title="Выберите источник"/>}
        {sourceId&&<QueryNotice query={exact}/>}
        {manage&&admin&&selected&&<><Card title={selected.label}><SourceControl key={sourceId} source={selected} refresh={refresh}/></Card>{selected.channel===C.SMS&&<SmsGrants key={sourceId} sourceId={sourceId}/>}</>}
        {!manage&&sourceId&&<ThreadList key={sourceId} selection={selection} admin={admin} identity={me.data?.email??""}/>}
      </div>
    </div>
  </>;
}
