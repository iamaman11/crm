import {useCallback,useState} from "react";
import {Button,FormGrid,TextField} from "@ultimate-crm/ui";
import {api,field} from "./api";
import type {CampaignCostFact} from "@ultimate-crm/client/cloudflare";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";

export function CampaignCostPanel({campaignId,admin}:{campaignId:string;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const [hierarchy,setHierarchy]=useState(false);
  const [currency,setCurrency]=useState<string>();
  const [draft,setDraft]=useState(false);
  const [correct,setCorrect]=useState<CampaignCostFact>();
  const [history,setHistory]=useState<{sourceSystem:string;sourceRecordId:string;revision:bigint;latest:bigint}>();
  const totals=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.getCampaignHierarchyTotals({campaignId},{signal}),[campaignId]));
  const costs=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.listCampaignCosts({campaignId,includeDescendants:hierarchy,...(currency?{currencyCode:currency}:{}),page:{pageSize:20,pageToken:cursor}},{signal}),[campaignId,cursor,hierarchy,currency]));
  const historyQuery=useQuery(useCallback((signal:AbortSignal)=>history?api.marketingCampaigns.getCampaignCost({sourceSystem:history.sourceSystem,sourceRecordId:history.sourceRecordId,revision:history.revision},{signal}):Promise.resolve(undefined),[history]));
  const summary=totals.stale?undefined:totals.data;
  const page=costs.stale?undefined:costs.data;
  const refresh=async()=>{
    setHistory(undefined);
    const results=await Promise.allSettled([totals.reload(),costs.reload()]);
    for(const result of results)if(result.status==="rejected")throw result.reason;
  };
  const mutation=useMutation({storageKey:"crm.campaign.cost."+campaignId,lookup:async({resourceId,key},signal)=>{
    const [sourceSystem,sourceRecordId]=resourceId.split(":");
    if(!sourceSystem||!sourceRecordId)return undefined;
    return (await api.marketingCampaigns.getCampaignCost({sourceSystem,sourceRecordId,receiptIdempotencyKey:key},{signal})).confirmedMutation;
  },refresh});
  return <section>
    <h3>Бюджет и внесённые записи затрат</h3>
    <QueryNotice query={{...totals,stale:false}}/><QueryNotice query={{...costs,stale:false}}/>
    {summary&&<p>Кампаний в иерархии: {summary.campaignCount}</p>}
    {summary?.totals.map(t=><p key={t.currencyCode}>{t.currencyCode}: план {String(t.plannedMinorUnits)} · внесённые затраты {t.observedMinorUnits===undefined?"нет данных":String(t.observedMinorUnits)} · наблюдения по {t.campaignsWithObservation} из {summary?.campaignCount} кампаний (мин. единицы валюты) · <Button variant="secondary" onClick={()=>{setHierarchy(true);setCurrency(t.currencyCode);setCursor("");}}>Исходные затраты {t.currencyCode}</Button></p>)}
    <p>Выборка затрат: {hierarchy?"Вся иерархия":"Только эта кампания"}{currency?" · "+currency:" · все валюты"}. <Button variant="secondary" onClick={()=>{setHierarchy(false);setCurrency(undefined);setCursor("");}}>Затраты этой кампании</Button>{" "}<Button variant="secondary" onClick={()=>{setHierarchy(true);setCurrency(undefined);setCursor("");}}>Все затраты иерархии</Button></p>
    <p>Введённые сотрудниками записи с исходным ID. Они не являются ответом рекламной платформы или полной сверкой расходов.</p>
    {admin&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>{mutation.changed();setCorrect(undefined);setDraft(true);}}>Добавить запись затрат</Button>}
    {draft&&admin&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const d=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const sourceSystem=field(d,"costSource"),sourceRecordId=field(d,"costRecord");
        if(sourceSystem.includes(":")||sourceRecordId.includes(":"))throw Error("ID источника не должен содержать двоеточие");
        const time=Date.parse(field(d,"costDate"));
        if(!Number.isFinite(time))throw Error("Укажите дату затрат");
        return prepareMutation(api.marketingCampaigns.recordCampaignCost,{campaignId,sourceSystem,sourceRecordId,amount:{currencyCode:field(d,"costCurrency"),minorUnits:BigInt(field(d,"costMinor"))},observedAtUnixNanos:BigInt(time)*1000000n,precondition:{idempotencyKey:mutation.key}},sourceSystem+":"+sourceRecordId);
      },async()=>{setDraft(false);await refresh();});
    }}>
      <FormGrid>
        <TextField name="costSource" label="Источник записи (ID)" required/>
        <TextField name="costRecord" label="ID первичного документа / записи" required/>
        <TextField name="costCurrency" label="Валюта ISO" defaultValue="EUR" required/>
        <TextField name="costMinor" label="Сумма в минимальных единицах" type="number" step={1} min={0} required/>
        <TextField name="costDate" label="Дата факта" type="datetime-local" required/>
      </FormGrid>
      <Button type="submit" disabled={mutation.busy||mutation.pending}>Зафиксировать</Button>{" "}
      <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setDraft(false)}>Отмена</Button>
    </form>}
    {correct&&admin&&<form key={correct.sourceSystem+":"+correct.sourceRecordId+":"+String(correct.revision)} onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const d=new FormData(event.currentTarget);
      void mutation.runIntent(()=>prepareMutation(api.marketingCampaigns.recordCampaignCost,{campaignId:correct.campaignId,sourceSystem:correct.sourceSystem,sourceRecordId:correct.sourceRecordId,amount:{currencyCode:correct.amount?.currencyCode??"",minorUnits:BigInt(field(d,"correctMinor"))},observedAtUnixNanos:correct.observedAtUnixNanos,correctionReason:field(d,"correctReason"),precondition:{idempotencyKey:mutation.key,expectedVersion:correct.revision}},correct.sourceSystem+":"+correct.sourceRecordId),async()=>{setCorrect(undefined);await refresh();});
    }}><p>Исправление {correct.sourceSystem}/{correct.sourceRecordId} · v{String(correct.revision)} · {correct.amount?.currencyCode}. Валюта, исходный период и кампания сохраняются.</p><FormGrid><TextField name="correctMinor" label="Исправленная сумма" type="number" step={1} min={0} required defaultValue={String(correct.amount?.minorUnits??0n)}/><TextField name="correctReason" label="Причина исправления" required/></FormGrid><Button type="submit" disabled={mutation.busy||mutation.pending}>Сохранить исправление</Button>{" "}<Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setCorrect(undefined)}>Отмена</Button></form>}
    <ul>{page?.facts.map(f=><li key={f.sourceSystem+":"+f.sourceRecordId}>{f.sourceSystem}/{f.sourceRecordId} · {String(f.amount?.minorUnits)} {f.amount?.currencyCode} · кампания {f.campaignId} · редакция кампании {String(f.campaignVersion)} · запись v{String(f.revision)} · {f.recordedBy} · {new Date(Number(f.observedAtUnixNanos/1000000n)).toLocaleString("ru-RU")}{f.correctionReason&&" · "+f.correctionReason}{" "}
      {admin&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{mutation.changed();setDraft(false);setCorrect(f);}}>Исправить</Button>}{" "}
      {f.revision>1n&&<Button variant="secondary" onClick={()=>setHistory({sourceSystem:f.sourceSystem,sourceRecordId:f.sourceRecordId,revision:f.revision-1n,latest:f.revision})}>История затрат</Button>}
    </li>)}</ul>
    {history&&<section><h4>История {history.sourceSystem}/{history.sourceRecordId}</h4><QueryNotice query={historyQuery}/>{historyQuery.data?.fact&&<p>v{String(historyQuery.data.fact.revision)} · {String(historyQuery.data.fact.amount?.minorUnits)} {historyQuery.data.fact.amount?.currencyCode} · {historyQuery.data.fact.recordedBy} · {historyQuery.data.fact.correctionReason||"Исходная запись"} · {historyQuery.data.fact.requestId}</p>}
      <Button variant="secondary" disabled={history.revision<=1n||historyQuery.busy} onClick={()=>setHistory({...history,revision:history.revision-1n})}>Ранее</Button>{" "}
      <Button variant="secondary" disabled={history.revision>=history.latest||historyQuery.busy} onClick={()=>setHistory({...history,revision:history.revision+1n})}>Позже</Button>{" "}
      <Button variant="secondary" onClick={()=>setHistory(undefined)}>Закрыть</Button></section>}
    <Paging next={page?.pageInfo?.nextPageToken??""} busy={costs.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(page?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </section>;
}
