import {DealPartnerGrants} from "./DealPartnerGrants";
import {PartnerProgramPanel} from "./PartnerProgramPanel";
import type {ownerChoices} from "./ownerCatalog";
import {useCallback,useState} from "react";
import {Button,SelectField,TextField} from "@ultimate-crm/ui";
import {DealStatus,PartnerContribution,PartnerDecision} from "@ultimate-crm/client/cloudflare";
import type {Deal} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {AccountPicker,AccountName} from "./Pickers";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

function ReferralCreditPanel({deal,canManage}:{deal:Deal;canManage:boolean}){
  const q=useQuery(useCallback(signal=>api.deals.getReferralCredit({dealId:deal.dealId},{signal}),[deal.dealId,deal.version]));
  const mutation=useMutation({storageKey:"crm.sales.referral-credit."+deal.dealId,lookup:async({resourceId,key},signal)=>(await api.deals.getReferralCredit({dealId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,refresh:q.reload});
  const c=q.data?.credit;
  return <section><h4>Реферальные баллы</h4><p>Одно внутреннее начисление по принятому источнику выигранной сделки; не деньги, не платёж. Повторный выигрыш не создаёт второе начисление.</p>
    <QueryNotice query={q}/>
    {c?<p><AccountName accountId={c.partnerAccountId}/> · {c.points} баллов · программа v{String(c.programVersion)} · выигрыш v{String(c.wonDealVersion)} · {c.awardedBy} · {c.wonRequestId}</p>:q.data&&<p>{q.data.eligiblePoints===undefined?"Нет подтверждённого основания для начисления.":`Доступно к начислению: ${q.data.eligiblePoints} баллов`}</p>}
    {canManage&&deal.status===DealStatus.WON&&q.data?.eligiblePoints!==undefined&&!c&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.deals.awardReferralCredit,{dealId:deal.dealId,expectedDealVersion:deal.version,precondition:{idempotencyKey:mutation.key}},deal.dealId),q.reload)}>Начислить баллы</Button>}
    <MutationNotice state={mutation}/>
  </section>;
}
export function DealPartners({deal,canManage,choices}:{deal:Deal;canManage:boolean;choices:ReturnType<typeof ownerChoices>}){
  const [partner,setPartner]=useState("");
  const [contribution,setContribution]=useState(PartnerContribution.SOURCE);
  const [reference,setReference]=useState("");
  const [reason,setReason]=useState("");
  const [cursor,setCursor]=useState("");
  const list=useQuery(useCallback(signal=>api.deals.listDealPartners({
    dealId:deal.dealId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[deal.dealId,cursor]));
  const mutation=useMutation({
    storageKey:"crm.sales.partners.pending.v1:"+deal.dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDealPartner({
      registrationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await list.reload();}
  });
  const busy=mutation.busy||mutation.pending;
  const writable=canManage&&deal.status===DealStatus.OPEN;
  return <section aria-label="Партнёры сделки">
    <h4>Партнёры сделки</h4>
    <p>Источник сделки определяется явным решением, влияние партнёров учитывается отдельно. Регистрация не означает принятие или начисление комиссии.</p>
    <QueryNotice query={list}/>
    {writable&&<TextField label="Обоснование решения по партнёру" value={reason} onChange={event=>{setReason(event.target.value);mutation.changed();}}/>}
    {list.data?.registrations.map(item=><div key={item.registrationId}>
      <p><AccountName accountId={item.partnerAccountId}/> · {item.contribution===PartnerContribution.SOURCE?"Источник":"Влияние"} · {item.sourceReference} · {dateText(item.registeredAt)} · {item.decision===PartnerDecision.ACCEPT?"Принято":item.decision===PartnerDecision.REJECT?"Отклонено":"Ожидает решения"}</p>
      {item.decision!==PartnerDecision.UNSPECIFIED&&<p>{item.decidedBy} · {item.decisionReason}</p>}
      {writable&&item.decision===PartnerDecision.UNSPECIFIED&&[PartnerDecision.ACCEPT,PartnerDecision.REJECT].map(decision=>
        <Button key={decision} variant="secondary" disabled={busy||!reason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.deals.decideDealPartner,{
          registrationId:item.registrationId,dealId:deal.dealId,expectedDealVersion:deal.version,decision,reason:reason.trim(),
          precondition:{idempotencyKey:mutation.key,expectedVersion:item.version}
        },item.registrationId),async()=>{setReason("");await list.reload();})}>{decision===PartnerDecision.ACCEPT?"Принять":"Отклонить"} {item.registrationId}</Button>
      )}
    </div>)}
    {list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница партнёров</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница партнёров</Button>}
    {writable&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>{
        const registrationId=newId();
        return prepareMutation(api.deals.registerDealPartner,{
          registrationId,dealId:deal.dealId,expectedDealVersion:deal.version,partnerAccountId:partner,contribution,sourceReference:reference.trim(),
          precondition:{idempotencyKey:mutation.key}
        },registrationId);
      },async()=>{setPartner("");setReference("");await list.reload();});
    }}>
      <AccountPicker label="Организация-партнёр" value={partner} onSelect={value=>{setPartner(value);mutation.changed();}}/>
      <SelectField label="Вклад партнёра" value={contribution} onChange={event=>{setContribution(event.target.value===String(PartnerContribution.INFLUENCE)?PartnerContribution.INFLUENCE:PartnerContribution.SOURCE);mutation.changed();}}>
        <option value={PartnerContribution.SOURCE}>Источник сделки</option>
        <option value={PartnerContribution.INFLUENCE}>Влияние на сделку</option>
      </SelectField>
      <TextField label="Ссылка на источник регистрации" value={reference} onChange={event=>{setReference(event.target.value);mutation.changed();}} required/>
      <Button type="submit" disabled={busy||!partner||partner===deal.accountId||!reference.trim()}>Зарегистрировать партнёра</Button>
    </form>}
    <ReferralCreditPanel key={deal.dealId} deal={deal} canManage={canManage}/>
    {canManage&&<PartnerProgramPanel/>}
    <DealPartnerGrants deal={deal} canManage={canManage} choices={choices} refreshRegistrations={list.reload}/>
    <MutationNotice state={mutation}/>
  </section>;
}
