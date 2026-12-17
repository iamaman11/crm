import {DealPartners} from "./DealPartners";
import {useCallback,useState} from "react";
import {Button,SelectField} from "@ultimate-crm/ui";
import type {ContactPoint,Deal,DealCapabilities,SalesPipeline,CommercialCloseFact,DealStageTiming} from "@ultimate-crm/client/cloudflare";
import {DealEventKind,OpportunityTeamRole,DealBuyerRole,RelationshipStatus,DealStageRecommendation} from "@ultimate-crm/client/cloudflare";
import {ContactPointStatus,DealStatus,DealCloseClassification,ForecastCategory,ProbabilitySource} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {contactKindLabel} from "./contactLabels";
import {AccountName,PartyName,PartyPicker} from "./Pickers";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {moneyText,percentText} from "./money";
import type {CurrencyCatalog} from "./money";
import {calendarDateText} from "./localeText";
import {scopeHref,contactHref,taskHref,dealTasksHref,dealHref} from "./routes";
import {stageName as stageLabel} from "./salesPipelineCatalog";
import {InteractionTimeline} from "./InteractionTimeline";
import {ownerLabel,type ownerChoices} from "./ownerCatalog";
import {RoutingExplanation} from "./SalesRouting";
import {enumValue} from "./enumFields";
import {TeamDistribution} from "./TeamDistribution";
import {CadenceProgress} from "./CadenceEnrollmentPanel";

const opportunityRoles=[OpportunityTeamRole.OBSERVER,OpportunityTeamRole.CONTRIBUTOR,OpportunityTeamRole.LEAD] as const;
function opportunityRoleText(role:OpportunityTeamRole):string {
  switch(role){
    case OpportunityTeamRole.OBSERVER:return "Наблюдатель";
    case OpportunityTeamRole.CONTRIBUTOR:return "Участник";
    case OpportunityTeamRole.LEAD:return "Руководитель сделки";
    default:return "Неизвестная роль";
  }
}

type DealOwnerChoices=ReturnType<typeof ownerChoices>;

function OpportunityTeam({deal,canManage,choices,refresh}:{deal:Deal;canManage:boolean;choices:DealOwnerChoices;refresh:()=>Promise<unknown>}){
  const [email,setEmail]=useState("");
  const [role,setRole]=useState<OpportunityTeamRole>(OpportunityTeamRole.CONTRIBUTOR);
  const mutation=useMutation({
    storageKey:"crm.deal.opportunity.pending.v1:"+deal.dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDeal({dealId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{await refresh();}
  });
  const change=(member:string,next?:OpportunityTeamRole)=>void mutation.runIntent(()=>prepareMutation(
    api.deals.setOpportunityParticipant,{
      dealId:deal.dealId,email:member,...(next===undefined?{}:{role:next}),
      precondition:{idempotencyKey:mutation.key,expectedVersion:deal.version}
    },deal.dealId
  ),async()=>{await refresh();setEmail("");});
  return <section aria-label="Команда сделки">
    <h4>Команда сделки</h4>
    <p>Отдельно от единственного ответственного. Наблюдатель читает; участник меняет название, контакт и дату; руководитель также меняет коммерческие поля и этап и может закрыть сделку, на которую получил полномочие. Повторное открытие, ручная коммерческая атрибуция, смена ответственного и управление доступом — только администратор. Изменение версии сотрудника прекращает прежнее делегирование.</p>
    {deal.opportunityTeam.length===0?<p>Участники не назначены.</p>:<ul>
      {deal.opportunityTeam.map(member=><li key={member.email}>{member.email} — {opportunityRoleText(member.role)} · версия сотрудника {member.memberVersion.toString()}
        {canManage&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>change(member.email)}>Отозвать доступ {member.email}</Button>}
      </li>)}
    </ul>}
    {canManage&&<form aria-label="Назначить участника сделки" onSubmit={event=>{event.preventDefault();change(email,role);}}>
      <SelectField label="Участник сделки" value={email} onChange={event=>{setEmail(event.target.value);mutation.changed();}} required>
        <option value="">Выберите сотрудника</option>
        {choices.filter(choice=>choice.eligible&&choice.value.startsWith("actor:")).map(choice=>
          <option key={choice.value} value={choice.value.slice(6)}>{choice.label}</option>)}
      </SelectField>
      <SelectField label="Коммерческая роль" value={role} onChange={event=>{setRole(enumValue(event.target.value,opportunityRoles,"Коммерческая роль"));mutation.changed();}}>
        {opportunityRoles.map(value=><option key={value} value={value}>{opportunityRoleText(value)}</option>)}
      </SelectField>
      <Button type="submit" disabled={!email||mutation.busy||mutation.pending}>Назначить роль сделки</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}

const buyerRoles=[DealBuyerRole.CONTACT,DealBuyerRole.DECISION_MAKER,DealBuyerRole.INFLUENCER,DealBuyerRole.CHAMPION,DealBuyerRole.PROCUREMENT] as const;
function buyerRoleText(role:DealBuyerRole):string {
  switch(role){
    case DealBuyerRole.CONTACT:return "Контакт";
    case DealBuyerRole.DECISION_MAKER:return "Принимает решение";
    case DealBuyerRole.INFLUENCER:return "Влияет на решение";
    case DealBuyerRole.CHAMPION:return "Внутренний сторонник";
    case DealBuyerRole.PROCUREMENT:return "Закупки";
    default:return "Неизвестная роль";
  }
}
function BuyerGroup({deal,canManage,refresh}:{deal:Deal;canManage:boolean;refresh:()=>Promise<unknown>}){
  const [partyId,setPartyId]=useState("");
  const [role,setRole]=useState<DealBuyerRole>(DealBuyerRole.CONTACT);
  const [relationshipId,setRelationshipId]=useState("");
  const [cursor,setCursor]=useState("");
  const account=useQuery(useCallback(async(signal:AbortSignal)=>canManage?(await api.accounts.getAccount({accountId:deal.accountId},{signal})).account:undefined,[canManage,deal.accountId]));
  const direct=!!account.data?.parties.some(p=>p.partyId===partyId);
  const links=useQuery(useCallback((signal:AbortSignal)=>canManage&&partyId&&!direct?api.relationships.listPartyRelationships({
    partyId,status:RelationshipStatus.ACTIVE,page:{pageSize:25,pageToken:cursor}
  },{signal}):Promise.resolve(undefined),[canManage,partyId,direct,cursor]));
  const related=links.data?.relationships.filter(link=>link.toPartyId===partyId&&
    link.type?.code==="buying_group"&&link.type.fromRole==="account"&&link.type.toRole==="buyer"&&
    account.data?.parties.some(p=>p.partyId===link.fromPartyId))??[];
  const selected=!links.busy&&!links.error&&!links.stale?related.find(link=>link.relationshipId===relationshipId):undefined;
  const mutation=useMutation({storageKey:"crm.deal.buyers.pending.v1:"+deal.dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDeal({dealId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{await refresh();}
  });
  const locked=mutation.busy||mutation.pending;
  const change=(id:string,next?:DealBuyerRole)=>void mutation.runIntent(()=>prepareMutation(api.deals.updateDeal,{
    dealId:deal.dealId,buyerChange:{partyId:id,...(next===undefined?{}:{role:next,...(!direct&&selected?{relationshipId:selected.relationshipId,relationshipVersion:selected.version}:{})})},
    precondition:{idempotencyKey:mutation.key,expectedVersion:deal.version}
  },deal.dealId),async()=>{await refresh();setPartyId("");setRelationshipId("");setCursor("");});
  return <section aria-label="Покупательская группа сделки">
    <h4>Покупательская группа сделки</h4>
    <p>Роль покупателя относится к этой сделке и не изменяет его роль у клиента или права сотрудников. Сохранённая связь — доказательство на момент назначения.</p>
    {!deal.buyers.length&&<p>Покупатели не назначены.</p>}
    <ul>{deal.buyers.map(buyer=><li key={buyer.partyId}><PartyName partyId={buyer.partyId}/> — {buyerRoleText(buyer.role)}
      {buyer.relationshipVersion!==undefined&&<small> · связь v{buyer.relationshipVersion.toString()}</small>}
      {canManage&&<Button type="button" variant="secondary" disabled={locked} onClick={()=>change(buyer.partyId)}>Убрать роль {buyerRoleText(buyer.role)}</Button>}
    </li>)}</ul>
    {canManage&&deal.status===DealStatus.OPEN&&<>
      <QueryNotice query={account}/>
      <PartyPicker label="Покупатель сделки" value={partyId} onSelect={id=>{setPartyId(id);setRelationshipId("");setCursor("");mutation.changed();}}/>
      {partyId&&!direct&&<>
        <QueryNotice query={links}/>
        <SelectField label="Связь покупателя с клиентом" value={relationshipId} disabled={locked||links.busy||links.stale} onChange={event=>{setRelationshipId(event.target.value);mutation.changed();}}>
          <option value="">Выберите покупательскую связь</option>
          {related.map(link=><option key={link.relationshipId} value={link.relationshipId}>Покупатель · v{link.version.toString()} · {link.relationshipId}</option>)}
        </SelectField>
        <Paging next={links.data?.pageInfo?.nextPageToken??""} busy={locked||links.busy} onFirst={()=>{setCursor("");setRelationshipId("");}} onNext={()=>{setCursor(links.data?.pageInfo?.nextPageToken??"");setRelationshipId("");}}/>
      </>}
      <SelectField label="Роль покупателя" value={role} disabled={locked} onChange={event=>{setRole(enumValue(event.target.value,buyerRoles,"Роль покупателя"));mutation.changed();}}>
        {buyerRoles.map(value=><option key={value} value={value}>{buyerRoleText(value)}</option>)}
      </SelectField>
      <Button type="button" disabled={locked||!partyId||account.busy||account.stale||!!account.error||(!direct&&!selected)} onClick={()=>change(partyId,role)}>Сохранить роль покупателя</Button>
    </>}
    <MutationNotice state={mutation}/>
  </section>;
}

export function dealStatusText(status:DealStatus):string {
  switch(status){
    case DealStatus.OPEN:return "Открыта";
    case DealStatus.WON:return "Выиграна";
    case DealStatus.LOST:return "Проиграна";
    default:return "Неизвестный статус";
  }
}
export function forecastCategoryText(category:ForecastCategory):string {
  switch(category){
    case ForecastCategory.PIPELINE:return "Воронка";
    case ForecastCategory.BEST_CASE:return "Оптимистичный";
    case ForecastCategory.COMMIT:return "Обязательство";
    case ForecastCategory.OMITTED:return "Исключено из прогноза";
    default:return "Неизвестная категория";
  }
}
export function probabilitySourceText(source:ProbabilitySource):string {
  switch(source){
    case ProbabilitySource.STAGE_DEFAULT:return "Вероятность этапа";
    case ProbabilitySource.MANUAL:return "Индивидуальная вероятность";
    default:return "Неизвестный источник";
  }
}
// Presentation-only picker. Original Account/ContactPoint owners provide
// choices; original crm-sales Rust validates tenant, Party, Account and status.
export function DealContactPicker({accountId,initialContactId=""}:{
  accountId:string;initialContactId?:string;
}) {
  const [value,setValue]=useState(initialContactId);
  const contacts=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId)return [] as ContactPoint[];
    const account=(await api.accounts.getAccount({accountId},{signal})).account;
    if(!account)throw Error("Клиент не найден");
    const result:ContactPoint[]=[];
    for(const party of account.parties) {
      let token="";
      const seen=new Set<string>();
      do {
        const page=await api.contactPoints.listContactPoints({
          partyId:party.partyId,page:{pageSize:100,pageToken:token}
        },{signal});
        result.push(...page.contactPoints.filter(point=>point.status===ContactPointStatus.ACTIVE));
        token=page.pageInfo?.nextPageToken??"";
        if(token&&seen.has(token))throw Error("Повторный курсор контактов");
        if(token)seen.add(token);
      }while(token);
    }
    // Presentation ordering, never a substitute for original Sales owner validation.
    // Prefer the customer's selected channel, then a verified value.
    return result.sort((a,b)=>Number(b.preferred)-Number(a.preferred)||
      Number(b.verified)-Number(a.verified)||a.displayValue.localeCompare(b.displayValue));
  },[accountId]));
  return <div>
    <SelectField label="Основной контакт сделки" name="primaryContactId"
      value={value} disabled={!accountId||contacts.busy||!!contacts.error}
      onChange={event=>setValue(event.target.value)}>
      <option value="">Без основного контакта</option>
      {contacts.data?.map(p=><option key={p.contactPointId} value={p.contactPointId}>
        {p.displayValue} · {contactKindLabel(p.kind)}{p.preferred?" · предпочтительный":""}{p.verified?" · подтверждён":""}
      </option>)}
      {value&&!contacts.busy&&!contacts.data?.some(p=>p.contactPointId===value)&&
        <option value={value}>Ранее выбранный контакт (недоступен) · {value}</option>}
    </SelectField>
    <QueryNotice query={contacts}/>
    {!accountId&&<p>Сначала выберите клиента.</p>}
  </div>;
}

function eventLabel(kind:DealEventKind):string {
  switch(kind){
    case DealEventKind.CREATED:return "Сделка создана";
    case DealEventKind.UPDATED:return "Поля обновлены";
    case DealEventKind.MOVED:return "Изменён этап";
    case DealEventKind.CLOSED:return "Сделка завершена";
    case DealEventKind.REOPENED:return "Сделка повторно открыта";
    default:return "Неизвестное событие";
  }
}
// Only a user-facing label. Immutable events still come from the original
// Sales owner with stable IDs; an archived/removed catalog stage falls back
// to that exact stored ID, never an invented historical name.
// One original, owner-authorized event projection for inline/full Deal pages.
// No reconstruction of history from mutable client-side snapshots.
function CommercialAttribution({fact,currencies,reversal=false}:{fact:CommercialCloseFact;currencies:CurrencyCatalog;reversal?:boolean}) {
  const booked=fact.outcome===DealStatus.WON;
  return <section aria-label="Историческая коммерческая атрибуция">
    <p>{reversal?"Обратная корректировка":"Факт закрытия"} · версия {fact.closeVersion.toString()} · {dateText(fact.closedAt)}</p>
    <p>Сумма на момент закрытия: {moneyText(fact.amount,currencies)} · {booked?(reversal?"Сторно выигранной сделки":"Выигранная сделка"):"Без коммерческого начисления"}</p>
    <p>Персональная атрибуция: {fact.creditedActor??"Не распределена"}</p>
    <p>Команда: {fact.creditedTeam?.name??"Не распределена"} · территория: {fact.creditedTerritory?.name??"Не распределена"}</p>
    <p>Воронка: {fact.pipelineId} · этап: {fact.stageId}</p>
  </section>;
}

export function DealHistory({dealId,accountId,pipeline,pipelines=[],currencies,choices=[]}:{
  dealId:string;accountId:string;pipeline:SalesPipeline|undefined;pipelines?:readonly SalesPipeline[];currencies:CurrencyCatalog;choices?:DealOwnerChoices;
}){
  const [cursor,setCursor]=useState("");
  const history=useQuery(useCallback(
    (signal:AbortSignal)=>api.deals.listDealEvents({dealId,page:{pageSize:25,pageToken:cursor}},{signal}),
    [dealId,cursor]
  ));
  const next=history.data?.pageInfo?.nextPageToken??"";
  const catalog=(id:string)=>pipelines.find(p=>p.pipelineId===id)??(pipeline?.pipelineId===id?pipeline:undefined);
  return <section aria-label={"История сделки "+dealId}>
    <h4>История сделки</h4>
    {pipeline&&<p>Названия этапов показаны по текущему справочнику воронки; история хранит исходные коды.</p>}
    <QueryNotice query={history}/>
    <ol>
      {history.data?.events.map(event=><li key={event.dealVersion.toString()}>
        <strong>{eventLabel(event.kind)}</strong>
        {" · версия "}{event.dealVersion.toString()}
        {" · "}{dateText(event.occurredAt)}
        {event.previousPipelineId&&event.previousPipelineId!==event.pipelineId&&<p>Перенос: {catalog(event.previousPipelineId)?.name??event.previousPipelineId} → {catalog(event.pipelineId)?.name??event.pipelineId}</p>}
        <p>Этап: {event.previousStageId?stageLabel(catalog(event.previousPipelineId??event.pipelineId),event.previousStageId)+" → ":""}{stageLabel(catalog(event.pipelineId),event.stageId)}</p>
        {event.closeClassification===DealCloseClassification.CANCELLED&&<p>Классификация закрытия: отмена</p>}
        {event.reasonCode&&<p>Причина: {event.reasonCode}</p>}
        {event.completedExitChecklist&&<><p>Подтверждённый чек-лист (версия {event.completedExitChecklist.catalogVersion.toString()}):</p>
          <ul>{event.completedExitChecklist.items.map(item=><li key={item.itemId}>{item.label}</li>)}</ul></>}
        {event.initialRouting&&<RoutingExplanation decision={event.initialRouting} choices={choices}/>}
        {event.commercialCloseFact?<CommercialAttribution fact={event.commercialCloseFact} currencies={currencies} reversal={event.kind===DealEventKind.REOPENED}/>:((event.kind===DealEventKind.CLOSED||event.kind===DealEventKind.REOPENED)&&<p>Историческая коммерческая атрибуция неизвестна.</p>)}
        {event.opportunityTeamAfter&&<><p>Изменение команды сделки:</p><ul>{event.opportunityTeamAfter.participants.map(member=><li key={member.email}>{member.email} — {opportunityRoleText(member.role)} · версия {member.memberVersion.toString()}</li>)}</ul>{event.opportunityTeamAfter.participants.length===0&&<p>Все делегированные права отозваны.</p>}</>}
        <p>Исполнитель: {event.actor} · запрос: {event.requestId}</p>
        {event.linkedTaskId&&<p>Связанная задача: <a href={taskHref(event.linkedTaskId,accountId)}>
          {event.linkedTaskId}</a></p>}
      </li>)}
    </ol>
    {!history.busy&&history.data?.events.length===0&&<p>Событий на этой странице нет.</p>}
    {next&&<Button variant="secondary" onClick={()=>setCursor(next)}>Ранее</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>К последним</Button>}
  </section>;
}

// Shared action projection: only generated server capabilities grant actions.
export function DealActions({capabilities,variant="record",onEdit,onAdvance,onClose,onReopen}:{
 capabilities:DealCapabilities|undefined;variant?:"record"|"list"|"board";
 onEdit?:(()=>void)|undefined;onAdvance?:(()=>void)|undefined;onClose?:(()=>void)|undefined;onReopen?:(()=>void)|undefined;
}){
  return <div>
    {onEdit&&capabilities?.edit&&<Button variant="secondary" onClick={onEdit}>{variant==="list"?"Редактировать":variant==="board"?"Изменить сделку":"Редактировать сделку"}</Button>}
    {" "}{onAdvance&&capabilities?.advance&&<Button variant="secondary" onClick={onAdvance}>{variant==="record"?"Изменить этап сделки":"Изменить этап"}</Button>}
    {" "}{onClose&&capabilities?.close&&<Button variant="secondary" onClick={onClose}>{variant==="list"?"Завершить":"Завершить сделку"}</Button>}
    {" "}{onReopen&&capabilities?.reopen&&<Button variant="secondary" onClick={onReopen}>Открыть повторно</Button>}
  </div>;
}

// Read the original Sales cadence participation, never reconstruct a
// recommendation from a title, an Account-wide queue or a hidden mutation.
function DealPlaybook({deal,pipeline,catalogVersion}:{deal:Deal;pipeline:SalesPipeline|undefined;catalogVersion:bigint|undefined}){
  const [open,setOpen]=useState(false);
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>open?api.cadenceEnrollments.listCadenceEnrollments({dealId:deal.dealId,orderByDue:true,page:{pageSize:10,pageToken:cursor}},{signal}):Promise.resolve(undefined),[open,deal.dealId,cursor]));
  const stage=pipeline?.stages.find(s=>s.stageId===deal.stage?.stageId);
  // StageTiming is optional when no duration or SLA is configured.
  // Checklist rules come from the original current pipeline catalog, not timing.
  // When timing is present, reject a mismatched catalog rather than mix versions.
  const exactCatalog=pipeline!==undefined&&(catalogVersion===undefined||pipeline.version===catalogVersion);
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>План работы и следующие действия</summary>
    {open&&<>
      {deal.status===DealStatus.OPEN&&<section aria-label="Обязательные пункты текущего этапа">
        <h4>Чек-лист выхода из этапа</h4>
        {!exactCatalog||!stage?<p>Точная версия правил этапа не подтверждена. Обновите карточку.</p>:stage.rules?.exitChecklist.length?<>
          <p>Воронка v{String(pipeline?.version)} · {stage.name}. Подтверждение пунктов выполняется при штатном переходе этапа.</p>
          <ul>{stage.rules.exitChecklist.map(item=><li key={item.itemId}>{item.label}</li>)}</ul>
        </>:<p>Для текущего этапа обязательный чек-лист не задан.</p>}
      </section>}
      <h4>Связанные сценарии</h4>
      <p>Порядок по ближайшему сроку, затем завершённые и остановленные сценарии. Запланированное действие не означает разрешение на исполнение.</p>
      <QueryNotice query={query}/>
      <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>Обновить план работы</Button>
      {!query.busy&&!query.error&&query.data?.enrollments.length===0&&<p>У этой сделки нет связанных сценариев.</p>}
      {!query.busy&&!query.error&&!query.stale&&query.data?.enrollments.map(v=><section key={v.enrollmentId}>
        <h5>{v.cadenceName} · редакция {String(v.cadenceVersion)}</h5>
        <CadenceProgress participation={v}/>
      </section>)}
      {cursor&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor("")}>В начало плана</Button>}
      {query.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={query.busy} onClick={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}>Другие сценарии сделки</Button>}
    </>}
  </details>;
}

// Shared display of the Sales owner's typed recommendation. Never calculate
// deadlines, score, or mutation permission in the browser.
export function DealStageAdvice({deal,timing,detail=false}:{deal:Deal;timing:DealStageTiming;detail?:boolean}){
  if(deal.status!==DealStatus.OPEN)return null;
  let reason:string,action:string;
  switch(timing.recommendation){
    case DealStageRecommendation.REVIEW_SLA_BREACH:
      reason="Нарушен SLA этапа";
      action="Разберите причину нарушения SLA и согласуйте следующий шаг.";
      break;
    case DealStageRecommendation.REVIEW_TARGET_DELAY:
      reason="Превышен целевой срок этапа";
      action="Проверьте причину задержки и актуализируйте план работы.";
      break;
    default:return null;
  }
  return <section aria-label="Рекомендация по сделке">
    <strong>{reason}</strong>
    <p>{action}</p>
    <p>Основание: история входа в этап, воронка v{timing.catalogVersion.toString()} · на {dateText(timing.evaluatedAt)}.</p>
    {detail?<a href={dealTasksHref(deal.dealId,deal.accountId)}>Проверить задачи этой сделки</a>:
      <a href={dealHref(deal.dealId)}>Открыть исходную сделку</a>}
  </section>;
}

// One canonical GetDeal/ContactPoint read projection for inline/full page.
export function DealDetails({dealId,currencies,pipelines,choices,onEdit,onAdvance,onClose,onReopen}:{
 dealId:string;currencies:CurrencyCatalog;pipelines:readonly SalesPipeline[];choices:DealOwnerChoices;
 onEdit?:()=>void;onAdvance?:()=>void;onClose?:()=>void;onReopen?:()=>void;
}) {
  const details=useQuery(useCallback(async(signal:AbortSignal)=>{
    const response=await api.deals.getDeal({dealId},{signal});
    const deal=response.deal;
    if(!deal||!response.capabilities)throw Error("Сделка или полномочия недоступны");
    const contact=deal.primaryContactId?
      (await api.contactPoints.getContactPoint({contactPointId:deal.primaryContactId},{signal})).contactPoint:
      undefined;
    return {deal,contact,capabilities:response.capabilities,teamDistribution:response.teamDistribution,stageTiming:response.stageTiming};
  },[dealId]));
  const deal:Deal|undefined=details.error?undefined:details.data?.deal;
  const capabilities=details.error?undefined:details.data?.capabilities;
  const distribution=useMutation({
    storageKey:"crm.deal.distribution.pending.v1:"+dealId,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDeal({dealId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{await details.reload();}
  });
  // SalesScreen supplies the pipeline and owner catalogs for all Deal views.
  const pipeline=pipelines.find(p=>p.pipelineId===deal?.stage?.pipelineId);
  return <section aria-label={"Подробности сделки "+dealId}>
    <QueryNotice query={{...details,stale:details.stale&&!details.error}}/>
    {deal&&<>
      <h3>{deal.name}</h3>
      <p>Ответственный: {ownerLabel(deal.owner,choices)}</p>
      {deal.initialRouting&&<RoutingExplanation decision={deal.initialRouting} choices={choices}/>}
      {deal.commercialCloseFact?<CommercialAttribution fact={deal.commercialCloseFact} currencies={currencies}/>:deal.status!==DealStatus.OPEN&&<p>Историческая коммерческая атрибуция неизвестна.</p>}
      <p>ID: {deal.dealId} · версия {deal.version.toString()}</p>
      <p>Клиент: <AccountName accountId={deal.accountId}/></p>
      <p>Основной контакт: {details.data?.contact?
        <a href={contactHref(details.data.contact.contactPointId,details.data.contact.partyId)}>
          {details.data.contact.displayValue}</a>:"Не выбран"}</p>
      <p>Воронка: {pipeline?.name??deal.stage?.pipelineId??"—"} · этап: {deal.stage?.stageId?stageLabel(pipeline,deal.stage.stageId):"—"}</p>
      {details.data?.stageTiming&&<section aria-label="Сроки текущего этапа">
        <h4>Сроки текущего этапа</h4>
        <p>Версия воронки: {details.data.stageTiming.catalogVersion.toString()} · на {dateText(details.data.stageTiming.evaluatedAt)}</p>
        <p>Вход в этап: {details.data.stageTiming.enteredAt?dateText(details.data.stageTiming.enteredAt):"История не подтверждена"}</p>
        {details.data.stageTiming.elapsedSeconds!==undefined&&<p>Время на этапе: {details.data.stageTiming.elapsedSeconds.toString()} сек.</p>}
        {details.data.stageTiming.targetDurationSeconds!==undefined&&<p>Целевое время: {details.data.stageTiming.targetDurationSeconds} сек. · {details.data.stageTiming.targetDueAt?dateText(details.data.stageTiming.targetDueAt):"Срок неизвестен"}{details.data.stageTiming.targetExceeded?" · превышено":""}</p>}
        {details.data.stageTiming.slaDurationSeconds!==undefined&&<p>SLA: {details.data.stageTiming.slaDurationSeconds} сек. · {details.data.stageTiming.slaDueAt?dateText(details.data.stageTiming.slaDueAt):"Срок неизвестен"}{details.data.stageTiming.slaBreached?" · нарушен":""}</p>}
      </section>}
      {!details.busy&&!details.stale&&!details.error&&details.data?.stageTiming&&
        <DealStageAdvice deal={deal} timing={details.data.stageTiming} detail/>}
      <p>Сумма: {moneyText(deal.amount,currencies)} · вероятность: {percentText(deal.probabilityBasisPoints)}%</p>
      {deal.status===DealStatus.OPEN&&<p>{probabilitySourceText(deal.probabilitySource)} · {forecastCategoryText(deal.forecastCategory)}</p>}
      <p>Ожидаемое закрытие: {deal.expectedCloseDate?calendarDateText(deal.expectedCloseDate):"Не назначено"}</p>
      <p>Статус: {deal.closeClassification===DealCloseClassification.CANCELLED?"Отменена":dealStatusText(deal.status)}</p>
      {deal.closeReasonCode&&<p>Причина закрытия: {deal.closeReasonCode}</p>}
      <p>Создана: {dateText(deal.createdAt)} · обновлена: {dateText(deal.updatedAt)}</p>
      {deal.closedAt&&<p>Закрыта: {dateText(deal.closedAt)}</p>}
      <p><a href={dealTasksHref(deal.dealId,deal.accountId)}>Задачи этой сделки</a>
        {" · "}<a href={scopeHref("tasks",deal.accountId)}>Все задачи клиента</a></p>
      <DealPlaybook key={deal.dealId} deal={deal} pipeline={pipeline} catalogVersion={details.data?.stageTiming?.catalogVersion}/>
      <DealActions capabilities={capabilities} onEdit={onEdit} onAdvance={onAdvance} onClose={onClose} onReopen={onReopen}/>
      {details.data?.teamDistribution&&<TeamDistribution key={"distribution:"+deal.dealId+":"+deal.version} options={details.data.teamDistribution}
        pending={distribution.busy||distribution.pending} onChanged={distribution.changed} onAssign={(scope,email)=>void distribution.runIntent(()=>prepareMutation(api.deals.updateDeal,{
          dealId:deal.dealId,owner:{owner:{case:"assigneeIdentity",value:email}},teamDistribution:scope,
          precondition:{expectedVersion:deal.version,idempotencyKey:distribution.key}
        },deal.dealId),async()=>{await details.reload();})}/>}
      <MutationNotice state={distribution}/>
      <DealPartners key={deal.dealId} deal={deal} canManage={capabilities?.manageOpportunityTeam??false} choices={choices}/>
      <OpportunityTeam deal={deal} canManage={capabilities?.manageOpportunityTeam??false} choices={choices} refresh={details.reload}/>
      <BuyerGroup key={deal.dealId} deal={deal} canManage={capabilities?.manageOpportunityTeam??false} refresh={details.reload}/>
      <DealHistory key={"history:"+deal.dealId+":"+deal.version} dealId={deal.dealId} accountId={deal.accountId} pipeline={pipeline} pipelines={pipelines} currencies={currencies} choices={choices}/>
      <InteractionTimeline accountId={deal.accountId} dealId={deal.dealId}/>
    </>}
  </section>;
}

