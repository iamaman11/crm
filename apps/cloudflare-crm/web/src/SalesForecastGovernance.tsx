import {useCallback,useState} from "react";
import {Button,TextField,ScrollTable} from "@ultimate-crm/ui";
import {SalesForecastAction,SalesForecastDecision,SalesPerformanceComparisonStatus} from "@ultimate-crm/client/cloudflare";
import type {SalesForecastRevision,SalesPerformanceReport} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {MutationNotice,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";
import {salesPerformanceReportHref} from "./routes";

const statuses:Record<number,string>={
  [SalesForecastDecision.SUBMITTED]:"Подан",
  [SalesForecastDecision.IN_REVIEW]:"На проверке",
  [SalesForecastDecision.APPROVED]:"Утверждён",
  [SalesForecastDecision.REJECTED]:"Отклонён",
  [SalesForecastDecision.SUPERSEDED]:"Заменён"
};
const actions:Record<number,string>={
  [SalesForecastAction.REVIEW]:"Начать проверку",
  [SalesForecastAction.APPROVE]:"Утвердить прогноз",
  [SalesForecastAction.REJECT]:"Отклонить прогноз",
  [SalesForecastAction.SUPERSEDE]:"Заменить прогноз"
};
function stamp(n:bigint){return new Date(Number(n/1000000n)).toISOString();}
function Revision({revision:r}:{revision:SalesForecastRevision}){
  const source=r.source;
  return <section aria-label={"Версия прогноза "+r.version}>
    <h6>Версия {r.version.toString()} · {statuses[r.status]??"Неизвестно"}</h6>
    <p>Подача v{r.submissionVersion.toString()} · {r.submittedBy} · {stamp(r.submittedAtUnixNanos)}</p>
    <p>Решение: {r.actor} · {stamp(r.changedAtUnixNanos)} · {r.decisionReason||"—"} · Проверяющий: {r.reviewer??"—"}</p>
    {source&&<p>Источник: <a href={salesPerformanceReportHref(source.reportId)}>{source.name}</a> · версия цели {source.quota?.version.toString()} · формула {source.formulaVersion} · событие {source.eventSequence.toString()} · {stamp(source.capturedAtUnixNanos)}</p>}
    <ScrollTable label="Сценарии прогноза"><table><thead><tr><th>Сценарий</th><th>Поправка (мин. единицы)</th><th>Причина</th><th>Факт взвешенный × 10000</th><th>Сценарий × 10000</th></tr></thead>
      <tbody>{r.scenarios.map(s=><tr key={s.adjustment?.name}><th scope="row">{s.adjustment?.name}</th><td>{s.adjustment?.adjustmentMinorUnits}</td><td>{s.adjustment?.reason}</td><td>{source?.forecast?.weightedMinorUnitsTimesBasisPoints}</td><td>{s.totalMinorUnitsTimesBasisPoints}</td></tr>)}</tbody>
    </table></ScrollTable>
  </section>;
}
export function SalesForecastGovernance({report,isAdmin}:{report:SalesPerformanceReport;isAdmin:boolean}){
  const quota=report.quota;
  const quotaId=quota?.quotaId??"";
  const currencyCode=quota?.configuration?.target?.currencyCode??"";
  const [after,setAfter]=useState(0n);
  const [selected,setSelected]=useState<bigint>();
  const [baseline,setBaseline]=useState<bigint>();
  const [commit,setCommit]=useState("0");
  const [best,setBest]=useState("0");
  const [reason,setReason]=useState("");
  const [bestReason,setBestReason]=useState("");
  const [customName,setCustomName]=useState("");
  const [customDelta,setCustomDelta]=useState("0");
  const [customReason,setCustomReason]=useState("");
  const [decisionReason,setDecisionReason]=useState("");
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!quotaId)return undefined;
    return api.deals.getSalesForecast({quotaId,afterVersion:after,pageSize:25},{signal});
  },[quotaId,after]));
  const historical=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!quotaId||(selected===undefined&&baseline===undefined))return undefined;
    return api.deals.getSalesForecast({quotaId,...(selected===undefined?{}:{version:selected}),...(baseline===undefined?{}:{baselineVersion:baseline}),pageSize:1},{signal});
  },[quotaId,selected,baseline]));
  const mutation=useMutation({
    storageKey:"crm.sales.forecast.pending.v1",readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.deals.getSalesForecast({quotaId:resourceId,receiptIdempotencyKey:key,pageSize:1},{signal})).confirmedMutation,
    refresh:async()=>{await query.reload();}
  });
  const head=query.data?.forecast;
  const comparison=historical.data?.comparison;
  const compared=historical.data?.forecast;
  const disabled=mutation.busy||mutation.pending||query.busy||!!query.error;
  const refresh=async()=>{setSelected(undefined);setBaseline(undefined);setDecisionReason("");await query.reload();};
  const canSubmit=isAdmin&&query.data?.canSubmit&&!!quota&&!!currencyCode&&quota.configuration?.published&&!quota.configuration.archived;
  return <section aria-label="Согласование прогноза">
    <h5>Согласование прогноза</h5>
    <p>Сценарии в валюте {currencyCode} не изменяют фактический портфель. Поправки задаются целым числом минимальных денежных единиц к взвешенному прогнозу; исходный отчёт и версии остаются неизменными.</p>
    <QueryNotice query={query}/><MutationNotice state={mutation}/>
    {head?<Revision revision={head}/>:!query.busy&&!query.error&&<p>Прогноз не подан.</p>}
    {canSubmit&&quota&&<form aria-label="Подача прогноза" onSubmit={event=>{
      event.preventDefault();
      const adjustments=[{name:"commit",adjustmentMinorUnits:commit,reason:reason.trim()},{name:"best_case",adjustmentMinorUnits:best,reason:bestReason.trim()}];
      if(customName.trim())adjustments.push({name:customName.trim(),adjustmentMinorUnits:customDelta,reason:customReason.trim()});
      void mutation.runIntent(()=>prepareMutation(api.deals.submitSalesForecast,{quotaId,reportId:report.reportId,quotaVersion:quota.version,currencyCode,adjustments,precondition:{idempotencyKey:mutation.key,...(head?{expectedVersion:head.version}:{})}},quotaId),refresh);
    }}>
      <TextField label="Поправка commit" value={commit} disabled={disabled} required onChange={e=>{setCommit(e.target.value);mutation.changed();}}/>
      <TextField label="Причина commit" value={reason} disabled={disabled} required onChange={e=>{setReason(e.target.value);mutation.changed();}}/>
      <TextField label="Поправка best case" value={best} disabled={disabled} required onChange={e=>{setBest(e.target.value);mutation.changed();}}/>
      <TextField label="Причина best case" value={bestReason} disabled={disabled} required onChange={e=>{setBestReason(e.target.value);mutation.changed();}}/>
      <TextField label="Дополнительный сценарий (необязательно)" value={customName} disabled={disabled} onChange={e=>{setCustomName(e.target.value);mutation.changed();}}/>
      {customName.trim()&&<><TextField label="Поправка сценария" value={customDelta} disabled={disabled} required onChange={e=>{setCustomDelta(e.target.value);mutation.changed();}}/><TextField label="Причина сценария" value={customReason} disabled={disabled} required onChange={e=>{setCustomReason(e.target.value);mutation.changed();}}/></>}
      <Button type="submit" disabled={disabled||!reason.trim()||!bestReason.trim()}>Подать прогноз</Button>
    </form>}
    {isAdmin&&head&&!!query.data?.allowedActions.length&&<section aria-label="Решение по прогнозу">
      <TextField label="Причина решения" value={decisionReason} disabled={disabled} onChange={e=>{setDecisionReason(e.target.value);mutation.changed();}}/>
      {query.data.allowedActions.map(action=><Button key={action} disabled={disabled||!decisionReason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.deals.decideSalesForecast,{quotaId,action,reason:decisionReason.trim(),precondition:{idempotencyKey:mutation.key,expectedVersion:head.version}},quotaId),refresh)}>{actions[action]}</Button>)}
    </section>}
    <h6>Неизменяемая история решений</h6>
    <ul>{query.data?.history.map(r=><li key={r.version.toString()}><Button variant="secondary" onClick={()=>setSelected(r.version)}>Версия {r.version.toString()} · {statuses[r.status]} · {r.actor}</Button> <Button variant="secondary" onClick={()=>setBaseline(r.version)}>База v{r.version.toString()}</Button></li>)}</ul>
    <p>Выбранная версия: {selected?.toString()??"текущая"} · База: {baseline?.toString()??"не выбрана"}</p>
    {selected!==undefined&&<Button variant="secondary" onClick={()=>setSelected(undefined)}>Текущая версия</Button>}
    {baseline!==undefined&&<Button variant="secondary" onClick={()=>setBaseline(undefined)}>Сбросить базу</Button>}
    {after>0n&&<Button variant="secondary" onClick={()=>setAfter(0n)}>Первая страница истории</Button>}
    {!!query.data?.nextAfterVersion&&<Button variant="secondary" onClick={()=>setAfter(query.data?.nextAfterVersion??0n)}>Следующая страница истории</Button>}
    {(selected!==undefined||baseline!==undefined)&&<section aria-label="Сравнение с предыдущей версией">
      <QueryNotice query={historical}/>
      {selected!==undefined&&compared?.version===selected&&<Revision revision={compared}/>}
      {comparison?.baseline&&comparison.baseline.version===baseline&&compared&&
        (selected===undefined||compared.version===selected)&&<section aria-label="Изменение сценариев прогноза">
          <h6>Сценарии: v{compared.version.toString()} минус v{comparison.baseline.version.toString()}</h6>
          {comparison.status!==SalesPerformanceComparisonStatus.COMPARABLE?<p>Разные формулы или серии: сравнение неприменимо.</p>:<>
            <p>Валюта {currencyCode}. Изменение фактического взвешенного прогноза: {comparison.factualWeightedDeltaMinorUnitsTimesBasisPoints} × 1/10000 минимальной единицы.</p>
            <p>Ручная поправка выделена отдельно; отсутствующий сценарий не считается нулём.</p>
            <ScrollTable label="Изменение сценариев прогноза"><table><thead><tr><th>Сценарий</th><th>Базовая поправка / причина</th><th>Выбранная поправка / причина</th><th>Изменение поправки × 10000</th><th>Итоговое изменение × 10000</th></tr></thead>
              <tbody>{comparison.scenarios.map(s=><tr key={s.name}><th scope="row">{s.name}</th><td>{s.baseline?.adjustment? s.baseline.adjustment.adjustmentMinorUnits+" · "+s.baseline.adjustment.reason:"Нет сценария"}</td><td>{s.selected?.adjustment?s.selected.adjustment.adjustmentMinorUnits+" · "+s.selected.adjustment.reason:"Нет сценария"}</td><td>{s.adjustmentDeltaMinorUnitsTimesBasisPoints??"Не применимо"}</td><td>{s.totalDeltaMinorUnitsTimesBasisPoints??"Не применимо"}</td></tr>)}</tbody>
            </table></ScrollTable>
          </>}
        </section>}
    </section>}
  </section>;
}
