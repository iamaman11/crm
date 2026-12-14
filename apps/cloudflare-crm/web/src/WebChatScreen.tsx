import {useCallback,useState} from "react";
import {Button,Card,FeedbackPanel,PageHeader} from "@ultimate-crm/ui";
import {WebChatHandling,WebChatMessageOrigin,MemberRole,AttachmentAvailability,
  type WebChatSource,type WebChatThread,type WebChatTimelineEntry} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {telegramHref,webChatHref,serviceHref,type WebChatSelection} from "./routes";
import {allQueues} from "./supportQueueCatalog";
import {SourceIntakeEditor} from "./SourceIntakeEditor";
import {navigateTo} from "./navigation";
import styles from "./TelegramScreen.module.css";
import {GroupParticipantLink} from "./GroupParticipantLink";
import {WebChatGrants,WebChatParticipantLink,WebChatReplyItem,WebChatReplyComposer,WebChatCaseLink} from "./WebChatReplies";

const handling:Partial<Record<WebChatHandling,string>>={
  [WebChatHandling.BOT]:"Обслуживается ботом",
  [WebChatHandling.WAITING_FOR_HUMAN]:"Ожидает сотрудника",
  [WebChatHandling.HUMAN]:"Передано сотруднику",
};
type Refresh=()=>Promise<unknown>;
const when=(n:bigint)=>new Date(Number(n/1000000n)).toLocaleString("ru");
async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.webChat.getWebChatMutationReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function SourceEditor({refresh}:{refresh:Refresh}){
  const [id,setId]=useState(newId);
  const [site,setSite]=useState("");
  const [label,setLabel]=useState("");
  const [adapter,setAdapter]=useState("");
  const [intakeQueue,setIntakeQueue]=useState("");
  const queues=useQuery(useCallback(allQueues,[]));
  const members=useQuery(useCallback(allMembers,[]));
  const services=members.data?.filter(item=>item.active&&item.role===MemberRole.ADMIN&&item.email.startsWith("service:"))??[];
  const mutation=useMutation({storageKey:"crm.webchat.source.create.v1",readOnlyRecovery:true,lookup,refresh});
  const disabled=mutation.busy||mutation.pending;
  return <Card title="Добавить сайт">
    <p>Локальная настройка уже авторизованного источника. Она не устанавливает чат на сайт.</p>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();
      if(disabled||!label.trim()||!services.some(item=>item.email===adapter)||
        (intakeQueue&&(queues.busy||queues.stale||queues.error||!queues.data?.some(item=>item.active&&item.queueId===intakeQueue))))return;
      void mutation.runIntent(()=>{
        const url=new URL(site.trim());
        if(url.protocol!=="https:"||url.pathname!=="/"||url.search||url.hash||url.username||url.password)
          throw Error("Укажите только HTTPS-адрес сайта.");
        return prepareMutation((input:Parameters<typeof api.webChat.registerWebChatSource>[0])=>api.webChat.registerWebChatSource(input),{
          sourceId:id,siteOrigin:url.origin,label:label.trim(),adapterIdentity:adapter,...(intakeQueue?{autoCaseQueueId:intakeQueue}:{}),precondition:{idempotencyKey:mutation.key},
        },id);
      },async()=>{setId(newId());setSite("");setLabel("");setAdapter("");setIntakeQueue("");await refresh();});
    }}>
      <label>Название сайта<input required value={label} maxLength={120} disabled={disabled}
        onChange={e=>{setLabel(e.target.value);mutation.changed();}}/></label>
      <label>HTTPS-адрес сайта<input type="url" required value={site} maxLength={253} disabled={disabled}
        onChange={e=>{setSite(e.target.value);mutation.changed();}}/></label>
      <label>Авторизованный источник<select required value={adapter} disabled={disabled||members.busy||members.stale||!!members.error}
        onChange={e=>{setAdapter(e.target.value);mutation.changed();}}>
        <option value="">Выберите сервис</option>
        {services.map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <QueryNotice query={queues}/>
      <label>Автоматическое создание обращений<select value={intakeQueue} disabled={disabled||queues.busy||queues.stale||!!queues.error}
        onChange={event=>{setIntakeQueue(event.target.value);mutation.changed();}}>
        <option value="">Не создавать автоматически</option>
        {queues.data?.filter(item=>item.active).map(item=><option key={item.queueId} value={item.queueId}>{item.name}</option>)}
      </select></label>
      <p>Обращение создаётся только для сообщения участника с подтверждённым контактом CRM. Текст сообщения остаётся в истории источника.</p>
      <Button type="submit" disabled={disabled||!adapter||!site||!label.trim()||!!intakeQueue&&(queues.busy||queues.stale||!!queues.error)}>Добавить сайт</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function SourceControl({source,refresh}:{source:WebChatSource;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.webchat.source.toggle.v1:"+source.sourceId,readOnlyRecovery:true,lookup,refresh});
  return <>
    <p>Автоматическое создание обращений: {source.autoCaseQueueId?source.autoCaseQueueId:"отключено"}</p>
    <SourceIntakeEditor key={source.version.toString()} queueId={source.autoCaseQueueId}
      locked={mutation.busy||mutation.pending} onChange={()=>mutation.changed()} onSave={queue=>{
        void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.setWebChatSourceEnabled>[0])=>api.webChat.setWebChatSourceEnabled(input),{
          sourceId:source.sourceId,enabled:source.enabled,autoCaseQueueId:queue,
          precondition:{idempotencyKey:mutation.key,expectedVersion:source.version},
        },source.sourceId),refresh);
      }}/>
    <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.setWebChatSourceEnabled>[0])=>api.webChat.setWebChatSourceEnabled(input),{
        sourceId:source.sourceId,enabled:!source.enabled,precondition:{idempotencyKey:mutation.key,expectedVersion:source.version},
      },source.sourceId),refresh);
    }}>{source.enabled?"Остановить приём сообщений":"Разрешить приём сообщений"}</Button>
    <MutationNotice state={mutation}/>
  </>;
}

function Entry({entry,identity,admin,refresh}:{entry:WebChatTimelineEntry;identity:string;admin:boolean;refresh:Refresh}){
  const value=entry.entry;
  if(value.case==="reply")return <WebChatReplyItem item={value.value} canManage={admin||identity===value.value.employeeIdentity} refresh={refresh}/>;
  return <div className={styles.bubble}>
    {value.case==="handoff"?<strong>Запрошена передача сотруднику</strong>:value.case==="message"?<>
      <strong>{value.value.origin===WebChatMessageOrigin.BOT?"Бот":"Посетитель"}</strong>
      {value.value.body&&<p>{value.value.body}</p>}
      {entry.attachments.length>0&&<section aria-label="Вложения сообщения">
        <ul className={styles.dialogs}>{entry.attachments.map(item=><li key={item.attachmentId}>
          <strong>Вложение · {item.mediaType}</strong>
          {item.sizeBytes!==undefined&&<p>{item.sizeBytes.toString()} байт</p>}
          <p>{item.availability===AttachmentAvailability.METADATA_ONLY?"Только сведения источника — файл недоступен":item.availability===AttachmentAvailability.QUARANTINED?"Файл в карантине":"Доступность не подтверждена"}</p>
        </li>)}</ul>
      </section>}
      {!entry.attachmentMetadataObserved&&<small>Источник не сообщил сведения о вложениях.</small>}
    </>:<p>Неизвестный тип наблюдения</p>}
    <small>{when(entry.occurredAtUnixNanos)}{entry.providerSequence!==undefined?" · № "+entry.providerSequence.toString():""}</small>
    {entry.observedParticipantSourceId!==undefined&&<p>Участник по данным источника: {entry.observedParticipantSourceId}</p>}
    {entry.autoCaseId&&<p><a href={serviceHref({caseId:entry.autoCaseId})}>Автоматически созданное обращение</a></p>}
  </div>;
}

function ThreadControls({thread,refresh,admin}:{thread:WebChatThread;refresh:Refresh;admin:boolean}){
  const [employee,setEmployee]=useState("");
  const members=useQuery(useCallback((signal:AbortSignal)=>admin?allMembers(signal):Promise.resolve([]),[admin]));
  const assignment=useMutation({storageKey:"crm.webchat.assign.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh});
  const reading=useMutation({storageKey:"crm.webchat.read.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh});
  return <>
    {admin&&thread.handling!==WebChatHandling.BOT&&<form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(!employee||assignment.busy||assignment.pending)return;
      void assignment.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.assignWebChatThread>[0])=>api.webChat.assignWebChatThread(input),{
        threadId:thread.threadId,employeeIdentity:employee,precondition:{idempotencyKey:assignment.key,expectedVersion:thread.version},
      },thread.threadId),async()=>{setEmployee("");await refresh();});
    }}>
      <QueryNotice query={members}/>
      <label>Ответственный сотрудник<select value={employee} disabled={assignment.busy||assignment.pending||members.busy||members.stale||!!members.error}
        onChange={e=>{setEmployee(e.target.value);assignment.changed();}}>
        <option value="">Выберите сотрудника</option>
        {members.data?.filter(item=>item.active&&humanMember(item.email)&&item.email!==thread.assignedIdentity)
          .map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <Button type="submit" disabled={!employee||assignment.busy||assignment.pending}>Назначить сотрудника</Button>
    </form>}
    <MutationNotice state={assignment}/>
    {thread.unread&&<Button variant="secondary" disabled={reading.busy||reading.pending} onClick={()=>{
      void reading.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.markWebChatThreadRead>[0])=>api.webChat.markWebChatThreadRead(input),{
        threadId:thread.threadId,precondition:{idempotencyKey:reading.key,expectedVersion:thread.version},
      },thread.threadId),refresh);
    }}>Отметить прочитанным</Button>}
    <MutationNotice state={reading}/>
  </>;
}

function ThreadDetail({sourceId,threadId,entryId,admin,identity,refresh}:{sourceId:string;threadId:string;entryId:string;admin:boolean;identity:string;refresh:Refresh}){
  const [cursor,setCursor]=useState("");
  const detail=useQuery(useCallback((signal:AbortSignal)=>api.webChat.getWebChatThread({threadId},{signal}),[threadId]));
  const timeline=useQuery(useCallback((signal:AbortSignal)=>api.webChat.listWebChatTimeline({threadId,page:{pageSize:25,pageToken:cursor}},{signal}),[threadId,cursor]));
  const hit=useQuery(useCallback((signal:AbortSignal)=>entryId?
    api.webChat.listWebChatTimeline({threadId,entryId,page:{pageSize:1}},{signal}):Promise.resolve(undefined),
  [threadId,entryId]));
  const thread=!detail.busy&&!detail.error&&!detail.stale&&detail.data?.thread?.sourceId===sourceId?detail.data.thread:undefined;
  const reload=useCallback(async()=>{await Promise.all([detail.reload(),timeline.reload(),hit.reload(),refresh()]);},[detail.reload,timeline.reload,hit.reload,refresh]);
  return <Card title="Переписка Web Chat">
    <QueryNotice query={detail}/>
    {thread&&<>
      <p>{handling[thread.handling]??"Неизвестное состояние"} · {thread.siteOrigin}</p>
      <p>Ответственный: {thread.assignedIdentity??"не назначен"}</p>
      <p>{thread.unread?"Есть непрочитанные сообщения":"Нет непрочитанных сообщений"}</p>
      {!thread.sourceEnabled&&<p>Приём сообщений остановлен. История сохранена.</p>}
      {thread.groupConversation?<p>Групповой диалог. Связи с клиентами и возможность адресного ответа показаны отдельно для каждого участника.</p>:<>
        <WebChatParticipantLink thread={thread} admin={admin} refresh={reload}/>
        <WebChatCaseLink thread={thread} admin={admin} refresh={reload}/>
      </>}
      <ThreadControls thread={thread} refresh={reload} admin={admin}/>
      {entryId&&<><h3>Найденное сообщение</h3><QueryNotice query={hit}/>
        {!hit.error&&!hit.busy&&!hit.stale&&hit.data?.entries.map(item=><Entry key={item.entryId} entry={item} identity={identity} admin={admin} refresh={reload}/>)}
        {!hit.error&&!hit.busy&&hit.data?.entries.length===0&&<p>Сообщение недоступно.</p>}</>}
      {thread.groupConversation&&!timeline.busy&&!timeline.error&&!timeline.stale&&[...new Map([...(timeline.data?.entries??[]),...(!hit.busy&&!hit.error&&!hit.stale?hit.data?.entries??[]:[])].filter(item=>item.entry.case==="message"&&item.entry.value.origin===WebChatMessageOrigin.VISITOR&&item.observedParticipantSourceId!==undefined).map(item=>[item.observedParticipantSourceId!,item])).values()].map(item=><GroupParticipantLink key={item.observedParticipantSourceId} channel="webChat" threadId={thread.threadId} version={thread.version} participant={item.observedParticipantSourceId!} partyId={item.linkedPartyId} contactPointId={item.linkedContactPointId} caseId={item.linkedCaseId} webChatAllowed={item.canQueueAddressedReply} admin={admin} refresh={reload}/>)}
      <h3>История диалога</h3>
      <Button variant="secondary" onClick={()=>{void reload().catch(()=>{});}}>Обновить переписку</Button>
      <QueryNotice query={timeline}/>
      {!timeline.error&&!timeline.busy&&!timeline.stale&&timeline.data?.entries.filter(item=>item.entryId!==entryId).map(item=><Entry key={item.entryId} entry={item} identity={identity} admin={admin} refresh={reload}/>)}
      <Paging next={timeline.data?.pageInfo?.nextPageToken??""} busy={timeline.busy}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(timeline.data?.pageInfo?.nextPageToken??"")}/>
      {!thread.groupConversation&&<WebChatReplyComposer thread={thread} refresh={reload}/>}
    </>}
    {!detail.busy&&!thread&&<p>Диалог недоступен по текущим правам.</p>}
  </Card>;
}

function ThreadList({selection,admin,identity}:{selection:WebChatSelection;admin:boolean;identity:string}){
  const {sourceId,threadId,entryId}=selection;
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.webChat.listWebChatThreads({sourceId,page:{pageSize:25,pageToken:cursor}},{signal}),[sourceId,cursor]));
  return <>
    <Card title="Диалоги сайта">
      <QueryNotice query={query}/>
      <ul className={styles.dialogs}>{!query.error&&!query.busy&&!query.stale&&query.data?.threads.map(item=><li key={item.threadId}>
        <a href={webChatHref({sourceId,threadId:item.threadId})} aria-current={item.threadId===threadId?"page":undefined}>
          <strong>{item.groupConversation?"Групповой диалог "+item.providerThreadId:"Посетитель "+item.participantSourceId}</strong>
          <small>{handling[item.handling]??"Неизвестное состояние"} · {when(item.lastActivityUnixNanos)}{item.unread?" · Новые сообщения":""}</small>
        </a>
      </li>)}</ul>
      {!query.error&&!query.busy&&query.data?.threads.length===0&&<p>Нет наблюдаемых диалогов.</p>}
      <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {threadId&&<ThreadDetail key={threadId+":"+entryId} sourceId={sourceId} threadId={threadId} entryId={entryId} admin={admin} identity={identity} refresh={query.reload}/>}
  </>;
}

export function WebChatScreen({selection}:{selection:WebChatSelection}){
  const {sourceId,manage}=selection;
  const [cursor,setCursor]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!!me.data?.active&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email)&&!me.stale&&!me.error;
  const query=useQuery(useCallback((signal:AbortSignal)=>api.webChat.listWebChatSources({page:{pageSize:50,pageToken:cursor}},{signal}),[cursor]));
  const selected=!query.error&&!query.busy&&!query.stale?query.data?.sources.find(item=>item.sourceId===sourceId):undefined;
  return <>
    <PageHeader title="Web Chat" description="Диалоги сайта и передача сотруднику" actions={<>
      <Button variant="secondary" onClick={()=>navigateTo(telegramHref({inbox:true}))}>К общему Inbox</Button>
      {admin&&<Button variant="secondary" onClick={()=>navigateTo(webChatHref({sourceId,manage:!manage}))}>{manage?"К диалогам":"Настройки сайтов"}</Button>}
    </>}/>
    <FeedbackPanel tone="warning" title="Внешний транспорт не подтверждён">Отображаются сохранённые наблюдения авторизованных источников. Прямое подключение сайта не выполнялось.</FeedbackPanel>
    <QueryNotice query={me}/>
    {manage&&admin&&<SourceEditor refresh={query.reload}/>}
    {manage&&!admin&&!me.busy&&<p>Управление источниками доступно администратору.</p>}
    <div className={styles.layout}>
      <Card title="Сайты">
        <QueryNotice query={query}/>
        <ul className={styles.dialogs}>{!query.error&&!query.busy&&!query.stale&&query.data?.sources.map(item=><li key={item.sourceId}>
          <a href={webChatHref({sourceId:item.sourceId,manage})} aria-current={item.sourceId===sourceId?"page":undefined}>
            <strong>{item.label}</strong><small>{item.siteOrigin} · {item.enabled?"Приём разрешён":"Приём остановлен"}</small>
          </a>
        </li>)}</ul>
        {!query.error&&!query.busy&&query.data?.sources.length===0&&<p>Сайты не настроены.</p>}
        <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
          onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
      <div>
        {!sourceId&&<FeedbackPanel tone="warning" title="Выберите сайт"/>}
        {manage&&admin&&selected&&<><Card title={selected.label}><SourceControl key={sourceId} source={selected} refresh={query.reload}/></Card><WebChatGrants key={sourceId} sourceId={sourceId}/></>}
        {!manage&&sourceId&&<ThreadList key={sourceId} selection={selection} admin={admin} identity={me.data?.email??""}/>}
      </div>
    </div>
  </>;
}
