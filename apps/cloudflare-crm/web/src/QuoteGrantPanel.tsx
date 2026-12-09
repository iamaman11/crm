import {useCallback,useState} from "react";
import {Button,SelectField,TextField} from "@ultimate-crm/ui";
import {QuoteGrantAction,QuoteStatus} from "@ultimate-crm/client/cloudflare";
import type {Quote} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import type {ownerChoices} from "./ownerCatalog";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

export function QuoteGrantPanel({quote,choices}:{quote:Quote;choices:ReturnType<typeof ownerChoices>}) {
  const [subject,setSubject]=useState("");
  const [external,setExternal]=useState(false);
  const [action,setAction]=useState(QuoteGrantAction.VIEW_QUOTE);
  const [expiry,setExpiry]=useState("");
  const [cursor,setCursor]=useState("");
   const grants=useQuery(useCallback(signal=>api.quotes.listQuoteGrants({quoteId:quote.quoteId,
    page:{pageSize:25,pageToken:cursor}},{signal}),[quote.quoteId,quote.version,cursor]));
  const mutation=useMutation({
    storageKey:"crm.sales.quote-grants.pending.v1:"+quote.quoteId,
    lookup:async({resourceId,key},signal)=>
      (await api.quotes.getQuoteGrant({grantId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{await grants.reload();}
  });
  const busy=mutation.busy||mutation.pending;
  return <section aria-label="Ограниченные права на предложение">
    <h4>Ограниченные права на предложение</h4>
    <p>Конкретный подписанный получатель, редакция и действие. Ссылка сама по себе не даёт доступа. CRM не отправляет приглашение по email: после выдачи права передайте ссылку покупателю отдельно.</p>
    <QueryNotice query={grants}/>
    {grants.data?.grants.map(grant=><div key={grant.grantId}>
      <p>{grant.subject} · {grant.action===QuoteGrantAction.VIEW_QUOTE?"Просмотр":"Принятие"} · редакция {grant.quoteRevision.toString()} · действует до {dateText(grant.expiresAt)} · {grant.revokedAt?"Отозвано":grant.effective===true?"Действует":grant.quoteVersion!==quote.version?"Устаревшая версия":"Не действует"}</p>
      {grant.effective===true&&<a href={`#buyer/${encodeURIComponent(grant.grantId)}/${grant.version}`} target="_blank" rel="noreferrer">Ссылка покупателю</a>}
      {!grant.revokedAt&&<Button variant="secondary" disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.quotes.revokeQuoteGrant,{
        grantId:grant.grantId,quoteId:quote.quoteId,
        precondition:{idempotencyKey:mutation.key,expectedVersion:grant.version}
      },grant.grantId),async()=>{await grants.reload();})}>Отозвать право</Button>}
    </div>)}
    {grants.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}>Следующая страница прав</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница прав</Button>}
    {quote.effectiveStatus===QuoteStatus.APPROVED&&<form onSubmit={event=>{
      event.preventDefault();
      void mutation.runIntent(()=>{
        const expiresAt=timestamp(expiry);
        if(!expiresAt)throw Error("Срок действия обязателен");
        const grantId=newId();
        return prepareMutation(api.quotes.issueQuoteGrant,{grantId,quoteId:quote.quoteId,
          quoteRevision:quote.revision,quoteVersion:quote.version,subject:subject.trim().toLowerCase(),action,expiresAt,externalRecipient:external,
          precondition:{idempotencyKey:mutation.key}},grantId);
      },async()=>{setSubject("");setExpiry("");await grants.reload();});
    }}>
      <label><input type="checkbox" checked={external} onChange={event=>{const enabled=event.target.checked;setExternal(enabled);setSubject("");if(!enabled)setAction(QuoteGrantAction.VIEW_QUOTE);mutation.changed();}}/>Внешний получатель без членства в CRM</label>
      {external?<TextField label="Email покупателя" type="email" value={subject} onChange={event=>{setSubject(event.target.value);mutation.changed();}} required/>:<SelectField label="Подтверждённый получатель права" value={subject} onChange={event=>{setSubject(event.target.value);mutation.changed();}} required>
        <option value="">Выберите человека</option>
        {choices.filter(choice=>choice.eligible&&choice.value.startsWith("actor:")).map(choice=><option key={choice.value} value={choice.value.slice(6)}>{choice.label}</option>)}
      </SelectField>}
      <SelectField label="Разрешённое действие" value={action} onChange={event=>{setAction(event.target.value===String(QuoteGrantAction.ACCEPT_QUOTE)?QuoteGrantAction.ACCEPT_QUOTE:QuoteGrantAction.VIEW_QUOTE);mutation.changed();}}>
        <option value={QuoteGrantAction.VIEW_QUOTE}>Просмотр</option>
        <option value={QuoteGrantAction.ACCEPT_QUOTE} disabled={!external}>Принятие (только внешнему покупателю)</option>
      </SelectField>
      <TextField label="Срок действия права" type="datetime-local" value={expiry} onChange={event=>{setExpiry(event.target.value);mutation.changed();}} required/>
      <Button type="submit" disabled={busy||!subject||!expiry}>Выдать ограниченное право</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
