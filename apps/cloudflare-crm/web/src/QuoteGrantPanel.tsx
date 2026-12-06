import {useCallback,useState} from "react";
import {Button,SelectField,TextField} from "@ultimate-crm/ui";
import {QuoteGrantAction,QuoteStatus} from "@ultimate-crm/client/cloudflare";
import type {Quote} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

export function QuoteGrantPanel({quote}:{quote:Quote}) {
  const [subject,setSubject]=useState("");
  const [action,setAction]=useState(QuoteGrantAction.VIEW_QUOTE);
  const [expiry,setExpiry]=useState("");
  const [cursor,setCursor]=useState("");
  const members=useQuery(useCallback(allMembers,[]));
  const grants=useQuery(useCallback(signal=>api.quotes.listQuoteGrants({quoteId:quote.quoteId,
    page:{pageSize:25,pageToken:cursor}},{signal}),[quote.quoteId,cursor]));
  const mutation=useMutation({
    storageKey:"crm.sales.quote-grants.pending.v1:"+quote.quoteId,
    lookup:async({resourceId,key},signal)=>
      (await api.quotes.getQuoteGrant({grantId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{await grants.reload();}
  });
  const busy=mutation.busy||mutation.pending;
  return <section aria-label="Ограниченные права на предложение">
    <h4>Ограниченные права на предложение</h4>
    <p>Только существующий подтверждённый человек, конкретная редакция и одно действие. Это не публичная ссылка и не принятие предложения.</p>
    <QueryNotice query={grants}/>
    {grants.data?.grants.map(grant=><div key={grant.grantId}>
      <p>{grant.subject} · {grant.action===QuoteGrantAction.VIEW_QUOTE?"Просмотр":"Принятие"} · редакция {grant.quoteRevision.toString()} · действует до {dateText(grant.expiresAt)} · {grant.revokedAt?"Отозвано":grant.quoteVersion!==quote.version?"Устаревшая версия":"Не отозвано"}</p>
      {!grant.revokedAt&&<Button variant="secondary" disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.quotes.revokeQuoteGrant,{
        grantId:grant.grantId,quoteId:quote.quoteId,
        precondition:{idempotencyKey:mutation.key,expectedVersion:grant.version}
      },grant.grantId),async()=>{await grants.reload();})}>Отозвать право</Button>}
    </div>)}
    {grants.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}>Следующая страница прав</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница прав</Button>}
    {quote.status===QuoteStatus.APPROVED&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>{
        const expiresAt=timestamp(expiry);
        if(!expiresAt)throw Error("Срок действия обязателен");
        const grantId=newId();
        return prepareMutation(api.quotes.issueQuoteGrant,{grantId,quoteId:quote.quoteId,
          quoteRevision:quote.revision,quoteVersion:quote.version,subject,action,expiresAt,
          precondition:{idempotencyKey:mutation.key}},grantId);
      },async()=>{setSubject("");setExpiry("");await grants.reload();});
    }}>
      <QueryNotice query={members}/>
      <SelectField label="Подтверждённый получатель права" value={subject} onChange={event=>{setSubject(event.target.value);mutation.changed();}} required>
        <option value="">Выберите человека</option>
        {members.data?.filter(member=>member.active&&humanMember(member.email)).map(member=><option key={member.email} value={member.email}>{member.email}</option>)}
      </SelectField>
      <SelectField label="Разрешённое действие" value={action} onChange={event=>{setAction(event.target.value===String(QuoteGrantAction.ACCEPT_QUOTE)?QuoteGrantAction.ACCEPT_QUOTE:QuoteGrantAction.VIEW_QUOTE);mutation.changed();}}>
        <option value={QuoteGrantAction.VIEW_QUOTE}>Просмотр</option>
        <option value={QuoteGrantAction.ACCEPT_QUOTE}>Принятие</option>
      </SelectField>
      <TextField label="Срок действия права" type="datetime-local" value={expiry} onChange={event=>{setExpiry(event.target.value);mutation.changed();}} required/>
      <Button type="submit" disabled={busy||!subject||!expiry}>Выдать ограниченное право</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
