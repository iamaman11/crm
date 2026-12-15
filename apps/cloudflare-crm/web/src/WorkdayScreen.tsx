import {useCallback,useMemo,useState} from "react";
import {Button,PageHeader,SelectField} from "@ultimate-crm/ui";
import {InteractionKind,TaskStatus,AppointmentStatus,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {Task} from "@ultimate-crm/client/cloudflare";
import {api,dateText,timestamp} from "./api";
import {useQuery,QueryNotice} from "./hooks";
import {accountHref,dealHref,taskHref,workdayHref,fieldWorkHref,interactionHref} from "./routes";
import {navigateTo} from "./navigation";
import {allTeams} from "./teamCatalog";
import {ownerWire,ownerValue,ownerChoices} from "./ownerCatalog";
import {humanMember,allMembers} from "./memberCatalog";
import {MAX_WORKDAY_SELECTION,useWorkdayBulk,WorkdayBulkPanel} from "./WorkdayBulkCompletion";
import {TaskNotifications} from "./TaskNotifications";

function localToday():string {
  const now=new Date();
  return [String(now.getFullYear()).padStart(4,"0"),
    String(now.getMonth()+1).padStart(2,"0"),
    String(now.getDate()).padStart(2,"0")].join("-");
}

type BucketKind="before"|"today"|"after"|"undated";
function TaskBucket({title,kind,start,before,mine,teamId,batch,canComplete}:{title:string;kind:BucketKind;
  start:string;before:string;mine:boolean;teamId:string;batch:ReturnType<typeof useWorkdayBulk>;canComplete:(task:Task)=>boolean}) {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.tasks.listTasks({
    page:{pageSize:12,pageToken:cursor},
    status:TaskStatus.OPEN,
    assignedToMe:mine,
    ...(teamId?{ownerFilter:ownerWire("team:"+teamId)}:{}),
    sortByDue:kind!=="undated",
    withoutDueOnly:kind==="undated",
    ...(kind==="today"||kind==="after"?{dueFrom:timestamp(kind==="today"?start:before)}:{}),
    ...(kind==="before"||kind==="today"?{dueBefore:timestamp(kind==="before"?start:before)}:{}),
  },{signal}),[kind,start,before,cursor,mine,teamId]));
  const current=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  const tasks=current?.tasks??[];
  const next=current?.pageInfo?.nextPageToken??"";
  return <section aria-label={title}>
    <h2>{title}</h2>
    <QueryNotice query={{...query,stale:false}}/>
    {!query.busy&&!query.error&&tasks.length===0&&<p>Нет открытых задач в этом разделе.</p>}
    <ul>{tasks.map(task=><li key={task.taskId}>
      {canComplete(task)&&<input type="checkbox" aria-label={"Выбрать задачу "+task.subject}
        checked={batch.selected.some(row=>row.taskId===task.taskId)}
        disabled={batch.locked||query.busy||!!query.error||(!batch.selected.some(row=>row.taskId===task.taskId)&&batch.selected.length>=MAX_WORKDAY_SELECTION)}
        onChange={event=>batch.change(task,event.target.checked)}/>}{" "}
      <a href={taskHref(task.taskId,task.accountId)}><strong>{task.subject}</strong></a>
      {" · "}{dateText(task.dueAt)}
      <p>Клиент: <a href={accountHref(task.accountId)}>
        {current?.accountNames[task.accountId]||"Открыть клиента"}
      </a>{task.relatedDealId?<> · <a href={dealHref(task.relatedDealId)}>Связанная сделка</a></>:null}</p>
    </li>)}</ul>
    {next&&<Button variant="secondary" type="button" disabled={query.busy}
      onClick={()=>setCursor(next)}>Следующие задачи: {title}</Button>}
    {cursor&&<Button variant="secondary" type="button" disabled={query.busy}
      onClick={()=>setCursor("")}>К первой странице: {title}</Button>}
  </section>;
}

function interactionKind(kind:InteractionKind):string {
  if(kind===InteractionKind.CALL)return "Звонок";
  if(kind===InteractionKind.MEETING)return "Встреча";
  if(kind===InteractionKind.NOTE)return "Заметка";
  return "Событие";
}

function RecentInteractions() {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.interactions.listInteractions({
    recentAcrossAccounts:true,page:{pageSize:12,pageToken:cursor}
  },{signal}),[cursor]));
  const current=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  const items=current?.interactions??[];
  const next=current?.pageInfo?.nextPageToken??"";
  return <section aria-label="Последние взаимодействия">
    <h2>Последние взаимодействия</h2>
    <p>Реальные звонки, встречи и заметки из доступного tenant, по времени события.</p>
    <QueryNotice query={{...query,stale:false}}/>
    {!query.busy&&!query.error&&items.length===0&&<p>Взаимодействий ещё нет.</p>}
    <ul>{items.map(item=><li key={item.interactionId}>
      <strong>{interactionKind(item.kind)}</strong>{" · "}{dateText(item.occurredAt)}
      <p>{item.text}</p>
      <p><a href={interactionHref(item.accountId,item.interactionId)}>Открыть исходное взаимодействие</a></p>
      <p>Клиент: <a href={accountHref(item.accountId)}>
        {current?.accountNames[item.accountId]||"Открыть клиента"}
      </a>{item.dealId?<> · <a href={dealHref(item.dealId)}>Связанная сделка</a></>:null}
      {" · "}Автор: {item.author}</p>
    </li>)}</ul>
    {next&&<Button type="button" variant="secondary" disabled={query.busy}
      onClick={()=>setCursor(next)}>Более ранние взаимодействия</Button>}
    {cursor&&<Button type="button" variant="secondary" disabled={query.busy}
      onClick={()=>setCursor("")}>К последним взаимодействиям</Button>}
  </section>;
}

function Appointments({start,before,mine,day}:{start:string;before:string;mine:boolean;day:string}) {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.fieldWork.listAppointments({
    page:{pageSize:25,pageToken:cursor},assignedToMe:mine,status:AppointmentStatus.RESERVED,
    startsBefore:timestamp(before),endsAfter:timestamp(start)
  },{signal}),[cursor,mine,start,before]));
  const current=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  const next=current?.pageInfo?.nextPageToken??"";
  return <section aria-label="Встречи и выезды"><h2>Встречи и выезды</h2><QueryNotice query={{...query,stale:false}}/>
    {!query.busy&&!query.error&&!current?.appointments.length&&<p>Назначений на дату нет.</p>}
    <ul>{current?.appointments.map(a=><li key={a.appointmentId}><a href={fieldWorkHref({tab:"schedule",appointmentId:a.appointmentId})}>{a.title}</a>
      {" · "}{dateText(a.reservation?.window?.start)} — {dateText(a.reservation?.window?.end)} · {a.reservation?.memberIdentity}
      {a.workOrderId&&<> · <a href={fieldWorkHref({workOrderId:a.workOrderId})}>Наряд</a></>}</li>)}</ul>
    {next&&<Button variant="secondary" onClick={()=>setCursor(next)}>Следующие назначения</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>В начало</Button>}
    <p><a href={fieldWorkHref({tab:"schedule",day,mine})}>Открыть календарь</a></p></section>;
}

function WorkdayGuide({canAdmin,day,teamId}:{canAdmin:boolean;day:string;teamId:string}) {
  return <details>
    <summary>Как начать работу</summary>
    <section aria-label="Первые шаги в CRM">
      <h2>Первые шаги в CRM</h2>
      <ol>
        <li><a href="#search">Найти клиента или запись</a> по имени, названию или идентификатору.
          Откройте найденную карточку и проверьте связи, прежде чем создавать новую.</li>
        {canAdmin&&<li><a href="#parties">Создать участника</a>, если его ещё нет.
          Затем откройте его карточку и создайте клиента для дальнейшей работы.</li>}
        <li><a href={workdayHref(day,true)}>Открыть личную очередь</a> и выбрать задачу по сроку.
          В карточке доступны действия, разрешённые для вашей роли.</li>
        {canAdmin&&<li><a href="#tasks">Создать первую задачу</a>. Нажмите «Новая задача»,
          выберите клиента, укажите тему, срок и ответственного. После подтверждения записи
          найдите задачу по названию и откройте её карточку.</li>}
        <li><a href={workdayHref(day,false,teamId,true)}>Проверить исключения руководителя</a>:
          причина, текущий ответственный и переход к исходной записи.</li>
        {canAdmin&&<li><a href="#data">Импортировать клиентские данные</a> из CSV.
          Выберите источник и проверьте предпросмотр, ошибки и возможные дубли до подтверждения импорта.</li>}
      </ol>
      <p>Ctrl+K / ⌘K — быстрый переход к подтверждённым записям. Подсказки не создают
        данные сами: результат каждой записи подтверждает исходный владелец.</p>
    </section>
  </details>;
}

/** SK-06 uses the same generated Task and Interaction clients and original owners. */
export function WorkdayScreen({day,mine=false,teamId=""}:{day:string;mine?:boolean;teamId?:string}) {
  const teams=useQuery(useCallback(allTeams,[]));
  const chosen=day||localToday();
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const canAdmin=!me.busy&&!me.error&&me.data?.active===true&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email);
  const members=useQuery(useCallback((signal:AbortSignal)=>canAdmin?allMembers(signal):Promise.resolve([]),[canAdmin]));
  const choices=members.busy||members.error||teams.busy||teams.error?[]:ownerChoices(members.data??[],teams.data??[]);
  const [revision,setRevision]=useState(0);
  // Preserve panel visibility through a signed membership refresh, but
  // never carry an open panel over to a different confirmed identity.
  const [notificationIdentity,setNotificationIdentity]=useState<string>();
  const batch=useWorkdayBulk(()=>setRevision(value=>value+1),canAdmin,choices);
  const refreshWorkday=()=>{
    // Do not discard an outstanding bulk intent or its receipt markers.
    void me.reload().catch(()=>{});
    void teams.reload().catch(()=>{});
    setRevision(value=>value+1);
  };
  const canComplete=(task:Task)=>!me.busy&&!me.error&&me.data?.active===true&&humanMember(me.data.email)&&
    (me.data.role===MemberRole.ADMIN||(me.data.role===MemberRole.VIEWER&&ownerValue(task.owner)==="actor:"+me.data.email));
  // Browser-local calendar bounds; explicit local date, not a 24h UTC guess.
  // Adjacent local midnights also cover daylight-saving transitions correctly.
  const bounds=useMemo(()=>{
    const [year,month,date]=chosen.split("-").map(Number);
    if(year===undefined||month===undefined||date===undefined)
      throw Error("Некорректная дата рабочего дня");
    const start=new Date(year,month-1,date);
    const before=new Date(year,month-1,date+1);
    return {start:start.toISOString(),before:before.toISOString()};
  },[chosen]);
  return <>
    <PageHeader title="Рабочий день"
      description="Действующие задачи по сроку, связанные клиенты и сделки, последние взаимодействия."/>
    <p><a href={workdayHref(day,false)}>Общая очередь</a>{" · "}
      <a href={workdayHref(day,true)}>Моя очередь по подписанной сессии</a>{" · "}
      <a href="#team">Команда и нагрузка</a>{" · "}
      <a href={workdayHref("",false,teamId,true)}>Очередь исключений руководителя</a></p>
    <Button variant="secondary" disabled={batch.busy||me.busy||teams.busy} onClick={refreshWorkday}>Обновить рабочий день</Button>
    <p><small>Обновление перечитывает текущие данные с первой страницы, сохраняя дату и очередь. Выбранные для массового действия версии проверяются при записи.</small></p>
    <QueryNotice query={teams}/>
    <SelectField label="Командная очередь" value={teamId} onChange={e=>navigateTo(workdayHref(day,false,e.target.value))}>
      <option value="">Все команды</option>{teams.data?.map(t=><option key={t.teamId} value={t.teamId}>{t.name}{t.active?"":" (архив)"}</option>)}
    </SelectField>
    <p><label>Дата рабочего дня{" "}
      <input type="date" value={chosen} min="2000-01-01" max="2100-12-31"
        onChange={event=>{if(event.target.value)navigateTo(workdayHref(event.target.value,mine,teamId));}}/>
    </label>{" · "}<a href={workdayHref("",mine,teamId)}>Сегодня</a></p>
    <p>Время считается по часовому поясу браузера: {Intl.DateTimeFormat().resolvedOptions().timeZone}.
      Показаны {mine?"только задачи подписанного актора":teamId?"задачи выбранной команды":"все доступные открытые задачи"}
      текущего tenant. Список сортируется и ограничивается исходным владельцем до выдачи,
      а не по неполной странице в браузере. Режим «Моя очередь» сверяет настоящую
      идентичность Cloudflare Access, не строку email из браузера.</p>
    <QueryNotice query={me}/>{canAdmin&&<QueryNotice query={members}/>}
    {!me.busy&&!me.error&&!me.stale&&me.data?.active&&humanMember(me.data.email)&&
      <><TaskNotifications key={me.data.email} identity={me.data.email}
        open={notificationIdentity===me.data.email}
        onOpenChange={open=>setNotificationIdentity(open?me.data?.email:undefined)}/>
        <WorkdayGuide canAdmin={canAdmin} day={day} teamId={teamId}/></>}
    {!me.busy&&!me.error&&me.data?.active&&humanMember(me.data.email)&&<WorkdayBulkPanel batch={batch} canAdmin={canAdmin} choices={choices}/>}
    <TaskBucket key={chosen+"/before/"+revision} title="До выбранной даты" kind="before"
      start={bounds.start} before={bounds.before} mine={mine} teamId={teamId} batch={batch} canComplete={canComplete}/>
    <TaskBucket key={chosen+"/today/"+revision} title="На выбранную дату" kind="today"
      start={bounds.start} before={bounds.before} mine={mine} teamId={teamId} batch={batch} canComplete={canComplete}/>
    <TaskBucket key={chosen+"/after/"+revision} title="Ближайшие после даты" kind="after"
      start={bounds.start} before={bounds.before} mine={mine} teamId={teamId} batch={batch} canComplete={canComplete}/>
    <TaskBucket key={chosen+"/undated/"+revision} title="Без срока" kind="undated"
      start={bounds.start} before={bounds.before} mine={mine} teamId={teamId} batch={batch} canComplete={canComplete}/>
    {!teamId?<Appointments key={chosen+"/"+mine+"/"+revision} start={bounds.start} before={bounds.before} mine={mine} day={chosen}/>:<p>Встречи назначаются сотрудникам. <a href={fieldWorkHref({tab:"schedule",day:chosen})}>Календарь назначений</a>.</p>}
    <RecentInteractions key={revision}/>
    <p><a href="#tasks">Все задачи</a>{" · "}<a href="#sales">Все сделки</a>
      {" · "}<a href="#insights">Аналитика бизнеса и риски</a></p>
  </>;
}
