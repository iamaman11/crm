import {useCallback,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {AccountTimelineSource} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {useQuery,QueryNotice} from "./hooks";
import {automationHref,dealHref,serviceHref} from "./routes";

const actionLabels:Readonly<Record<string,string>>={
  recorded:"Взаимодействие записано",created:"Сделка создана",updated:"Сделка изменена",
  moved:"Этап изменён",closed:"Сделка закрыта",reopened:"Сделка открыта повторно",
  create:"Обращение создано",assign:"Назначен ответственный",priority:"Приоритет изменён",
  start:"Работа начата",resolve:"Обращение решено",reopen:"Обращение открыто повторно",
  note:"Добавлена заметка"
};

export function CustomerTimeline({accountId}:{accountId:string}) {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.overview.getAccountOverview({
    accountId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[accountId,cursor]));
  const page=query.error?undefined:query.data?.timeline;
  const next=query.error?"":query.data?.pageInfo?.nextPageToken??"";
  return <section aria-label="Междоменная история клиента">
    <h3>Междоменная история клиента</h3>
    <p>Взаимодействия, события сделок и обращений в порядке времени. Подробности — в исходной записи.</p>
    <QueryNotice query={query}/>
    <ol>{page?.events.map(event=>{
      const source=event.source===AccountTimelineSource.INTERACTION?"Взаимодействие":
        event.source===AccountTimelineSource.DEAL?"Сделка":"Обращение";
      const href=event.source===AccountTimelineSource.INTERACTION?automationHref(event.resourceId):
        event.source===AccountTimelineSource.DEAL?dealHref(event.resourceId):
        serviceHref({accountId,caseId:event.resourceId});
      return <li key={event.source+":"+event.resourceId+":"+event.resourceVersion.toString()}>
        {dateText(event.occurredAt)} · {actionLabels[event.actionCode]??event.actionCode}
        {" · "}<a href={href}>{source} {event.resourceId}</a>
        {" · версия "}{event.resourceVersion.toString()}
      </li>;
    })}</ol>
    {page?.events.length===0&&<p>Событий на этой странице нет.</p>}
    {next&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor(next)}>Более ранние события</Button>}
    {cursor&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor("")}>К последним событиям</Button>}
  </section>;
}
