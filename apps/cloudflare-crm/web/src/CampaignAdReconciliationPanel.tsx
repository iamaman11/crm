import {useCallback,useState} from "react";
import {Button,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {CampaignAdEffectiveStatus as S} from "@ultimate-crm/client/cloudflare";
import {api,field} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {enumValue} from "./enumFields";
const states=[S.UNKNOWN,S.DRAFT,S.ACTIVE,S.PAUSED,S.REJECTED] as const;
const labels:Record<number,string>={[S.UNKNOWN]:"Неизвестно",[S.DRAFT]:"Черновик",[S.ACTIVE]:"Активно",[S.PAUSED]:"Пауза",[S.REJECTED]:"Отклонено"};
const result=(v:boolean|undefined)=>v===undefined?"нет данных":v?"совпадает":"расхождение";
export function CampaignAdReconciliationPanel({campaignId,version,accountRef,currency,admin}:{campaignId:string;version:bigint;accountRef:string;currency:string;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const [draft,setDraft]=useState(false);
  const q=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.listCampaignAdObservations({campaignId,campaignVersion:version,page:{pageSize:20,pageToken:cursor}},{signal}),[campaignId,version,cursor]));
  const mutation=useMutation({storageKey:"crm.campaign.ad-observation."+campaignId+":"+String(version),lookup:async({resourceId,key},signal)=>{
    if(resourceId!==campaignId+":"+String(version))return undefined;
    return (await api.marketingCampaigns.listCampaignAdObservations({campaignId,campaignVersion:version,receiptIdempotencyKey:key,page:{pageSize:1}},{signal})).confirmedMutation;
  },refresh:q.reload});
  return <section><h4>Сверка рекламного намерения · v{String(version)}</h4><p>Ниже — отдельно внесённые сотрудниками наблюдения по кабинету, не подтверждение API площадки. Без наблюдений эффективный статус и лимиты неизвестны. Затраты ведутся отдельно.</p>
    <QueryNotice query={q}/>{q.data?.observations.length===0&&<p>Нет наблюдений.</p>}
    {admin&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>{mutation.changed();setDraft(true);}}>Внести наблюдение</Button>}
    {draft&&admin&&<form onChange={mutation.changed} onSubmit={e=>{e.preventDefault();const d=new FormData(e.currentTarget);void mutation.runIntent(()=>{
      const at=Date.parse(field(d,"observedAt"));if(!Number.isFinite(at))throw Error("Укажите дату наблюдения");
      const daily=field(d,"daily"),total=field(d,"total");
      return prepareMutation(api.marketingCampaigns.recordCampaignAdObservation,{campaignId,campaignVersion:version,accountRef,providerCampaignRef:field(d,"providerCampaign"),sourceSystem:field(d,"source"),sourceRecordId:field(d,"record"),observedAtUnixNanos:BigInt(at)*1000000n,effectiveStatus:enumValue(field(d,"status"),states,"Статус"),currencyCode:currency,...(daily?{dailyLimitMinorUnits:BigInt(daily)}:{}),...(total?{totalLimitMinorUnits:BigInt(total)}:{}),precondition:{idempotencyKey:mutation.key}},campaignId+":"+String(version));
    },async()=>{setDraft(false);setCursor("");await q.reload();});}}>
      <FormGrid><TextField name="providerCampaign" label="ID кампании в источнике" required/><TextField name="source" label="Источник наблюдения (ID)" required/><TextField name="record" label="ID записи источника" required/><TextField name="observedAt" label="Дата наблюдения" type="datetime-local" required/>
      <SelectField name="status" label="Наблюдаемый статус" defaultValue={String(S.UNKNOWN)}>{states.map(s=><option key={s} value={s}>{labels[s]}</option>)}</SelectField>
      <TextField name="daily" label={"Наблюдаемый дневной лимит ("+currency+", мин. единицы)"} type="number" step={1} min={0}/><TextField name="total" label={"Наблюдаемый общий лимит ("+currency+", мин. единицы)"} type="number" step={1} min={0}/></FormGrid>
      <Button type="submit" disabled={mutation.busy||mutation.pending}>Зафиксировать</Button>{" "}<Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setDraft(false)}>Отмена</Button>
    </form>}
    <ul>{q.data?.observations.map(o=><li key={o.sourceSystem+":"+o.sourceRecordId}>{new Date(Number(o.observedAtUnixNanos/1000000n)).toLocaleString("ru-RU")} · {o.sourceSystem}/{o.sourceRecordId} · {o.providerCampaignRef} · {labels[o.effectiveStatus]} ({result(o.statusMatches)}) · дневной лимит {o.dailyLimitMinorUnits===undefined?"неизвестен":String(o.dailyLimitMinorUnits)+" "+o.currencyCode} ({result(o.dailyLimitMatches)}) · общий лимит {o.totalLimitMinorUnits===undefined?"неизвестен":String(o.totalLimitMinorUnits)+" "+o.currencyCode} ({result(o.totalLimitMatches)}) · {o.recordedBy}</li>)}</ul>
    <Paging next={q.data?.pageInfo?.nextPageToken??""} busy={q.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(q.data?.pageInfo?.nextPageToken??"")}/><MutationNotice state={mutation}/>
  </section>;
}
