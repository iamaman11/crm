import {useCallback,useState} from "react";
import {Button,ScrollTable} from "@ultimate-crm/ui";
import type {BusinessReportField} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {useQuery,QueryNotice} from "./hooks";

type OpenSelection={accountId:string;start:string;end:string;fields:BusinessReportField[];definitionId:string};
const date=(seconds:bigint)=>new Date(Number(seconds)*1000).toISOString().slice(0,10);
export function BusinessReportDefinitions({revision,onOpen}:{revision:number;onOpen:(selection:OpenSelection)=>void}){
  const [cursor,setCursor]=useState("");
  const list=useQuery(useCallback((signal:AbortSignal)=>api.deals.listBusinessReportDefinitions({page:{pageSize:25,pageToken:cursor}},{signal}),[cursor,revision]));
  const rows=!list.stale&&!list.error?list.data?.definitions:undefined;
  return <section aria-label="Сохранённые конфигурации межмодульных отчётов">
    <h3>Сохранённые конфигурации межмодульных отчётов</h3>
    <p>Открытие восстанавливает фильтры и порядок полей. Значения рассчитываются заново по действующим правам. Это не исторические снимки.</p>
    <QueryNotice query={list}/>
    {rows&&<ScrollTable label="Список конфигураций межмодульных отчётов"><table><thead><tr><th scope="col">Название</th><th scope="col">Область</th><th scope="col">Период UTC</th><th scope="col">Показатели</th><th scope="col">Действие</th></tr></thead><tbody>
      {rows.map(d=>{const s=d.selection;const valid=!!s&&s.startUnixSeconds%86400n===0n&&s.endExclusiveUnixSeconds%86400n===0n;return <tr key={d.definitionId}><th scope="row">{d.name}{d.adminOnly?" · Только администраторы":""}</th><td>{s?.accountId??"Все доступные клиенты"}</td><td>{s?valid?date(s.startUnixSeconds)+" — "+date(s.endExclusiveUnixSeconds):"Точный интервал UTC в API":"—"}</td><td>{s?.fields.length??0}</td><td><Button variant="secondary" disabled={!valid} onClick={()=>{if(s&&valid)onOpen({accountId:s.accountId??"",start:date(s.startUnixSeconds),end:date(s.endExclusiveUnixSeconds),fields:s.fields,definitionId:d.definitionId});}}>Открыть конфигурацию</Button></td></tr>;})}
    </tbody></table>{rows.length===0&&<p>Сохранённых конфигураций нет.</p>}</ScrollTable>}
    {cursor&&<Button variant="secondary" disabled={list.busy} onClick={()=>setCursor("")}>Первая страница конфигураций</Button>}
    {!list.stale&&!list.error&&list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={list.busy} onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница конфигураций</Button>}
  </section>;
}
