import {CompositionChannel} from "@ultimate-crm/client/cloudflare";
import {CompositionTools,CompositionSettings} from "./CompositionTools";
import {CommunicationPreferenceSettings} from "./CommunicationPreferenceSettings";
import {useCallback,useEffect,useState} from "react";
import {Button,Card,FeedbackPanel,PageHeader} from "@ultimate-crm/ui";
import {
  TelegramMessageDirection,TelegramMessageStatus,TelegramMediaKind,TelegramOutboxStatus,
  MemberRole,ContactPointKind,ContactPointStatus,TelegramAccountGrantStatus,
  type TelegramConversationEntry,type TelegramConversation,
} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {navigateTo} from "./navigation";
import {PartyPicker,PartyName} from "./Pickers";
import {emailHref,telegramHref,webChatHref,phoneHref,serviceHref,type EmailSelection,type WebChatSelection,type PhoneSelection} from "./routes";
import {allOwners,ownerValue,ownerWire} from "./ownerCatalog";
import styles from "./TelegramScreen.module.css";
import {TelegramAccounts} from "./TelegramAccounts";
import {EmailScreen} from "./EmailScreen";
import {WebChatScreen} from "./WebChatScreen";
import {PhoneChannelsScreen} from "./PhoneChannelsScreen";

const replyLabels:Partial<Record<TelegramOutboxStatus,string>>={
  [TelegramOutboxStatus.QUEUED]:"В очереди",
  [TelegramOutboxStatus.CLAIMED]:"В обработке",
  [TelegramOutboxStatus.SENDING]:"Отправляется",
  [TelegramOutboxStatus.RETRY_SCHEDULED]:"Ожидает Telegram",
  [TelegramOutboxStatus.ACCEPTED_BY_TELEGRAM]:"Принято Telegram",
  [TelegramOutboxStatus.UNKNOWN]:"Результат не подтверждён",
  [TelegramOutboxStatus.FAILED]:"Не отправлено",
  [TelegramOutboxStatus.CANCELLED]:"Отменено",
};
function replyFailure(code:string|undefined):string{
  switch(code){
    case "flood_wait":return "Ограничение Telegram";
    case "peer_flood":return "Отправки аккаунта ограничены Telegram";
    case "reauth_required":return "Требуется повторная авторизация аккаунта";
    case "peer_suppressed":return "Клиент запретил сообщения";
    case "COMMUNICATIONS_PREFERENCE_CHANNEL_AVOIDED":return "Клиент предпочитает не использовать этот канал";
    case "COMMUNICATIONS_PREFERENCE_QUIET_HOURS":return "Тихие часы клиента";
    case "COMMUNICATIONS_PREFERENCE_FREQUENCY_LIMIT":return "Достигнут лимит частоты коммуникаций";
    case "provider_held":return "Telegram отклонил отправку";
    case "retry_exhausted":return "Лимит подтверждённых повторов исчерпан; проверьте сообщение перед новым действием";
    default:return code?"Операция не подтверждена":"";
  }
}
function peerName(value:TelegramConversation):string{
  return value.peerDisplayName||value.peerUsername||value.peerUserId.toString();
}
function entryKey(value:TelegramConversationEntry):string{
  switch(value.entry.case){
    case "message":return "message:"+value.entry.value.messageId;
    case "outboxItem":return "outbox:"+value.entry.value.outboxId;
    default:return "";
  }
}
function ReplyRecheck({conversationId,outboxId,version,refresh}:{conversationId:string;outboxId:string;version:bigint;refresh:()=>Promise<unknown>}){
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [key,setKey]=useState(newId);
  return <>
    <Button variant="secondary" disabled={busy} onClick={()=>{
      if(busy)return;
      setBusy(true);setNotice("");
      void (async()=>{
        try {
          const result=await api.telegramInbox.recheckReplyOutcome({conversationId,outboxId,precondition:{idempotencyKey:key,expectedVersion:version}});
          if(!result.receipt)throw Error("Запрос сверки не подтверждён.");
          setKey(newId());
          setNotice(result.outboxItem?.status===TelegramOutboxStatus.UNKNOWN?
            "Подтверждение пока отсутствует. Повторная отправка не выполнялась.":"Состояние сверено; обновите переписку при необходимости.");
          await refresh();
        }catch(error){setNotice(api.describeError(error));}
        finally{setBusy(false);}
      })();
    }}>Сверить результат отправки</Button>
    {notice&&<p role="status">{notice}</p>}
  </>;
}
function Message({item,canReply,refresh}:{item:TelegramConversationEntry;canReply:boolean;refresh:()=>Promise<unknown>}){
  if(item.entry.case==="message"){
    const value=item.entry.value;
    const outgoing=value.direction===TelegramMessageDirection.OUTBOUND;
    return <li className={outgoing?styles.outgoing:styles.incoming}>
      <div className={styles.bubble}>
        <p>{value.status===TelegramMessageStatus.TOMBSTONED?"Сообщение удалено":value.bodyText}</p>
        {value.autoCaseId&&<p><a href={serviceHref({caseId:value.autoCaseId})}>Автоматически созданное обращение</a></p>}
        {value.mediaKind!==TelegramMediaKind.UNSPECIFIED&&<small>{
          value.mediaKind===TelegramMediaKind.PHOTO?"Фото: файл недоступен в CRM":
          value.mediaKind===TelegramMediaKind.DOCUMENT?"Документ: файл недоступен в CRM":
          "Содержимое недоступно в CRM"
        }</small>}
        {value.attachment&&<small>
          {value.attachment.mediaType??"Тип файла неизвестен"}
          {value.attachment.sizeBytes!==undefined?" · "+value.attachment.sizeBytes.toString()+" байт":" · Размер неизвестен"}
          {" · Только метаданные; скачивание недоступно"}
        </small>}
        <small>{dateText(value.occurredAt)}{value.status===TelegramMessageStatus.EDITED?" · изменено":""}
          {value.actorIdentity?" · "+value.actorIdentity:""}</small>
      </div>
    </li>;
  }
  if(item.entry.case==="outboxItem"){
    const value=item.entry.value;
    return <li className={styles.outgoing}><div className={styles.bubble}>
      <p>{value.bodyText}</p>
      <small>{dateText(value.createdAt)} · {replyLabels[value.status]??"Неизвестный статус"}
        {value.actorIdentity?" · "+value.actorIdentity:""}
        {" · Попыток обработки: "+value.dispatchAttempts}
        {value.retryAfter?" · Повтор не ранее "+dateText(value.retryAfter):""}</small>
      {value.status===TelegramOutboxStatus.UNKNOWN?
        <><small>Проверьте исходное сообщение в официальном Telegram. Не отправляйте его повторно до сверки.</small>
          {canReply&&<ReplyRecheck conversationId={value.conversationId} outboxId={value.outboxId} version={value.version} refresh={refresh}/>}
        </>:
        value.errorCode&&<small>{replyFailure(value.errorCode)} · {value.errorCode}</small>}
    </div></li>;
  }
  return null;
}
function LinkParty({conversation,refresh}:{conversation:TelegramConversation;refresh:()=>Promise<unknown>}){
  const [partyId,setPartyId]=useState("");
  const [contactId,setContactId]=useState("");
  const [cursor,setCursor]=useState("");
  const [open,setOpen]=useState(false);
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const contacts=useQuery(useCallback((signal:AbortSignal)=>partyId&&open?
    api.contactPoints.listContactPoints({partyId,kind:ContactPointKind.MESSAGING,
      status:ContactPointStatus.ACTIVE,page:{pageSize:100,pageToken:cursor}},{signal}):Promise.resolve(undefined),
    [partyId,open,cursor]));
  const mutation=useMutation({
    storageKey:"crm.telegram.link.pending.v1:"+conversation.conversationId,
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.telegramInbox.getConversationMutationReceipt({
      conversationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh
  });
  const stableValue="telegram:"+conversation.peerUserId.toString();
  const matches=contacts.data?.contactPoints.filter(point=>point.normalizedValue===stableValue)??[];
  if(conversation.partyId)return <p>Клиент: <PartyName partyId={conversation.partyId}/>{" · "}
    <a href={telegramHref({partyId:conversation.partyId})}>Все диалоги клиента</a></p>;
  if(me.data?.role!==MemberRole.ADMIN||!me.data.active||me.stale)return null;
  return <section aria-label="Привязка клиента">
    <Button variant="secondary" disabled={mutation.busy} onClick={()=>setOpen(value=>!value)}>
      {open?"Закрыть":"Привязать клиента"}
    </Button>
    {open&&<form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();
      if(!partyId||!matches.some(point=>point.contactPointId===contactId)||mutation.pending)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramInbox.linkConversationToParty>[0])=>api.telegramInbox.linkConversationToParty(input),{
        conversationId:conversation.conversationId,partyId,contactPointId:contactId,
        precondition:{idempotencyKey:mutation.key,expectedVersion:conversation.version}
      },conversation.conversationId),refresh);
    }}>
      <p>Подтвердите личность собеседника по надёжному доказательству. Контакт в CRM должен иметь значение {stableValue}.</p>
      <PartyPicker value={partyId} onSelect={id=>{setPartyId(id);setContactId("");setCursor("");mutation.changed();}}/>
      <QueryNotice query={contacts}/>
      <label>Контакт Telegram<select value={contactId} required disabled={mutation.pending||contacts.busy}
        onChange={event=>{setContactId(event.target.value);mutation.changed();}}>
        <option value="">Выберите контакт</option>
        {matches.map(point=><option key={point.contactPointId} value={point.contactPointId}>{point.displayValue}</option>)}
      </select></label>
      {partyId&&!contacts.busy&&!contacts.error&&matches.length===0&&<p>На этой странице нет контакта с совпадающим Telegram ID.
        {" "}<a href={"#contacts?partyId="+encodeURIComponent(partyId)}>Управление контактами</a></p>}
      {partyId&&(cursor||contacts.data?.pageInfo?.nextPageToken)&&<Paging busy={contacts.busy}
        next={contacts.data?.pageInfo?.nextPageToken??""} onFirst={()=>{setCursor("");setContactId("");}}
        onNext={()=>{setCursor(contacts.data?.pageInfo?.nextPageToken??"");setContactId("");}}/>}
      <Button type="submit" disabled={!partyId||!contactId||mutation.pending||mutation.busy||contacts.stale}>Подтвердить привязку</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
function ConversationAssignment({conversation,refresh}:{conversation:TelegramConversation;refresh:()=>Promise<unknown>}){
  const [editing,setEditing]=useState(false);
  const [selected,setSelected]=useState("");
  const [cursor,setCursor]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=me.data?.role===MemberRole.ADMIN&&me.data.active&&!me.stale;
  const owners=useQuery(useCallback((signal:AbortSignal)=>admin&&editing?allOwners(signal):Promise.resolve(undefined),[admin,editing]));
  const grants=useQuery(useCallback((signal:AbortSignal)=>admin&&editing?
    api.telegramAccounts.listAccountGrants({accountId:conversation.accountId,page:{pageSize:100,pageToken:cursor}},{signal}):
    Promise.resolve(undefined),[admin,editing,conversation.accountId,cursor]));
  const mutation=useMutation({storageKey:"crm.telegram.assignment.pending.v1:"+conversation.conversationId,
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.telegramInbox.getConversationMutationReceipt({
      conversationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,refresh});
  const assigned=ownerValue(conversation.assignedTo);
  const active=new Set(grants.data?.grants.filter(grant=>grant.status===TelegramAccountGrantStatus.ACTIVE).map(grant=>ownerValue(grant.subject)));
  const choices=owners.data?.choices.filter(owner=>owner.eligible&&active.has(owner.value))??[];
  const valid=!selected||choices.some(choice=>choice.value===selected);
  return <section aria-label="Ответственный за диалог">
    <p>Ответственный: {assigned?(assigned.startsWith("team:")?"Команда "+assigned.slice(5):assigned.slice(6)):"Не назначен"}</p>
    {admin&&<Button variant="secondary" disabled={mutation.busy} onClick={()=>{setEditing(value=>!value);setSelected(assigned);setCursor("");}}>
      {editing?"Закрыть":"Назначить ответственного"}
    </Button>}
    {admin&&editing&&<form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(!valid||mutation.pending)return;
      const owner=ownerWire(selected);
      const assignment=owner?{operation:{case:"set" as const,value:owner}}:{operation:{case:"clear" as const,value:true}};
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramInbox.assignConversation>[0])=>api.telegramInbox.assignConversation(input),{
        conversationId:conversation.conversationId,assignment,
        precondition:{idempotencyKey:mutation.key,expectedVersion:conversation.version}
      },conversation.conversationId),refresh);
    }}>
      <QueryNotice query={owners}/><QueryNotice query={grants}/>
      <label>Сотрудник или команда<select value={selected} disabled={mutation.pending||grants.busy}
        onChange={event=>{setSelected(event.target.value);mutation.changed();}}>
        <option value="">Не назначен</option>
        {selected&&!choices.some(choice=>choice.value===selected)&&<option value={selected} disabled>Текущее назначение (недоступно на этой странице)</option>}
        {choices.map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}
      </select></label>
      {(cursor||grants.data?.pageInfo?.nextPageToken)&&<Paging busy={grants.busy} next={grants.data?.pageInfo?.nextPageToken??""}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}/>}
      <Button type="submit" disabled={!valid||selected===assigned||mutation.pending||mutation.busy||grants.busy||grants.stale||!!grants.error}>Сохранить</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
function MarkConversationRead({conversation,refresh,disabled}:{conversation:TelegramConversation;refresh:()=>Promise<unknown>;disabled:boolean}){
  const mutation=useMutation({storageKey:"crm.telegram.mark-read.pending.v1:"+conversation.conversationId,
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.telegramInbox.getConversationMutationReceipt({
      conversationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,refresh});
  return <section aria-label="Непрочитанные сообщения CRM">
    <p>Непрочитанные в CRM: {conversation.unreadCount.toString()}</p>
    <Button variant="secondary" disabled={disabled||conversation.unreadCount===0n||mutation.pending||mutation.busy}
      onClick={()=>void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramInbox.markConversationRead>[0])=>api.telegramInbox.markConversationRead(input),{
        conversationId:conversation.conversationId,
        precondition:{idempotencyKey:mutation.key,expectedVersion:conversation.version}
      },conversation.conversationId),refresh)}>Отметить прочитанным в CRM</Button>
    <MutationNotice state={mutation}/>
  </section>;
}
// Foreground read polling only. An unfinished read is not restarted by a
// timer; writes and provider synchronization remain server-owned.
function useForegroundRefresh(enabled:boolean,reload:()=>Promise<unknown>){
  useEffect(()=>{
    if(!enabled)return;
    let running=false;
    const refresh=()=>{
      if(running||document.visibilityState!=="visible")return;
      running=true;
      void reload().catch(()=>{}).finally(()=>{running=false;});
    };
    const timer=window.setInterval(refresh,10_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{window.clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[enabled,reload]);
}
function Chat({conversationId,entryKey:exactEntryKey,partyId,onChanged}:{conversationId:string;entryKey:string;partyId:string;onChanged:()=>Promise<unknown>}){
  const [cursor,setCursor]=useState("");
  const [text,setText]=useState("");
  const [searchDraft,setSearchDraft]=useState("");
  const [search,setSearch]=useState("");
  const conversation=useQuery(useCallback((signal:AbortSignal)=>
    api.telegramInbox.getConversation({conversationId},{signal}),[conversationId]));
  const history=useQuery(useCallback((signal:AbortSignal)=>
    api.telegramInbox.listMessages({conversationId,contentQuery:search,exactEntryKey,page:{pageSize:50,pageToken:cursor}},{signal}),
    [conversationId,cursor,search,exactEntryKey]));
  const mutation=useMutation({
    storageKey:"crm.telegram.reply.pending.v1:"+conversationId,
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.telegramInbox.getReplyReceipt({
      conversationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{setText("");setCursor("");await Promise.all([history.reload(),onChanged()]);}
  });
  const reload=useCallback(async()=>{
    await Promise.all([conversation.reload(),history.reload()]);
  },[conversation.reload,history.reload]);
  useForegroundRefresh(!cursor,reload);
  // Do not keep displaying protected message text after a failed access read.
  const current=conversation.error?undefined:conversation.data?.conversation;
  const canReply=conversation.data?.canReply===true&&!conversation.stale&&!conversation.error;
  const entries=(current&&!history.error?history.data?.entries??[]:[]).filter(item=>entryKey(item)).slice().reverse();
  return <section className={styles.chat} aria-label="Переписка">
    <div className={styles.heading}>
      <h2>{current?peerName(current):"Переписка"}</h2>
      <Button variant="secondary" disabled={history.busy||conversation.busy}
        onClick={()=>void reload().catch(()=>{})}>Обновить</Button>
    </div>
    <QueryNotice query={conversation}/>
    {current&&<MarkConversationRead key={current.conversationId} conversation={current}
      disabled={conversation.busy||conversation.stale||history.busy||!!history.error||!!cursor||!!search||!!exactEntryKey}
      refresh={async()=>{await Promise.all([conversation.reload(),onChanged()]);}}/>}
    {current&&<LinkParty key={current.conversationId} conversation={current} refresh={conversation.reload}/>}
    {current&&<ConversationAssignment key={current.conversationId} conversation={current} refresh={conversation.reload}/>}
    {current&&exactEntryKey&&<Button variant="secondary" onClick={()=>navigateTo(telegramHref({conversationId,...(partyId?{partyId}:{})}))}>Вся переписка</Button>}
    {current&&!exactEntryKey&&<form className={styles.search} onSubmit={event=>{event.preventDefault();setSearch(searchDraft.trim());setCursor("");}}>
      <input aria-label="Поиск сообщений" placeholder="Текст сообщения" maxLength={120} value={searchDraft}
        onChange={event=>setSearchDraft(event.target.value)}/>
      <Button type="submit" disabled={history.busy||!searchDraft.trim()}>Найти</Button>
      <Button type="button" variant="secondary" onClick={()=>{setSearchDraft("");setSearch("");setCursor("");}}>Сбросить</Button>
    </form>}
    <QueryNotice query={history}/>
    {history.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={history.busy}
      onClick={()=>setCursor(history.data?.pageInfo?.nextPageToken??"")}>{search?"Продолжить поиск":"Предыдущие сообщения"}</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>{search?"К началу поиска":"К последним сообщениям"}</Button>}
    <ol className={styles.timeline}>{entries.map(item=><Message key={entryKey(item)} item={item} canReply={canReply} refresh={reload}/>)}</ol>
    {current&&!history.busy&&!history.error&&entries.length===0&&<p>{search?
      (history.data?.pageInfo?.nextPageToken?"На этой странице совпадений нет. Продолжите поиск.":"На этой странице совпадений нет. Поиск завершён."):
      "Нет сообщений на этой странице."}</p>}
    <form className={styles.composer} onSubmit={event=>{
      event.preventDefault();
      if(!canReply||mutation.pending||mutation.busy||!text.trim()||[...text].length>4096)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramInbox.queueReply>[0])=>api.telegramInbox.queueReply(input),{
        conversationId,text,precondition:{idempotencyKey:mutation.key}
      },conversationId),async()=>{setText("");setCursor("");await Promise.all([history.reload(),onChanged()]);});
    }}>
      <label htmlFor="telegram-message">Сообщение</label>
      <textarea id="telegram-message" rows={3} value={text}
        disabled={!canReply||mutation.pending||mutation.busy} maxLength={8192}
        onChange={event=>{setText(event.target.value);mutation.changed();}}/>
      <CompositionTools channel={CompositionChannel.TELEGRAM} disabled={!canReply||mutation.pending||mutation.busy} onInsert={value=>{setText(previous=>previous?previous+"\n"+value.body:value.body);mutation.changed();}}/>
      <div className={styles.heading}>
        <small>{[...text].length}/4096</small>
        <Button type="submit" disabled={!canReply||mutation.pending||mutation.busy||!text.trim()||[...text].length>4096}>
          Отправить
        </Button>
      </div>
      {current&&!canReply&&!conversation.busy&&<p>Отправка недоступна по текущему разрешению CRM.</p>}
    </form>
    <MutationNotice state={mutation}/>
  </section>;
}
export function TelegramScreen({initialConversationId,initialEntryKey="",partyId="",showInbox=false,emailSelection,webChatSelection,phoneSelection}:{
  initialConversationId:string;initialEntryKey?:string;partyId?:string;showInbox?:boolean;emailSelection?:EmailSelection|undefined;webChatSelection?:WebChatSelection|undefined;phoneSelection?:PhoneSelection|undefined;
}){
  if(phoneSelection)return <PhoneChannelsScreen selection={phoneSelection}/>;
  if(webChatSelection)return <WebChatScreen selection={webChatSelection}/>;
  if(emailSelection)return <>
    <PageHeader title="Email" description="Локальные записи и черновики" actions={
      <Button variant="secondary" onClick={()=>navigateTo(telegramHref({}))}>Telegram</Button>
    }/>
    <EmailScreen selection={emailSelection}/>
  </>;
  return <TelegramChannel initialConversationId={initialConversationId} initialEntryKey={initialEntryKey} partyId={partyId} showChannels={showInbox}/>;
}
function ChannelIndex({partyId}:{partyId:string}){
  const [input,setInput]=useState("");
  const [search,setSearch]=useState("");
  const [cursor,setCursor]=useState("");
  const [mode,setMode]=useState<"metadata"|"content">("metadata");
  const [activeMode,setActiveMode]=useState<"metadata"|"content">("metadata");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.telegramInbox.listChannelInbox({
    ...(activeMode==="content"?{contentQuery:search}:{search}),...(partyId?{partyId}:{}),page:{pageSize:25,pageToken:cursor}
  },{signal}),[search,activeMode,partyId,cursor]));
  return <section aria-label="Общий поиск Communications"><Card title="Общий Inbox">
    <p>Диалоги Telegram, Web Chat, SMS и звонки, сохранённые письма и черновики Email. Поиск по реквизитам или содержимому всех доступных каналов.</p>
    {partyId&&<p>Клиент: <PartyName partyId={partyId}/></p>}
    {!partyId&&<CompositionSettings/>}
    <CommunicationPreferenceSettings key={partyId} initialPartyId={partyId}/>
    <form className={styles.search} onSubmit={event=>{event.preventDefault();setSearch(input.trim());setActiveMode(input.trim()?mode:"metadata");setCursor("");}}>
      <label>Область поиска<select aria-label="Область поиска" value={mode} onChange={event=>setMode(event.target.value==="content"?"content":"metadata")}>
        <option value="metadata">Диалоги и реквизиты</option>
        <option value="content">Содержимое сообщений</option>
      </select></label>
      <input aria-label="Поиск по каналам" value={input} maxLength={120} onChange={event=>setInput(event.target.value)}/>
      <Button type="submit" variant="secondary">Найти по каналам</Button>
    </form>
    <QueryNotice query={query}/>
    <ul className={styles.dialogs}>{!query.error&&!query.busy&&query.data?.entries.map(item=>{
      if(item.target.case==="smsThreadId"||item.target.case==="telephonyThreadId")return <li key={item.target.case+":"+item.target.value+":"+(item.phoneRecordId??"")}>
        <a href={phoneHref({sourceId:item.accountId,threadId:item.target.value,...(item.phoneRecordId?{recordId:item.phoneRecordId}:{})})}>
          <strong>{item.label}</strong> · {item.target.case==="smsThreadId"?"SMS":"Телефония"} · {dateText(item.sortAt)}
        </a></li>;
      if(item.target.case==="webChatThreadId")return <li key={"web-chat:"+item.target.value+":"+(item.webChatEntryId??"")}>
        <a href={webChatHref({sourceId:item.accountId,threadId:item.target.value,...(item.webChatEntryId?{entryId:item.webChatEntryId}:{})})}>
          <strong>{item.label}</strong> · Web Chat · {dateText(item.sortAt)}
        </a></li>;
      if(item.target.case!=="telegramConversationId"&&item.target.case!=="emailDraftId"&&item.target.case!=="emailObservationId")return null;
      const telegram=item.target.case==="telegramConversationId",observed=item.target.case==="emailObservationId";
      const href=telegram?telegramHref({conversationId:item.target.value,...(partyId?{partyId}:{}),...(item.telegramEntryKey?{entryKey:item.telegramEntryKey}:{})}):
        emailHref({accountId:item.accountId,...(observed?{observationId:item.target.value}:{draftId:item.target.value})});
      return <li key={item.target.case+":"+item.accountId+":"+item.target.value+":"+(item.telegramEntryKey??"")}><a href={href}>
        <strong>{item.label}</strong>{" · "}{telegram?"Telegram":observed?"Email — сохранённая цепочка":"Email — локальный черновик, не отправлено"}{" · "}{dateText(item.sortAt)}
      </a></li>;
    })}</ul>
    {!query.error&&!query.busy&&query.data?.entries.length===0&&<p>{activeMode==="content"?
      (query.data.pageInfo?.nextPageToken?"На этой странице совпадений нет. Продолжите поиск.":"На этой странице совпадений нет. Поиск завершён."):
      "Нет доступных записей."}</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
  </Card></section>;
}
function TelegramChannel({initialConversationId,initialEntryKey,partyId,showChannels}:{initialConversationId:string;initialEntryKey:string;partyId:string;showChannels:boolean}){
  const [settings,setSettings]=useState(false);
  const [accountId,setAccountId]=useState("");
  const [accountCursor,setAccountCursor]=useState("");
  const [searchDraft,setSearchDraft]=useState("");
  const [mine,setMine]=useState(false);
  const [search,setSearch]=useState("");
  const [cursor,setCursor]=useState("");
  const accounts=useQuery(useCallback((signal:AbortSignal)=>api.telegramAccounts.listAccessibleAccounts({
    page:{pageSize:50,pageToken:accountCursor}
  },{signal}),[accountCursor]));
  const conversations=useQuery(useCallback((signal:AbortSignal)=>api.telegramInbox.listConversations({
    page:{pageSize:50,pageToken:cursor},search,assignedToMe:mine,...(accountId?{accountId}:{}),...(partyId?{partyId}:{})
  },{signal}),[accountId,search,cursor,partyId,mine]));
  useForegroundRefresh(!settings&&!showChannels&&!cursor,conversations.reload);
  return <>
    <PageHeader title="Telegram" description={showChannels&&!settings?"Общий поиск и настройки коммуникаций":"Рабочие диалоги Telegram"} actions={<>
      {!partyId&&<Button variant="secondary" onClick={()=>navigateTo(emailHref())}>Email</Button>}
      {!partyId&&<Button variant="secondary" onClick={()=>navigateTo(webChatHref())}>Web Chat</Button>}
      {!partyId&&<Button variant="secondary" onClick={()=>navigateTo(phoneHref())}>SMS и звонки</Button>}
      {!settings&&<Button variant="secondary" onClick={()=>navigateTo(telegramHref({partyId,inbox:!showChannels}))}>{showChannels?"К диалогам Telegram":"Общий Inbox"}</Button>}
      <Button variant="secondary" onClick={()=>setSettings(value=>!value)}>{settings?"К диалогам":"Аккаунты"}</Button>
    </>}/>
    {settings?<TelegramAccounts onChanged={accounts.reload}/>:showChannels?<ChannelIndex key={partyId} partyId={partyId}/>:<div className={styles.layout}>
      <Card title="Диалоги">
        {partyId&&<p>Клиент: <PartyName partyId={partyId}/>{" · "}<a href={telegramHref({})}>Все диалоги</a></p>}
        <label htmlFor="telegram-account">Аккаунт</label>
        <select id="telegram-account" value={accountId} onChange={event=>{setAccountId(event.target.value);setCursor("");}}>
          <option value="">Все доступные аккаунты</option>
          {accountId&&!accounts.data?.accounts.some(item=>item.accountId===accountId)&&<option value={accountId}>{accountId}</option>}
          {accounts.data?.accounts.map(item=><option key={item.accountId} value={item.accountId}>{item.ownerIdentity}</option>)}
        </select>
        <QueryNotice query={accounts}/>
        {(accountCursor||accounts.data?.pageInfo?.nextPageToken)&&<Paging
          next={accounts.data?.pageInfo?.nextPageToken??""} busy={accounts.busy}
          onNext={()=>setAccountCursor(accounts.data?.pageInfo?.nextPageToken??"")} onFirst={()=>setAccountCursor("")}/>}
        <form className={styles.search} onSubmit={event=>{event.preventDefault();setSearch(searchDraft.trim());setCursor("");}}>
          <input aria-label="Поиск диалогов" placeholder="Поиск" maxLength={120} value={searchDraft}
            onChange={event=>setSearchDraft(event.target.value)}/>
          <Button type="submit" variant="secondary">Найти</Button>
        </form>
        <label><input type="checkbox" checked={mine} onChange={event=>{setMine(event.target.checked);setCursor("");}}/> Мои диалоги</label>
        <QueryNotice query={conversations}/>
        <ul className={styles.dialogs}>{conversations.data?.conversations.map(item=><li key={item.conversationId}>
          <button type="button" aria-current={initialConversationId===item.conversationId?"page":undefined}
            onClick={()=>navigateTo(telegramHref({conversationId:item.conversationId,...(partyId?{partyId}:{})}))}>
            <strong>{peerName(item)}</strong>
            <small>{dateText(item.lastMessageAt)}{item.unreadCount>0n?" · "+item.unreadCount.toString():""}</small>
          </button>
        </li>)}</ul>
        {!conversations.busy&&!conversations.error&&conversations.data?.conversations.length===0&&<p>Нет доступных диалогов.</p>}
        <Paging next={conversations.data?.pageInfo?.nextPageToken??""} busy={conversations.busy}
          onNext={()=>setCursor(conversations.data?.pageInfo?.nextPageToken??"")} onFirst={()=>setCursor("")}/>
      </Card>
      {initialConversationId?<Chat key={initialConversationId+":"+initialEntryKey} conversationId={initialConversationId} entryKey={initialEntryKey} partyId={partyId} onChanged={conversations.reload}/>:
        <FeedbackPanel tone="warning" title="Выберите диалог"/>}
    </div>}
  </>;
}
