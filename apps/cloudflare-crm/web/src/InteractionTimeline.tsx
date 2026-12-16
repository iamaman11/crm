import {useCallback,useState} from "react";
import {Button,PageHeader,SelectField} from "@ultimate-crm/ui";
import {DocumentStatus,InteractionKind,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {Interaction} from "@ultimate-crm/client/cloudflare";
import {api,field,newId,timestamp,dateText} from "./api";
import {enumValue} from "./enumFields";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice} from "./hooks";
import {accountHref,automationHref,dealHref,interactionHref,telegramHref} from "./routes";
import {allMembers,humanMember} from "./memberCatalog";

function localTime():string {
  const now=new Date();
  return new Date(now.getTime()-now.getTimezoneOffset()*60_000).toISOString().slice(0,16);
}
const kinds=[
  [InteractionKind.CALL,"Звонок"],
  [InteractionKind.MEETING,"Встреча"],
  [InteractionKind.NOTE,"Заметка"],
] as const;
function label(kind:InteractionKind):string {
  return kind===InteractionKind.TELEGRAM?"Telegram":kinds.find(([value])=>kind===value)?.[1]??"Неизвестный вид";
}

function InteractionDocuments({item}:{item:Interaction}){
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  if(!item.documents.length)return null;
  return <section aria-label="Документы взаимодействия">
    <ul>{item.documents.map(value=><li key={value.documentId+"/"+value.version.toString()}>
      <span style={{overflowWrap:"anywhere"}}>{value.documentId} · v{value.version.toString()} · SHA-256 {value.sha256}</span>{" "}
      <Button type="button" variant="secondary" disabled={busy} onClick={async()=>{
        setBusy(true);setError("");
        try{
          const file=await api.documents.downloadDocument({documentId:value.documentId,version:value.version,interactionId:item.interactionId});
          if(file.sha256!==value.sha256)throw Error("Контрольная сумма документа не совпала.");
          const url=URL.createObjectURL(new Blob([Uint8Array.from(file.content)],{type:file.mediaType}));
          try{
            const link=document.createElement("a");
            link.href=url;link.download=file.filename;
            document.body.append(link);
            try{link.click();}finally{link.remove();}
          }finally{URL.revokeObjectURL(url);}
        }catch(e){setError(e instanceof Error?e.message:"Документ недоступен.");}
        finally{setBusy(false);}
      }}>Скачать документ</Button>
    </li>)}</ul>
    {error&&<p role="alert">{error}</p>}
  </section>;
}

/** Read and write the same immutable Activities Interaction owner from Account/Deal. */
export function InteractionTimeline({accountId,dealId="",threadRootId=""}:{accountId:string;dealId?:string;threadRootId?:string}) {
  const [cursor,setCursor]=useState("");
  const [interactionId,setInteractionId]=useState(newId);
  const [text,setText]=useState("");
  const [when,setWhen]=useState(localTime);
  const [kind,setKind]=useState<InteractionKind>(InteractionKind.NOTE);
  const [mention,setMention]=useState("");
  const [mentionOpen,setMentionOpen]=useState(false);
  const [documentOpen,setDocumentOpen]=useState(false);
  const [documentCursor,setDocumentCursor]=useState("");
  const [documents,setDocuments]=useState<{documentId:string;version:bigint}[]>([]);
  const membership=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!membership.busy&&!membership.error&&!membership.stale&&membership.data?.active===true&&membership.data.role===MemberRole.ADMIN&&humanMember(membership.data.email);
  const members=useQuery(useCallback((signal:AbortSignal)=>admin&&mentionOpen?allMembers(signal):Promise.resolve([]),[admin,mentionOpen]));
  const eligible=!members.busy&&!members.error&&!members.stale?members.data?.filter(member=>member.active&&humanMember(member.email))??[]:[];
  const documentChoices=useQuery(useCallback((signal:AbortSignal)=>admin&&documentOpen?
    api.documents.listDocuments({accountId,attachmentDealId:dealId,status:DocumentStatus.ISSUED,page:{pageSize:25,pageToken:documentCursor}},{signal}):Promise.resolve(undefined),
    [admin,documentOpen,accountId,dealId,documentCursor]));
  const choices=!documentChoices.busy&&!documentChoices.error&&!documentChoices.stale?documentChoices.data:undefined;
  const history=useQuery(useCallback(
    (signal:AbortSignal)=>api.interactions.listInteractions({
      accountId,dealId,threadRootId,page:{pageSize:25,pageToken:cursor}
    },{signal}),[accountId,dealId,threadRootId,cursor]
  ));
  const mutation=useMutation({
    storageKey:"crm.interaction.create.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.interactions.getInteraction({
      interactionId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:()=>history.reload()
  });
  const confirmed=!history.busy&&!history.error&&!history.stale?history.data:undefined;
  const next=confirmed?.pageInfo?.nextPageToken??"";
  const items:readonly Interaction[]=confirmed?.interactions??[];
  return <section aria-label={threadRootId?"Сообщения обсуждения":"История взаимодействий "+(dealId||accountId)}>
    <h4>{threadRootId?"Сообщения обсуждения":"История взаимодействий"}</h4>
    <p>{threadRootId?"Внутренние заметки для сотрудников с доступом к клиенту. Упоминание не выдаёт права доступа.":"Фактические звонки, встречи и заметки. История сортируется по времени события."}</p>
    <QueryNotice query={history}/>
    <ol>{items.map(item=><li key={item.interactionId}>
      <strong>{label(item.kind)}</strong>{" · "}{dateText(item.occurredAt)}
      {item.telegramSource?<p>{item.telegramSource.inbound?"Входящее сообщение":"Ответ принят Telegram"} · <a href={telegramHref({conversationId:item.telegramSource.conversationId})}>Открыть переписку</a></p>:<p>{item.text}</p>}
      <InteractionDocuments item={item}/>
      {item.collaboration?.mentionedMember&&<p>Упомянут: {item.collaboration.mentionedMember}</p>}
      <p>Автор: {item.author} · записано: {dateText(item.recordedAt)}
        {!dealId&&item.dealId?<> · <a href={dealHref(item.dealId)}>Связанная сделка</a></>:null}
        {" · "}<a href={automationHref(item.interactionId)}>Правила для взаимодействия</a>
        {item.kind===InteractionKind.NOTE&&!threadRootId&&<>{" · "}<a href={interactionHref(item.accountId,item.interactionId)}>Открыть обсуждение заметки</a></>}
      </p>
    </li>)}</ol>
    {confirmed&&items.length===0&&<p>Записей на этой странице нет.</p>}
    {next&&<Button type="button" variant="secondary" disabled={history.busy}
      onClick={()=>setCursor(next)}>Ранее</Button>}
    {cursor&&<>{" "}<Button type="button" variant="secondary" disabled={history.busy}
      onClick={()=>setCursor("")}>К последним</Button></>}
    {(!threadRootId||admin&&!!confirmed)&&<form aria-label={threadRootId?"Ответить в обсуждении":"Записать взаимодействие "+(dealId||accountId)} onSubmit={event=>{
      event.preventDefault();
      const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>prepareMutation(api.interactions.createInteraction,{
        interactionId,accountId,dealId,
        kind:threadRootId?InteractionKind.NOTE:kind,
        ...((threadRootId||kind===InteractionKind.NOTE&&mention)&&admin?{collaboration:{replyToId:threadRootId,mentionedMember:mention}}:{}),
        documents:admin?documents:[],
        text:field(data,"text"),
        occurredAt:timestamp(field(data,"occurredAt")),
        precondition:{idempotencyKey:mutation.key},
      },interactionId),async()=>{
        setCursor("");
        await history.reload();
        setInteractionId(newId());
        setText("");
        setMention("");
        setDocuments([]);setDocumentOpen(false);setDocumentCursor("");
        setWhen(localTime());
      });
    }}>
      {!threadRootId&&<SelectField label="Вид взаимодействия" name="kind" value={kind} onChange={event=>{
        setKind(enumValue(event.target.value,[InteractionKind.CALL,InteractionKind.MEETING,InteractionKind.NOTE],"Вид взаимодействия"));
        setMention("");setMentionOpen(false);mutation.changed();
      }}>
        {kinds.map(([id,title])=><option key={id} value={id}>{title}</option>)}
      </SelectField>}
      <label>Время события <input name="occurredAt" type="datetime-local" required
        value={when} onChange={event=>{setWhen(event.target.value);mutation.changed();}}/></label>
      <label>Что произошло <textarea name="text" value={text} required maxLength={16384}
        rows={3} onChange={event=>{setText(event.target.value);mutation.changed();}}/></label>
      {admin&&(threadRootId||kind===InteractionKind.NOTE)&&<>
        <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
          setMentionOpen(!mentionOpen);setMention("");mutation.changed();
        }}>{mentionOpen?"Закрыть выбор сотрудника":"Упомянуть сотрудника"}</Button>
        {mentionOpen&&<><QueryNotice query={members}/><SelectField label="Упомянутый сотрудник" value={mention} disabled={members.busy||!!members.error||members.stale||mutation.busy||mutation.pending} onChange={event=>{
          setMention(event.target.value);mutation.changed();
        }}><option value="">Без упоминания</option>{eligible.map(member=><option key={member.email} value={member.email}>{member.email}</option>)}</SelectField></>}
      </>}
      {admin&&<>
        <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>setDocumentOpen(!documentOpen)}>
          {documentOpen?"Закрыть список документов":"Прикрепить документ"}
        </Button>
        {documents.length>0&&<ul aria-label="Выбранные документы">{documents.map(value=><li key={value.documentId+"/"+value.version.toString()}>
          {value.documentId} · v{value.version.toString()}{" "}<Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending}
            onClick={()=>{setDocuments(previous=>previous.filter(v=>v.documentId!==value.documentId||v.version!==value.version));mutation.changed();}}>Удалить из выбора</Button>
        </li>)}</ul>}
        {documentOpen&&<section aria-label="Выбор выпущенного документа">
          <QueryNotice query={documentChoices}/>
          {choices&&choices.documents.length===0&&<p>Нет доступных выпущенных документов.</p>}
          {choices?.documents.map(value=><p key={value.documentId}>
            {value.number??value.documentId} · v{value.version.toString()}{" "}
            <Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending||documents.length>=8||documents.some(v=>v.documentId===value.documentId&&v.version===value.version)}
              onClick={()=>{setDocuments(previous=>[...previous,{documentId:value.documentId,version:value.version}]);mutation.changed();}}>Выбрать документ</Button>
          </p>)}
          {choices?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" onClick={()=>setDocumentCursor(choices.pageInfo!.nextPageToken)}>Следующие документы</Button>}
          {documentCursor&&<Button type="button" variant="secondary" onClick={()=>setDocumentCursor("")}>Первые документы</Button>}
        </section>}
      </>}
      <Button type="submit" disabled={mutation.busy||mutation.pending||!!documents.length&&!admin||!!mention&&(!admin||!eligible.some(member=>member.email===mention))}>{threadRootId?"Добавить ответ":"Добавить в историю"}</Button>
    </form>}
    {threadRootId&&<QueryNotice query={membership}/>}
    {threadRootId&&!membership.busy&&!membership.error&&!admin&&<p>Просмотр обсуждения: добавлять ответы может администратор.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}

/** Direct link re-reads the exact original interaction; only notes have a discussion. */
export function InteractionThread({accountId,interactionId}:{accountId:string;interactionId:string}){
  const query=useQuery(useCallback((signal:AbortSignal)=>api.interactions.getInteraction({interactionId},{signal}),[interactionId]));
  const item=!query.busy&&!query.error&&!query.stale?query.data?.interaction:undefined;
  const selected=item?.accountId===accountId?item:undefined;
  const note=selected?.kind===InteractionKind.NOTE?selected:undefined;
  const other=selected&&selected.kind!==InteractionKind.NOTE?selected:undefined;
  return <>
    <PageHeader title={other?"Карточка взаимодействия":"Обсуждение заметки"}
      description={other?"Исходная запись из истории клиента.":"Исходная заметка и ответы из истории клиента."}/>
    <p><a href={accountHref(accountId)}>К карточке клиента</a></p>
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>{other?"Обновить взаимодействие":"Обновить обсуждение"}</Button>
    <QueryNotice query={{...query,stale:false}}/>
    {item&&!selected&&<p role="alert">Заметка не относится к этой карточке или недоступна для обсуждения.</p>}
    {other&&<section aria-label="Исходное взаимодействие">
      <h3>{label(other.kind)}</h3>
      <p>ID: {other.interactionId}</p>
      <p>Время события: {dateText(other.occurredAt)}</p>
      {other.telegramSource?<p>{other.telegramSource.inbound?"Входящее сообщение":"Ответ принят Telegram"} · <a href={telegramHref({conversationId:other.telegramSource.conversationId})}>Открыть переписку</a></p>:<p>{other.text}</p>}
      <InteractionDocuments item={other}/>
      <p>Автор: {other.author} · записано: {dateText(other.recordedAt)}</p>
      {other.dealId&&<p><a href={dealHref(other.dealId)}>Связанная сделка</a></p>}
    </section>}
    {note&&<><section aria-label="Выбранная заметка"><h3>Выбранная заметка</h3><p>{note.text}</p>
      <InteractionDocuments item={note}/>
      <p>ID: {note.interactionId}</p>
      <p>Время события: {dateText(note.occurredAt)}</p>
      <p>Автор: {note.author} · {dateText(note.recordedAt)}</p>
      {note.collaboration?.mentionedMember&&<p>Упомянут: {note.collaboration.mentionedMember}</p>}
      {note.dealId&&<p><a href={dealHref(note.dealId)}>Связанная сделка</a></p>}</section>
      <InteractionTimeline key={note.interactionId} accountId={note.accountId} dealId={note.dealId}
        threadRootId={note.collaboration?.replyToId||note.interactionId}/></>}
  </>;
}
