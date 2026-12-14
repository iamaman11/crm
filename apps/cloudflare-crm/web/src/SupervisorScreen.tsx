import {useCallback,useMemo,useState} from "react";
import type {ReactNode} from "react";
import {Button,PageHeader,SelectField} from "@ultimate-crm/ui";
import {AutomationApprovalDecision,AutomationApprovalGateStatus,CaseStatus,MemberRole,OrderFinancialStatus,OrderOperationStatus,RenewalDecision,RenewalOpportunityKind,RenewalQueueSort,RoutingExclusionReason} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import type {Team} from "@ultimate-crm/client/cloudflare";
import {useQuery,QueryNotice} from "./hooks";
import {allMembers,humanMember} from "./memberCatalog";
import {allTeams} from "./teamCatalog";
import {automationRunHref,customerSuccessHref,ordersHref,serviceHref,workdayHref} from "./routes";
import {navigateTo} from "./navigation";

type SlaClock=NonNullable<Awaited<ReturnType<typeof api.supportSla.getCaseSla>>["publicResponse"]>;
type ExceptionRow={key:string;title:string;href:string;reason:string;owner:string;due:string;dueOrder:number;rank:number};
type ExceptionPage={rows:ExceptionRow[];next:string;examined:number;incomplete:number};
type Loader=(cursor:string,signal:AbortSignal)=>Promise<ExceptionPage>;
const PAGE_SIZE=10;
const SLA_RISK_SECONDS=3600n;
const unknownDue="Срок не установлен";
const dateMillis=(stamp:{seconds:bigint;nanos:number}|undefined)=>stamp?Number(stamp.seconds)*1000+stamp.nanos/1e6:Infinity;
const millisText=(value:bigint)=>value>0n?new Date(Number(value)).toLocaleString("ru-RU"):unknownDue;

function Page({title,load,children}:{title:string;load:Loader;children?:ReactNode}) {
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>load(cursor,signal),[cursor,load]));
  const data=!query.busy&&!query.error?query.data:undefined;
  const rows=data?[...data.rows].sort((a,b)=>a.rank-b.rank||a.dueOrder-b.dueOrder||a.key.localeCompare(b.key)):[];
  return <section aria-label={title} style={{minWidth:0,overflowWrap:"anywhere"}}>
    <h2>{title}</h2>{children}
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>Обновить: {title}</Button>
    <QueryNotice query={query}/>
    {data&&<>
      <p>Проверено исходных записей на странице: {data.examined}. Исключений: {rows.length}.</p>
      {data.incomplete>0&&<p role="status">Неполные сведения: {data.incomplete} записей. Откройте источник для проверки; это не подтверждение отсутствия исключений.</p>}
      {!rows.length&&data.incomplete===0&&<p>На этой странице исключений нет.</p>}
      <ul>{rows.map(row=><li key={row.key}>
        <a href={row.href}><strong>{row.title}</strong></a>
        <p>{row.reason} · Ответственный: {row.owner||"Не назначен"} · Срок: {row.due}</p>
      </li>)}</ul>
      {data.next&&<p>Есть следующие исходные записи. <Button variant="secondary" onClick={()=>setCursor(data.next)}>Следующая страница: {title}</Button></p>}
      {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>В начало: {title}</Button>}
    </>}
  </section>;
}
function risk(clock:SlaClock|undefined):boolean {
  return !!clock&&!clock.completedAt&&(clock.breached||!!clock.runningSince&&clock.remainingSeconds<=SLA_RISK_SECONDS);
}
function CaseExceptions({teamId,active,teams}:{teamId:string;active:ReadonlySet<string>;teams:readonly Team[]}) {
  const [status,setStatus]=useState(CaseStatus.OPEN);
  const load=useCallback(async(cursor:string,signal:AbortSignal):Promise<ExceptionPage>=>{
    const page=await api.support.listCases({page:{pageSize:PAGE_SIZE,pageToken:cursor},status,...(teamId?{teamId}:{})},{signal});
    // The routing owner counts all open work for each member, not only
    // cases on this page. Read each distinct queue once, without reimplementing
    // assignment eligibility or inventing a separate workload registry.
    const queueIds=[...new Set(page.cases.filter(item=>item.assigneeIdentity).map(item=>item.queueId))];
    const [clocks,workloads]=await Promise.all([
      Promise.allSettled(page.cases.map(item=>api.supportSla.getCaseSla({caseId:item.caseId},{signal}))),
      Promise.allSettled(queueIds.map(queueId=>api.supportRouting.getQueueWorkload({queueId},{signal}))),
    ]);
    signal.throwIfAborted();
    const byQueue=new Map(queueIds.map((queueId,index)=>[queueId,workloads[index]]));
    const rows:ExceptionRow[]=[];
    let incomplete=0;
    for(const [index,item] of page.cases.entries()){
      const reasons:string[]=[];
      const owner=item.assigneeIdentity??"";
      if(!owner)reasons.push("Не назначен сотрудник");
      else if(!active.has(owner)||!teams.some(team=>team.active&&team.teamId===item.teamId&&team.memberEmails.includes(owner)))reasons.push("Ответственный больше не допущен к этой команде");
      let routingUnknown=false;
      let overloaded=false;
      if(owner){
        const workload=byQueue.get(item.queueId);
        if(workload?.status!=="fulfilled"||workload.value.queueId!==item.queueId){
          routingUnknown=true;reasons.push("Нагрузка сотрудника не подтверждена");
        }else{
          const candidate=workload.value.candidates.find(value=>value.memberEmail===owner);
          if(!candidate){
            routingUnknown=true;
            reasons.push("Ответственный отсутствует в сведениях маршрутизации");
          }else if(candidate.exclusionReason===RoutingExclusionReason.PROFILE_INACTIVE){
            reasons.push("Профиль маршрутизации ответственного отключён");
          }else if(workload.value.policyConfigured&&workload.value.policyActive&&workload.value.policyCurrent){
            // Manual assignment without a configured policy is legitimate.
            // When a current policy exists, report its authoritative exclusion
            // without treating the existing assignment as a failed mutation.
            switch(candidate.exclusionReason){
              case RoutingExclusionReason.PROFILE_NOT_CONFIGURED:
                reasons.push("Профиль маршрутизации ответственного не настроен");break;
              case RoutingExclusionReason.CAPACITY_NOT_CONFIGURED:
                reasons.push("Лимит нагрузки ответственного не настроен");break;
              case RoutingExclusionReason.MISSING_REQUIRED_SKILL:
                reasons.push("У ответственного отсутствует обязательный навык");break;
              case RoutingExclusionReason.SKILL_VERSION_STALE:
                reasons.push("Требуется обновить версию навыка ответственного");break;
            }
          }
          // Exactly at capacity is valid for already assigned work.
          if(candidate&&candidate.capacity>0n&&candidate.openCaseCount>candidate.capacity){
            overloaded=true;
            reasons.push("Перегрузка ответственного: "+candidate.openCaseCount.toString()+" / "+candidate.capacity.toString());
          }
        }
      }
      const reply=clocks[index];
      const sla=reply?.status==="fulfilled"?reply.value:undefined;
      const candidates=[sla?.publicResponse,sla?.snapshot?.resolution].filter(risk);
      let slaUnknown=false;
      if(!sla){slaUnknown=true;reasons.push("Не удалось прочитать SLA");}
      else if(!sla.snapshot){if(reasons.length)reasons.push("SLA не назначен");}
      else if(!sla.publicResponse){slaUnknown=true;reasons.push("Срок публичного ответа неизвестен");}
      if(routingUnknown||slaUnknown)incomplete++;
      if(candidates.length)reasons.push(candidates.some(c=>c?.breached)?"Нарушен SLA":"Риск SLA: осталось не более 60 рабочих минут");
      if(!reasons.length)continue;
      const due=candidates.reduce<SlaClock|undefined>((best,clock)=>dateMillis(clock?.dueAt)<dateMillis(best?.dueAt)?clock:best,undefined);
      rows.push({key:item.caseId,title:item.subject,href:serviceHref({caseId:item.caseId}),reason:reasons.join("; "),
        owner:owner||"Команда "+item.teamId,due:due?.dueAt?dateText(due.dueAt):unknownDue,dueOrder:dateMillis(due?.dueAt),
        rank:candidates.some(c=>c?.breached)?0:candidates.length||overloaded?1:2});
    }
    return {rows,examined:page.cases.length,next:page.pageInfo?.nextPageToken??"",incomplete};
  },[teamId,status,active,teams]);
  return <Page key={status} title="Обращения и SLA" load={load}>
    <p>Нагрузка — открытые обращения сотрудника во всей организации по данным маршрутизации. Достигнутый лимит не считается перегрузкой уже назначенной работы.</p>
    <SelectField label="Статус обращений" value={String(status)} onChange={event=>setStatus(event.target.value===String(CaseStatus.IN_PROGRESS)?CaseStatus.IN_PROGRESS:CaseStatus.OPEN)}>
      <option value={String(CaseStatus.OPEN)}>Открытые</option><option value={String(CaseStatus.IN_PROGRESS)}>В работе</option>
    </SelectField>
  </Page>;
}
function ApprovalExceptions() {
  const load=useCallback(async(cursor:string,signal:AbortSignal):Promise<ExceptionPage>=>{
    const page=await api.automations.listAutomationRuns({page:{pageSize:PAGE_SIZE,pageToken:cursor}},{signal});
    const now=BigInt(Date.now());
    const rows:ExceptionRow[]=[];
    for(const run of page.runs){
      const gate=run.approvalGate;
      if(!gate)continue;
      const expired=gate.status===AutomationApprovalGateStatus.EXPIRED||gate.status===AutomationApprovalGateStatus.WAITING_APPROVAL&&gate.expiresAtUnixMillis>0n&&gate.expiresAtUnixMillis<=now;
      const escalationDue=gate.status===AutomationApprovalGateStatus.WAITING_APPROVAL&&gate.escalationDueUnixMillis>0n&&gate.escalationDueUnixMillis<=now&&!gate.escalatedAtUnixMillis;
      const absent=gate.status===AutomationApprovalGateStatus.AUTHORITY_MISSING;
      if(!expired&&!escalationDue&&!absent)continue;
      const owners=[gate.firstDecision===AutomationApprovalDecision.UNSPECIFIED?(gate.firstDelegate||gate.firstApprover):"",
        gate.secondDecision===AutomationApprovalDecision.UNSPECIFIED?(gate.secondDelegate||gate.secondApprover):""].filter(Boolean);
      rows.push({key:run.ruleId+"/"+run.sourceEventId+"/"+run.ruleVersion.toString(),title:gate.pinnedSubject||"Согласование "+run.ruleId,
        href:automationRunHref(run),reason:(expired?"Срок согласования истёк":absent?"Полномочия согласующего утрачены":"Наступил срок эскалации")+" · Правило "+run.ruleId+" · Источник "+run.sourceId,
        owner:owners.join(", "),due:millisText(expired?gate.expiresAtUnixMillis:gate.escalationDueUnixMillis),
        dueOrder:Number(expired?gate.expiresAtUnixMillis:gate.escalationDueUnixMillis),rank:expired?0:1});
    }
    return {rows,examined:page.runs.length,next:page.pageInfo?.nextPageToken??"",incomplete:0};
  },[]);
  return <Page title="Согласования" load={load}><p>Ссылка открывает точный исходный запуск и его историю. Состояние согласования не изменяется чтением.</p></Page>;
}
function OrderExceptions() {
  const load=useCallback(async(cursor:string,signal:AbortSignal):Promise<ExceptionPage>=>{
    const page=await api.orders.listOrders({page:{pageSize:PAGE_SIZE,pageToken:cursor}},{signal});
    const finance=await Promise.allSettled(page.orders.map(order=>api.orders.listOrderFinancialReconciliations({orderId:order.orderId,page:{pageSize:PAGE_SIZE}},{signal})));
    signal.throwIfAborted();
    const rows:ExceptionRow[]=[];
    let incomplete=0;
    for(const [index,order] of page.orders.entries()){
      for(const operation of order.operations.filter(item=>item.status===OrderOperationStatus.REQUESTED)){
        rows.push({key:order.orderId+"/"+operation.operationId,title:"Заказ "+order.orderId,href:ordersHref(order.accountId,order.orderId),
          reason:"Операция запрошена, подтверждённого результата нет · "+operation.operationId,
          owner:operation.requestedBy,due:order.requestedDeliveryAt?dateText(order.requestedDeliveryAt):unknownDue,
          dueOrder:dateMillis(order.requestedDeliveryAt),rank:0});
      }
      const result=finance[index];
      if(result?.status!=="fulfilled"||result.value.pageInfo?.nextPageToken){
        incomplete++;
        rows.push({key:order.orderId+"/unread",title:"Заказ "+order.orderId,href:ordersHref(order.accountId,order.orderId),
          reason:result?.status==="fulfilled"?"Не все финансовые сверки прочитаны":"Финансовая сверка недоступна",owner:"",due:unknownDue,dueOrder:Infinity,rank:2});
      }
      if(result?.status==="fulfilled")for(const item of result.value.reconciliations.filter(item=>item.status===OrderFinancialStatus.UNKNOWN||item.status===OrderFinancialStatus.REQUESTED||item.status===OrderFinancialStatus.SOURCE_REPORTED)){
        rows.push({key:order.orderId+"/finance/"+item.reconciliationId,title:"Заказ "+order.orderId,href:ordersHref(order.accountId,order.orderId),
          reason:"Нет подтверждённого финансового исхода · "+item.reconciliationId,owner:item.requestedBy,due:unknownDue,dueOrder:Infinity,rank:1});
      }
    }
    return {rows,examined:page.orders.length,next:page.pageInfo?.nextPageToken??"",incomplete};
  },[]);
  return <Page title="Заказы с неизвестным результатом" load={load}>
    <p>Откройте исходный заказ для сверки и восстановления результата, не создавая новый заказ.</p>
    <p>Потерянный ответ на создание заказа может не появиться в списке исключений сервера. <a href={ordersHref("")}>Открыть заказы и восстановить квитанцию</a> в исходной вкладке.</p>
  </Page>;
}
function RenewalExceptions({active}:{active:ReadonlySet<string>}) {
  const load=useCallback(async(cursor:string,signal:AbortSignal):Promise<ExceptionPage>=>{
    const page=await api.customerSuccess.listRenewalCoordinations({acrossAccounts:true,opportunityKind:RenewalOpportunityKind.RENEWAL,
      sort:RenewalQueueSort.DUE_DATE_ASC,page:{pageSize:PAGE_SIZE,pageToken:cursor}},{signal});
    const rows:ExceptionRow[]=[];
    let incomplete=0;
    for(const item of page.items){
      const record=item.coordination;
      if(!record){incomplete++;continue;}
      if(![RenewalDecision.OPEN,RenewalDecision.PROCEED,RenewalDecision.DEFERRED].includes(record.decision))continue;
      if(record.ownerIdentity&&active.has(record.ownerIdentity))continue;
      const ms=record.dueDateEpochDay*86400000;
      rows.push({key:record.recordId,title:record.nextAction||"Продление "+record.recordId,href:customerSuccessHref(record.accountId,record.recordId),
        reason:(record.ownerIdentity?"Ответственный не активен":"Ответственный не назначен")+" · Координация "+record.recordId,
        owner:record.ownerIdentity,due:new Date(ms).toISOString().slice(0,10),dueOrder:ms,rank:ms<Date.now()?0:1});
    }
    return {rows,examined:page.items.length,next:page.pageInfo?.nextPageToken??"",incomplete};
  },[active]);
  return <Page title="Продления без действующего ответственного" load={load}><p>Дата продления — календарная дата исходной записи. Ссылка открывает точную координацию клиента, где можно изменить ответственного.</p></Page>;
}

function SupervisorWork({teamId}:{teamId:string}) {
  const teams=useQuery(useCallback(allTeams,[]));
  const members=useQuery(useCallback(allMembers,[]));
  const active=useMemo(()=>new Set((members.data??[]).filter(member=>member.active).map(member=>member.email)),[members.data]);
  const caseAssignees=useMemo(()=>new Set((members.data??[]).filter(member=>member.active&&member.role===MemberRole.ADMIN&&humanMember(member.email)).map(member=>member.email)),[members.data]);
  // Use one stable authorized membership snapshot for this view; remount on
  // explicit full refresh so previously computed exceptions cannot survive it.
  const [generation,setGeneration]=useState(0);
  return <>
    <p>Показаны текущие сведения исходных владельцев. Приоритет внутри страницы: нарушение, риск, прочее. Пустая страница не означает, что исключений нет во всей CRM.</p>
    <Button variant="secondary" onClick={()=>{void members.reload().catch(()=>{});void teams.reload().catch(()=>{});setGeneration(value=>value+1);}}>Обновить все исключения</Button>
    <QueryNotice query={teams}/><QueryNotice query={members}/>
    <SelectField label="Команда обращений" value={teamId} onChange={event=>navigateTo(workdayHref("",false,event.target.value,true))}>
      <option value="">Все команды</option>{teams.data?.map(team=><option key={team.teamId} value={team.teamId}>{team.name}</option>)}
    </SelectField>
    <p>Команда ограничивает обращения. Согласования, заказы и продления читаются в пределах всей доступной организации.</p>
    {!members.busy&&!members.error&&members.data&&<RenewalExceptions key={"renewals"+generation} active={active}/>}
    {!members.busy&&!members.error&&members.data&&!teams.busy&&!teams.error&&teams.data&&<CaseExceptions key={"cases"+generation} teamId={teamId} active={caseAssignees} teams={teams.data}/>}
    <ApprovalExceptions key={"approvals"+generation}/><OrderExceptions key={"orders"+generation}/>
  </>;
}
export function SupervisorScreen({teamId}:{teamId:string}) {
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const allowed=!me.busy&&!me.error&&me.data?.active&&me.data.role===MemberRole.ADMIN;
  return <>
    <PageHeader title="Очередь исключений руководителя" description="Найдите работу, требующую решения, и откройте исходную запись."/>
    <p><a href={workdayHref("",false,teamId)}>Рабочий день</a>{" · "}<a href="#team">Команда и нагрузка</a></p>
    <QueryNotice query={me}/>
    {allowed?<SupervisorWork teamId={teamId}/>:!me.busy&&!me.error&&<p role="status">Рабочее место руководителя доступно активному администратору. Обычные карточки доступны по существующим правам.</p>}
  </>;
}
