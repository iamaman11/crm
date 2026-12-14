import {useCallback,useState} from "react";
import {Button,Card,FeedbackPanel,FormGrid,ScrollTable,TextField} from "@ultimate-crm/ui";
import type {OrderEconomicsAmounts} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {QueryNotice,useQuery,useReadAction} from "./hooks";
import {downloadCsv} from "./downloadCsv";
import {ordersHref,orderEconomicsHref,validEconomicsSelection} from "./routes";
import type {EconomicsSelection} from "./routes";
import {orderStatusLabel} from "./businessPresentation";

function nanos(date:string){return BigInt(Date.parse(date+"T00:00:00Z"))*1000000n;}
type Window={start:bigint;end:bigint;compare:boolean};
type Cursor={after:string;fingerprint?:string};
const empty:Cursor={after:""};

function Amounts({values,label}:{values:OrderEconomicsAmounts[];label:string}){
  return <ScrollTable label={label}><table><thead><tr>
    <th>Валюта</th><th>Заказы</th><th>Стоимость действующих</th><th>Отменено (сумма)</th><th>Скидки</th><th>Известная себестоимость</th><th>Известная маржа</th><th>Без себестоимости</th><th>Намерения возврата / средств</th><th>Учётные поступления / возвраты</th><th>Финансовые наблюдения</th><th>Подтверждённые деньги / выручка</th>
  </tr></thead><tbody>{values.map(v=><tr key={v.currencyCode}>
    <th scope="row">{v.currencyCode}</th><td>{v.orderCount.toString()} ({v.cancelledCount.toString()} отменено)</td>
    <td>{v.activeOrderValueMinorUnits}</td><td>{v.cancelledOrderValueMinorUnits}</td><td>{v.discountMinorUnits}</td>
    <td>{v.knownCostMinorUnits}</td><td>{v.knownMarginMinorUnits}</td><td>{v.unknownCostOrderCount.toString()}</td>
    <td>{v.returnIntentMinorUnits} / {v.refundIntentMinorUnits}</td>
    <td>{v.recordedReceiptMinorUnits} / {v.recordedRefundMinorUnits} · источники: {v.settlementEvidenceOrderCount.toString()} · другая валюта: {v.settlementCurrencyMismatchCount.toString()}</td>
    <td>Запросы {v.requestedFinancialCount.toString()}, неизвестно {v.unknownFinancialCount.toString()}, сообщено {v.sourceReportedFinancialCount.toString()}, аннулировано {v.voidFinancialCount.toString()}</td>
    <td>{v.confirmedReceiptMinorUnits??"Неизвестно"} / {v.confirmedRefundMinorUnits??"Неизвестно"} / {v.recognizedRevenueMinorUnits??"Неизвестно"}</td>
  </tr>)}</tbody></table>{values.length===0&&<p>В этом периоде нет заказов.</p>}</ScrollTable>;
}

// Both inputs are owner-computed exact totals. Absence of a currency in an
// otherwise successful cohort means zero orders, not an FX conversion.
function Changes({current,previous}:{current:OrderEconomicsAmounts[];previous:OrderEconomicsAmounts[]}){
  const before=new Map(previous.map(v=>[v.currencyCode,v]));
  const after=new Map(current.map(v=>[v.currencyCode,v]));
  const codes=[...new Set([...before.keys(),...after.keys()])].sort();
  const delta=(a:string|undefined,b:string|undefined)=>(BigInt(a??"0")-BigInt(b??"0")).toString();
  return <ScrollTable label="Изменения экономики по валютам"><table><thead><tr>
    <th>Валюта</th><th>Заказы</th><th>Действующая стоимость</th><th>Скидки</th><th>Известная себестоимость</th><th>Известная маржа</th><th>Без себестоимости</th><th>Намерения возврата / средств</th><th>Учётные поступления / возвраты</th>
  </tr></thead><tbody>{codes.map(code=>{
    const a=after.get(code),b=before.get(code);
    return <tr key={code}><th scope="row">{code}</th>
      <td>{((a?.orderCount??0n)-(b?.orderCount??0n)).toString()}</td>
      <td>{delta(a?.activeOrderValueMinorUnits,b?.activeOrderValueMinorUnits)}</td>
      <td>{delta(a?.discountMinorUnits,b?.discountMinorUnits)}</td>
      <td>{delta(a?.knownCostMinorUnits,b?.knownCostMinorUnits)}</td>
      <td>{delta(a?.knownMarginMinorUnits,b?.knownMarginMinorUnits)}</td>
      <td>{((a?.unknownCostOrderCount??0n)-(b?.unknownCostOrderCount??0n)).toString()}</td>
      <td>{delta(a?.returnIntentMinorUnits,b?.returnIntentMinorUnits)} / {delta(a?.refundIntentMinorUnits,b?.refundIntentMinorUnits)}</td>
      <td>{delta(a?.recordedReceiptMinorUnits,b?.recordedReceiptMinorUnits)} / {delta(a?.recordedRefundMinorUnits,b?.recordedRefundMinorUnits)}</td>
    </tr>;
  })}</tbody></table>{codes.length===0&&<p>В обоих периодах нет заказов.</p>}</ScrollTable>;
}

export function OrderEconomics({accountId,isAdmin,initial}:{accountId:string;isAdmin:boolean;initial?:EconomicsSelection|undefined}){
  const year=new Date().getUTCFullYear();
  const [start,setStart]=useState(initial?.start??year+"-01-01");
  const [end,setEnd]=useState(initial?.end??(year+1)+"-01-01");
  const [compare,setCompare]=useState(initial?.compare??false);
  const [window,setWindow]=useState<Window|undefined>(()=>initial?{start:nanos(initial.start),end:nanos(initial.end),compare:initial.compare}:undefined);
  const [selection,setSelection]=useState<EconomicsSelection|undefined>(initial);
  const [cursor,setCursor]=useState<Cursor>(empty);
  const exported=useReadAction<Awaited<ReturnType<typeof api.orders.exportOrderEconomics>>>();
  const valid=validEconomicsSelection({start,end,compare});
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!window)return undefined;
    return api.orders.listOrders({...(accountId?{accountId}:{}),page:{pageSize:25,pageToken:cursor.after},
      economics:{startUnixNanos:window.start,endExclusiveUnixNanos:window.end,...(cursor.fingerprint?{sourceFingerprint:cursor.fingerprint}:{})}},{signal});
  },[accountId,window,cursor]));
  const baseline=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!window?.compare)return undefined;
    return (await api.orders.listOrders({...(accountId?{accountId}:{}),page:{pageSize:1},
      economics:{startUnixNanos:window.start-(window.end-window.start),endExclusiveUnixNanos:window.start}},{signal})).economics;
  },[accountId,window]));
  const report=query.data?.economics;
  const current=window&&report?.startUnixNanos===window.start&&report.endExclusiveUnixNanos===window.end&&!query.error&&!query.stale?report:undefined;
  const previous=window?.compare&&baseline.data?.endExclusiveUnixNanos===window.start&&baseline.data.startUnixNanos===window.start-(window.end-window.start)&&!baseline.error&&!baseline.stale?baseline.data:undefined;
  return <Card title="Экономика клиента и заказов">
    <p>Текущее состояние заказов, созданных в выбранном периоде UTC. Суммы в минимальных денежных единицах каждой валюты; валюты не складываются. Себестоимость и маржа — только из утверждённого снимка предложения, без налогов и отдельных сборов. Намерение и учётная запись не подтверждают движение денег.</p>
    <form onSubmit={event=>{event.preventDefault();if(!valid)return;setCursor(empty);setSelection({start,end,compare});setWindow({start:nanos(start),end:nanos(end),compare});}}>
      <FormGrid><TextField label="Начало периода экономики UTC" type="date" value={start} onChange={event=>setStart(event.target.value)}/>
      <TextField label="Конец периода экономики (не включительно) UTC" type="date" value={end} onChange={event=>setEnd(event.target.value)}/></FormGrid>
      <p><label><input type="checkbox" checked={compare} onChange={event=>setCompare(event.target.checked)}/> Сравнить с предшествующим периодом той же длительности</label></p>
      <Button type="submit" disabled={!valid||query.busy}>Рассчитать экономику</Button>
    </form>
    <QueryNotice query={query}/><QueryNotice query={baseline}/>
    {current&&<>
      {selection&&<p><a href={orderEconomicsHref(accountId,selection)}>Постоянная ссылка на фильтр экономики</a> · при открытии заново проверяются права и рассчитываются текущие данные.</p>}
      <p>Формула v{current.formulaVersion} · прочитано {new Date(Number(current.readCompletedAtUnixNanos/1000000n)).toISOString()} · снимок {current.sourceFingerprint.slice(0,12)}</p>
      <h4>Выбранный период</h4><Amounts values={current.currencies} label="Итоги экономики по валютам"/>
      {isAdmin&&<Button variant="secondary" disabled={exported.busy||query.busy} onClick={()=>void exported.run(async signal=>{
        const result=await api.orders.exportOrderEconomics({...(accountId?{accountId}:{}),economics:{
          startUnixNanos:current.startUnixNanos,endExclusiveUnixNanos:current.endExclusiveUnixNanos,sourceFingerprint:current.sourceFingerprint
        }},{signal});
        downloadCsv(result.csv,result.filename,result.mediaType);
        return result;
      })}>Скачать экономику CSV</Button>}
      {exported.error&&<FeedbackPanel tone="danger" title={exported.error}/>}
      {exported.data&&<p role="status">CSV: {exported.data.rowCount} строк · SHA-256 <code style={{overflowWrap:"anywhere"}}>{exported.data.csvSha256Hex}</code></p>}
      {previous&&<><h4>Предшествующий период</h4><Amounts values={previous.currencies} label="Итоги предыдущего периода"/>
        <h4>Изменения относительно предшествующего периода</h4>
        <p>Разность текущего и предыдущего периодов в минимальных единицах каждой валюты. Известная маржа не включает заказы без себестоимости; изменение подтверждённых денег и выручки не вычисляется без подтверждённых источников.</p>
        <Changes current={current.currencies} previous={previous.currencies}/></>}
      <ScrollTable label="Источники экономики заказов"><table><thead><tr><th>Заказ</th><th>Предложение</th><th>Статус</th><th>Стоимость / валюта</th><th>Намерения и наблюдения</th></tr></thead>
        <tbody>{current.rows.map(row=><tr key={row.orderId}><th scope="row"><a href={ordersHref(row.accountId,row.orderId)}>{row.orderId}</a> · v{row.orderVersion.toString()}</th>
          <td>{row.quoteId} · v{row.quoteRevision.toString()}</td><td>{orderStatusLabel(row.status)}</td>
          <td>{row.amounts?.activeOrderValueMinorUnits} / отменено {row.amounts?.cancelledOrderValueMinorUnits} {row.amounts?.currencyCode}</td>
          <td>Сверка v{row.settlementVersion?.toString()??"—"}; намерения {row.returnSources.map(s=>s.resourceId+" v"+s.version).join(", ")||"—"}; финансовые записи {row.financialSources.map(s=>s.resourceId+" v"+s.version).join(", ")||"—"}</td>
        </tr>)}</tbody></table></ScrollTable>
      {cursor.after&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor({after:"",fingerprint:current.sourceFingerprint})}>Первые источники экономики</Button>}
      {query.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor({after:query.data?.pageInfo?.nextPageToken??"",fingerprint:current.sourceFingerprint})}>Следующие источники экономики</Button>}
    </>}
    {query.error&&cursor.fingerprint&&<Button variant="secondary" onClick={()=>setCursor(empty)}>Обновить изменившиеся источники</Button>}
  </Card>;
}
