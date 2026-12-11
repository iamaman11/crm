import {useCallback,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {AccountTimelineSource} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {useQuery,QueryNotice} from "./hooks";
import {automationHref,dealHref,projectHref,serviceHref} from "./routes";

const actionLabels:Readonly<Record<string,string>>={
  recorded:"Взаимодействие записано",created:"Сделка создана",updated:"Сделка изменена",
  moved:"Этап изменён",closed:"Сделка закрыта",reopened:"Сделка открыта повторно",
  create:"Обращение создано",assign:"Назначен ответственный",priority:"Приоритет изменён",
  start:"Работа начата",resolve:"Обращение решено",reopen:"Обращение открыто повторно",
  note:"Добавлена заметка",
  project_created:"Проект создан",project_milestone_completed:"Этап проекта завершён",
  project_completed:"Проект завершён"
};

export function CustomerTimeline({accountId}:{accountId:string}) {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.overview.getAccountOverview({
    accountId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[accountId,cursor]));
  const confirmed=!query.busy&&!query.error&&!query.stale?query.data:undefined;
  const page=confirmed?.timeline;
  const next=confirmed?.pageInfo?.nextPageToken??"";
  return <section aria-label="Междоменная история клиента">
    <h3>Междоменная история клиента</h3>
    <p>Взаимодействия, события сделок, обращений и завершения работ по проектам в порядке времени. Подробности — в исходной записи.</p>
    <QueryNotice query={query}/>
    <ol>{page?.events.map(event=>{
      const source=event.source===AccountTimelineSource.INTERACTION?"Взаимодействие":
        event.source===AccountTimelineSource.DEAL?"Сделка":
        event.source===AccountTimelineSource.CASE?"Обращение":
        event.source===AccountTimelineSource.PROJECT?"Проект":"Неизвестный источник";
      const href=event.source===AccountTimelineSource.INTERACTION?automationHref(event.resourceId):
        event.source===AccountTimelineSource.DEAL?dealHref(event.resourceId):
        event.source===AccountTimelineSource.CASE?serviceHref({accountId,caseId:event.resourceId}):
        event.source===AccountTimelineSource.PROJECT?projectHref({accountId,projectId:event.resourceId}):undefined;
      return <li key={event.source+":"+event.resourceId+":"+event.resourceVersion.toString()}>
        {dateText(event.occurredAt)} · {actionLabels[event.actionCode]??event.actionCode}
        {" · "}{href?<a href={href}>{source} {event.resourceId}</a>:<span>{source}</span>}
        {" · версия "}{event.resourceVersion.toString()}
      </li>;
    })}</ol>
    {page?.events.length===0&&<p>Событий на этой странице нет.</p>}
    {next&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor(next)}>Более ранние события</Button>}
    {cursor&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor("")}>К последним событиям</Button>}
  </section>;
}
