import {useCallback,useState} from "react";
import {Button,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {CampaignEventKind as E,CampaignLineageKind as L} from "@ultimate-crm/client/cloudflare";
import {api,field} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {enumValue} from "./enumFields";
import {AccountName,PartyName,PartyPicker,AccountPicker} from "./Pickers";
import {dealHref,taskHref} from "./routes";
const labels:Record<number,string>={[L.REGISTERED]:"Регистрация",[L.ATTENDED]:"Посещение",[L.ENROLLED]:"Зачисление в сценарий",[L.TASK_PREPARED]:"Задача подготовлена",[L.DEAL_WON]:"Связанная сделка выиграна"};
const kinds=[E.REGISTERED,E.ATTENDED] as const;
function Attribution({campaignId,factId}:{campaignId:string;factId:string}){
  const [open,setOpen]=useState(false);
  const q=useQuery(useCallback((signal:AbortSignal)=>open?api.marketingCampaigns.getCampaignDealAttribution({campaignId,wonFactId:factId},{signal}):Promise.resolve(undefined),[open,campaignId,factId]));
  const first=q.data?.firstObservedTouch,last=q.data?.lastObservedTouch;
  return <details onToggle={e=>setOpen(e.currentTarget.open)}><summary>Первое / последнее наблюдаемое касание</summary>
    {open&&<><QueryNotice query={q}/>{q.data&&<p>Фактов регистрации и посещения до выигрыша: {q.data.observedTouchCount}. {first?"Первое: "+first.campaignId+" v"+String(first.campaignVersion)+" · "+labels[first.kind]+" · "+first.sourceSystem+"/"+first.sourceRecordId+". ":"Первое неизвестно. "}{last?"Последнее: "+last.campaignId+" v"+String(last.campaignVersion)+" · "+labels[last.kind]+" · "+last.sourceSystem+"/"+last.sourceRecordId+".":"Последнее неизвестно."} Это наблюдаемая хронология, не доказанная причинная атрибуция.</p>}</>}
  </details>;
}
export function CampaignLineagePanel({campaignId,admin}:{campaignId:string;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const [party,setParty]=useState("");
  const [draft,setDraft]=useState(false);
  const query=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.listCampaignLineage({campaignId,...(party?{partyId:party}:{}),page:{pageSize:20,pageToken:cursor}},{signal}),[campaignId,party,cursor]));
  const mutation=useMutation({storageKey:"crm.campaign.event."+campaignId,lookup:async({resourceId,key},signal)=>{
    const [sourceSystem,sourceRecordId]=resourceId.split(":");
    if(!sourceSystem||!sourceRecordId)return undefined;
    return (await api.marketingCampaigns.getCampaignEvent({sourceSystem,sourceRecordId,receiptIdempotencyKey:key},{signal})).confirmedMutation;
  },refresh:query.reload});
  return <section>
    <h3>История источников и участия</h3>
    <p>Регистрация и посещение фиксируются по первичным данным сотрудником. Задачи и выигранные сделки — исходные записи CRM, не доказательство доставки или причинной атрибуции.</p>
    <PartyPicker value={party} required={false} onSelect={v=>{setParty(v);setCursor("");}}/>
    <Button variant="secondary" onClick={()=>{setParty("");setCursor("");}}>Все участники</Button>
    <QueryNotice query={query}/>
    {admin&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>{mutation.changed();setDraft(true);}}>Добавить регистрацию / посещение</Button>}
    {draft&&admin&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const d=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const sourceSystem=field(d,"eventSource"),sourceRecordId=field(d,"eventRecord");
        if(sourceSystem.includes(":")||sourceRecordId.includes(":"))throw Error("ID источника не должен содержать двоеточие");
        const at=Date.parse(field(d,"eventDate"));if(!Number.isFinite(at))throw Error("Укажите дату события");
        return prepareMutation(api.marketingCampaigns.recordCampaignEvent,{campaignId,eventId:field(d,"eventId"),partyId:field(d,"partyId"),accountId:field(d,"accountId"),kind:enumValue(field(d,"eventKind"),kinds,"Тип события"),sourceSystem,sourceRecordId,occurredAtUnixNanos:BigInt(at)*1000000n,precondition:{idempotencyKey:mutation.key}},sourceSystem+":"+sourceRecordId);
      },async()=>{setDraft(false);await query.reload();});
    }}>
      <FormGrid>
        <TextField name="eventId" label="ID мероприятия / формы" required/>
        <PartyPicker/><AccountPicker/>
        <SelectField name="eventKind" label="Тип события" required><option value={E.REGISTERED}>Регистрация</option><option value={E.ATTENDED}>Посещение</option></SelectField>
        <TextField name="eventSource" label="Источник (ID)" required/>
        <TextField name="eventRecord" label="ID исходной записи" required/>
        <TextField name="eventDate" label="Дата события" type="datetime-local" required/>
      </FormGrid>
      <Button type="submit" disabled={mutation.busy||mutation.pending}>Зафиксировать событие</Button>{" "}
      <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setDraft(false)}>Отмена</Button>
    </form>}
    <ul>{query.data?.facts.map(f=><li key={f.factId}>{new Date(Number(f.occurredAtUnixNanos/1000000n)).toLocaleString("ru-RU")} · {labels[f.kind]} · <PartyName partyId={f.partyId}/> · <AccountName accountId={f.accountId}/> · v{String(f.campaignVersion)} · {f.sourceSystem}/{f.sourceRecordId}{f.taskId&&<> · <a href={taskHref(f.taskId,f.accountId)}>Задача</a></>}{f.dealId&&<> · <a href={dealHref(f.dealId)}>Сделка</a></>}{f.kind===L.DEAL_WON&&<Attribution campaignId={campaignId} factId={f.factId}/>}</li>)}</ul>
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </section>;
}
