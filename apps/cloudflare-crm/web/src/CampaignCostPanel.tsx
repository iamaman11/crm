import {useCallback,useState} from "react";
import {Button,FormGrid,TextField} from "@ultimate-crm/ui";
import {api,field} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";

export function CampaignCostPanel({campaignId,admin}:{campaignId:string;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const [draft,setDraft]=useState(false);
  const totals=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.getCampaignHierarchyTotals({campaignId},{signal}),[campaignId]));
  const costs=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.listCampaignCosts({campaignId,page:{pageSize:20,pageToken:cursor}},{signal}),[campaignId,cursor]));
  const refresh=async()=>{await totals.reload();await costs.reload();};
  const mutation=useMutation({storageKey:"crm.campaign.cost."+campaignId,lookup:async({resourceId,key},signal)=>{
    const [sourceSystem,sourceRecordId]=resourceId.split(":");
    if(!sourceSystem||!sourceRecordId)return undefined;
    return (await api.marketingCampaigns.getCampaignCost({sourceSystem,sourceRecordId,receiptIdempotencyKey:key},{signal})).confirmedMutation;
  },refresh});
  return <section>
    <h3>Бюджет и внесённые записи затрат</h3>
    <QueryNotice query={totals}/><QueryNotice query={costs}/>
    {totals.data&&<p>Кампаний в иерархии: {totals.data.campaignCount}</p>}
    {totals.data?.totals.map(t=><p key={t.currencyCode}>{t.currencyCode}: план {String(t.plannedMinorUnits)} · внесённые затраты {t.observedMinorUnits===undefined?"нет данных":String(t.observedMinorUnits)} · наблюдения по {t.campaignsWithObservation} из {totals.data?.campaignCount} кампаний (мин. единицы валюты)</p>)}
    <p>Введённые сотрудниками записи с исходным ID. Они не являются ответом рекламной платформы или полной сверкой расходов.</p>
    {admin&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>{mutation.changed();setDraft(true);}}>Добавить запись затрат</Button>}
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
    <ul>{costs.data?.facts.map(f=><li key={f.sourceSystem+":"+f.sourceRecordId}>{f.sourceSystem}/{f.sourceRecordId} · {String(f.amount?.minorUnits)} {f.amount?.currencyCode} · редакция {String(f.campaignVersion)} · {f.recordedBy} · {new Date(Number(f.observedAtUnixNanos/1000000n)).toLocaleString("ru-RU")}</li>)}</ul>
    <Paging next={costs.data?.pageInfo?.nextPageToken??""} busy={costs.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(costs.data?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </section>;
}
