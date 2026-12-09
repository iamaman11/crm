import {useCallback,useState} from "react";
import {Button,SelectField,TextField} from "@ultimate-crm/ui";
import {DealStatus,PartnerContribution} from "@ultimate-crm/client/cloudflare";
import type {Deal} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {AccountName,AccountPicker} from "./Pickers";
import type {ownerChoices} from "./ownerCatalog";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

function IssueGrant({deal,refresh,choices}:{deal:Deal;refresh:()=>Promise<unknown>;choices:ReturnType<typeof ownerChoices>}) {
  const [partner,setPartner]=useState("");
  const [subject,setSubject]=useState("");
  const [external,setExternal]=useState(false);
  const [contribution,setContribution]=useState(PartnerContribution.SOURCE);
  const [expiry,setExpiry]=useState("");
  const mutation=useMutation({
    storageKey:"crm.sales.partner-grant-issue.pending.v1:"+deal.dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDealPartnerGrant({
      grantId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await refresh();}
  });
  return <form onSubmit={event=>{
    event.preventDefault();
    void mutation.runIntent(()=>{
      const expiresAt=timestamp(expiry);
      if(!expiresAt)throw Error("Срок действия обязателен");
      const grantId=newId();
      return prepareMutation(api.deals.issueDealPartnerGrant,{
        grantId,dealId:deal.dealId,dealVersion:deal.version,partnerAccountId:partner,
        subject:subject.trim().toLowerCase(),externalRecipient:external,
        contribution,expiresAt,precondition:{idempotencyKey:mutation.key}
      },grantId);
    },async()=>{setPartner("");setSubject("");setExpiry("");await refresh();});
  }}>
    <AccountPicker label="Организация для права партнёра" value={partner} onSelect={value=>{setPartner(value);mutation.changed();}}/>
    <label><input type="checkbox" checked={external} onChange={event=>{setExternal(event.target.checked);setSubject("");mutation.changed();}}/>Внешний партнёр без членства в CRM</label>
    {external?<TextField label="Email внешнего партнёра" type="email" value={subject} onChange={event=>{setSubject(event.target.value);mutation.changed();}} required/>:
      <SelectField label="Получатель права регистрации" value={subject} onChange={event=>{setSubject(event.target.value);mutation.changed();}} required>
        <option value="">Выберите человека</option>
        {choices.filter(choice=>choice.eligible&&choice.value.startsWith("actor:")).map(choice=><option key={choice.value} value={choice.value.slice(6)}>{choice.label}</option>)}
      </SelectField>}
    {external&&<p>Ссылка работает только после входа в Cloudflare Access под этим адресом. Пользователь не добавляется в команду CRM.</p>}
    <SelectField label="Разрешённый вид вклада" value={contribution} onChange={event=>{setContribution(event.target.value===String(PartnerContribution.INFLUENCE)?PartnerContribution.INFLUENCE:PartnerContribution.SOURCE);mutation.changed();}}>
      <option value={PartnerContribution.SOURCE}>Источник</option>
      <option value={PartnerContribution.INFLUENCE}>Влияние</option>
    </SelectField>
    <TextField label="Срок действия права партнёра" type="datetime-local" value={expiry} onChange={event=>{setExpiry(event.target.value);mutation.changed();}} required/>
    <Button type="submit" disabled={mutation.busy||mutation.pending||!partner||partner===deal.accountId||!subject||!expiry}>Выдать право регистрации партнёра</Button>
    <MutationNotice state={mutation}/>
  </form>;
}

export function DealPartnerGrants({deal,canManage,refreshRegistrations,choices}:{deal:Deal;canManage:boolean;refreshRegistrations:()=>Promise<unknown>;choices:ReturnType<typeof ownerChoices>}) {
  const [cursor,setCursor]=useState("");
  const [reference,setReference]=useState("");
  const grants=useQuery(useCallback(signal=>api.deals.listDealPartnerGrants({
    dealId:deal.dealId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[deal.dealId,deal.version,cursor]));
  const revoke=useMutation({
    storageKey:"crm.sales.partner-grant-revoke.pending.v1:"+deal.dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDealPartnerGrant({
      grantId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await grants.reload();}
  });
  const register=useMutation({
    storageKey:"crm.sales.granted-partner.pending.v1:"+deal.dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDealPartner({
      registrationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await refreshRegistrations();await grants.reload();}
  });
  return <section aria-label="Права регистрации партнёров">
    <h4>Права регистрации партнёров</h4>
    <p>Ограниченное право на регистрацию конкретной организации и вида вклада. CRM не отправляет приглашение по email: ссылку нужно передать партнёру отдельно. Решение о принятии остаётся у администратора.</p>
    <QueryNotice query={grants}/>
    {!canManage&&deal.status===DealStatus.OPEN&&<TextField label="Основание партнёрской регистрации" value={reference} onChange={event=>{setReference(event.target.value);register.changed();}}/>}
    {grants.data?.grants.map(grant=><div key={grant.grantId}>
      <p><AccountName accountId={grant.partnerAccountId}/> · {grant.subject} · {grant.contribution===PartnerContribution.SOURCE?"Источник":"Влияние"} · {dateText(grant.expiresAt)} · {grant.revokedAt?"Отозвано":grant.effective===true?"Действует":grant.dealVersion!==deal.version?"Устарело":"Не действует"}</p>
      {grant.externalRecipient&&grant.effective===true&&<a href={`#partner/${encodeURIComponent(grant.grantId)}/${grant.version}`} target="_blank" rel="noreferrer">Открыть кабинет партнёра</a>}
      {canManage&&!grant.revokedAt&&<Button variant="secondary" disabled={revoke.busy||revoke.pending} onClick={()=>void revoke.runIntent(()=>prepareMutation(api.deals.revokeDealPartnerGrant,{
        grantId:grant.grantId,dealId:deal.dealId,precondition:{idempotencyKey:revoke.key,expectedVersion:grant.version}
      },grant.grantId),async()=>{await grants.reload();})}>Отозвать право регистрации</Button>}
      {!canManage&&!grants.stale&&grant.effective===true&&grant.dealVersion===deal.version&&deal.status===DealStatus.OPEN&&
        <Button disabled={register.busy||register.pending||!reference.trim()} onClick={()=>void register.runIntent(()=>{
          const registrationId=newId();
          return prepareMutation(api.deals.registerDealPartner,{
            registrationId,dealId:deal.dealId,expectedDealVersion:deal.version,partnerAccountId:grant.partnerAccountId,
            contribution:grant.contribution,sourceReference:reference.trim(),grant:{grantId:grant.grantId,version:grant.version},
            precondition:{idempotencyKey:register.key}
          },registrationId);
        },async()=>{setReference("");await refreshRegistrations();await grants.reload();})}>Подать регистрацию по праву</Button>}
    </div>)}
    {grants.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}>Следующая страница прав партнёра</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница прав партнёра</Button>}
    {canManage&&deal.status===DealStatus.OPEN&&<IssueGrant deal={deal} refresh={grants.reload} choices={choices}/>}
    <MutationNotice state={revoke}/>
    <MutationNotice state={register}/>
  </section>;
}
