import {useCallback,useEffect,useState} from "react";
import {Button,Card,RecordPanel,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import type {Party} from "@ultimate-crm/client/cloudflare";
import {api,dateText,field,newId} from "./api";
import {PartyKind,AccountStatus,AccountPartyRole,ContactPointStatus,RelationshipStatus,ConsentStatus,ConsentEffect,InteractionKind} from "@ultimate-crm/client/cloudflare";
import {enumValue} from "./enumFields";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {SearchField} from "./SearchField";
import {contactKindLabel} from "./contactLabels";
import {CustomerTimeline} from "./CustomerTimeline";
import {openAccountFromParty,openQualityFromParty,savedPartyListScroll} from "./navigation";
import {accountHref,contactHref,dealHref,partyHref,relationshipHref,reviewHref,scopeHref,serviceHref,telegramHref} from "./routes";

function PartyCustomer360({partyId}:{partyId:string}) {
  const [accountsCursor,setAccountsCursor]=useState("");
  const [contactsCursor,setContactsCursor]=useState("");
  const [relationsCursor,setRelationsCursor]=useState("");
  const [consentsCursor,setConsentsCursor]=useState("");
  const [timelineCursor,setTimelineCursor]=useState("");
  const [timelineAccount,setTimelineAccount]=useState("");
  const accounts=useQuery(useCallback((signal:AbortSignal)=>api.accounts.listAccounts({
    partyId,page:{pageSize:25,pageToken:accountsCursor}
  },{signal}),[partyId,accountsCursor]));
  const contacts=useQuery(useCallback((signal:AbortSignal)=>api.contactPoints.listContactPoints({
    partyId,page:{pageSize:25,pageToken:contactsCursor}
  },{signal}),[partyId,contactsCursor]));
  const relations=useQuery(useCallback((signal:AbortSignal)=>api.relationships.listPartyRelationships({
    partyId,page:{pageSize:25,pageToken:relationsCursor}
  },{signal}),[partyId,relationsCursor]));
  const consents=useQuery(useCallback((signal:AbortSignal)=>api.consents.listConsentAuthorizations({
    partyId,page:{pageSize:25,pageToken:consentsCursor}
  },{signal}),[partyId,consentsCursor]));
  const quality=useQuery(useCallback((signal:AbortSignal)=>api.dataQuality.evaluatePartyName({
    partyId
  },{signal}),[partyId]));
  const timeline=useQuery(useCallback((signal:AbortSignal)=>timelineAccount?api.interactions.listInteractions({
    accountId:timelineAccount,dealId:"",page:{pageSize:25,pageToken:timelineCursor}
  },{signal}):Promise.resolve(undefined),[timelineAccount,timelineCursor]));
  return <Card title="Customer 360 — исходные данные">
    <p>Показаны данные исходной записи. Каноническая связь не подменяет владельцев и не переносит чужие данные.</p>
    <h3>Клиенты</h3><QueryNotice query={accounts}/>
    {accounts.data?.accounts.length===0&&<p>Связанных клиентов нет.</p>}
    {accounts.data?.accounts.map(account=><p key={account.accountId}>
      <a href={accountHref(account.accountId)}>{account.name}</a> · {account.status===AccountStatus.ACTIVE?"Активен":"Неактивен"}
      {" · "}{account.parties.find(p=>p.partyId===partyId)?.role===AccountPartyRole.PRIMARY?"Основной участник":"Связанный участник"}
      {" · версия "}{account.version.toString()}{" "}
      <Button variant="secondary" onClick={()=>{setTimelineAccount(account.accountId);setTimelineCursor("");}}>История клиента</Button>
    </p>)}
    <Paging next={accounts.data?.pageInfo?.nextPageToken??""} busy={accounts.busy}
      onFirst={()=>{setAccountsCursor("");setTimelineAccount("");}} onNext={()=>{setAccountsCursor(accounts.data?.pageInfo?.nextPageToken??"");setTimelineAccount("");}}/>
    {timelineAccount&&<section aria-label="История выбранного клиента">
      <h4>История выбранного клиента</h4>
      <CustomerTimeline key={timelineAccount} accountId={timelineAccount}/>
      <QueryNotice query={timeline}/>
      {timeline.data?.interactions.length===0&&<p>Взаимодействий нет.</p>}
      <p>История относится ко всему выбранному клиенту, а не только к этому участнику.</p>
      <ol aria-label="Записи взаимодействий">{timeline.data?.interactions.map(item=><li key={item.interactionId}>
        <strong>{item.kind===InteractionKind.CALL?"Звонок":item.kind===InteractionKind.MEETING?"Встреча":item.kind===InteractionKind.NOTE?"Заметка":item.kind===InteractionKind.TELEGRAM?"Telegram":"Неизвестный вид"}</strong>
        {" · "}{dateText(item.occurredAt)}
        {item.telegramSource?<p>{item.telegramSource.inbound?"Входящее сообщение":"Ответ принят Telegram"} · <a href={telegramHref({conversationId:item.telegramSource.conversationId})}>Открыть переписку</a></p>:<p>{item.text}</p>}
        <p>Автор: {item.author} · записано: {dateText(item.recordedAt)}
          {item.dealId&&<> · <a href={dealHref(item.dealId)}>Связанная сделка</a></>}
          {" · версия "}{item.version.toString()}
        </p>
      </li>)}</ol>
      <a href={accountHref(timelineAccount)}>Полная карточка клиента</a>
      <Paging next={timeline.data?.pageInfo?.nextPageToken??""} busy={timeline.busy}
        onFirst={()=>setTimelineCursor("")} onNext={()=>setTimelineCursor(timeline.data?.pageInfo?.nextPageToken??"")}/>
    </section>}
    <h3>Контакты</h3><QueryNotice query={contacts}/>
    {contacts.data?.contactPoints.length===0&&<p>Контактов нет.</p>}
    {contacts.data?.contactPoints.map(contact=><p key={contact.contactPointId}>
      <a href={contactHref(contact.contactPointId,partyId)}>{contact.normalizedValue}</a> · {contactKindLabel(contact.kind)} · {contact.verified?"Подтверждён":"Не подтверждён"}
      {" · "}{contact.status===ContactPointStatus.ACTIVE?"Активен":"Неактивен"}{" · версия "}{contact.version.toString()}
    </p>)}
    <a href={scopeHref("contacts",partyId)}>Все контакты участника</a>
    <Paging next={contacts.data?.pageInfo?.nextPageToken??""} busy={contacts.busy}
      onFirst={()=>setContactsCursor("")} onNext={()=>setContactsCursor(contacts.data?.pageInfo?.nextPageToken??"")}/>
    <h3>Связи</h3><QueryNotice query={relations}/>
    {relations.data?.relationships.length===0&&<p>Связей нет.</p>}
    {relations.data?.relationships.map(rel=><p key={rel.relationshipId}>
      <a href={relationshipHref(rel.relationshipId,partyId)}>{rel.type?.code??"Связь"}</a> · {rel.status===RelationshipStatus.ACTIVE?"Активна":"Неактивна"}
      {" · версия "}{rel.version.toString()}{" · "}<a href={partyHref(rel.fromPartyId===partyId?rel.toPartyId:rel.fromPartyId)}>Связанный участник</a>
    </p>)}
    <a href={scopeHref("relationships",partyId)}>Все связи участника</a>
    <Paging next={relations.data?.pageInfo?.nextPageToken??""} busy={relations.busy}
      onFirst={()=>setRelationsCursor("")} onNext={()=>setRelationsCursor(relations.data?.pageInfo?.nextPageToken??"")}/>
    <h3>Согласия и предпочтения</h3><QueryNotice query={consents}/>
    {consents.data?.authorizations.length===0&&<p>Записей согласия нет. Это не означает разрешение на контакт.</p>}
    {consents.data?.authorizations.map(consent=><p key={consent.authorizationId}>
      {consent.purpose} · {consent.effect===ConsentEffect.GRANT?"Согласие":"Запрет"} · {consent.status===ConsentStatus.ACTIVE?"Действует":"Отозвано"}
      {" · источник "}{consent.sourceCode}{" · версия "}{consent.version.toString()}
    </p>)}
    <p><a href={scopeHref("consents",partyId)}>Проверить фактическое разрешение в Consent</a></p>
    <Paging next={consents.data?.pageInfo?.nextPageToken??""} busy={consents.busy}
      onFirst={()=>setConsentsCursor("")} onNext={()=>setConsentsCursor(consents.data?.pageInfo?.nextPageToken??"")}/>
    <h3>Качество данных</h3><QueryNotice query={quality}/>
    {quality.data&&<p>Проверка имени: ошибок {quality.data.failedCount}</p>}
    <p><a href={reviewHref(partyId)}>Проверка происхождения и совпадений</a>{" · "}
      <Button variant="secondary" onClick={()=>openQualityFromParty(partyId)}>Оценки и замечания</Button></p>
    <h3>Управление данными</h3>
    <p><a href={scopeHref("enrichment",partyId)}>Задания обогащения участника</a>{" · "}
      <a href={scopeHref("privacy",partyId)}>Сохранение данных и ограничения коммуникаций</a></p>
  </Card>;
}

export function PartyScreen({initialPartyId=""}:{initialPartyId?:string}) {
  const [cursor,setCursor]=useState("");
  const [kind,setKind]=useState("");
  const [search,setSearch]=useState("");
  const [selected,setSelected]=useState<Party>();
  const [editorOpen,setEditorOpen]=useState(false);
  const [draftId,setDraftId]=useState(newId);
  const query=useQuery(useCallback(async(signal:AbortSignal)=>initialPartyId?undefined:api.partyRecords.listParties({
    page:{pageSize:25,pageToken:cursor},search,...(kind?{kind:enumValue(kind,[PartyKind.PERSON,PartyKind.ORGANIZATION],"Тип участника")}:{})
  },{signal}),[initialPartyId,cursor,kind,search]));
  // A Party permalink is an owner GetParty read, NOT an ID passed to the text search.
  const focused=useQuery(useCallback(async(signal:AbortSignal)=>initialPartyId?
    (await api.partyRecords.getParty({partyId:initialPartyId},{signal})).party:undefined,[initialPartyId]));
  // A canonical merge never hides or rewrites this original Party card.
  // Keep the real record addressable and show the exact canonical link.
  const canonical=useQuery(useCallback(async(signal:AbortSignal)=>initialPartyId?
    api.identityResolution.resolveCanonicalParty({partyId:initialPartyId},{signal}):
    undefined,[initialPartyId]));
  const mutation=useMutation({
    storageKey:"crm.party.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.partyRecords.getParty({
      partyId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await query.reload();await focused.reload();}
  });
  useEffect(()=>{
    if(!initialPartyId||focused.busy||!focused.data)return;
    const scroll=savedPartyListScroll();
    if(scroll!==null)requestAnimationFrame(()=>window.scrollTo(0,scroll));
  },[initialPartyId,focused.busy,focused.data]);
  const edit=async(id:string)=>{
    try {const result=await api.partyRecords.getParty({partyId:id});setSelected(result.party);setEditorOpen(true);mutation.changed();}
    catch(error){await mutation.reportError(error);}
  };
  return <>
    <PageHeader title="Люди и организации" description="Исходные участники клиентских отношений." actions={<Button disabled={mutation.busy||mutation.pending} onClick={()=>{setSelected(undefined);setEditorOpen(true);mutation.changed();}}>Создать участника</Button>}/>
    {initialPartyId?<><a href="#parties">К списку участников</a>{" · "}<a href={reviewHref(initialPartyId)}>Повторно проверить качество</a>{" · "}<Button variant="secondary" onClick={()=>openQualityFromParty(initialPartyId)}>Оценить качество данных</Button></>:<>
    <SearchField label="Поиск участников" submitted={search} onSearch={value=>{setSearch(value);setCursor("");}}/>
    <SelectField label="Тип участника" value={kind} onChange={e=>{setKind(e.target.value);setCursor("");}}>
      <option value="">Все</option><option value={PartyKind.PERSON}>Человек</option><option value={PartyKind.ORGANIZATION}>Организация</option>
    </SelectField></>}
    <QueryNotice query={initialPartyId?focused:query}/>
    {initialPartyId&&<QueryNotice query={canonical}/>}
    {initialPartyId&&canonical.data&&canonical.data.canonicalPartyId!==initialPartyId&&
      <p role="status">Эта запись отмечена как дубликат, но её данные и связи сохранены.
        <a href={partyHref(canonical.data.canonicalPartyId)}>Открыть каноническую запись</a>.
        {" "}<a href={reviewHref(initialPartyId)}>История объединений и отмена</a>.
      </p>}
    <div>{(initialPartyId?(focused.data?[focused.data]:[]):query.data?.parties??[]).map(p=><Card key={p.partyId} title={p.displayName}>
      <p>{p.kind===PartyKind.PERSON?"Человек":p.kind===PartyKind.ORGANIZATION?"Организация":"Неизвестный тип"} · версия {p.version.toString()}</p>
      <p><small>ID: {p.partyId}</small></p>
      {!initialPartyId&&!query.busy&&!query.error&&!query.stale&&<><a href={partyHref(p.partyId)}>Открыть карточку участника</a>{" · "}</>}
      <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>void edit(p.partyId)}>Редактировать</Button>{" "}
      <Button variant="secondary" onClick={()=>openAccountFromParty(p.partyId)}>Создать клиента</Button>{" "}
      <a href={serviceHref({partyId:p.partyId})}>Обращения</a>{" · "}
      <a href={telegramHref({partyId:p.partyId})}>Telegram</a>
    </Card>)}</div>
    {initialPartyId&&focused.data&&<PartyCustomer360 key={initialPartyId} partyId={initialPartyId}/>}
    {!initialPartyId&&!query.busy&&!query.error&&query.data?.parties.length===0&&<p>{search?"Участники не найдены.":"Записей пока нет."}</p>}
    {initialPartyId&&!focused.busy&&!focused.error&&!focused.data&&<p>Участник не найден.</p>}
    {!initialPartyId&&<Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/> }
    <RecordPanel open={editorOpen} title={selected?"Изменить участника":"Новый участник"} onClose={()=>{if(mutation.busy||mutation.pending)return;setEditorOpen(false);setSelected(undefined);}}>
      <form key={selected?selected.partyId+selected.version: draftId} onChange={mutation.changed} onSubmit={event=>{
        event.preventDefault();const data=new FormData(event.currentTarget);
        void mutation.runIntent(()=>selected?prepareMutation(api.partyRecords.updateParty,{
          partyId:selected.partyId,displayName:field(data,"name"),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.partyId):prepareMutation(api.partyRecords.createParty,{
          partyId:draftId,displayName:field(data,"name"),
          kind:enumValue(field(data,"kind"),[PartyKind.PERSON,PartyKind.ORGANIZATION],"Тип участника"),
          precondition:{idempotencyKey:mutation.key}
        },draftId),async()=>{setEditorOpen(false);setSelected(undefined);setDraftId(newId());await query.reload();await focused.reload();});
      }}>
        <FormGrid>
          <TextField label="Имя или название" name="name" defaultValue={selected?.displayName??""} required/>
          {!selected&&<SelectField label="Тип" name="kind" defaultValue="2"><option value={PartyKind.PERSON}>Человек</option><option value={PartyKind.ORGANIZATION}>Организация</option></SelectField>}
        </FormGrid>
        <Button type="submit" disabled={mutation.busy||mutation.pending}>Сохранить участника</Button>{" "}
        {selected&&<Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{setEditorOpen(false);setSelected(undefined);mutation.changed();}}>Отмена</Button>}
      </form>
      <MutationNotice state={mutation}/>
    </RecordPanel>
    {!editorOpen&&<MutationNotice state={mutation}/>}
  </>;
}
