import {useCallback,useState} from "react";
import {Button,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {CampaignEventKind as E,CampaignLineageKind as L,CampaignCohort as H,AccountPartyRole,RelationshipStatus,RelationshipDirectionality} from "@ultimate-crm/client/cloudflare";
import {api,field} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {enumValue} from "./enumFields";
import {AccountName,PartyName,PartyPicker,AccountPicker} from "./Pickers";
import {dealHref,relationshipHref,taskHref} from "./routes";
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
export function CampaignLineagePanel({campaignId,admin,campaignVersion,cohort,kind,currentWon}:{campaignId:string;admin:boolean;campaignVersion?:bigint;cohort?:H;kind?:L;currentWon?:{currencyCode?:string;unknownAmountOnly?:boolean}}){
  const [cursor,setCursor]=useState("");
  const [party,setParty]=useState("");
  const [draft,setDraft]=useState(false);
  const [eventParty,setEventParty]=useState("");
  const [eventAccount,setEventAccount]=useState("");
  const [groupCursor,setGroupCursor]=useState("");
  const [group,setGroup]=useState<{id:string;version:bigint}>();
  const account=useQuery(useCallback((signal:AbortSignal)=>draft&&eventAccount?api.accounts.getAccount({accountId:eventAccount},{signal}):Promise.resolve(undefined),[draft,eventAccount]));
  const primary=account.data?.account?.parties.find(p=>p.role===AccountPartyRole.PRIMARY)?.partyId;
  const relations=useQuery(useCallback((signal:AbortSignal)=>draft&&eventParty&&primary&&primary!==eventParty?api.relationships.listPartyRelationships({partyId:eventParty,status:RelationshipStatus.ACTIVE,page:{pageSize:50,pageToken:groupCursor}},{signal}):Promise.resolve(undefined),[draft,eventParty,primary,groupCursor]));
  const groups=relations.data?.relationships.filter(r=>r.fromPartyId===primary&&r.toPartyId===eventParty&&r.type?.code==="buying_group"&&r.type.directionality===RelationshipDirectionality.DIRECTIONAL&&r.type.fromRole==="account"&&r.type.toRole==="buyer")??[];
  const query=useQuery(useCallback((signal:AbortSignal)=>api.marketingCampaigns.listCampaignLineage({campaignId,...(party?{partyId:party}:{}),...(campaignVersion!==undefined?{campaignVersion}:{}),...(cohort!==undefined?{cohort}:{}),...(kind!==undefined?{kind}:{}),...(currentWon!==undefined?{currentWon}:{}),page:{pageSize:20,pageToken:cursor}},{signal}),[campaignId,party,cursor,campaignVersion,cohort,kind,currentWon]));
  const mutation=useMutation({storageKey:"crm.campaign.event."+campaignId,lookup:async({resourceId,key},signal)=>{
    const [sourceSystem,sourceRecordId]=resourceId.split(":");
    if(!sourceSystem||!sourceRecordId)return undefined;
    return (await api.marketingCampaigns.getCampaignEvent({sourceSystem,sourceRecordId,receiptIdempotencyKey:key},{signal})).confirmedMutation;
  },refresh:query.reload});
  return <section>
    <h3>История источников и участия{campaignVersion!==undefined?" · редакция "+String(campaignVersion):""}</h3>
    <p>Регистрация и посещение фиксируются по первичным данным сотрудником. Задачи и выигранные сделки — исходные записи CRM, не доказательство доставки или причинной атрибуции.</p>
    <PartyPicker value={party} required={false} onSelect={v=>{setParty(v);setCursor("");}}/>
    <Button variant="secondary" onClick={()=>{setParty("");setCursor("");}}>Все участники</Button>
    <QueryNotice query={query}/>
    {admin&&campaignVersion===undefined&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>{mutation.changed();setEventParty("");setEventAccount("");setGroup(undefined);setGroupCursor("");setDraft(true);}}>Добавить регистрацию / посещение</Button>}
    {draft&&admin&&<form onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const d=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const sourceSystem=field(d,"eventSource"),sourceRecordId=field(d,"eventRecord");
        if(sourceSystem.includes(":")||sourceRecordId.includes(":"))throw Error("ID источника не должен содержать двоеточие");
        const at=Date.parse(field(d,"eventDate"));if(!Number.isFinite(at))throw Error("Укажите дату события");
        return prepareMutation(api.marketingCampaigns.recordCampaignEvent,{campaignId,eventId:field(d,"eventId"),partyId:field(d,"partyId"),accountId:field(d,"accountId"),kind:enumValue(field(d,"eventKind"),kinds,"Тип события"),sourceSystem,sourceRecordId,occurredAtUnixNanos:BigInt(at)*1000000n,...(group?{buyingGroupRelationship:group}:{}),precondition:{idempotencyKey:mutation.key}},sourceSystem+":"+sourceRecordId);
      },async()=>{setDraft(false);await query.reload();});
    }}>
      <FormGrid>
        <TextField name="eventId" label="ID мероприятия / формы" required/>
        <PartyPicker value={eventParty} onSelect={v=>{mutation.changed();setEventParty(v);setGroup(undefined);setGroupCursor("");}}/><AccountPicker value={eventAccount} onSelect={v=>{mutation.changed();setEventAccount(v);setGroup(undefined);setGroupCursor("");}}/>
        {eventParty&&eventAccount&&<><QueryNotice query={account}/>{primary&&primary!==eventParty&&<div><p>Для участника закупочной группы выберите действующую связь «buying_group» (account → buyer) с основным участником клиента. Связи создаются в штатном разделе «Связи».</p><QueryNotice query={relations}/>
          <SelectField label="Связь закупочной группы" required value={group?.id??""} onChange={e=>{const r=groups.find(x=>x.relationshipId===e.target.value);mutation.changed();setGroup(r?{id:r.relationshipId,version:r.version}:undefined);}}><option value="">Выберите связь</option>{groups.map(r=><option key={r.relationshipId} value={r.relationshipId}>{r.relationshipId} · v{String(r.version)}</option>)}</SelectField>
          {relations.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" onClick={()=>{mutation.changed();setGroup(undefined);setGroupCursor(relations.data?.pageInfo?.nextPageToken??"");}}>Следующие связи</Button>}
          {groupCursor&&<Button type="button" variant="secondary" onClick={()=>{mutation.changed();setGroup(undefined);setGroupCursor("");}}>В начало</Button>}
        </div>}</>}
        <SelectField name="eventKind" label="Тип события" required><option value={E.REGISTERED}>Регистрация</option><option value={E.ATTENDED}>Посещение</option></SelectField>
        <TextField name="eventSource" label="Источник (ID)" required/>
        <TextField name="eventRecord" label="ID исходной записи" required/>
        <TextField name="eventDate" label="Дата события" type="datetime-local" required/>
      </FormGrid>
      <Button type="submit" disabled={mutation.busy||mutation.pending}>Зафиксировать событие</Button>{" "}
      <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setDraft(false)}>Отмена</Button>
    </form>}
    <ul>{query.data?.facts.map(f=><li key={f.factId}>{new Date(Number(f.occurredAtUnixNanos/1000000n)).toLocaleString("ru-RU")} · {labels[f.kind]} · <PartyName partyId={f.partyId}/> · <AccountName accountId={f.accountId}/> · v{String(f.campaignVersion)} · {f.sourceSystem}/{f.sourceRecordId}{f.buyingGroupRelationship&&<> · <a href={relationshipHref(f.buyingGroupRelationship.id,f.partyId)}>Закупочная группа v{String(f.buyingGroupRelationship.version)}</a></>}{f.taskId&&<> · <a href={taskHref(f.taskId,f.accountId)}>Задача</a></>}{f.dealId&&<> · <a href={dealHref(f.dealId)}>Сделка</a></>}{f.kind===L.DEAL_WON&&<><span> · закрытие v{String(f.wonDealVersion??"—")} · {f.wonCloseCurrent?"действующее":"историческое"} · {f.wonCloseAmount?String(f.wonCloseAmount.minorUnits)+" "+f.wonCloseAmount.currencyCode+" (мин. единицы)":"сумма неизвестна"}</span><Attribution campaignId={campaignId} factId={f.factId}/></>}</li>)}</ul>
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </section>;
}
