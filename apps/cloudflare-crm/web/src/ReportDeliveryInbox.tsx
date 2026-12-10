import {useCallback,useState} from "react";
import {Button,Card,ScrollTable} from "@ultimate-crm/ui";
import {api} from "./api";
import {QueryNotice,useQuery} from "./hooks";
import {salesPerformanceReportHref} from "./routes";

const stamp=(value:bigint)=>new Date(Number(value/1000000n)).toISOString();

/** The server only returns currently authorized releases addressed to me. */
export function ReportDeliveryInbox(){
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.deals.listSalesReportDeliveries({page:{pageSize:25,pageToken:cursor}},{signal}),[cursor]));
  const rows=!query.stale&&!query.error?query.data?.deliveries:undefined;
  return <Card><section aria-label="Полученные отчёты">
    <h3>Полученные отчёты</h3>
    <p>Личные ссылки на выданные сохранённые отчёты. Доступ проверяется при каждом чтении и переходе к источнику.</p>
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload()}>Обновить полученные отчёты</Button>
    <QueryNotice query={query}/>
    {rows&&<ScrollTable label="Список полученных отчётов"><table><thead><tr><th scope="col">Отчёт</th><th scope="col">Срок UTC</th><th scope="col">Выдано UTC</th></tr></thead><tbody>
      {rows.map(row=><tr key={row.deliveryId}><th scope="row"><a href={salesPerformanceReportHref(row.reportId)}>Открыть отчёт {row.reportId}</a></th><td>{stamp(row.dueAtUnixNanos)}</td><td>{row.processedAtUnixNanos===undefined?"—":stamp(row.processedAtUnixNanos)}</td></tr>)}
    </tbody></table>{rows.length===0&&<p>Нет полученных отчётов.</p>}</ScrollTable>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница полученных отчётов</Button>}
    {!query.stale&&!query.error&&query.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}>Следующая страница полученных отчётов</Button>}
  </section></Card>;
}
