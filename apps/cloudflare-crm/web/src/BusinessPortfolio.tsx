import {useCallback,useState} from "react";
import {Button,Card,FormGrid,ScrollTable,TextField} from "@ultimate-crm/ui";
import {api,dateText} from "./api";
import {QueryNotice,useQuery} from "./hooks";
import {AccountPicker} from "./Pickers";
import {RetentionCohortTable} from "./RetentionCohortTable";
import {BusinessReportBuilder} from "./BusinessReportBuilder";
import {BusinessReportDefinitions} from "./BusinessReportDefinitions";
import type {BusinessReportField} from "@ultimate-crm/client/cloudflare";
import {orderEconomicsHref,projectHref,serviceReportHref,validEconomicsSelection,customerSuccessHref} from "./routes";
import type {EconomicsSelection} from "./routes";

type Scope=EconomicsSelection&{accountId:string;fields?:BusinessReportField[];definitionId?:string};
const DAY=86400000;
const day=(ms:number)=>new Date(ms).toISOString().slice(0,10);
const millis=(date:string)=>Date.parse(date+"T00:00:00Z");
const nanos=(date:string)=>BigInt(millis(date))*1000000n;

function CurrencyRows({report}:{report:NonNullable<Awaited<ReturnType<typeof api.orders.listOrders>>["economics"]>}){
  return <ScrollTable label="Экономика портфеля по валютам"><table><thead><tr>
    <th>Валюта</th><th>Заказов</th><th>Стоимость действующих</th><th>Скидки</th><th>Известная себестоимость</th><th>Известная маржа</th><th>Без себестоимости</th><th>Подтверждённая выручка</th>
  </tr></thead><tbody>{report.currencies.map(c=><tr key={c.currencyCode}>
    <th scope="row">{c.currencyCode}</th><td>{c.orderCount.toString()}</td><td>{c.activeOrderValueMinorUnits}</td><td>{c.discountMinorUnits}</td>
    <td>{c.knownCostMinorUnits}</td><td>{c.knownMarginMinorUnits}</td><td>{c.unknownCostOrderCount.toString()}</td><td>{c.recognizedRevenueMinorUnits??"Неизвестно"}</td>
  </tr>)}</tbody></table>{report.currencies.length===0&&<p>Заказов в области нет.</p>}</ScrollTable>;
}

/** Each result is a separate authorized owner read. Never sum owner
 * snapshots, derive cross-domain ratios, or call a partial page a total. */
export function BusinessPortfolio(){
  const [draft,setDraft]=useState<Scope>(()=>({accountId:"",start:day(Date.now()-30*DAY),end:day(Date.now()),compare:false}));
  const [scope,setScope]=useState<Scope>();
  const [definitionRevision,setDefinitionRevision]=useState(0);
  const [openSequence,setOpenSequence]=useState(0);
  const valid=validEconomicsSelection(draft)&&millis(draft.end)<=Date.now()&&millis(draft.end)-millis(draft.start)<=366*DAY;
  const account=scope?.accountId;
  const orders=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!scope)return undefined;
    const r=await api.orders.listOrders({...(scope.accountId?{accountId:scope.accountId}:{}),page:{pageSize:1},
      economics:{startUnixNanos:nanos(scope.start),endExclusiveUnixNanos:nanos(scope.end)}},{signal});
    if(!r.economics||r.economics.startUnixNanos!==nanos(scope.start)||r.economics.endExclusiveUnixNanos!==nanos(scope.end))
      throw Error("Нет подтверждённого отчёта Orders за выбранный период.");
    return r.economics;
  },[scope]));
  const service=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!scope)return undefined;
    const from=BigInt(millis(scope.start)/1000),to=BigInt(millis(scope.end)/1000);
    const r=await api.support.getServiceReport({...(scope.accountId?{accountId:scope.accountId}:{}),fromUnixSeconds:from,toUnixSeconds:to,page:{pageSize:100}},{signal});
    if(!r.summary||r.fromUnixSeconds!==from||r.toUnixSeconds!==to)throw Error("Нет подтверждённого отчёта Support за выбранный период.");
    return r;
  },[scope]));
  const projects=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!scope)return undefined;
    return api.projects.getProjectPortfolio(scope.accountId?{accountId:scope.accountId}:{},{signal});
  },[scope]));
  const health=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!scope?.accountId)return undefined;
    const result=await api.customerSuccess.listHealthSnapshots({accountId:scope.accountId,page:{pageSize:1}},{signal});
    const snapshot=result.snapshots[0];
    if(snapshot&&snapshot.accountId!==scope.accountId)throw Error("Несовпадение клиента в снимке Customer Success");
    return snapshot;
  },[scope]));
  const retention=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!scope||scope.accountId)return undefined;
    return api.customerSuccess.getRetentionPortfolio({
      periodStart:{seconds:BigInt(millis(scope.start)/1000),nanos:0},
      periodEndExclusive:{seconds:BigInt(millis(scope.end)/1000),nanos:0}
    },{signal});
  },[scope]));
  const r=!retention.stale&&!retention.busy&&!retention.error?retention.data:undefined;
  const h=!health.stale&&!health.busy&&!health.error?health.data:undefined;
  const o=!orders.stale&&!orders.busy&&!orders.error?orders.data:undefined;
  const s=!service.stale&&!service.busy&&!service.error?service.data:undefined;
  const p=!projects.stale&&!projects.busy&&!projects.error?projects.data:undefined;
  const pending=orders.busy||service.busy||projects.busy||health.busy||retention.busy;
  return <section aria-label="Межмодульный портфель"><Card title="Клиентский портфель: заказы, обслуживание, проекты">
    <p>Отдельная область от фильтров воронки продаж. Выберите клиента или весь доступный портфель. Интервал UTC полуоткрытый, до 366 дней; проекты и backlog отражают текущее состояние.</p>
    <BusinessReportDefinitions revision={definitionRevision} onOpen={value=>{setDraft({accountId:value.accountId,start:value.start,end:value.end,compare:false});setScope({...value,compare:false});setOpenSequence(old=>old+1);}}/>
    <form onSubmit={event=>{event.preventDefault();if(valid){setScope({...draft});setOpenSequence(old=>old+1);}}}>
      <AccountPicker label="Клиент портфеля" required={false} value={draft.accountId} onSelect={accountId=>setDraft(d=>({...d,accountId}))}/>
      <FormGrid><TextField label="Портфель: начало UTC" type="date" value={draft.start} onChange={event=>setDraft(d=>({...d,start:event.target.value}))}/>
        <TextField label="Портфель: конец UTC (не включительно)" type="date" value={draft.end} onChange={event=>setDraft(d=>({...d,end:event.target.value}))}/></FormGrid>
      <Button type="submit" disabled={!valid||pending}>Рассчитать клиентский портфель</Button>
    </form>
    {scope&&<>
      <BusinessReportBuilder key={scope.accountId+":"+scope.start+":"+scope.end+":"+openSequence} accountId={scope.accountId} start={scope.start} end={scope.end} initialFields={scope.fields} definitionId={scope.definitionId} onSaved={()=>setDefinitionRevision(old=>old+1)}/>
      <p>Область: {account||"Все доступные клиенты"} · {scope.start} — {scope.end} UTC. Источники прочитаны независимо, не единый исторический снимок. Стоимость заказов и проектные затраты не складываются.</p>
      <section aria-label="Портфель заказов"><h3>Заказы, созданные в периоде</h3><QueryNotice query={orders}/>
        {o&&<><p>Формула v{o.formulaVersion} · прочитано {new Date(Number(o.readCompletedAtUnixNanos/1000000n)).toISOString()} · снимок {o.sourceFingerprint.slice(0,12)}. Минимальные единицы, без FX.</p><CurrencyRows report={o}/></>}
        <p><a href={orderEconomicsHref(scope.accountId,scope)}>Открыть источники и сравнение экономики</a></p>
      </section>
      <section aria-label="Портфель обслуживания"><h3>Обслуживание</h3><QueryNotice query={service}/>
        {s&&s.summary&&<><p>Прочитано {new Date(Number(s.capturedAtUnixSeconds)*1000).toISOString()}.</p>
          {s.completeScope?<><p>Обращений: {s.summary.cases} · текущий backlog: {s.summary.backlog} · решено: {s.summary.resolved}</p>
          <p>За период: повторно открыто {s.summary.reopenedCases}; первый ответ: {s.summary.firstResponse?.samples??"—"} наблюдений, SLA {s.summary.firstResponse?.slaBreached??"—"} нарушений из {s.summary.firstResponse?.slaSamples??"—"} известных; неизвестно {s.summary.firstResponse?.unknown??"—"}.</p></>:
          <p role="status">Полный итог недоступен: выборка превышает 100 обращений. Уточните область в исходном отчёте. Частичные суммы не показаны.</p>}</>}
        <p><a href={serviceReportHref("",scope.accountId,{from:scope.start+"T00:00",to:scope.end+"T00:00",queue:"",status:"",priority:"",assignee:"",compare:false})}>Открыть источники обслуживания</a></p>
      </section>
      <section aria-label="Портфель исполнения"><h3>Исполнение проектов (текущий срез)</h3><QueryNotice query={projects}/>
        {p&&<><p>На {dateText(p.asOf)}. Всего {p.projectCount.toString()} · активных {p.activeCount.toString()} · завершённых {p.completedCount.toString()} · просрочено {p.overdueCount.toString()}.</p>
          <p>Этапы: {p.completedMilestoneCount.toString()}/{p.milestoneCount.toString()} · учтённое время: {p.observedSeconds===undefined?"неизвестно":p.observedSeconds.toString()+" с"} · неизвестная длительность: {p.unknownDurationCount.toString()} · неизвестные затраты: {p.unknownCostCount.toString()}.</p>
          {p.costs.map(c=><p key={c.currencyCode}>{c.currencyCode}: {c.minorUnits.toString()} минимальных единиц · {c.observationCount.toString()} наблюдений, не бухгалтерское списание.</p>)}</>}
        <p><a href={projectHref({accountId:scope.accountId})}>Открыть портфель проектов</a>{" · "}<a href={customerSuccessHref(scope.accountId)}>Открыть успех клиентов</a></p>
      </section>
      <section aria-label="Портфель удержания"><h3>Удержание и здоровье клиента</h3><QueryNotice query={health}/>
        {!scope.accountId?<><QueryNotice query={retention}/>{r&&<>
          <p>Серверный срез на {dateText(r.readAt)} · {r.formulaVersion}. Снимки прочитаны по текущему разрешённому списку клиентов, не единый исторический снимок.</p>
          {!r.accountScopeComplete&&<p role="status">Более {r.accountLimit.toString()} клиентов: показана ограниченная выборка, итог портфеля недоступен. Выберите клиента для детализации.</p>}
          {!r.complete&&<p role="status">Неполное покрытие: отсутствуют, устарели или противоречат друг другу исходные снимки. Общая доля не рассчитана.</p>}
          <p>Продлено: {r.confirmedRenewals.toString()} · прекращено: {r.confirmedTerminations.toString()} · исход не подтверждён: {r.endedUnconfirmed.toString()} · не активировались: {r.unactivated.toString()}.</p>
          <p>Доля известных исходов: {r.knownOutcomeRetentionPercent===undefined?"Не определена":r.knownOutcomeRetentionPercent+"%"}. Не доля всех клиентов и не оплата.</p>
          <details><summary>Источники удержания ({r.sources.length})</summary><ScrollTable label="Источники удержания портфеля"><table><thead><tr><th>Клиент</th><th>Снимок</th><th>Дата</th><th>Покрытие</th><th>Продлено</th><th>Прекращено</th><th>Не подтверждено</th></tr></thead><tbody>{r.sources.map(source=><tr key={source.accountId}><th scope="row"><a href={customerSuccessHref(source.accountId)}>{source.accountId}</a></th><td>{source.snapshotId??"Нет"} {source.snapshotVersion===undefined?"":"v"+source.snapshotVersion.toString()}</td><td>{dateText(source.capturedAt)}</td><td>{source.complete?"Полное":"Неполное"}</td><td>{source.complete?source.confirmedRenewals.toString():"—"}</td><td>{source.complete?source.confirmedTerminations.toString():"—"}</td><td>{source.complete?source.endedUnconfirmed.toString():"—"}</td></tr>)}</tbody></table></ScrollTable></details>
        </>}</>:
          h?<><p>Последний сохранённый снимок {h.snapshotId} · v{h.version.toString()} · {dateText(h.createdAt)}. Оценка здоровья: {h.score??"Неизвестно"}. Не текущая оценка на конец выбранного периода.</p>
          {h.inputs?.adoption?.retention?<RetentionCohortTable evidence={h.inputs.adoption.retention} from={scope.start} to={day(millis(scope.end)-DAY)}/>:<p>В этом снимке нет данных об удержании.</p>}</>:
          !health.busy&&!health.error&&<p>Сохранённый снимок здоровья отсутствует.</p>}
        <p><a href={customerSuccessHref(scope.accountId)}>Открыть исходные снимки Customer Success</a></p>
      </section>
    </>}
  </Card></section>;
}
