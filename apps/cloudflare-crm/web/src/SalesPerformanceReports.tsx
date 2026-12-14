import {useCallback,useState} from "react";
import {Button,TextField,SelectField,ScrollTable} from "@ultimate-crm/ui";
import {SalesAnalyticsExportKind,SalesForecastDisposition,SalesPerformanceComparisonStatus,SalesReportMetricField as MetricField,SalesReportMetricUnit as MetricUnit} from "@ultimate-crm/client/cloudflare";
import type {SalesPerformanceReport,SalesQuota,SalesQuotaFactCursor,SalesForecastSource,PreviewSalesPerformanceReportResponse,SalesReportMetric} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {useQuery,useReadAction,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";
import {decimalDisplay,weightedMoneyText,percentText} from "./money";
import type {CurrencyCatalog} from "./money";
import {inputDate} from "./calendarInput";
import {dealHref,salesPerformanceReportHref} from "./routes";
import {navigateTo} from "./navigation";
import {SalesForecastGovernance} from "./SalesForecastGovernance";
import {SalesExportButton} from "./SalesExportButton";
import {SalesReportDelivery} from "./SalesReportDelivery";
import {allMembers,humanMember} from "./memberCatalog";
import styles from "./App.module.css";
import {forecastCategoryText,probabilitySourceText} from "./DealRecord";

function ratio(value:string|undefined):string {
  if(value===undefined)return "Не применимо";
  const n=BigInt(value),abs=n<0n?-n:n;
  return (n<0n?"−":"")+(abs/100n).toString()+"."+(abs%100n).toString().padStart(2,"0")+"%";
}
function disposition(value:SalesForecastDisposition):string {
  switch(value){
    case SalesForecastDisposition.INCLUDED:return "В прогнозе";
    case SalesForecastDisposition.UNALLOCATED:return "Не распределена";
    case SalesForecastDisposition.UNDATED:return "Нет даты";
    case SalesForecastDisposition.OMITTED:return "Исключена";
    case SalesForecastDisposition.MISSING_AMOUNT:return "Нет суммы";
    case SalesForecastDisposition.OTHER_CURRENCY:return "Другая валюта";
    case SalesForecastDisposition.OUTSIDE_PERIOD:return "За пределами периода";
    case SalesForecastDisposition.OUTSIDE_SCOPE:return "За пределами области цели";
    default:return "Неизвестная причина";
  }
}
function money(value:string,code:string,currencies:CurrencyCatalog|undefined):string {
  return currencies?decimalDisplay(BigInt(value),code,currencies)+" "+code:value+" minor units "+code;
}
function weighted(value:string,code:string,currencies:CurrencyCatalog|undefined):string {
  return currencies?weightedMoneyText(value,code,currencies):value+" × 1/10000 minor units "+code;
}
function time(value:bigint):string {return new Date(Number(value/1000000n)).toISOString();}

const reportMetrics:ReadonlyArray<{field:MetricField;label:string}>=[
  {field:MetricField.TARGET,label:"Плановая сумма"},
  {field:MetricField.NET,label:"Фактическая сумма нетто"},
  {field:MetricField.REMAINING,label:"Остаток плана"},
  {field:MetricField.ATTAINMENT,label:"Выполнение плана"},
  {field:MetricField.WON_COUNT,label:"Выигранные сделки"},
  {field:MetricField.LOST_COUNT,label:"Проигранные сделки"},
  {field:MetricField.OPEN_FORECAST,label:"Открытый прогноз"},
  {field:MetricField.WEIGHTED_FORECAST,label:"Взвешенный прогноз"},
  {field:MetricField.WEIGHTED_COVERAGE,label:"Взвешенное покрытие"},
  {field:MetricField.UNKNOWN_HISTORY_COUNT,label:"Неизвестная история"},
  {field:MetricField.OTHER_CURRENCY_COUNT,label:"Сделки в другой валюте"},
  {field:MetricField.RECIPIENT_COUNT,label:"Число адресных получателей (только администратор)"},
];
function metricValue(metric:SalesReportMetric,currencies:CurrencyCatalog|undefined):string{
  const value=metric.exactValue;
  if(value===undefined)return "Не применимо";
  switch(metric.unit){
    case MetricUnit.MINOR_UNITS:return metric.currencyCode?money(value,metric.currencyCode,currencies):"Нет валюты";
    case MetricUnit.WEIGHTED_MINOR_UNITS:return metric.currencyCode?weighted(value,metric.currencyCode,currencies):"Нет валюты";
    case MetricUnit.BASIS_POINTS:return ratio(value);
    case MetricUnit.COUNT:return value;
    default:return "Неизвестная единица";
  }
}
function MetricPresentation({metrics,currencies}:{metrics:SalesReportMetric[];currencies:CurrencyCatalog|undefined}){
  return <section aria-label="Выбранные показатели отчёта">
    <h5>Выбранные показатели отчёта</h5>
    <p>Порядок и значения зафиксированы в снимке; сервер возвращает только разрешённые для текущего пользователя показатели.</p>
    {metrics.length===0?<p>Нет доступных показателей.</p>:<ScrollTable label="Выбранные показатели — таблица"><table><thead><tr><th scope="col">Показатель</th><th scope="col">Значение</th></tr></thead><tbody>
      {metrics.map(metric=><tr key={metric.field}><th scope="row">{reportMetrics.find(m=>m.field===metric.field)?.label??"Неизвестный показатель"}</th><td>{metricValue(metric,currencies)}</td></tr>)}
    </tbody></table></ScrollTable>}
  </section>;
}
function Summary({report,currencies}:{report:SalesPerformanceReport;currencies:CurrencyCatalog|undefined}){
  const a=report.actuals,f=report.forecast,c=report.quota?.configuration;
  if(!a||!f||!c?.target)return <p role="alert">Отсутствуют обязательные данные отчёта.</p>;
  const code=c.target.currencyCode;
  return <>
    <p>{c.name} · версия {report.quota?.version.toString()} · {inputDate(c.period?.startDate)} — {inputDate(c.period?.endDate)} · {c.period?.timeZone}</p>
    <p>Снимок: {time(report.capturedAtUnixNanos)} · последовательность {report.eventSequence.toString()} · формула v{report.formulaVersion} · {report.capturedBy}</p>
    <p>План: {money(c.target.minorUnits.toString(),code,currencies)} · Выигрыши: {money(a.grossMinorUnits,code,currencies)} · Сторно: {money(a.reversalMinorUnits,code,currencies)}</p>
    <p>Нетто: {money(a.netMinorUnits,code,currencies)} · Остаток: {money(a.remainingMinorUnits,code,currencies)} · Выполнение: {ratio(a.attainmentBasisPoints)}</p>
    <p>Выигрышей: {a.wonCount.toString()} · проигрышей: {a.lostCount.toString()} · сторно: {a.reversalCount.toString()} · без суммы: {a.missingAmountCount.toString()} · без исторического факта: {a.unknownHistoryCount.toString()} · не распределено: {a.unallocatedCount.toString()}</p>
    <h5>Прогнозное покрытие остатка цели</h5>
    <p>Открытый портфель: {money(f.openMinorUnits,code,currencies)} · Взвешенный: {weighted(f.weightedMinorUnitsTimesBasisPoints,code,currencies)}</p>
    <p>Покрытие остатка: {ratio(f.openCoverageBasisPoints)} · взвешенное покрытие: {ratio(f.weightedCoverageBasisPoints)}</p>
    <p>Включено: {f.includedCount.toString()} · не распределено: {f.unallocatedCount.toString()} · без даты: {f.undatedCount.toString()} · исключено: {f.omittedCount.toString()} · без суммы: {f.missingAmountCount.toString()} · другая валюта: {f.otherCurrencyCount.toString()}</p>
    <p>Причины исключения не пересекаются: неизвестная область → отсутствие даты → исключённая категория → сумма/валюта. Известные сделки другой области или вне периода не входят в снимок. Взвешенная сумма — оценка, не выручка; будущая явная атрибуция не предполагается.</p>
    <ul>{f.buckets.map(b=><li key={b.category}>{forecastCategoryText(b.category)} · {b.dealCount.toString()} · {money(b.openMinorUnits,code,currencies)} · {weighted(b.weightedMinorUnitsTimesBasisPoints,code,currencies)}</li>)}</ul>
  </>;
}
function SourceTable({sources,currencies}:{sources:SalesForecastSource[];currencies:CurrencyCatalog|undefined}){
  return <ScrollTable label="Исходные сделки прогноза">
    <table><thead><tr><th scope="col">Сделка на момент снимка</th><th scope="col">Дата</th><th scope="col">Сумма</th><th scope="col">Прогноз</th><th scope="col">Атрибуция</th><th scope="col">Участие</th></tr></thead>
      <tbody>{sources.map(s=><tr key={s.dealId}><th scope="row"><a href={dealHref(s.dealId)}>{s.dealId}</a> · v{s.dealVersion.toString()}</th>
        <td>{inputDate(s.expectedCloseDate)||"—"}</td>
        <td>{s.amount?money(s.amount.minorUnits.toString(),s.amount.currencyCode,currencies):"—"}</td>
        <td>{forecastCategoryText(s.category)} · {percentText(s.probabilityBasisPoints)}% · {probabilitySourceText(s.probabilitySource)}</td>
        <td>{s.creditedActor??"—"} · {s.creditedTeam?.name??"—"} · {s.creditedTerritory?.name??"—"}</td>
        <td>{disposition(s.disposition)}</td></tr>)}</tbody>
    </table>{sources.length===0&&<p>На этой странице нет исходных сделок.</p>}
  </ScrollTable>;
}

export function SalesPerformanceReports({isAdmin,quota,reportId,currencies}:{isAdmin:boolean;quota:SalesQuota|undefined;reportId:string;currencies:CurrencyCatalog|undefined}){
  const [reportCursor,setReportCursor]=useState("");
  const [quotaOnly,setQuotaOnly]=useState(false);
  const [draftId,setDraftId]=useState(newId);
  const [name,setName]=useState("");
  const [adminOnly,setAdminOnly]=useState(false);
  const [metricFields,setMetricFields]=useState<MetricField[]>([]);
  const [recipient,setRecipient]=useState<string[]>([]);
  const [revokeRecipient,setRevokeRecipient]=useState("");
  const members=useQuery(useCallback(async(signal:AbortSignal)=>isAdmin?allMembers(signal):[],[isAdmin]));
  const member=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const selectedRecipients=!members.stale&&!members.error?members.data?.filter(m=>recipient.includes(m.email)&&m.active&&humanMember(m.email))??[]:[];
  const validRecipients=recipient.length<=20&&recipient.length===selectedRecipients.length;
  const recipientsOf=(r:SalesPerformanceReport)=>r.recipientEmail?[{email:r.recipientEmail,memberVersion:r.recipientMemberVersion}]:r.recipients;
  const canSee=(r:SalesPerformanceReport|undefined)=>!!r&&(isAdmin||(!r.adminOnly&&(recipientsOf(r).length===0||(!member.stale&&!member.error&&member.data?.active&&recipientsOf(r).some(x=>member.data?.email===x.email&&member.data?.version===x.memberVersion)))));
  const [opened,setOpened]=useState(reportId);
  const [actualAfter,setActualAfter]=useState<SalesQuotaFactCursor>();
  const [forecastAfter,setForecastAfter]=useState("");
  const [compareId,setCompareId]=useState("");
  const [bridgeAfter,setBridgeAfter]=useState("");
  const quotaId=quota?.quotaId,version=quota?.version;
  const ready=!!quota?.configuration?.published&&version!==undefined;
  const list=useQuery(useCallback((signal:AbortSignal)=>api.deals.listSalesPerformanceReports({
    page:{pageSize:25,pageToken:reportCursor},...(quotaOnly&&quotaId?{quotaId}:{})
  },{signal}),[reportCursor,quotaOnly,quotaId]));
  const saved=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!opened)return undefined;
    return api.deals.getSalesPerformanceReport({reportId:opened,pageSize:25,
      ...(actualAfter?{actualAfter}:{}),forecastAfter},{signal});
  },[opened,actualAfter,forecastAfter]));
  const compare=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!compareId||compareId===opened)return undefined;
    return api.deals.getSalesPerformanceReport({reportId:opened,baselineReportId:compareId,pageSize:25,forecastAfter:bridgeAfter},{signal});
  },[compareId,opened,bridgeAfter]));
  const preview=useReadAction<{key:string;response:PreviewSalesPerformanceReportResponse}>();
  const key=quotaId+":"+version?.toString();
  const live=preview.data?.key===key?preview.data.response:undefined;
  const open=(id:string)=>{setOpened(id);setActualAfter(undefined);setForecastAfter("");setCompareId("");setBridgeAfter("");};
  const mutation=useMutation({
    storageKey:"crm.sales.performance.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.deals.getSalesPerformanceReport({reportId:resourceId,receiptIdempotencyKey:key,pageSize:1},{signal})).confirmedMutation,
    refresh:async marker=>{open(marker.resourceId);await list.reload();}
  });
  const [revokeReason,setRevokeReason]=useState("");
  const revoke=useMutation({storageKey:"crm.sales.performance.recipient.revoke.v1",lookup:async({resourceId,key},signal)=>(await api.deals.getSalesPerformanceReport({reportId:resourceId,receiptIdempotencyKey:key,pageSize:1},{signal})).confirmedMutation,refresh:async()=>{await Promise.all([saved.reload(),list.reload(),compare.reload()]);}});
  const pending=mutation.busy||mutation.pending;
  const report=!saved.stale&&!saved.error&&saved.data?.report?.reportId===opened&&canSee(saved.data.report)?saved.data.report:undefined;
  const code=report?.quota?.configuration?.target?.currencyCode;
  const visibleReports=!list.stale&&!list.error?list.data?.reports.filter(canSee):undefined;
  const comparison=!compare.stale&&!compare.error&&compare.data?.comparison?.baseline?.reportId===compareId&&
    compare.data?.report?.reportId===opened&&canSee(compare.data.comparison?.baseline)?compare.data?.comparison:undefined;
  const delta=comparison?.delta;
  const bridge=comparison?.forecastBridge;
  const snapshotSource=(s:SalesForecastSource|undefined)=>s?<>
    v{s.dealVersion.toString()} · Этап: {s.stageId??"Не зафиксирован"} · {inputDate(s.expectedCloseDate)||"Нет даты"} · {s.amount?money(s.amount.minorUnits.toString(),s.amount.currencyCode,currencies):"Нет суммы"} · {percentText(s.probabilityBasisPoints)}% · {forecastCategoryText(s.category)} · {disposition(s.disposition)} · {s.creditedActor??"—"} / {s.creditedTeam?.name??"—"} / {s.creditedTerritory?.name??"—"}
  </>:<>Нет в снимке — причина неизвестна</>;
  const signed=(value:string,format:(v:string)=>string)=>value.startsWith("-")?"−"+format(value.slice(1)):value==="0"?format(value):"+"+format(value);
  const pp=(value:string|undefined)=>value===undefined?"Не применимо":signed(value,v=>ratio(v).replace("%"," п. п."));
  return <section aria-label="Коммерческие отчёты и прогнозное покрытие">
    <h4>Коммерческие отчёты и прогнозное покрытие</h4>
    <p>Сохранённый отчёт — неизменяемый снимок версии цели, факта и текущего открытого портфеля. Сохранение фиксирует новый снимок, а не устаревший результат предварительного просмотра.</p>
    <p>Расчёт выполняется согласованными страницами. При изменении портфеля во время расчёта повторите операцию; если объём превышает безопасный синхронный бюджет, сузьте воронку или используйте меньший портфель. Неполный отчёт не сохраняется.</p>
    {ready&&quotaId&&version!==undefined&&<>
      <Button variant="secondary" disabled={preview.busy} onClick={()=>void preview.run(async signal=>({key,response:await api.deals.previewSalesPerformanceReport({quotaId,quotaVersion:version,pageSize:25},{signal})}))}>Предпросмотр покрытия цели</Button>
      <QueryNotice query={preview}/>
      {live?.report&&!preview.busy&&!preview.error&&<section aria-label="Текущий прогноз"><h5>Текущий прогноз (не сохранён)</h5>
        <Summary report={live.report} currencies={currencies}/><SourceTable sources={live.forecastSources} currencies={currencies}/>
        {live.moreForecastSources&&<p>Показана первая страница. Сохраните снимок для полной стабильной постраничной детализации.</p>}
      </section>}
      {isAdmin&&<form aria-label="Сохранение коммерческого отчёта" onSubmit={event=>{
        event.preventDefault();if(!validRecipients)return;const id=draftId;
        void mutation.runIntent(()=>prepareMutation(api.deals.saveSalesPerformanceReport,{
          reportId:id,name:name.trim(),quotaId,quotaVersion:version,adminOnly,recipients:selectedRecipients.map(m=>({email:m.email,memberVersion:m.version})),metricFields,precondition:{idempotencyKey:mutation.key}
        },id),async()=>{setName("");setMetricFields([]);setDraftId(newId());open(id);await list.reload();});
      }}>
        <TextField label="Название отчёта" value={name} disabled={pending} required onChange={event=>{setName(event.target.value);mutation.changed();}}/>
        <p><label><input type="checkbox" checked={adminOnly} disabled={pending} onChange={event=>{setAdminOnly(event.target.checked);setRecipient([]);mutation.changed();}}/> Только администраторы</label> · ограниченный снимок нельзя подать в общий прогноз.</p>
        {!adminOnly&&<><label>Ограничить доступ сотрудниками<select multiple size={5} value={recipient} disabled={pending||members.busy||!!members.error} onChange={event=>{setRecipient(Array.from(event.target.selectedOptions,o=>o.value));mutation.changed();}}>{members.data?.filter(m=>m.active&&humanMember(m.email)).map(m=><option key={m.email} value={m.email}>{m.email}</option>)}</select></label><Button variant="secondary" disabled={pending} onClick={()=>{setRecipient([]);mutation.changed();}}>Очистить получателей</Button><QueryNotice query={members}/><p>Без выбора — общий отчёт. До 20 сотрудников; изменение версии членства прекращает доступ конкретного сотрудника.</p></>}
        <fieldset disabled={pending}><legend>Показатели сохранённого отчёта</legend>
          <p>Выберите нужные показатели в порядке отображения. Без выбора сохраняется стандартный вид. Это настройка представления, а не новые права на исходные данные.</p>
          {reportMetrics.map(m=><p key={m.field}><label><input type="checkbox" checked={metricFields.includes(m.field)} onChange={event=>{setMetricFields(old=>event.target.checked?[...old,m.field]:old.filter(field=>field!==m.field));mutation.changed();}}/> {m.label}</label></p>)}
          {metricFields.length>0&&<p>Порядок: {metricFields.map(field=>reportMetrics.find(m=>m.field===field)?.label).join(" → ")}</p>}
          <Button type="button" variant="secondary" onClick={()=>{setMetricFields([]);mutation.changed();}}>Стандартные показатели</Button>
        </fieldset>
        <Button type="submit" disabled={pending||!name.trim()||!validRecipients}>Сохранить коммерческий отчёт</Button>
      </form>}
    </>}
    <MutationNotice state={mutation}/>
    <p><label><input type="checkbox" checked={quotaOnly} disabled={!quotaId} onChange={event=>{setQuotaOnly(event.target.checked);setReportCursor("");}}/> Только выбранная цель</label></p>
    <QueryNotice query={list}/>
    <ScrollTable label="Сохранённые коммерческие отчёты">
      <table><thead><tr><th scope="col">Отчёт</th><th scope="col">Цель</th><th scope="col">Снимок UTC</th><th scope="col">Выполнение</th><th scope="col">Взвешенное покрытие</th></tr></thead>
        <tbody>{visibleReports?.map(r=><tr key={r.reportId}><th scope="row"><a href={salesPerformanceReportHref(r.reportId)} onClick={event=>{if(event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){event.preventDefault();navigateTo(salesPerformanceReportHref(r.reportId));}}}>{r.name}</a>{r.adminOnly?" · Только администраторы":recipientsOf(r).length?" · Адресный доступ":""}</th>
          <td>{r.quota?.configuration?.name} · v{r.quota?.version.toString()}</td><td>{time(r.capturedAtUnixNanos)}</td><td>{ratio(r.actuals?.attainmentBasisPoints)}</td><td>{ratio(r.forecast?.weightedCoverageBasisPoints)}</td></tr>)}</tbody>
      </table>
      {visibleReports?.length===0&&<p>Сохранённых отчётов нет.</p>}
    </ScrollTable>
    {reportCursor&&<Button variant="secondary" disabled={list.busy} onClick={()=>setReportCursor("")}>Первая страница отчётов</Button>}
    {list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={list.busy} onClick={()=>setReportCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница отчётов</Button>}
    <QueryNotice query={saved}/>
    {report&&code&&saved.data&&<section aria-label="Сохранённый коммерческий отчёт">
      <h5>{report.name}</h5><p><a href={salesPerformanceReportHref(report.reportId)}>Постоянная ссылка на отчёт</a></p>
      {report.metricFields.length>0?<><MetricPresentation metrics={saved.data.metrics} currencies={currencies}/><details><summary>Полный исходный снимок</summary><Summary report={report} currencies={currencies}/></details></>:<Summary report={report} currencies={currencies}/>}
      {isAdmin&&<div className={styles.actions}>
        {report.metricFields.length>0&&<SalesExportButton key={report.reportId+":metrics"} label="Скачать выбранные показатели CSV" request={{kind:SalesAnalyticsExportKind.REPORT_METRICS,scope:{case:"report",value:{reportId:report.reportId}}}}/>}
        <SalesExportButton key={report.reportId+":report"} label="Скачать отчёт CSV" request={{kind:SalesAnalyticsExportKind.REPORT,scope:{case:"report",value:{reportId:report.reportId}}}}/>
        <SalesExportButton key={report.reportId+":actual"} disabled={!saved.data.actualHistoryAvailable} label="Скачать факты CSV" request={{kind:SalesAnalyticsExportKind.REPORT_ACTUALS,scope:{case:"report",value:{reportId:report.reportId}}}}/>
        <SalesExportButton key={report.reportId+":forecast"} label="Скачать прогноз CSV" request={{kind:SalesAnalyticsExportKind.REPORT_FORECAST,scope:{case:"report",value:{reportId:report.reportId}}}}/>
      </div>}
      {(report.adminOnly||recipientsOf(report).length>0)?<p>{report.adminOnly?"Только администраторы":"Адресный доступ"}. Публикация этого снимка в общем прогнозе недоступна.</p>:<SalesForecastGovernance key={report.reportId} report={report} isAdmin={isAdmin}/>}
      {isAdmin&&recipientsOf(report).length>0&&<section aria-label="Управление адресным доступом">
        {saved.data.recipientRevocations.map(v=><p key={v.recipientEmail} role="status">{v.recipientEmail}: доступ отозван — {v.reason} · {v.actor}.</p>)}
        {recipientsOf(report).some(r=>!saved.data?.recipientRevocations.some(v=>v.recipientEmail===r.email))&&
          <form onSubmit={event=>{event.preventDefault();if(!revokeReason.trim()||!revokeRecipient||!recipientsOf(report).some(r=>r.email===revokeRecipient&&!saved.data?.recipientRevocations.some(v=>v.recipientEmail===r.email)))return;void revoke.runIntent(()=>prepareMutation(api.deals.revokeSalesReportRecipient,{reportId:report.reportId,recipientEmail:revokeRecipient,reason:revokeReason.trim(),precondition:{idempotencyKey:revoke.key,expectedVersion:1n}},report.reportId),async()=>{setRevokeReason("");setRevokeRecipient("");await Promise.all([saved.reload(),list.reload(),compare.reload()]);});}}>
            <SelectField label="Получатель для отзыва" value={revokeRecipient} disabled={revoke.busy||revoke.pending} onChange={event=>{setRevokeRecipient(event.target.value);revoke.changed();}}><option value="">Выберите сотрудника</option>{recipientsOf(report).filter(r=>!saved.data?.recipientRevocations.some(v=>v.recipientEmail===r.email)).map(r=><option key={r.email} value={r.email}>{r.email}</option>)}</SelectField>
            <TextField label="Причина отзыва доступа" value={revokeReason} required onChange={event=>{setRevokeReason(event.target.value);revoke.changed();}} disabled={revoke.busy||revoke.pending}/>
            <Button type="submit" disabled={revoke.busy||revoke.pending||!revokeReason.trim()||!revokeRecipient}>Отозвать адресный доступ</Button>
          </form>}
        <MutationNotice state={revoke}/>
      </section>}
      <SalesReportDelivery key={report.reportId} report={report} isAdmin={isAdmin} revoked={saved.data.recipientRevocations.map(v=>v.recipientEmail)}/>
      <h5>Исторические коммерческие факты</h5>
      {!saved.data.actualHistoryAvailable?<p role="alert">Исходная история больше не подтверждается. Сохранённые итоги не пересчитаны; детализация недоступна.</p>:
        <><ul>{saved.data.actualFacts.map(f=><li key={f.dealId+":"+f.dealVersion.toString()}><a href={dealHref(f.dealId)}>Сделка {f.dealId}</a> · v{f.dealVersion.toString()} · {f.reversal?"Сторно":"Закрытие"} · {f.signedMinorUnits===undefined?"Сумма неизвестна":money(f.signedMinorUnits,code,currencies)}</li>)}</ul>
        {actualAfter&&<Button variant="secondary" onClick={()=>setActualAfter(undefined)}>Первые факты отчёта</Button>}
        {saved.data.actualNext&&<Button variant="secondary" onClick={()=>setActualAfter(saved.data?.actualNext)}>Следующие факты отчёта</Button>}</>}
      <SourceTable sources={saved.data.forecastSources} currencies={currencies}/>
      {forecastAfter&&<Button variant="secondary" onClick={()=>setForecastAfter("")}>Первые сделки прогноза</Button>}
      {saved.data.forecastNext&&<Button variant="secondary" onClick={()=>setForecastAfter(saved.data?.forecastNext??"")}>Следующие сделки прогноза</Button>}
      <SelectField label="Сравнить с отчётом этой цели" value={compareId} onChange={event=>{setCompareId(event.target.value);setBridgeAfter("");}}>
        <option value="">Не сравнивать</option>
        {compareId&&!visibleReports?.some(r=>r.reportId===compareId)&&<option value={compareId}>{comparison?.baseline?.name??"Выбранный отчёт"}</option>}
        {visibleReports?.filter(r=>r.reportId!==report.reportId&&r.quota?.quotaId===report.quota?.quotaId).map(r=><option key={r.reportId} value={r.reportId}>{r.name}</option>)}
      </SelectField>
      <QueryNotice query={compare}/>
      {comparison?.baseline&&canSee(comparison.baseline)&&<section aria-label="Сравнение коммерческих отчётов">
        <h5>Базовый отчёт: {comparison.baseline.name}</h5>
        <Summary report={comparison.baseline} currencies={currencies}/>
        {isAdmin&&<>
          <SalesExportButton key={report.reportId+":"+comparison.baseline.reportId} label="Скачать сравнение CSV" request={{kind:SalesAnalyticsExportKind.COMPARISON,scope:{case:"report",value:{reportId:report.reportId,baselineReportId:comparison.baseline.reportId}}}}/>
          {comparison.forecastBridge&&<SalesExportButton key={report.reportId+":"+comparison.baseline.reportId+":bridge"} label="Скачать вклад сделок CSV" request={{kind:SalesAnalyticsExportKind.FORECAST_BRIDGE,scope:{case:"report",value:{reportId:report.reportId,baselineReportId:comparison.baseline.reportId}}}}/>}
        </>}
        {comparison.status!==SalesPerformanceComparisonStatus.COMPARABLE?<p role="status">Отчёты несопоставимы: {comparison.status===SalesPerformanceComparisonStatus.DIFFERENT_SERIES?"разные серии целей или условия расчёта":"разные формулы расчёта"}. Разница не вычисляется.</p>:delta&&<>
          <h5>Изменение: выбранный отчёт минус базовый</h5>
          <p>Разница цели показана отдельно от фактических результатов. Даты снимков не определяют направление сравнения.</p>
          <ScrollTable label="Разница коммерческих показателей">
            <table><thead><tr><th scope="col">Показатель</th><th scope="col">Изменение</th></tr></thead><tbody>
              {([
                ["План",delta.targetMinorUnits],["Выигрыши",delta.grossMinorUnits],["Сторно",delta.reversalMinorUnits],
                ["Нетто",delta.netMinorUnits],["Остаток цели",delta.remainingMinorUnits],["Открытый портфель",delta.openMinorUnits]
              ] as const).map(([label,value])=><tr key={label}><th scope="row">{label}</th><td>{signed(value,v=>money(v,code,currencies))}</td></tr>)}
              <tr><th scope="row">Взвешенный портфель</th><td>{signed(delta.weightedMinorUnitsTimesBasisPoints,v=>weighted(v,code,currencies))}</td></tr>
              <tr><th scope="row">Выполнение</th><td>{pp(delta.attainmentBasisPoints)}</td></tr>
              <tr><th scope="row">Покрытие</th><td>{pp(delta.openCoverageBasisPoints)}</td></tr>
              <tr><th scope="row">Взвешенное покрытие</th><td>{pp(delta.weightedCoverageBasisPoints)}</td></tr>
              {([
                ["Число выигрышей",delta.wonCount],["Число проигрышей",delta.lostCount],["Число сторно",delta.reversalCount],
                ["Без суммы",delta.missingAmountCount],["Без исторического факта",delta.unknownHistoryCount],["Не распределено",delta.unallocatedCount]
              ] as const).map(([label,value])=><tr key={label}><th scope="row">{label}</th><td>{signed(String(value),v=>v)}</td></tr>)}
            </tbody></table>
          </ScrollTable>
          {bridge&&<section aria-label="Объяснение изменения прогноза">
            <h5>Вклад сделок в изменение прогноза</h5>
            <p>Одна строка на сделку из двух снимков. Сумма вкладов на всех страницах равна изменению портфеля в валюте отчёта. Перенос за пределы периода и изменение области показаны только при наличии сохранённого свидетельства. Отсутствие сделки в снимке не доказывает перенос или закрытие; исторические скидки и курсы без источника не восстановлены.</p>
            <ScrollTable label="Вклад сделок">
              <table><thead><tr><th scope="col">Сделка</th><th scope="col">Базовый снимок</th><th scope="col">Выбранный снимок</th><th scope="col">Открытая сумма</th><th scope="col">Взвешенный вклад</th><th scope="col">Изменение суммы / вероятности</th></tr></thead>
                <tbody>{bridge.rows.map(row=><tr key={row.dealId}><th scope="row"><a href={dealHref(row.dealId)}>{row.dealId}</a></th>
                  <td>{snapshotSource(row.baseline)}</td><td>{snapshotSource(row.selected)}</td>
                  <td>{signed(row.openDeltaMinorUnits,v=>money(v,code,currencies))}</td>
                  <td>{signed(row.weightedDeltaMinorUnitsTimesBasisPoints,v=>weighted(v,code,currencies))}</td>
                  <td>{row.amountEffectMinorUnitsTimesBasisPoints!==undefined&&row.probabilityEffectMinorUnitsTimesBasisPoints!==undefined?
                    <>{signed(row.amountEffectMinorUnitsTimesBasisPoints,v=>weighted(v,code,currencies))} / {signed(row.probabilityEffectMinorUnitsTimesBasisPoints,v=>weighted(v,code,currencies))}</>:"Изменение участия; разложение неприменимо"}</td></tr>)}</tbody>
              </table>
              {bridge.rows.length===0&&<p>Нет сделок на этой странице.</p>}
            </ScrollTable>
            {bridgeAfter&&<Button variant="secondary" disabled={compare.busy} onClick={()=>setBridgeAfter("")}>Первые вклады сделок</Button>}
            {bridge.nextDealId&&<Button variant="secondary" disabled={compare.busy} onClick={()=>setBridgeAfter(bridge.nextDealId)}>Следующие вклады сделок</Button>}
          </section>}
        </>}
      </section>}
    </section>}
  </section>;
}
