import {useCallback,useState} from "react";
import {Button,SelectField,TextField,ScrollTable} from "@ultimate-crm/ui";
import {MemberRole,SalesReportDeliveryOutcome,SalesReportDeliveryExclusionReason} from "@ultimate-crm/client/cloudflare";
import type {SalesPerformanceReport} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice} from "./hooks";
import {allMembers,humanMember} from "./memberCatalog";

const label=(outcome:SalesReportDeliveryOutcome)=>outcome===SalesReportDeliveryOutcome.PENDING?"Ожидает срока":outcome===SalesReportDeliveryOutcome.RELEASED?"Выдана ссылка":outcome===SalesReportDeliveryOutcome.EXCLUDED?"Исключён при проверке прав":"Неизвестно";
const reasonLabel=(reason:SalesReportDeliveryExclusionReason)=>reason===SalesReportDeliveryExclusionReason.REVOKED?"Доступ к отчёту отозван":reason===SalesReportDeliveryExclusionReason.MEMBERSHIP_INACTIVE?"Членство неактивно или недоступно":reason===SalesReportDeliveryExclusionReason.MEMBERSHIP_CHANGED?"Редакция членства изменилась":reason===SalesReportDeliveryExclusionReason.REPORT_SCOPE?"Получатель вне области доступа отчёта":"—";
const stamp=(value:bigint)=>new Date(Number(value/1000000n)).toISOString();

export function SalesReportDelivery({report,isAdmin,revoked}:{report:SalesPerformanceReport;isAdmin:boolean;revoked:string[]}){
  const [deliveryId,setDeliveryId]=useState(newId);
  const [recipient,setRecipient]=useState("");
  const [due,setDue]=useState("");
  const [cursor,setCursor]=useState("");
  const reportId=report.reportId;
  const members=useQuery(useCallback(async(signal:AbortSignal)=>isAdmin?allMembers(signal):[],[isAdmin]));
  const list=useQuery(useCallback((signal:AbortSignal)=>api.deals.listSalesReportDeliveries({reportId,page:{pageSize:25,pageToken:cursor}},{signal}),[reportId,cursor]));
  const recipients=report.recipientEmail?[{email:report.recipientEmail,memberVersion:report.recipientMemberVersion}]:report.recipients;
  const eligible=!members.stale&&!members.error?members.data?.filter(m=>m.active&&humanMember(m.email)&&
    (m.role===MemberRole.ADMIN||m.role===MemberRole.VIEWER)&&!revoked.includes(m.email)&&
    (report.adminOnly?m.role===MemberRole.ADMIN:recipients.length===0||recipients.some(r=>r.email===m.email&&r.memberVersion===m.version)))??[]:[];
  const selected=eligible.find(m=>m.email===recipient);
  const ms=Date.parse(due),validDate=Number.isFinite(ms)&&ms>Date.now()&&ms-Date.now()<=366*86400000;
  const mutation=useMutation({
    storageKey:"crm.sales.report.delivery."+reportId,
    lookup:async({resourceId,key},signal)=>(await api.deals.listSalesReportDeliveries({reportId:resourceId,receiptIdempotencyKey:key,page:{pageSize:1}},{signal})).confirmedMutation,
    refresh:async()=>{setCursor("");await list.reload();}
  });
  const pending=mutation.busy||mutation.pending;
  const rows=!list.stale&&!list.error?list.data?.deliveries:undefined;
  return <section aria-label="Выдача отчёта по расписанию">
    <h5>Выдача отчёта по расписанию</h5>
    <p>Однократная внутренняя выдача ссылки на этот снимок. Не отправка письма, не новый снимок и не предоставление дополнительных прав. При наступлении срока Cron повторно проверяет действующее членство и отзыв доступа.</p>
    {isAdmin&&<form onSubmit={event=>{
      event.preventDefault();if(!selected||!validDate)return;
      void mutation.runIntent(()=>prepareMutation(api.deals.scheduleSalesReportDelivery,{
        deliveryId,reportId,recipient:{email:selected.email,memberVersion:selected.version},dueAtUnixNanos:BigInt(ms)*1000000n,precondition:{idempotencyKey:mutation.key}
      },reportId),async()=>{setDeliveryId(newId());setRecipient("");setDue("");setCursor("");await list.reload();});
    }}>
      <SelectField label="Получатель отложенного отчёта" value={recipient} disabled={pending||members.busy||!!members.error} onChange={event=>{setRecipient(event.target.value);mutation.changed();}}>
        <option value="">Выберите сотрудника</option>{eligible.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
      </SelectField>
      <TextField label="Дата и время выдачи (местное время)" type="datetime-local" value={due} required disabled={pending} onChange={event=>{setDue(event.target.value);mutation.changed();}}/>
      {validDate&&<p>Срок UTC: {new Date(ms).toISOString()}</p>}
      <Button type="submit" disabled={pending||!selected||!validDate}>Запланировать выдачу отчёта</Button>
      <QueryNotice query={members}/>
    </form>}
    <MutationNotice state={mutation}/>
    <Button variant="secondary" disabled={list.busy} onClick={()=>void list.reload()}>Обновить результаты выдачи</Button>
    <QueryNotice query={list}/>
    {rows&&<ScrollTable label="Результаты выдачи отчёта"><table><thead><tr>{isAdmin&&<th>Получатель</th>}<th>Срок UTC</th><th>Результат</th>{isAdmin&&<th>Причина исключения</th>}<th>Обработано UTC</th></tr></thead><tbody>
      {rows.map(row=><tr key={row.deliveryId}>{isAdmin&&<td>{row.recipientEmail}</td>}<td>{stamp(row.dueAtUnixNanos)}</td><td>{label(row.outcome)}</td>{isAdmin&&<td>{reasonLabel(row.exclusionReason)}</td>}<td>{row.processedAtUnixNanos===undefined?"—":stamp(row.processedAtUnixNanos)}</td></tr>)}
    </tbody></table>{rows.length===0&&<p>Нет доступных записей выдачи.</p>}</ScrollTable>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница выдачи</Button>}
    {list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница выдачи</Button>}
  </section>;
}
