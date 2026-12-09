import {useCallback,useState} from "react";
import {PartnerContribution,PartnerDecision} from "@ultimate-crm/client/cloudflare";
import {Button,PageHeader,TextField} from "@ultimate-crm/ui";
import {api,dateText,newId} from "./api";
import {useQuery,QueryNotice,useMutation,prepareMutation,MutationNotice} from "./hooks";

export function PartnerPortalScreen({grantId,grantVersion}:{grantId:string;grantVersion:bigint}){
  const read=useCallback((signal:AbortSignal)=>api.deals.getPartnerPortal({
    grantId,expectedGrantVersion:grantVersion
  },{signal,headers:{"x-crm-partner-grant":grantId}}),[grantId,grantVersion]);
  const query=useQuery(read);
  const [sourceReference,setSourceReference]=useState("");
  const mutation=useMutation({
    storageKey:"crm.partner.pending.v1:"+grantId,
    lookup:async({key},signal)=>(await api.deals.getPartnerPortal({
      grantId,expectedGrantVersion:grantVersion,receiptIdempotencyKey:key
    },{signal,headers:{"x-crm-partner-grant":grantId}})).confirmedMutation,
    refresh:async()=>{await query.reload();}
  });
  const portal=query.data?.portal;
  const submit=()=>{
    if(!portal?.canRegister||!sourceReference.trim()||query.stale)return;
    void mutation.runIntent(()=>{
      const registrationId=newId();
      return prepareMutation(
        (input:Parameters<typeof api.deals.registerDealPartner>[0])=>
          api.deals.registerDealPartner(input,{headers:{"x-crm-partner-grant":grantId}}),
        {
          registrationId,dealId:portal.dealId,expectedDealVersion:portal.dealVersion,
          partnerAccountId:portal.partnerAccountId,contribution:portal.contribution,
          sourceReference:sourceReference.trim(),grant:{grantId,version:grantVersion},
          precondition:{idempotencyKey:mutation.key}
        },registrationId
      );
    },async()=>{setSourceReference("");await query.reload();});
  };
  const registration=portal?.registration;
  const decision=registration?.decision===PartnerDecision.ACCEPT?"Заявка принята":
    registration?.decision===PartnerDecision.REJECT?"Заявка отклонена":
    registration?"Заявка отправлена и ожидает решения":"";
  return <main aria-label="Кабинет партнёра">
    <PageHeader title="Кабинет партнёра"/>
    <QueryNotice query={query}/>
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>Обновить</Button>
    {portal&&!query.stale&&<section>
      <h2>{portal.dealName}</h2>
      <p>Партнёрская организация: {portal.partnerAccountName}</p>
      <p>Этап сделки: {portal.stageId}</p>
      <p>Вид участия: {portal.contribution===PartnerContribution.SOURCE?"Источник":"Влияние"}</p>
      <p>Право действует до: {dateText(portal.expiresAt)}</p>
      {registration&&<section aria-label="Состояние регистрации">
        <h3>{decision}</h3>
        <p>Регистрация: {registration.registrationId} · {dateText(registration.registeredAt)}</p>
      </section>}
      {portal.canRegister&&<section aria-label="Регистрация партнёра">
        <TextField label="Ссылка или основание участия" value={sourceReference}
          onChange={event=>{setSourceReference(event.target.value);mutation.changed();}} required/>
        <Button disabled={mutation.busy||mutation.pending||!sourceReference.trim()} onClick={submit}>Подать регистрацию</Button>
      </section>}
    </section>}
    <MutationNotice state={mutation}/>
  </main>;
}
