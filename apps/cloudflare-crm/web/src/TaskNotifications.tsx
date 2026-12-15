import {useCallback,useEffect,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {TaskStatus,type PurposeContact} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {MutationNotice,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";
import {interactionHref,taskHref} from "./routes";

type Preferences={reminders:boolean;overdue:boolean;mentions:boolean};
const defaults:Preferences={reminders:true,overdue:true,mentions:true};

function readPreferences(key:string):Preferences {
  const raw=localStorage.getItem(key);
  if(raw===null)return defaults;
  const value:unknown=JSON.parse(raw);
  if(value!==null&&typeof value==="object"&&"reminders" in value&&typeof value.reminders==="boolean"&&
      "overdue" in value&&typeof value.overdue==="boolean"&&(!("mentions" in value)||typeof value.mentions==="boolean"))
    return {reminders:value.reminders,overdue:value.overdue,mentions:"mentions" in value?value.mentions===true:true};
  throw Error("Настройки уведомлений не удалось прочитать.");
}

// Only device preferences (booleans) are stored; authorization and
// notification contents always come from the original signed owners.
async function preferenceKey(identity:string,signal:AbortSignal):Promise<string>{
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(identity)));
  signal.throwIfAborted();
  return "crm.task-notifications.v1."+Array.from(bytes,value=>value.toString(16).padStart(2,"0")).join("");
}

function NotificationList({kind}:{kind:"reminders"|"overdue"}){
  const [cursor,setCursor]=useState("");
  const reminder=kind==="reminders";
  const title=reminder?"Наступившие напоминания":"Просроченные задачи";
  const query=useQuery(useCallback((signal:AbortSignal)=>api.tasks.listTasks({
    assignedToMe:true,status:TaskStatus.OPEN,page:{pageSize:12,pageToken:cursor},
    ...(reminder?{reminderDueOnly:true}:{overdueOnly:true,sortByDue:true}),
  },{signal}),[cursor,reminder]));
  const data=!query.busy&&!query.stale&&!query.error?query.data:undefined;
  const next=data?.pageInfo?.nextPageToken??"";
  return <section aria-label={title}>
    <h3>{title}</h3>
    <QueryNotice query={{...query,stale:false}}/>
    {data?.tasks.length===0&&<p>Нет уведомлений этого вида.</p>}
    <ul>{data?.tasks.map(task=><li key={task.taskId}>
      <a href={taskHref(task.taskId,task.accountId)}>{task.subject}</a>
      {" · "}{dateText(reminder?task.reminderAt:task.dueAt)}
    </li>)}</ul>
    <Button variant="secondary" disabled={query.busy} onClick={()=>{
      if(cursor)setCursor("");else void query.reload().catch(()=>{});
    }}>Обновить: {title}</Button>
    {next&&<Button variant="secondary" onClick={()=>setCursor(next)}>Следующие: {title}</Button>}
    {cursor&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor("")}>В начало: {title}</Button>}
  </section>;
}

function MentionNotifications(){
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.interactions.listInteractions({
    recentAcrossAccounts:true,mentionedToMe:true,page:{pageSize:12,pageToken:cursor}
  },{signal}),[cursor]));
  const data=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  const next=data?.pageInfo?.nextPageToken??"";
  return <section aria-label="Упоминания в заметках"><h3>Упоминания в заметках</h3>
    <QueryNotice query={{...query,stale:false}}/>
    {data?.interactions.length===0&&<p>Нет упоминаний.</p>}
    <ul>{data?.interactions.map(item=><li key={item.interactionId}>
      <a href={interactionHref(item.accountId,item.interactionId)}>{item.text}</a>
      {" · "}{dateText(item.recordedAt)} · {item.author}
    </li>)}</ul>
    <Button variant="secondary" disabled={query.busy} onClick={()=>{if(cursor)setCursor("");else void query.reload().catch(()=>{});}}>Обновить упоминания</Button>
    {next&&<Button variant="secondary" onClick={()=>setCursor(next)}>Следующие упоминания</Button>}
    {cursor&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor("")}>К последним упоминаниям</Button>}
  </section>;
}

function PreparedContactReceipt({intent,reload}:{intent:PurposeContact;reload:()=>Promise<unknown>}){
  const mutation=useMutation({
    storageKey:"crm.purpose-contact-notification."+intent.intentId,
    lookup:async(marker,signal)=>(await api.purposeContacts.getPurposeContact({
      intentId:marker.resourceId,receiptIdempotencyKey:marker.key
    },{signal})).confirmedMutation,
    refresh:reload,
  });
  return <>
    {intent.notificationAcknowledged?<span>Получение подтверждено</span>:
      <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>void mutation.runIntent(()=>prepareMutation(
        input=>api.purposeContacts.acknowledgePurposeContactNotification(input),{
          intentId:intent.intentId,precondition:{idempotencyKey:mutation.key,expectedVersion:intent.version}
        },intent.intentId),reload)}>Подтвердить получение</Button>}
    <MutationNotice state={mutation}/>
  </>;
}

function PreparedContactNotifications(){
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.purposeContacts.listPurposeContacts({
    personalPreparedOnly:true,page:{pageSize:12,pageToken:cursor},
  },{signal}),[cursor]));
  const data=!query.busy&&!query.stale&&!query.error?query.data:undefined;
  const next=data?.pageInfo?.nextPageToken??"";
  return <section aria-label="Подготовленные контакты"><h3>Подготовленные контакты</h3>
    <p>Подтверждённые задачи для вас с действующим согласием на исходную цель. Это уведомления внутри CRM, не отправленные клиенту сообщения.</p>
    <QueryNotice query={{...query,stale:false}}/>
    {data?.intents.length===0&&<p>{next?"На этой странице нет разрешённых контактов.":"Нет подготовленных контактов."}</p>}
    <ul>{data?.intents.map(intent=><li key={intent.intentId}>
      {intent.taskId&&<a href={taskHref(intent.taskId,intent.accountId)}>{intent.subject}</a>}
      {" · "}{intent.purpose}{" · "}
      <PreparedContactReceipt intent={intent} reload={query.reload}/>
    </li>)}</ul>
    <Button variant="secondary" disabled={query.busy} onClick={()=>{if(cursor)setCursor("");else void query.reload().catch(()=>{});}}>Обновить подготовленные контакты</Button>
    {next&&<Button variant="secondary" onClick={()=>setCursor(next)}>Следующие подготовленные контакты</Button>}
    {cursor&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor("")}>К началу подготовленных контактов</Button>}
  </section>;
}

function NotificationPreferences({storageKey}:{storageKey:string}){
  const [revision,setRevision]=useState(0);
  const refresh=useCallback(()=>setRevision(value=>value+1),[]);
  // Re-read enabled owner projections on return to a visible tab. No polling,
  // client-side notification clock, persisted message, or background request.
  useEffect(()=>{
    const onVisible=()=>{if(document.visibilityState==="visible")refresh();};
    document.addEventListener("visibilitychange",onVisible);
    return ()=>document.removeEventListener("visibilitychange",onVisible);
  },[refresh]);
  const [state,setState]=useState<{preferences?:Preferences;error:string}>(()=>{
    try{return {preferences:readPreferences(storageKey),error:""};}
    catch{return {error:"Настройки не прочитаны. Уведомления скрыты до восстановления настроек."};}
  });
  const save=(preferences:Preferences)=>{
    try{
      localStorage.setItem(storageKey,JSON.stringify(preferences));
      setState({preferences,error:""});
    }catch{
      setState({error:"Настройки не сохранены. Уведомления скрыты."});
    }
  };
  const prefs=state.preferences;
  return <>
    <p>Личные напоминания, просроченные задачи и упоминания в заметках, адресованные вам. Состояние проверяется сервером при чтении.
      Подготовленные контакты включаются вместе с напоминаниями задач. Настройки показа действуют только на этом устройстве; внешние сообщения и фоновая отправка не выполняются.</p>
    {state.error&&<p role="alert">{state.error}</p>}
    {!prefs?<Button variant="secondary" onClick={()=>save({reminders:false,overdue:false,mentions:false})}>Восстановить настройки с отключёнными уведомлениями</Button>:<>
      <label><input type="checkbox" checked={prefs.reminders} onChange={event=>save({...prefs,reminders:event.target.checked})}/> Показывать напоминания задач</label>
      {" "}<label><input type="checkbox" checked={prefs.overdue} onChange={event=>save({...prefs,overdue:event.target.checked})}/> Показывать просроченные задачи</label>
      {" "}<label><input type="checkbox" checked={prefs.mentions} onChange={event=>save({...prefs,mentions:event.target.checked})}/> Показывать упоминания</label>
      {!prefs.reminders&&!prefs.overdue&&!prefs.mentions&&<p>Все виды уведомлений отключены.</p>}
      {(prefs.reminders||prefs.overdue||prefs.mentions)&&
        <Button variant="secondary" onClick={refresh}>Обновить все уведомления</Button>}
      {prefs.reminders&&<NotificationList key={"reminders/"+revision} kind="reminders"/>}
      {prefs.reminders&&<PreparedContactNotifications key={"contacts/"+revision}/>}
      {prefs.overdue&&<NotificationList key={"overdue/"+revision} kind="overdue"/>}
      {prefs.mentions&&<MentionNotifications key={"mentions/"+revision}/>}
    </>}
  </>;
}

function ConfirmedPreferences({identity}:{identity:string}){
  const scope=useQuery(useCallback((signal:AbortSignal)=>preferenceKey(identity,signal),[identity]));
  return <><QueryNotice query={scope}/>
    {!scope.busy&&!scope.stale&&!scope.error&&scope.data&&
      <NotificationPreferences key={scope.data} storageKey={scope.data}/>}
  </>;
}

// Mounted only after Workday has confirmed a live human membership.
// Closing or disabling a type unmounts and cancels its original-owner read.
export function TaskNotifications({identity,open,onOpenChange}:{identity:string;open:boolean;onOpenChange:(open:boolean)=>void}){
  return <section aria-label="Личные уведомления">
    <h2>Личные уведомления</h2>
    <Button variant="secondary" onClick={()=>onOpenChange(!open)}>{open?"Закрыть уведомления":"Открыть уведомления"}</Button>
    {open&&<ConfirmedPreferences identity={identity}/>}
  </section>;
}
