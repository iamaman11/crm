import type {HealthRetentionEvidence} from "@ultimate-crm/client/cloudflare";
import {RetentionCohortTable} from "./RetentionCohortTable";
import {epochDayText,planStatusLabel,renewalStageLabel,renewalRiskLabel,subscriptionStateLabel} from "./businessPresentation";
import {useCallback,useEffect,useState} from "react";
import {
  HealthBand,HealthSnapshotStatus,OnboardingMilestoneCommand,OnboardingMilestoneStatus,
  OnboardingStatus,RenewalReadinessStatus,RenewalRisk,RenewalStage,SuccessPlanStatus,TaskPriority,TaskStatus,
  StakeholderRole,CustomerReviewKind,RiskDecision,
  RenewalOpportunityKind,RenewalSourceKind,RenewalDecision,RenewalQueueSort,RenewalLinkFilter,CommercialRenewalStatus,ChurnReasonCategory
} from "@ultimate-crm/client/cloudflare";
import type {
  HealthSnapshot,CustomerSuccessHistoryEntry,CustomerReview,RiskPlaybook,SuccessPlan,Subscription,RenewalCommercialPeriod,CommercialRenewalOutcome
} from "@ultimate-crm/client/cloudflare";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {api,dateText,newId,timestamp} from "./api";
import {enumValue} from "./enumFields";
import {contractsHref,taskHref} from "./routes";
import {AccountPicker,AccountName,PartyName,PartyPicker,ContactPointPicker} from "./Pickers";
import {
  MutationNotice,QueryNotice,prepareMutation,useMutation,useQuery
} from "./hooks";

function epochDay(value:string):number|undefined {
  if(!value)return undefined;
  const time=Date.parse(value+"T00:00:00Z");
  if(!Number.isFinite(time))throw Error("Некорректная дата продления.");
  return Math.floor(time/86_400_000);
}
function timestampInput(value?:{seconds:bigint|number,nanos:number}):string {
  if(!value)return "";
  const date=new Date(Number(value.seconds)*1000+value.nanos/1_000_000);
  if(!Number.isFinite(date.getTime()))return "";
  const pad=(part:number)=>String(part).padStart(2,"0");
  return date.getFullYear()+"-"+pad(date.getMonth()+1)+"-"+pad(date.getDate())+
    "T"+pad(date.getHours())+":"+pad(date.getMinutes());
}
function milestoneStatusLabel(value:OnboardingMilestoneStatus):string {
  switch(value){
    case OnboardingMilestoneStatus.NOT_STARTED:return "Не начат";
    case OnboardingMilestoneStatus.IN_PROGRESS:return "В работе";
    case OnboardingMilestoneStatus.BLOCKED:return "Заблокирован";
    case OnboardingMilestoneStatus.COMPLETED:return "Завершён";
    case OnboardingMilestoneStatus.CANCELLED:return "Отменён";
    default:return "Не задан";
  }
}
function onboardingStatusLabel(value:OnboardingStatus|undefined):string {
  switch(value){
    case OnboardingStatus.NOT_STARTED:return "Не начат";
    case OnboardingStatus.IN_PROGRESS:return "В работе";
    case OnboardingStatus.BLOCKED:return "Есть блокеры";
    case OnboardingStatus.COMPLETED:return "Завершён";
    case OnboardingStatus.CANCELLED:return "Отменён";
    default:return "Нет этапов";
  }
}
function healthBandLabel(value:HealthBand|undefined):string {
  switch(value){
    case HealthBand.HEALTHY:return "Здоровье хорошее";
    case HealthBand.WATCH:return "Требует внимания";
    case HealthBand.AT_RISK:return "Высокий риск";
    case HealthBand.UNKNOWN:return "Недостаточно данных";
    default:return "Не рассчитано";
  }
}
function renewalLabel(value:RenewalReadinessStatus|undefined):string {
  switch(value){
    case RenewalReadinessStatus.NOT_READY:return "Не готово";
    case RenewalReadinessStatus.INSUFFICIENT_DATA:return "Недостаточно данных";
    case RenewalReadinessStatus.AT_RISK:return "Под угрозой";
    case RenewalReadinessStatus.NEEDS_ATTENTION:return "Требует внимания";
    case RenewalReadinessStatus.READY:return "Готово";
    case RenewalReadinessStatus.RENEWED:return "Продлено";
    case RenewalReadinessStatus.NOT_RENEWING:return "Не продлевается";
    case RenewalReadinessStatus.OVERDUE:return "Срок продления наступил";
    default:return "Не рассчитано";
  }
}
function taskStatusLabel(value:TaskStatus):string {
  return value===TaskStatus.COMPLETED?"Завершена":"Открыта";
}
function taskPriorityLabel(value:TaskPriority):string {
  switch(value){
    case TaskPriority.LOW:return "Низкий";
    case TaskPriority.NORMAL:return "Обычный";
    case TaskPriority.HIGH:return "Высокий";
    case TaskPriority.URGENT:return "Срочный";
    default:return "Не задан";
  }
}
function historyLabel(value:CustomerSuccessHistoryEntry):string {
  const subject=value.aggregateKind==="plan"?"План":"Контрольная точка";
  return subject+" · "+value.action+" · версия "+value.version;
}


const reviewRoles=[
  [StakeholderRole.EXECUTIVE_SPONSOR,"Руководитель-спонсор"],
  [StakeholderRole.DECISION_MAKER,"Принимает решения"],
  [StakeholderRole.CHAMPION,"Куратор клиента"],
  [StakeholderRole.TECHNICAL_OWNER,"Технический ответственный"],
  [StakeholderRole.FINANCE_CONTACT,"Финансовый контакт"],
] as const;
const roleName=(role:StakeholderRole)=>reviewRoles.find(([value])=>value===role)?.[1]??"—";
/** Traverse the original typed owner cursor, never infer a complete
 * history from the first page. Reject a repeated cursor or permission drift.
 * A failed load is not an empty editable catalog. */
async function successPages<T,P extends {pageInfo?:{nextPageToken?:string|undefined}|undefined;canWrite?:boolean|undefined}>(
  load:(pageToken:string)=>Promise<P>, rows:(page:P)=>readonly T[]
) {
  const records:T[]=[];const seen=new Set<string>();
  let next="",first:P|undefined;
  do{
    const page=await load(next);
    if(first===undefined)first=page;
    else if(first.canWrite!==page.canWrite)throw Error("Полномочия изменились при чтении истории.");
    records.push(...rows(page));
    next=page.pageInfo?.nextPageToken??"";
    if(next&&seen.has(next))throw Error("Повторный курсор истории клиента.");
    if(next)seen.add(next);
  }while(next);
  return {first:first!,records};
}
function newest<T extends {version:bigint}>(rows:readonly T[],id:(row:T)=>string):T[] {
  const current=new Map<string,T>();
  for(const row of rows)if((current.get(id(row))?.version??0n)<row.version)current.set(id(row),row);
  return [...current.values()];
}
const riskLabel=(decision:RiskDecision)=>{
  switch(decision){
    case RiskDecision.THRESHOLD_CROSSED:return "Порог пересечён";
    case RiskDecision.ALREADY_AT_RISK:return "Риск сохраняется";
    case RiskDecision.BELOW_THRESHOLD:return "Риск ниже порога";
    case RiskDecision.INSUFFICIENT_DATA:return "Недостаточно данных";
    default:return "Не определено";
  }
};

function CustomerSuccessReviews({accountId,canWrite,onTasksChanged,snapshotRevision}:{
  accountId:string;canWrite:boolean;onTasksChanged:()=>Promise<unknown>;snapshotRevision:string
}){
  const [partyId,setPartyId]=useState("");
  const [contactId,setContactId]=useState("");
  const [role,setRole]=useState(StakeholderRole.CHAMPION);
  const [reviewId,setReviewId]=useState("");
  const [reviewBaseVersion,setReviewBaseVersion]=useState<bigint|undefined>(undefined);
  const [reviewKind,setReviewKind]=useState(CustomerReviewKind.BUSINESS_REVIEW);
  const [reviewAt,setReviewAt]=useState("");
  const [participants,setParticipants]=useState<string[]>([]);
  const [participantChoice,setParticipantChoice]=useState("");
  const [agenda,setAgenda]=useState("");
  const [outcomes,setOutcomes]=useState("");
  const [decisions,setDecisions]=useState("");
  const [risks,setRisks]=useState("");
  const [nextAction,setNextAction]=useState("");
  const [followUps,setFollowUps]=useState<string[]>([]);
  const [taskChoice,setTaskChoice]=useState("");
  const [playbookId,setPlaybookId]=useState("");
  const [playbookBaseVersion,setPlaybookBaseVersion]=useState<bigint|undefined>(undefined);
  const [playbookTitle,setPlaybookTitle]=useState("");
  const [threshold,setThreshold]=useState("40");
  const [actionSubject,setActionSubject]=useState("");
  const [actionDescription,setActionDescription]=useState("");
  const [snapshotId,setSnapshotId]=useState("");
  const [evaluationPlaybook,setEvaluationPlaybook]=useState("");
  const accountQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.accounts.getAccount({accountId},{signal}),[accountId]));
  const mapsQuery=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.customerSuccess.listStakeholderMaps({accountId,page:{pageSize:100,pageToken}},{signal}),page=>page.maps),[accountId]));
  const reviewsQuery=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.customerSuccess.listCustomerReviews({accountId,page:{pageSize:100,pageToken}},{signal}),page=>page.reviews),[accountId]));
  const playbooksQuery=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.customerSuccess.listRiskPlaybooks({accountId,page:{pageSize:100,pageToken}},{signal}),page=>page.playbooks),[accountId]));
  const snapshotsQuery=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.customerSuccess.listHealthSnapshots({accountId,page:{pageSize:100,pageToken}},{signal}),page=>page.snapshots),[accountId,snapshotRevision]));
  const evaluationsQuery=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.customerSuccess.listRiskEvaluations({accountId,page:{pageSize:100,pageToken}},{signal}),page=>page.evaluations),[accountId]));
  const reviewTasks=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.tasks.listTasks({accountId,page:{pageSize:100,pageToken}},{signal}),page=>page.tasks),[accountId,snapshotRevision]));
  const maps=mapsQuery.data?.records??[];
  const currentMap=maps.reduce<(typeof maps)[number]|undefined>((latest,item)=>!latest||latest.version<item.version?item:latest,undefined);
  const reviews=reviewsQuery.data?.records??[];
  const playbooks=playbooksQuery.data?.records??[];
  const snapshots=snapshotsQuery.data?.records??[];
  const evaluations=evaluationsQuery.data?.records??[];
  const tasks=reviewTasks.data?.records??[];
  const activeReviews=newest(reviews,item=>item.reviewId);
  const activePlaybooks=newest(playbooks,item=>item.playbookId);
  const editingReview=activeReviews.find(item=>item.reviewId===reviewId);
  const editingPlaybook=activePlaybooks.find(item=>item.playbookId===playbookId);
  const selectedPlaybook=playbooks.find(item=>item.playbookId+"@"+item.version===evaluationPlaybook);
  const accountVersion=accountQuery.data?.account?.version;
  const writable=canWrite&&accountVersion!==undefined&&accountVersion>0n&&!accountQuery.busy&&!accountQuery.error;
  const mapWritable=writable&&mapsQuery.data?.first.canWrite===true&&!mapsQuery.busy&&!mapsQuery.error;
  const reviewWritable=writable&&reviewsQuery.data?.first.canWrite===true&&!reviewsQuery.busy&&!reviewsQuery.error&&!reviewTasks.busy&&!reviewTasks.error;
  const playbookWritable=writable&&playbooksQuery.data?.first.canWrite===true&&!playbooksQuery.busy&&!playbooksQuery.error;
  const refresh=async()=>{
    await Promise.all([mapsQuery.reload(),reviewsQuery.reload(),playbooksQuery.reload(),evaluationsQuery.reload(),reviewTasks.reload(),onTasksChanged()]);
  };
  const mutation=useMutation({
    storageKey:"crm.customer-success.reviews.pending.v1."+accountId,
    lookup:async({resourceId,key},signal)=>
      (await api.customerSuccess.getReviewMutation({accountId,resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh,
  });
  const blocked=mutation.busy||mutation.pending;
  const precondition=(version:bigint)=>({
    idempotencyKey:mutation.key,...(version>0n?{expectedVersion:version}:{}),
  });
  const saveMap=(removeIndex?:number)=>{
    if(!mapWritable||accountVersion===undefined)return;
    const previous=currentMap?.version??0n;
    const stakeholders=currentMap?.stakeholders.filter((_,index)=>index!==removeIndex)??[];
    const request={map:{accountId,accountVersion,version:previous+1n,
      stakeholders:removeIndex===undefined?[...stakeholders,{partyId:partyId.trim(),...(contactId.trim()?{contactPointId:contactId.trim()}:{}),role}]:stakeholders},
      precondition:precondition(previous)};
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.saveStakeholderMap,request,accountId),async()=>{setPartyId("");setContactId("");await refresh();});
  };
  const selectReview=(item:CustomerReview|undefined)=>{
    setReviewId(item?.reviewId??"");setReviewBaseVersion(item?.version);mutation.changed();
    setReviewKind(item?.kind??CustomerReviewKind.BUSINESS_REVIEW);
    setReviewAt(timestampInput(item?.scheduledAt));
    setParticipants([...(item?.participantPartyIds??[])]);setParticipantChoice("");
    setAgenda(item?.agenda??"");setOutcomes(item?.outcomes??"");setDecisions(item?.decisions??"");
    setRisks(item?.risks??"");setNextAction(item?.nextAction??"");setFollowUps([...(item?.followUpTaskIds??[])]);setTaskChoice("");
  };
  const saveReview=()=>{
    if(!reviewWritable||accountVersion===undefined||!participants.length||followUps.some(id=>!tasks.some(task=>task.taskId===id)))return;
    if(reviewId&&(!editingReview||reviewBaseVersion!==editingReview.version))return;
    const id=editingReview?.reviewId??newId();
    const previous=reviewBaseVersion??0n;
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.saveCustomerReview,{
      review:{reviewId:id,accountId,accountVersion,version:previous+1n,kind:reviewKind,
        scheduledAt:timestamp(reviewAt),participantPartyIds:participants,agenda,outcomes,decisions,risks,nextAction,
        followUpTaskIds:followUps},
      precondition:precondition(previous),
    },id),async()=>{setReviewId(id);setReviewBaseVersion(previous+1n);await refresh();});
  };
  const selectPlaybook=(item:RiskPlaybook|undefined)=>{
    setPlaybookId(item?.playbookId??"");setPlaybookBaseVersion(item?.version);mutation.changed();setPlaybookTitle(item?.title??"");
    setThreshold(String(item?.scoreAtOrBelow??40));setActionSubject(item?.actionSubject??"");
    setActionDescription(item?.actionDescription??"");
  };
  const savePlaybook=()=>{
    if(!playbookWritable||accountVersion===undefined)return;
    if(playbookId&&(!editingPlaybook||playbookBaseVersion!==editingPlaybook.version))return;
    const id=editingPlaybook?.playbookId??newId();
    const previous=playbookBaseVersion??0n;
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.saveRiskPlaybook,{
      playbook:{playbookId:id,accountId,accountVersion,version:previous+1n,title:playbookTitle,
        scoreAtOrBelow:Number(threshold),actionSubject,actionDescription},precondition:precondition(previous),
    },id),async()=>{setPlaybookId(id);setPlaybookBaseVersion(previous+1n);await refresh();});
  };
  const evaluate=()=>{
    if(!playbookWritable||snapshotsQuery.busy||snapshotsQuery.error||!selectedPlaybook||!snapshots.some(item=>item.snapshotId===snapshotId))return;
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.evaluateRiskPlaybook,{
      accountId,playbookId:selectedPlaybook.playbookId,playbookVersion:selectedPlaybook.version,snapshotId,
      precondition:precondition(0n),
    },snapshotId),refresh);
  };
  return <>
    <Card title="Карта участников клиента">
      <p>Клиент: <AccountName accountId={accountId}/> · версия {accountVersion?.toString()??"—"}</p>
      <QueryNotice query={accountQuery}/><QueryNotice query={mapsQuery}/>
      <p>Отсутствующие роли: {mapsQuery.busy||mapsQuery.error?"Не подтверждены":currentMap?currentMap.missingRoles.map(roleName).join(", ")||"Все роли покрыты":reviewRoles.map(([,label])=>label).join(", ")}</p>
      {currentMap?.stakeholders.map((item,index)=><div className="crm-record-row" key={item.partyId+":"+item.role}>
        <strong>{roleName(item.role)}</strong> · <PartyName partyId={item.partyId}/> {item.contactPointId&&<>· контакт привязан</>}
        {mapWritable?<Button variant="secondary" disabled={blocked} onClick={()=>saveMap(index)}>Удалить роль</Button>:null}
      </div>)}
      {mapWritable?<><FormGrid>
        <PartyPicker label="Участник карты" value={partyId} onSelect={id=>{setPartyId(id);setContactId("");mutation.changed();}}/>
        <ContactPointPicker key={partyId} partyId={partyId} label="Контакт участника карты" onSelect={id=>{setContactId(id);mutation.changed();}}/>
        <SelectField label="Роль участника карты" value={String(role)} onChange={event=>{setRole(enumValue(event.target.value,reviewRoles.map(([value])=>value),"Роль участника"));mutation.changed();}}>
          {reviewRoles.map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </SelectField>
      </FormGrid><Button disabled={blocked||!partyId||currentMap?.stakeholders.some(item=>item.partyId===partyId&&item.role===role)===true} onClick={()=>saveMap()}>Добавить участника карты</Button></>:null}
      <details><summary>История карты участников</summary>{maps.map(item=><div key={item.version.toString()} className="crm-record-row">
        <strong>v{item.version.toString()}</strong> · Account v{item.accountVersion.toString()}
        {item.stakeholders.map(entry=><p key={entry.partyId+":"+entry.role}>{roleName(entry.role)} · {entry.partyId} · {entry.contactPointId??"—"}</p>)}
      </div>)}</details>
    </Card>
    <Card title="Обзоры и план контактов">
      <QueryNotice query={reviewsQuery}/>
      {activeReviews.map(item=><div className="crm-record-row" key={item.reviewId}>
        <strong>{item.agenda}</strong> · {item.kind===CustomerReviewKind.BUSINESS_REVIEW?"Деловой обзор":"План контактов"} · v{item.version.toString()}
        <p>{dateText(item.scheduledAt)} · Участники: {item.participantPartyIds.map(id=><span key={id}><PartyName partyId={id}/>{" · "}</span>)}</p>
        <p>Результаты: {item.outcomes} · Решения: {item.decisions} · Риски: {item.risks}</p>
        <p>Следующее действие: {item.nextAction}</p><p>Задачи: {item.followUpTaskIds.map(id=><span key={id}><a href={taskHref(id,accountId)}>{tasks.find(task=>task.taskId===id)?.subject??"Открыть задачу"}</a>{" · "}</span>)}</p>
      </div>)}
      {reviewId&&reviewBaseVersion!==editingReview?.version&&<p role="alert">Версия обзора изменилась. Выберите его заново перед сохранением.</p>}
      {reviewWritable?<><FormGrid>
        <SelectField label="Редактируемый обзор" value={reviewId} onChange={event=>selectReview(activeReviews.find(item=>item.reviewId===event.target.value))}>
          <option value="">Новая запись</option>{activeReviews.map(item=><option key={item.reviewId} value={item.reviewId}>{item.agenda}</option>)}
        </SelectField>
        <SelectField label="Тип встречи" value={String(reviewKind)} disabled={!!editingReview} onChange={event=>{setReviewKind(enumValue(event.target.value,[CustomerReviewKind.BUSINESS_REVIEW,CustomerReviewKind.TOUCH_PLAN],"Тип встречи"));mutation.changed();}}>
          <option value={CustomerReviewKind.BUSINESS_REVIEW}>Деловой обзор</option><option value={CustomerReviewKind.TOUCH_PLAN}>План контактов</option>
        </SelectField>
        <TextField label="Дата встречи" type="datetime-local" value={reviewAt} onChange={event=>{setReviewAt(event.target.value);mutation.changed();}}/>
        <div>
          <PartyPicker label="Участник встречи" value={participantChoice} onSelect={setParticipantChoice} required={false}/>
          <Button type="button" variant="secondary" disabled={blocked||!participantChoice||participants.includes(participantChoice)} onClick={()=>{setParticipants(old=>[...old,participantChoice]);setParticipantChoice("");mutation.changed();}}>Добавить участника встречи</Button>
          <ul aria-label="Участники встречи">{participants.map(id=><li key={id}><PartyName partyId={id}/>{" "}
            <Button type="button" variant="secondary" disabled={blocked} onClick={()=>{setParticipants(old=>old.filter(item=>item!==id));mutation.changed();}}>Исключить участника</Button>
          </li>)}</ul>
        </div>
        <TextField label="Повестка" value={agenda} onChange={event=>{setAgenda(event.target.value);mutation.changed();}}/>
        <TextField label="Результаты встречи" value={outcomes} onChange={event=>{setOutcomes(event.target.value);mutation.changed();}}/>
        <TextField label="Решения встречи" value={decisions} onChange={event=>{setDecisions(event.target.value);mutation.changed();}}/>
        <TextField label="Риски встречи" value={risks} onChange={event=>{setRisks(event.target.value);mutation.changed();}}/>
        <TextField label="Следующее действие встречи" value={nextAction} onChange={event=>{setNextAction(event.target.value);mutation.changed();}}/>
        <div>
          <SelectField label="Задача после встречи" value={taskChoice} onChange={event=>setTaskChoice(event.target.value)}>
            <option value="">Выберите задачу клиента</option>
            {tasks.filter(task=>!followUps.includes(task.taskId)).map(task=><option key={task.taskId} value={task.taskId}>{task.subject} · {taskStatusLabel(task.status)}</option>)}
          </SelectField>
          <Button type="button" variant="secondary" disabled={blocked||!taskChoice||!tasks.some(task=>task.taskId===taskChoice)||followUps.includes(taskChoice)} onClick={()=>{setFollowUps(old=>[...old,taskChoice]);setTaskChoice("");mutation.changed();}}>Добавить задачу встречи</Button>
          <ul aria-label="Задачи встречи">{followUps.map(id=><li key={id}><a href={taskHref(id,accountId)}>{tasks.find(task=>task.taskId===id)?.subject??"Задача недоступна"}</a>{" "}
            <Button type="button" variant="secondary" disabled={blocked} onClick={()=>{setFollowUps(old=>old.filter(item=>item!==id));mutation.changed();}}>Исключить задачу</Button>
          </li>)}</ul>
        </div>
      </FormGrid><Button disabled={blocked||!!reviewId&&(!editingReview||reviewBaseVersion!==editingReview.version)||!agenda.trim()||!reviewAt||!participants.length||!nextAction.trim()||followUps.some(id=>!tasks.some(task=>task.taskId===id))} onClick={saveReview}>Сохранить обзор</Button></>:null}
      <QueryNotice query={reviewTasks}/>
      <Button variant="secondary" type="button" disabled={reviewTasks.busy||blocked} onClick={()=>void reviewTasks.reload()}>Обновить задачи клиента</Button>
      <details><summary>История обзоров</summary>{reviews.map(item=><div key={item.reviewId+":"+item.version} className="crm-record-row">
        <strong>{item.reviewId} · v{item.version.toString()} · Account v{item.accountVersion.toString()}</strong>
        <p>{item.agenda} · {item.outcomes} · {item.decisions} · {item.risks} · {item.nextAction}</p>
        <p>{dateText(item.scheduledAt)} · {item.participantPartyIds.join(", ")} · {item.followUpTaskIds.join(", ")}</p>
      </div>)}</details>
    </Card>
    <Card title="Risk Playbooks">
      <QueryNotice query={playbooksQuery}/><QueryNotice query={snapshotsQuery}/><QueryNotice query={evaluationsQuery}/>
      {activePlaybooks.map(item=><div className="crm-record-row" key={item.playbookId}>
        <strong>{item.title}</strong> · v{item.version.toString()} · Score ≤ {item.scoreAtOrBelow}
        <p>{item.actionSubject} · {item.actionDescription} · Approved: {item.approvedBy}</p>
      </div>)}
      {playbookId&&playbookBaseVersion!==editingPlaybook?.version&&<p role="alert">Версия сценария риска изменилась. Выберите его заново перед сохранением.</p>}
      {playbookWritable?<><FormGrid>
        <SelectField label="Редактируемый Risk Playbook" value={playbookId} onChange={event=>selectPlaybook(activePlaybooks.find(item=>item.playbookId===event.target.value))}>
          <option value="">Новый playbook</option>{activePlaybooks.map(item=><option key={item.playbookId} value={item.playbookId}>{item.title}</option>)}
        </SelectField>
        <TextField label="Название Risk Playbook" value={playbookTitle} onChange={event=>{setPlaybookTitle(event.target.value);mutation.changed();}}/>
        <TextField label="Порог Health Score" value={threshold} onChange={event=>{setThreshold(event.target.value);mutation.changed();}}/>
        <TextField label="Название задачи риска" value={actionSubject} onChange={event=>{setActionSubject(event.target.value);mutation.changed();}}/>
        <TextField label="Описание задачи риска" value={actionDescription} onChange={event=>{setActionDescription(event.target.value);mutation.changed();}}/>
      </FormGrid><Button disabled={blocked||!!playbookId&&(!editingPlaybook||playbookBaseVersion!==editingPlaybook.version)||!playbookTitle.trim()||!actionSubject.trim()||!actionDescription.trim()||!/^\d+$/.test(threshold)||Number(threshold)>100} onClick={savePlaybook}>Утвердить Risk Playbook</Button>
      <FormGrid>
        <SelectField label="Версия Risk Playbook" value={evaluationPlaybook} onChange={event=>{setEvaluationPlaybook(event.target.value);mutation.changed();}}>
          <option value="">Выберите версию</option>{playbooks.map(item=><option key={item.playbookId+"@"+item.version} value={item.playbookId+"@"+item.version}>{item.title} · v{item.version.toString()}</option>)}
        </SelectField>
        <SelectField label="Health snapshot для оценки" value={snapshotId} onChange={event=>{setSnapshotId(event.target.value);mutation.changed();}}>
          <option value="">Выберите снимок</option>{snapshots.map(item=><option key={item.snapshotId} value={item.snapshotId}>{item.snapshotId} · {item.score??"—"}</option>)}
        </SelectField>
      </FormGrid><Button disabled={blocked||snapshotsQuery.busy||!!snapshotsQuery.error||!selectedPlaybook||!snapshots.some(item=>item.snapshotId===snapshotId)} onClick={evaluate}>Выполнить Risk Playbook</Button></>:null}
      <details><summary>История версий Risk Playbooks</summary>{playbooks.map(item=><div key={item.playbookId+":"+item.version} className="crm-record-row">
        <strong>{item.title} · {item.playbookId} · v{item.version.toString()}</strong> · Score ≤ {item.scoreAtOrBelow}
        <p>{item.approvedBy} · {item.actionSubject} · {item.actionDescription}</p>
      </div>)}</details>
      <h4>История оценок риска</h4>
      {evaluations.map(item=><div key={item.playbookId+":"+item.playbookVersion+":"+item.snapshotId} className="crm-record-row">
        <strong>{riskLabel(item.decision)}</strong> · {item.snapshotScore??"—"}/100 · порог {item.scoreAtOrBelow}
        <p>Snapshot: {item.snapshotId} · предыдущий: {item.previousSnapshotId??"—"}</p>
        <p>Playbook: {item.playbookId} · v{item.playbookVersion.toString()}</p>
        {item.taskId?<p>Task: {item.taskId} · {item.taskVersion===undefined?"ожидает подтверждения":"v"+item.taskVersion}</p>:null}
        {item.factors.map(factor=><p key={factor.key}>{factor.key} · {factor.explanation} · {factor.reasonCode}</p>)}
        <p>{item.reasonCodes.join(", ")}</p>
      </div>)}
      <p>Оценка запускается только по явной команде. Повторная оценка не создаёт дубликат задачи.</p>
      <MutationNotice state={mutation}/>
    </Card>
  </>;
}


function renewalKindLabel(value:RenewalOpportunityKind):string {
  switch(value){
    case RenewalOpportunityKind.RENEWAL:return "Продление";
    case RenewalOpportunityKind.EXPANSION:return "Расширение";
    case RenewalOpportunityKind.CHURN:return "Отток";
    default:return "Не задано";
  }
}
function renewalSourceLabel(value:RenewalSourceKind):string {
  switch(value){
    case RenewalSourceKind.MANUAL:return "Ручной сигнал";
    case RenewalSourceKind.HEALTH_SNAPSHOT:return "Health snapshot";
    case RenewalSourceKind.RISK_EVALUATION:return "Оценка риска";
    case RenewalSourceKind.CUSTOMER_REVIEW:return "Customer review";
    default:return "Не задано";
  }
}
function renewalDecisionLabel(value:RenewalDecision):string {
  switch(value){
    case RenewalDecision.OPEN:return "Открыто";
    case RenewalDecision.PROCEED:return "Продолжить";
    case RenewalDecision.DEFERRED:return "Отложено";
    case RenewalDecision.NO_GO:return "Не продолжать";
    case RenewalDecision.RENEWED:return "Продлено";
    case RenewalDecision.NOT_RENEWING:return "Не продлевается";
    case RenewalDecision.EXPANDED:return "Расширено";
    case RenewalDecision.NOT_EXPANDED:return "Не расширено";
    case RenewalDecision.CHURNED:return "Отток подтверждён";
    case RenewalDecision.RETAINED:return "Клиент сохранён";
    default:return "Не задано";
  }
}
const churnCategories=[
  [ChurnReasonCategory.BUDGET,"Бюджет / цена"],
  [ChurnReasonCategory.PRODUCT_FIT,"Соответствие продукта"],
  [ChurnReasonCategory.SERVICE_QUALITY,"Качество обслуживания"],
  [ChurnReasonCategory.LOW_ADOPTION,"Низкое использование"],
  [ChurnReasonCategory.COMPETITOR,"Конкурент"],
  [ChurnReasonCategory.BUSINESS_CHANGE,"Изменения бизнеса"],
  [ChurnReasonCategory.OTHER,"Другое"],
  [ChurnReasonCategory.UNKNOWN,"Причина неизвестна"],
] as const;
const churnCategoryLabel=(value:ChurnReasonCategory)=>churnCategories.find(([category])=>category===value)?.[1]??"Не классифицировано";
const lossDecision=(value:RenewalDecision)=>value===RenewalDecision.NOT_RENEWING||value===RenewalDecision.CHURNED;

function renewalFinal(value:RenewalDecision):boolean {
  return [RenewalDecision.NO_GO,RenewalDecision.RENEWED,RenewalDecision.NOT_RENEWING,
    RenewalDecision.EXPANDED,RenewalDecision.NOT_EXPANDED,RenewalDecision.CHURNED,
    RenewalDecision.RETAINED].includes(value);
}
function dealStatusLabel(value:number|undefined):string {
  if(value===undefined)return "Нет связанной сделки";
  return value===1?"Открыта":value===2?"Выиграна":value===3?"Проиграна":"Неизвестно";
}

function commercialRenewalLabel(outcome:CommercialRenewalOutcome|undefined):string {
  switch(outcome?.status){
    case CommercialRenewalStatus.UNLINKED:return "Без коммерческой привязки";
    case CommercialRenewalStatus.AWAITING:return "Продление пока не подтверждено";
    case CommercialRenewalStatus.PERIOD_ENDED:return "Период завершён, продление не подтверждено";
    case CommercialRenewalStatus.CONFIRMED:return "Фактическое продление подтверждено";
    default:return "Нет подтверждённых данных";
  }
}
function exactUtc(value:{seconds:bigint;nanos:number}|undefined):string {
  if(!value)return "—";
  return new Date(Number(value.seconds)*1000).toISOString().slice(0,19)+
    "."+String(value.nanos).padStart(9,"0")+"Z";
}
function commercialPeriodInput(subscription:Subscription|undefined){
  if(!subscription?.source||!subscription.period?.start||!subscription.period.end)return undefined;
  const source=subscription.source;
  return {subscriptionId:subscription.subscriptionId,subscriptionVersion:subscription.version,
    contractId:source.contractId,contractVersion:source.contractVersion,
    contractRevision:source.contractRevision,lineIndex:source.lineIndex,
    start:subscription.period.start,end:subscription.period.end};
}
function CommercialPeriodDetails({period,accountId,outcome,linked,current}:{
  period:RenewalCommercialPeriod;accountId:string;outcome:CommercialRenewalOutcome|undefined;
  linked:Subscription|undefined;current:Subscription|undefined;
}){
  return <section>
    <p><a href={contractsHref(accountId,period.contractId)}>Открыть исходный договор и подписки</a></p>
    <p>Период подписки: {exactUtc(period.start)} — {exactUtc(period.end)} (окончание не включается).</p>
    <p>Фактическое состояние: {commercialRenewalLabel(outcome)}</p>
    {current?<p>Текущее состояние подписки: {subscriptionStateLabel(current.state)} · {current.plan?.label} · до {exactUtc(current.period?.end)}</p>:null}
    {linked?.plan?<details><summary>Обслуживание по связанной версии</summary>
      <p>{linked.plan.label} · версия тарифа {linked.plan.version.toString()}</p>
      <ul>{linked.plan.grants.map(grant=><li key={grant.code}>{grant.code}: лимит {grant.limit.toString()} {grant.unit}
        {linked.balances.find(balance=>balance.grantCode===grant.code)? " · зафиксировано использование "+linked.balances.find(balance=>balance.grantCode===grant.code)?.used.toString():""}
      </li>)}</ul>
      <p>Показаны данные исходной версии. Текущие права и остатки проверяются в договоре.</p>
    </details>:null}
    {outcome?.renewedPeriod?<p>Новый период: {exactUtc(outcome.renewedPeriod.start)} — {exactUtc(outcome.renewedPeriod.end)}</p>:null}
    <details><summary>Источники и версии</summary>
      <p>Подписка {period.subscriptionId} · v{period.subscriptionVersion.toString()}</p>
      <p>Договор {period.contractId} · v{period.contractVersion.toString()} · редакция {period.contractRevision.toString()} · строка {period.lineIndex+1}</p>
      {outcome?.renewedPeriod?<p>Событие продления: v{outcome.previousSubscriptionVersion?.toString()} → v{outcome.renewedPeriod.subscriptionVersion.toString()} · {exactUtc(outcome.recordedAt)} · {outcome.originalRequestId}</p>:null}
    </details>
  </section>;
}

function CustomerSuccessRenewalQueue({accountId,plan,canWrite,initialRecordId=""}:{
  accountId:string;plan:SuccessPlan|undefined;canWrite:boolean;initialRecordId?:string;
}) {
  const [kindFilter,setKindFilter]=useState("");
  const [decisionFilter,setDecisionFilter]=useState("");
  const [ownerFilter,setOwnerFilter]=useState("");
  const [dueFrom,setDueFrom]=useState("");
  const [dueTo,setDueTo]=useState("");
  const [sort,setSort]=useState<RenewalQueueSort>(RenewalQueueSort.DUE_DATE_ASC);
  const [linkFilter,setLinkFilter]=useState<RenewalLinkFilter>(RenewalLinkFilter.UNSPECIFIED);
  const [includeSuperseded,setIncludeSuperseded]=useState(false);
  const [subscriptionFilter,setSubscriptionFilter]=useState("");
  const [contractFilter,setContractFilter]=useState("");
  const [exactFilter,setExactFilter]=useState<ReturnType<typeof commercialPeriodInput>>();
  const [subscriptionId,setSubscriptionId]=useState("");
  const [subscriptionPages,setSubscriptionPages]=useState<string[]>([""]);
  const subscriptionPageToken=subscriptionPages[subscriptionPages.length-1]??"";
  const [selectedRecordId,setSelectedRecordId]=useState("");
  const [mode,setMode]=useState<"create"|"edit">("create");
  const [kind,setKind]=useState<RenewalOpportunityKind>(RenewalOpportunityKind.RENEWAL);
  const [sourceKind,setSourceKind]=useState<RenewalSourceKind>(RenewalSourceKind.MANUAL);
  const [sourceId,setSourceId]=useState<string>(newId());
  const [sourceVersion,setSourceVersion]=useState("1");
  const [periodStart,setPeriodStart]=useState("");
  const [periodEnd,setPeriodEnd]=useState("");
  const [dueDate,setDueDate]=useState("");
  const [ownerIdentity,setOwnerIdentity]=useState("");
  const [decision,setDecision]=useState<RenewalDecision>(RenewalDecision.OPEN);
  const [nextAction,setNextAction]=useState("");
  const [reason,setReason]=useState("");
  const [churnCategory,setChurnCategory]=useState(ChurnReasonCategory.UNSPECIFIED);
  const [evidence,setEvidence]=useState("");
  const [dealId,setDealId]=useState("");
  const [supersedesId,setSupersedesId]=useState("");
  const [followupDue,setFollowupDue]=useState("");
  const [pageTokens,setPageTokens]=useState<string[]>([""]);
  const pageToken=pageTokens[pageTokens.length-1]??"";
  const [historyPages,setHistoryPages]=useState<string[]>([""]);
  const historyPageToken=historyPages[historyPages.length-1]??"";
  const [dealPages,setDealPages]=useState<string[]>([""]);
  const dealPageToken=dealPages[dealPages.length-1]??"";

  useEffect(()=>{setHistoryPages([""]);},[selectedRecordId]);
  useEffect(()=>{setDealPages([""]);setDealId("");setSubscriptionPages([""]);setSubscriptionId("");setSubscriptionFilter("");setContractFilter("");setSelectedRecordId("");},[accountId]);

  useEffect(()=>{
    setPageTokens([""]);setSelectedRecordId("");
  },[accountId,kindFilter,decisionFilter,ownerFilter,dueFrom,dueTo,sort,linkFilter,includeSuperseded,subscriptionFilter,contractFilter,exactFilter]);
  // The route pins the exact original record, independently of queue pagination.
  useEffect(()=>{
    if(initialRecordId){setSelectedRecordId(initialRecordId);setMode("edit");}
  },[initialRecordId]);

  const queueQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId.trim())return undefined;
    return api.customerSuccess.listRenewalCoordinations({
      page:{pageSize:50,pageToken},sort,
      ...(accountId.trim()?{accountId:accountId.trim()}:{}),
      ...(kindFilter?{opportunityKind:Number(kindFilter) as RenewalOpportunityKind}:{}),
      ...(decisionFilter?{decision:Number(decisionFilter) as RenewalDecision}:{}),
      ...(ownerFilter.trim()?{ownerIdentity:ownerFilter.trim()}:{}),
      ...(dueFrom&&epochDay(dueFrom)!==undefined?{dueFromEpochDay:epochDay(dueFrom)}:{}),
      ...(dueTo&&epochDay(dueTo)!==undefined?{dueToEpochDay:epochDay(dueTo)}:{}),
      includeSuperseded,linkFilter,
      ...(subscriptionFilter?{subscriptionId:subscriptionFilter}:{}),
      ...(contractFilter?{contractId:contractFilter}:{}),
      ...(exactFilter?{commercialPeriodStart:exactFilter.start,commercialPeriodEnd:exactFilter.end}:{}),
    },{signal});
  },[accountId,sort,kindFilter,decisionFilter,ownerFilter,dueFrom,dueTo,includeSuperseded,linkFilter,pageToken,subscriptionFilter,contractFilter,exactFilter]));
  const items=queueQuery.data?.items??[];
  const nextPageToken=queueQuery.data?.pageInfo?.nextPageToken;
  const dealsQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId.trim())return undefined;
    return api.deals.listDeals({page:{pageSize:100,pageToken:dealPageToken},accountId:accountId.trim()},{signal});
  },[accountId,dealPageToken]));
  const subscriptionsQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!accountId.trim())return undefined;
    return api.subscriptions.listSubscriptions({
      accountId:accountId.trim(),page:{pageSize:50,pageToken:subscriptionPageToken}
    },{signal});
  },[accountId,subscriptionPageToken]));
  const subscriptions=subscriptionsQuery.data?.subscriptions??[];
  const selectedSubscription=subscriptions.find(value=>value.subscriptionId===subscriptionId&&value.source?.accountId===accountId.trim());
  const selectedPeriod=commercialPeriodInput(selectedSubscription);
  const nextSubscriptionPage=subscriptionsQuery.data?.pageInfo?.nextPageToken;
  const detailQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedRecordId)return undefined;
    const value=await api.customerSuccess.getRenewalCoordination({recordId:selectedRecordId},{signal});
    if(!value.item?.coordination||value.item.coordination.accountId!==accountId)
      throw Error("Координация не найдена у этого клиента");
    return value;
  },[selectedRecordId,accountId]));
  const coordination=detailQuery.data?.item?.coordination;
  const verifiedRecordId=coordination?.recordId??"";
  const historyQuery=useQuery(useCallback(async(signal:AbortSignal)=>
    verifiedRecordId?api.customerSuccess.listRenewalCoordinationHistory({
      recordId:verifiedRecordId,page:{pageSize:25,pageToken:historyPageToken}
    },{signal}):undefined,[verifiedRecordId,historyPageToken]));
  const currentDeal=detailQuery.data?.currentDeal;
  const history=historyQuery.data?.versions??[];
  const deals=dealsQuery.data?.deals??[];
  const selectedDeal=deals.find(value=>value.dealId===dealId);
  const nextDealPage=dealsQuery.data?.pageInfo?.nextPageToken;
  const nextHistoryPage=historyQuery.data?.pageInfo?.nextPageToken;
  const pinnedDeal=mode==="edit"?coordination?.linkedDealSnapshot:undefined;
  const activePlan=plan?.status===SuccessPlanStatus.ACTIVE;

  useEffect(()=>{
    if(queueQuery.busy||selectedRecordId)return;
    const first=items.find(value=>value.coordination)?.coordination;
    if(first)setSelectedRecordId(first.recordId);
  },[items,selectedRecordId,queueQuery.busy]);

  useEffect(()=>{
    if(mode!=="create"||!plan)return;
    const end=plan.renewalDateEpochDays;
    const start=end===undefined?undefined:end-90;
    setPeriodStart(start===undefined?"":epochDayText(start));
    setPeriodEnd(end===undefined?"":epochDayText(end));
    setDueDate(end===undefined?"":epochDayText(end));
    setOwnerIdentity(plan.ownerIdentity);
    setNextAction(plan.renewalNextAction??"Подтвердить решение по продлению");
    setDealId("");setSupersedesId("");setReason("");setChurnCategory(ChurnReasonCategory.UNSPECIFIED);setEvidence("");
  },[plan?.planId,plan?.version,mode]);

  useEffect(()=>{
    if(mode!=="edit"||!coordination)return;
    setKind(coordination.opportunityKind);
    setSourceKind(coordination.sourceKind);
    setSourceId(coordination.sourceId);
    setSourceVersion(String(coordination.sourceVersion));
    setPeriodStart(epochDayText(coordination.periodStartEpochDay));
    setPeriodEnd(epochDayText(coordination.periodEndEpochDay));
    setDueDate(epochDayText(coordination.dueDateEpochDay));
    setOwnerIdentity(coordination.ownerIdentity);
    setDecision(coordination.decision);
    setNextAction(coordination.nextAction);
    setReason(coordination.reason??"");
    setChurnCategory(coordination.churnCategory);
    setEvidence(coordination.evidence??"");
    setDealId(coordination.linkedDealSnapshot?.dealId??"");
    setFollowupDue(epochDayText(coordination.dueDateEpochDay)+"T09:00");
  },[coordination?.recordId,coordination?.version,mode]);

  const createMutation=useMutation({
    storageKey:"crm.customer-success.renewal.create.pending.v1",
    lookup:async({key},signal)=>(await api.customerSuccess.getRenewalMutation({
      recordId:"",receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await queueQuery.reload();},
  });
  const updateMutation=useMutation({
    storageKey:"crm.customer-success.renewal.update.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.customerSuccess.getRenewalMutation({
      recordId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await Promise.all([queueQuery.reload(),detailQuery.reload(),historyQuery.reload()]);},
  });
  const followupMutation=useMutation({
    storageKey:"crm.customer-success.renewal.followup.pending.v1",
    lookup:async({resourceId,key},signal)=>{
      const separator=resourceId.indexOf("|");
      if(separator<1)return undefined;
      return (await api.customerSuccess.getAccountTask({
        planId:resourceId.slice(0,separator),taskId:resourceId.slice(separator+1),
        receiptIdempotencyKey:key
      },{signal})).confirmedMutation;
    },
    refresh:async()=>{await queueQuery.reload();},
  });

  const resetNew=()=>{
    setMode("create");setSelectedRecordId("");setSourceId(newId());
    setSourceVersion("1");setKind(RenewalOpportunityKind.RENEWAL);
    setSourceKind(RenewalSourceKind.MANUAL);setDecision(RenewalDecision.OPEN);
    setReason("");setChurnCategory(ChurnReasonCategory.UNSPECIFIED);setEvidence("");setSupersedesId("");setDealId("");setSubscriptionId("");
  };
  const create=()=>{
    if(!canWrite||!activePlan||!plan||!sourceId.trim()||!ownerIdentity.trim()||!nextAction.trim()||(dealId&&!selectedDeal))return;
    if(subscriptionId&&!selectedPeriod)return;
    const start=selectedPeriod?Number(selectedPeriod.start.seconds/86400n):epochDay(periodStart),
      end=selectedPeriod?Number(selectedPeriod.end.seconds/86400n):epochDay(periodEnd),due=epochDay(dueDate);
    if(start===undefined||end===undefined||due===undefined||!/^\d+$/.test(sourceVersion))return;
    const request={
      planId:plan.planId,opportunityKind:kind,sourceKind,sourceId:sourceId.trim(),
      sourceVersion:BigInt(sourceVersion),periodStartEpochDay:start,periodEndEpochDay:end,
      ...(selectedPeriod?{commercialPeriod:selectedPeriod}:{}),
      dueDateEpochDay:due,ownerIdentity:ownerIdentity.trim(),decision,nextAction:nextAction.trim(),
      ...(reason.trim()?{reason:reason.trim()}:{}),...(evidence.trim()?{evidence:evidence.trim()}:{}),
      ...(lossDecision(decision)?{churnCategory}:{}),
      ...(dealId&&selectedDeal?{linkedDealId:dealId,expectedDealVersion:selectedDeal.version}:{}),
      ...(supersedesId.trim()?{supersedesRecordId:supersedesId.trim()}:{}),
      precondition:{idempotencyKey:createMutation.key},
    };
    let committedRecordId="";
    void createMutation.runIntent(
      ()=>prepareMutation(async (input:Parameters<typeof api.customerSuccess.createRenewalCoordination>[0])=>{
        const result=await api.customerSuccess.createRenewalCoordination(input);
        committedRecordId=result.item?.coordination?.recordId??"";
        return result;
      },request,plan.planId+"|"+sourceId.trim()),
      async()=>{
        if(committedRecordId){setSelectedRecordId(committedRecordId);setMode("edit");}
        await queueQuery.reload();
      }
    );
  };
  const update=()=>{
    if(!canWrite||!coordination||!dueDate||!ownerIdentity.trim()||!nextAction.trim()||(dealId&&!pinnedDeal&&!selectedDeal))return;
    const due=epochDay(dueDate);if(due===undefined)return;
    const request={
      recordId:coordination.recordId,expectedVersion:coordination.version,dueDateEpochDay:due,
      ownerIdentity:ownerIdentity.trim(),decision,nextAction:nextAction.trim(),
      ...(reason.trim()?{reason:reason.trim()}:{}),...(evidence.trim()?{evidence:evidence.trim()}:{}),
      ...(lossDecision(decision)?{churnCategory}:{}),
      ...(dealId&&!coordination.linkedDealSnapshot&&selectedDeal?
        {linkedDealId:dealId,expectedDealVersion:selectedDeal.version}:{}),
      precondition:{idempotencyKey:updateMutation.key,expectedVersion:coordination.version},
    };
    void updateMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.updateRenewalCoordination,request,coordination.recordId),
      async()=>{await Promise.all([queueQuery.reload(),detailQuery.reload(),historyQuery.reload()]);}
    );
  };
  const createFollowup=()=>{
    if(!canWrite||!coordination||!followupDue)return;
    const taskId=newId();
    const request={
      planId:coordination.planId,taskId,
      subject:"Follow-up: "+renewalKindLabel(coordination.opportunityKind),
      description:"Renewal coordination "+coordination.recordId+
        "\nDecision: "+renewalDecisionLabel(coordination.decision)+
        "\nNext action: "+coordination.nextAction,
      priority:TaskPriority.NORMAL,dueAt:timestamp(followupDue),
      precondition:{idempotencyKey:followupMutation.key},
    };
    void followupMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.createFollowUpTask,request,coordination.planId+"|"+taskId),
      async()=>{await queueQuery.reload();}
    );
  };

  return <Card title="Продления, расширения и отток">
    <p>Готовность, решение сотрудника, результат сделки и фактическое продление подписки показываются раздельно.</p>
    <FormGrid>
      <SelectField label="Фильтр по виду возможности" value={kindFilter} onChange={event=>setKindFilter(event.target.value)}>
        <option value="">Все виды</option>
        <option value={String(RenewalOpportunityKind.RENEWAL)}>Продление</option>
        <option value={String(RenewalOpportunityKind.EXPANSION)}>Расширение</option>
        <option value={String(RenewalOpportunityKind.CHURN)}>Отток</option>
      </SelectField>
      <SelectField label="Фильтр по решению" value={decisionFilter} onChange={event=>setDecisionFilter(event.target.value)}>
        <option value="">Все решения</option>
        {Object.values(RenewalDecision).filter(value=>typeof value==="number"&&value!==0).map(value=>
          <option key={value} value={String(value)}>{renewalDecisionLabel(value as RenewalDecision)}</option>)}
      </SelectField>
      <TextField label="Фильтр по ответственному за координацию" value={ownerFilter} onChange={event=>setOwnerFilter(event.target.value)}/>
      <TextField label="Срок с (UTC)" value={dueFrom} onChange={event=>setDueFrom(event.target.value)}/>
      <TextField label="Срок по (UTC)" value={dueTo} onChange={event=>setDueTo(event.target.value)}/>
      <SelectField label="Сортировка" value={String(sort)} onChange={event=>setSort(Number(event.target.value) as RenewalQueueSort)}>
        <option value={String(RenewalQueueSort.DUE_DATE_ASC)}>Сначала ближайшие</option>
        <option value={String(RenewalQueueSort.DUE_DATE_DESC)}>Сначала поздние</option>
        <option value={String(RenewalQueueSort.UPDATED_DESC)}>Недавно изменённые</option>
        <option value={String(RenewalQueueSort.OWNER_ASC)}>По ответственному</option>
      </SelectField>
      <SelectField label="Связь с Sales Deal" value={String(linkFilter)}
        onChange={event=>setLinkFilter(Number(event.target.value) as RenewalLinkFilter)}>
        <option value={String(RenewalLinkFilter.UNSPECIFIED)}>Все</option>
        <option value={String(RenewalLinkFilter.LINKED)}>Связанные</option>
        <option value={String(RenewalLinkFilter.UNLINKED)}>Без связи</option>
      </SelectField>
      <SelectField label="Заменённые записи" value={includeSuperseded?"true":"false"}
        onChange={event=>setIncludeSuperseded(event.target.value==="true")}>
        <option value="false">Скрыть</option><option value="true">Показать историю</option>
      </SelectField>
    </FormGrid>
    {(subscriptionFilter||contractFilter)?<p>Фильтр по коммерческому обязательству активен. <Button variant="secondary" onClick={()=>{setSubscriptionFilter("");setContractFilter("");setExactFilter(undefined);setSelectedRecordId("");}}>Все подписки и договоры</Button></p>:null}
    <QueryNotice query={queueQuery}/>
    {items.length===0&&!queueQuery.busy?<p>В очереди пока нет записей.</p>:null}
    <div className="crm-renewal-queue" role="list">
      {items.map(item=>{
        const record=item.coordination;
        if(!record)return null;
        return <div key={record.recordId} role="listitem" className="crm-renewal-queue-row">
          <Button variant={selectedRecordId===record.recordId?"primary":"secondary"}
            onClick={()=>{setSelectedRecordId(record.recordId);setMode("edit");}}>
            {renewalKindLabel(record.opportunityKind)} · {epochDayText(record.dueDateEpochDay)} · {renewalDecisionLabel(record.decision)}
          </Button>
          <span>{record.ownerIdentity} · readiness {renewalLabel(item.readiness?.status)} · risk {renewalRiskLabel(item.readiness?.risk??RenewalRisk.UNSPECIFIED)}</span>
          {item.readiness?.reasonCodes?.length?<span>Причины: {item.readiness.reasonCodes.join(", ")}</span>:null}
          {record.commercialPeriod?<span>{commercialRenewalLabel(item.subscriptionRenewal)} · <a href={contractsHref(record.accountId,record.commercialPeriod.contractId)}>Договор</a></span>:null}
          {record.linkedDealSnapshot?<span>Deal snapshot: {dealStatusLabel(record.linkedDealSnapshot.status)}</span>:<span>Нет связанной Deal (необязательно)</span>}
          {item.supersededByRecordId?<span>Заменена записью {item.supersededByRecordId}</span>:null}
        </div>;
      })}
    </div>
    <div className="crm-renewal-pagination">
      {pageTokens.length>1?<Button variant="secondary"
        onClick={()=>{setSelectedRecordId("");setPageTokens(tokens=>tokens.slice(0,-1));}}>Предыдущая страница</Button>:null}
      {nextPageToken?<Button variant="secondary"
        onClick={()=>{setSelectedRecordId("");setPageTokens(tokens=>[...tokens,nextPageToken]);}}>Следующая страница</Button>:null}
      <span>Страница {pageTokens.length}</span>
    </div>
    <QueryNotice query={detailQuery}/>
    {coordination?<section className="crm-renewal-detail">
      <h3>Детали координации · v{coordination.version.toString()}</h3>
      <p>План {coordination.planId} · Account {coordination.accountId} · источник {renewalSourceLabel(coordination.sourceKind)} / {coordination.sourceId} v{coordination.sourceVersion.toString()}</p>
      <p>Период {epochDayText(coordination.periodStartEpochDay)} — {epochDayText(coordination.periodEndEpochDay)} · срок {epochDayText(coordination.dueDateEpochDay)}</p>
      <p>Решение сотрудника: {renewalDecisionLabel(coordination.decision)}. Следующее действие: {coordination.nextAction}</p>
      {coordination.commercialPeriod?<><CommercialPeriodDetails period={coordination.commercialPeriod} accountId={coordination.accountId} outcome={detailQuery.data?.item?.subscriptionRenewal} linked={detailQuery.data?.linkedSubscription} current={detailQuery.data?.currentSubscription}/>
        <Button variant="secondary" onClick={()=>{setSubscriptionFilter(coordination.commercialPeriod?.subscriptionId??"");setContractFilter("");setExactFilter(undefined);}}>Продления этой подписки</Button>
        <Button variant="secondary" onClick={()=>{setContractFilter(coordination.commercialPeriod?.contractId??"");setSubscriptionFilter("");setExactFilter(undefined);}}>Продления по договору</Button></>:null}
      {coordination.reason?<p>Причина: {coordination.reason}</p>:null}
      {lossDecision(coordination.decision)&&<p>Категория оттока: {churnCategoryLabel(coordination.churnCategory)}</p>}
      {coordination.evidence?<p>Доказательство: {coordination.evidence}</p>:null}
      {coordination.linkedDealSnapshot?<p>
        Deal snapshot: {dealStatusLabel(coordination.linkedDealSnapshot.status)} · v{coordination.linkedDealSnapshot.version.toString()}.
        Текущее состояние Sales: {dealStatusLabel(currentDeal?.status)} · v{currentDeal?.version?.toString()??"—"}.
      </p>:null}
      {detailQuery.data?.item?.planVersionStale?<p role="alert">{coordination.commercialPeriod?"План сопровождения изменился. Сохранение обновит его версии в том же обязательстве.":"План или Account изменился. Для новой координации требуется явное supersession; текущую запись обновлять нельзя."}</p>:null}
      <h4>История версий</h4>
      <QueryNotice query={historyQuery}/>
      <ul>{history.map((entry,index)=><li key={entry.coordination?.version.toString()??index}>
        v{entry.coordination?.version.toString()}: {entry.action} · {entry.actor} · {entry.requestId}
      </li>)}</ul>
      <div>
        {historyPages.length>1?<Button variant="secondary" onClick={()=>setHistoryPages(tokens=>tokens.slice(0,-1))}>Предыдущая страница истории</Button>:null}
        {nextHistoryPage?<Button variant="secondary" onClick={()=>setHistoryPages(tokens=>[...tokens,nextHistoryPage])}>Следующая страница истории</Button>:null}
      </div>
      {canWrite?<FormGrid>
        <TextField label="Новый срок (UTC)" value={followupDue} onChange={event=>setFollowupDue(event.target.value)}/>
        <Button variant="secondary" disabled={!followupDue||followupMutation.busy||followupMutation.pending}
          onClick={createFollowup}>Создать Follow-up через Activities</Button>
      </FormGrid>:null}
    </section>:null}
    {canWrite?<section className="crm-renewal-editor">
      <h3>{mode==="create"?"Новая координация":"Изменить решение / следующее действие"}</h3>
      <FormGrid>
        {mode==="create"?<>
          <p>План для координации: {plan?plan.name+" · "+planStatusLabel(plan.status):"Сначала выберите план"}</p>
          <SelectField label="Вид возможности" value={String(kind)} onChange={event=>setKind(Number(event.target.value) as RenewalOpportunityKind)}>
            <option value={String(RenewalOpportunityKind.RENEWAL)}>Продление</option>
            <option value={String(RenewalOpportunityKind.EXPANSION)}>Расширение</option>
            <option value={String(RenewalOpportunityKind.CHURN)}>Отток</option>
          </SelectField>
          <SelectField label="Тип сигнала" value={String(sourceKind)} onChange={event=>setSourceKind(Number(event.target.value) as RenewalSourceKind)}>
            <option value={String(RenewalSourceKind.MANUAL)}>Ручной сигнал</option>
            <option value={String(RenewalSourceKind.HEALTH_SNAPSHOT)}>Health snapshot</option>
            <option value={String(RenewalSourceKind.RISK_EVALUATION)}>Оценка риска</option>
            <option value={String(RenewalSourceKind.CUSTOMER_REVIEW)}>Customer review</option>
          </SelectField>
          <TextField label="ID источника (для Risk: playbookId:snapshotId)" value={sourceId} onChange={event=>setSourceId(event.target.value)}/>
          <TextField label="Версия источника" value={sourceVersion} onChange={event=>setSourceVersion(event.target.value)}/>
          <SelectField label="Подписка клиента" value={subscriptionId} onChange={event=>{
            const id=event.target.value;setSubscriptionId(id);setSupersedesId("");
            const chosen=commercialPeriodInput(subscriptions.find(value=>value.subscriptionId===id));
            if(chosen)setDueDate(epochDayText(Number(chosen.end.seconds/86400n)));
          }}>
            <option value="">Без привязки к подписке (ручной сигнал)</option>
            {subscriptions.map(value=><option key={value.subscriptionId} value={value.subscriptionId}>
              {value.plan?.label??"Подписка"} · до {dateText(value.period?.end)} · {value.subscriptionId}
            </option>)}
          </SelectField>
          <QueryNotice query={subscriptionsQuery}/>
          {subscriptionPages.length>1?<Button variant="secondary" onClick={()=>{setSubscriptionId("");setSubscriptionPages(tokens=>tokens.slice(0,-1));}}>Предыдущая страница подписок</Button>:null}
          {nextSubscriptionPage?<Button variant="secondary" onClick={()=>{setSubscriptionId("");setSubscriptionPages(tokens=>[...tokens,nextSubscriptionPage]);}}>Следующая страница подписок</Button>:null}
          {selectedPeriod?<><p>Период из договора: {exactUtc(selectedPeriod.start)} — {exactUtc(selectedPeriod.end)}</p>
            <Button variant="secondary" onClick={()=>{setSubscriptionFilter(selectedPeriod.subscriptionId);setContractFilter(selectedPeriod.contractId);setExactFilter(selectedPeriod);}}>
              Найти координации этого периода
            </Button>
          </>:<>
            <TextField label="Период с (UTC)" value={periodStart} onChange={event=>setPeriodStart(event.target.value)}/>
            <TextField label="Период по (UTC)" value={periodEnd} onChange={event=>setPeriodEnd(event.target.value)}/>
          </>}
          <TextField label="Заменяет ручной сигнал (необязательно)" value={supersedesId} onChange={event=>setSupersedesId(event.target.value)}/>
        </>:null}
        <TextField label="Срок решения (UTC)" value={dueDate} onChange={event=>setDueDate(event.target.value)}/>
        <TextField label="Ответственный за координацию (identity)" value={ownerIdentity} onChange={event=>setOwnerIdentity(event.target.value)}/>
        <SelectField label="Решение" value={String(decision)} onChange={event=>setDecision(Number(event.target.value) as RenewalDecision)}>
          {Object.values(RenewalDecision).filter(value=>typeof value==="number"&&value!==0).map(value=>
            <option key={value} value={String(value)}>{renewalDecisionLabel(value as RenewalDecision)}</option>)}
        </SelectField>
        <TextField label="Следующее действие" value={nextAction} onChange={event=>setNextAction(event.target.value)}/>
        {lossDecision(decision)&&<SelectField label="Категория причины оттока" value={String(churnCategory)} onChange={event=>setChurnCategory(Number(event.target.value) as ChurnReasonCategory)}>
          <option value="0">Выберите категорию</option>
          {churnCategories.map(([value,label])=><option key={value} value={String(value)}>{label}</option>)}
        </SelectField>}
        <TextField label="Причина" value={reason} onChange={event=>setReason(event.target.value)}/>
        <TextField label="Доказательство результата" value={evidence} onChange={event=>setEvidence(event.target.value)}/>
        {pinnedDeal?<p>Связанная Deal: {pinnedDeal.dealId} · v{pinnedDeal.version.toString()} (неизменяемый snapshot)</p>:
          <SelectField label="Существующая Sales Deal (необязательно)" value={dealId} onChange={event=>setDealId(event.target.value)}>
            <option value="">Не связывать</option>
            {deals.map(deal=><option key={deal.dealId} value={deal.dealId}>
              {deal.name} · {dealStatusLabel(deal.status)} · v{deal.version.toString()}
            </option>)}
          </SelectField>}
      </FormGrid>
      {!pinnedDeal?<div>
        {dealPages.length>1?<Button variant="secondary" onClick={()=>{setDealId("");setDealPages(tokens=>tokens.slice(0,-1));}}>Предыдущая страница Deal</Button>:null}
        {nextDealPage?<Button variant="secondary" onClick={()=>{setDealId("");setDealPages(tokens=>[...tokens,nextDealPage]);}}>Следующая страница Deal</Button>:null}
      </div>:null}
      <QueryNotice query={dealsQuery}/>
      <div className="crm-renewal-actions">
        {mode==="create"?<Button disabled={!activePlan||createMutation.busy||createMutation.pending||!sourceId.trim()||(subscriptionId?!selectedPeriod:(!periodStart||!periodEnd))||!dueDate||!ownerIdentity.trim()||!nextAction.trim()||(lossDecision(decision)&&churnCategory===ChurnReasonCategory.UNSPECIFIED)||(renewalFinal(decision)&&(!reason.trim()||!evidence.trim()))}
          onClick={create}>Создать координацию</Button>:
          <Button disabled={!coordination||renewalFinal(coordination.decision)||(detailQuery.data?.item?.planVersionStale&&!coordination.commercialPeriod)||updateMutation.busy||updateMutation.pending||!dueDate||!ownerIdentity.trim()||!nextAction.trim()||(lossDecision(decision)&&churnCategory===ChurnReasonCategory.UNSPECIFIED)||(renewalFinal(decision)&&(!reason.trim()||!evidence.trim()))}
            onClick={update}>Сохранить изменения</Button>}
        <Button variant="secondary" onClick={resetNew}>Новая координация</Button>
      </div>
      {!activePlan&&mode==="create"?<p>Для создания координации выберите активный Success Plan.</p>:null}
      {renewalFinal(decision)?<p>Для фиксации итогового решения обязательны причина и доказательство.</p>:null}
      <MutationNotice state={createMutation}/>
      <MutationNotice state={updateMutation}/>
      <MutationNotice state={followupMutation}/>
    </section>:null}
  </Card>;
}

export function CustomerSuccessScreen({initialAccountId="",initialRenewalId=""}:{initialAccountId?:string;initialRenewalId?:string}={}) {
  const [accountId,setAccountId]=useState(initialAccountId);
  const [selectedPlanId,setSelectedPlanId]=useState("");
  const [planName,setPlanName]=useState("План успеха клиента");
  const [desiredOutcome,setDesiredOutcome]=useState("");
  const [ownerIdentity,setOwnerIdentity]=useState("");
  const [planStatus,setPlanStatus]=useState<SuccessPlanStatus>(SuccessPlanStatus.DRAFT);
  const [renewalDate,setRenewalDate]=useState("");
  const [renewalStage,setRenewalStage]=useState<RenewalStage>(RenewalStage.UNSPECIFIED);
  const [renewalRisk,setRenewalRisk]=useState<RenewalRisk>(RenewalRisk.UNSPECIFIED);
  const [renewalBlockers,setRenewalBlockers]=useState("");
  const [renewalNextAction,setRenewalNextAction]=useState("");

  const [milestoneTitle,setMilestoneTitle]=useState("");
  const [milestoneOwner,setMilestoneOwner]=useState("");
  const [milestoneDue,setMilestoneDue]=useState("");
  const [milestoneReason,setMilestoneReason]=useState("");
  const [milestoneEvidence,setMilestoneEvidence]=useState("");
  const [selectedMilestoneId,setSelectedMilestoneId]=useState("");

  const [taskSubject,setTaskSubject]=useState("");
  const [taskDescription,setTaskDescription]=useState("");
  const [taskDue,setTaskDue]=useState("");
  const [taskPriority,setTaskPriority]=useState<TaskPriority>(TaskPriority.NORMAL);
  const [selectedTaskId,setSelectedTaskId]=useState("");

  const plansQuery=useQuery(useCallback((signal:AbortSignal)=>
    successPages(pageToken=>api.customerSuccess.listSuccessPlans({
      page:{pageSize:100,pageToken},
      ...(accountId.trim()?{accountId:accountId.trim()}:{}),
    },{signal}),page=>page.plans),[accountId]));
  const plans=plansQuery.data?.records??[];
  const canWrite=plansQuery.data?.first.canWrite===true&&!plansQuery.busy&&!plansQuery.error;

  useEffect(()=>{
    const firstPlan=plans[0];
    if(!firstPlan){setSelectedPlanId("");return;}
    if(!plans.some(plan=>plan.planId===selectedPlanId))
      setSelectedPlanId(firstPlan.planId);
  },[plans,selectedPlanId]);

  const planQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlanId)return undefined;
    return api.customerSuccess.getSuccessPlan({planId:selectedPlanId},{signal});
  },[selectedPlanId]));
  const selectedPlan=planQuery.data?.plan;

  useEffect(()=>{
    if(!selectedPlan)return;
    setAccountId(selectedPlan.accountId);
    setPlanName(selectedPlan.name);
    setDesiredOutcome(selectedPlan.desiredOutcome);
    setOwnerIdentity(selectedPlan.ownerIdentity);
    setPlanStatus(selectedPlan.status);
    setRenewalDate(epochDayText(selectedPlan.renewalDateEpochDays));
    setRenewalStage(selectedPlan.renewalStage);
    setRenewalRisk(selectedPlan.renewalRisk);
    setRenewalBlockers(selectedPlan.renewalBlockers.join("\n"));
    setRenewalNextAction(selectedPlan.renewalNextAction??"");
  },[selectedPlan?.planId,selectedPlan?.version]);

  // Child projections are keyed to the resolved parent, not the selector's
  // transient ID. This prevents a document reload from racing plan resolution
  // and cancelling the milestone read before React can commit its result.
  const milestonesQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlan)return undefined;
    return successPages(pageToken=>api.customerSuccess.listOnboardingMilestones({
      planId:selectedPlan.planId,page:{pageSize:100,pageToken}
    },{signal}),page=>page.milestones);
  },[selectedPlan?.planId]));
  const milestones=milestonesQuery.data?.records??[];
  const onboarding=milestonesQuery.data?.first.onboarding;

  useEffect(()=>{
    const firstMilestone=milestones[0];
    if(!firstMilestone){setSelectedMilestoneId("");return;}
    if(!milestones.some(item=>item.milestoneId===selectedMilestoneId))
      setSelectedMilestoneId(firstMilestone.milestoneId);
  },[milestones,selectedMilestoneId]);

  const healthQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlan)return undefined;
    return api.customerSuccess.listHealthSnapshots({
      accountId:selectedPlan.accountId,planId:selectedPlan.planId,
      page:{pageSize:25,pageToken:""}
    },{signal});
  },[selectedPlan?.accountId,selectedPlan?.planId]));
  const healthSnapshots=healthQuery.data?.snapshots??[];
  const latestHealth:HealthSnapshot|undefined=healthSnapshots[0];

  const readinessQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlan)return undefined;
    return api.customerSuccess.getRenewalReadiness({planId:selectedPlan.planId},{signal});
  },[selectedPlan?.planId]));
  const readiness=readinessQuery.data?.readiness;

  const historyQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlan)return undefined;
    return successPages(pageToken=>api.customerSuccess.listSuccessPlanHistory({
      planId:selectedPlan.planId,page:{pageSize:50,pageToken}
    },{signal}),page=>page.events);
  },[selectedPlan?.planId]));
  const history=historyQuery.data?.records??[];

  const tasksQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlan)return undefined;
    return successPages(pageToken=>api.customerSuccess.listAccountTasks({
      planId:selectedPlan.planId,page:{pageSize:50,pageToken}
    },{signal}),page=>page.tasks);
  },[selectedPlan?.planId]));
  const tasks=tasksQuery.data?.records??[];
  const completedTasks=tasksQuery.busy||tasksQuery.error?[]:tasks.filter(task=>task.status===TaskStatus.COMPLETED);
  const selectedMilestone=milestones.find(item=>item.milestoneId===selectedMilestoneId);
  const selectedTask=tasks.find(task=>task.taskId===selectedTaskId);

  const refreshSelected=useCallback(async()=>{
    await Promise.all([
      plansQuery.reload(),planQuery.reload(),milestonesQuery.reload(),
      healthQuery.reload(),readinessQuery.reload(),historyQuery.reload(),tasksQuery.reload()
    ]);
  },[plansQuery.reload,planQuery.reload,milestonesQuery.reload,healthQuery.reload,
    readinessQuery.reload,historyQuery.reload,tasksQuery.reload]);

  const planMutation=useMutation({
    storageKey:"crm.customer-success.plan.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.customerSuccess.getSuccessPlan({
        planId:resourceId,receiptIdempotencyKey:key
      },{signal})).confirmedMutation,
    refresh:async()=>{await refreshSelected();},
  });
  const milestoneMutation=useMutation({
    storageKey:"crm.customer-success.milestone.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.customerSuccess.getOnboardingMilestone({
        milestoneId:resourceId,receiptIdempotencyKey:key
      },{signal})).confirmedMutation,
    refresh:async()=>{await Promise.all([milestonesQuery.reload(),historyQuery.reload()]);},
  });
  const healthMutation=useMutation({
    storageKey:"crm.customer-success.health.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.customerSuccess.getHealthSnapshot({
        snapshotId:resourceId,receiptIdempotencyKey:key
      },{signal})).confirmedMutation,
    refresh:async()=>{await Promise.all([healthQuery.reload(),readinessQuery.reload()]);},
  });
  const taskMutation=useMutation({
    storageKey:"crm.customer-success.task.pending.v1",
    lookup:async({resourceId,key},signal)=>{
      const separator=resourceId.indexOf("|");
      if(separator<1)return undefined;
      const planId=resourceId.slice(0,separator);
      const taskId=resourceId.slice(separator+1);
      return (await api.customerSuccess.getAccountTask({
        planId,taskId,receiptIdempotencyKey:key
      },{signal})).confirmedMutation;
    },
    refresh:async()=>{await tasksQuery.reload();},
  });

  const createPlan=()=>{
    if(!canWrite||!accountId.trim()||!planName.trim()||!desiredOutcome.trim()||!ownerIdentity.trim())return;
    const planId=newId();
    const request={
      planId,accountId:accountId.trim(),name:planName.trim(),
      desiredOutcome:desiredOutcome.trim(),ownerIdentity:ownerIdentity.trim(),
      ...(epochDay(renewalDate)!==undefined?{renewalDateEpochDays:epochDay(renewalDate)}:{}),
      renewalStage,renewalRisk,
      renewalBlockers:renewalBlockers.split("\n").map(value=>value.trim()).filter(Boolean),
      ...(renewalNextAction.trim()?{renewalNextAction:renewalNextAction.trim()}:{}),
      precondition:{idempotencyKey:planMutation.key},
    };
    void planMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.createSuccessPlan,request,planId),
      async()=>{setSelectedPlanId(planId);await plansQuery.reload();}
    );
  };

  const updatePlan=()=>{
    if(!canWrite||!selectedPlan)return;
    const request={
      planId:selectedPlan.planId,expectedVersion:selectedPlan.version,
      name:planName.trim(),desiredOutcome:desiredOutcome.trim(),ownerIdentity:ownerIdentity.trim(),
      status:planStatus,
      ...(epochDay(renewalDate)!==undefined?{renewalDateEpochDays:epochDay(renewalDate)}:{}),
      renewalStage,renewalRisk,
      renewalBlockers:renewalBlockers.split("\n").map(value=>value.trim()).filter(Boolean),
      ...(renewalNextAction.trim()?{renewalNextAction:renewalNextAction.trim()}:{}),
      precondition:{idempotencyKey:planMutation.key,expectedVersion:selectedPlan.version},
    };
    void planMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.updateSuccessPlan,request,selectedPlan.planId),
      refreshSelected
    );
  };

  const createMilestone=()=>{
    if(!canWrite||!selectedPlanId||!milestoneTitle.trim()||!milestoneOwner.trim())return;
    const milestoneId=newId();
    const request={
      milestoneId,planId:selectedPlanId,title:milestoneTitle.trim(),
      ownerIdentity:milestoneOwner.trim(),
      ...(milestoneDue?{dueAt:timestamp(milestoneDue)}:{}),
      precondition:{idempotencyKey:milestoneMutation.key},
    };
    void milestoneMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.createOnboardingMilestone,request,milestoneId),
      async()=>{setMilestoneTitle("");await Promise.all([milestonesQuery.reload(),historyQuery.reload()]);}
    );
  };

  const updateMilestone=(command:OnboardingMilestoneCommand)=>{
    if(!canWrite||!selectedMilestone)return;
    const request={
      milestoneId:selectedMilestone.milestoneId,expectedVersion:selectedMilestone.version,
      title:selectedMilestone.title,ownerIdentity:selectedMilestone.ownerIdentity,
      ...(selectedMilestone.dueAt?{dueAt:selectedMilestone.dueAt}:{}),
      command,
      ...(milestoneReason.trim()?{reason:milestoneReason.trim()}:{}),
      ...(command===OnboardingMilestoneCommand.COMPLETE?{completionEvidence:milestoneEvidence}:{}),
      precondition:{idempotencyKey:milestoneMutation.key,expectedVersion:selectedMilestone.version},
    };
    void milestoneMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.updateOnboardingMilestone,request,selectedMilestone.milestoneId),
      async()=>{await Promise.all([milestonesQuery.reload(),historyQuery.reload()]);}
    );
  };

  const refreshHealth=()=>{
    if(!canWrite||!selectedPlan)return;
    const snapshotId=newId();
    const request={
      accountId:selectedPlan.accountId,planId:selectedPlan.planId,
      snapshotId,rubricVersion:"cs-health-v1",
      precondition:{idempotencyKey:healthMutation.key},
    };
    void healthMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.refreshHealth,request,snapshotId),
      async()=>{await Promise.all([healthQuery.reload(),readinessQuery.reload()]);}
    );
  };

  const createTask=()=>{
    if(!canWrite||!selectedPlanId||!taskSubject.trim()||!taskDue)return;
    const taskId=newId();
    const request={
      planId:selectedPlanId,taskId,subject:taskSubject.trim(),
      description:taskDescription.trim(),priority:taskPriority,dueAt:timestamp(taskDue),
      precondition:{idempotencyKey:taskMutation.key},
    };
    void taskMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.createFollowUpTask,request,selectedPlanId+"|"+taskId),
      async()=>{setTaskSubject("");setTaskDescription("");await tasksQuery.reload();}
    );
  };

  const updateTask=()=>{
    if(!canWrite||!selectedTask||!taskSubject.trim()||!taskDue)return;
    const request={
      planId:selectedPlanId,taskId:selectedTask.taskId,
      subject:taskSubject.trim(),description:taskDescription.trim(),
      priority:taskPriority,dueAt:timestamp(taskDue),
      precondition:{idempotencyKey:taskMutation.key,expectedVersion:selectedTask.version},
    };
    void taskMutation.runIntent(
      ()=>prepareMutation(api.customerSuccess.updateFollowUpTask,request,selectedPlanId+"|"+selectedTask.taskId),
      async()=>{await tasksQuery.reload();}
    );
  };

  const selectPlan=(id:string)=>{setSelectedPlanId(id);setSelectedTaskId("");setSelectedMilestoneId("");setMilestoneEvidence("");};
  const factors=latestHealth?.factors??[];
  const blockers=readiness?.blockers??[];

  return <>
    <PageHeader title="Успех клиента"
      description="Онбординг, планы успеха, объяснимое здоровье клиента и готовность к продлению."/>
    <Card title="Клиент и планы">
      <FormGrid>
        <AccountPicker label="Клиент" value={accountId} required={false} onSelect={id=>{selectPlan("");setAccountId(id);}}/>
        <SelectField label="План успеха" value={selectedPlanId} onChange={event=>selectPlan(event.target.value)}>
          <option value="">Выберите план</option>
          {plans.map(plan=><option key={plan.planId} value={plan.planId}>{plan.name} · {planStatusLabel(plan.status)}</option>)}
        </SelectField>
      </FormGrid>
      <QueryNotice query={plansQuery}/>
      {plans.length===0&&!plansQuery.busy?<p>Для выбранного клиента пока нет планов успеха.</p>:null}
    </Card>

    <CustomerSuccessRenewalQueue key={accountId} accountId={accountId} plan={selectedPlan} canWrite={canWrite} initialRecordId={accountId===initialAccountId?initialRenewalId:""}/>

    <Card title={selectedPlan?"План успеха":"Создать план успеха"}>
      <FormGrid>
        <TextField label="Название" value={planName} onChange={event=>setPlanName(event.target.value)}/>
        <TextField label="Ответственный identity" value={ownerIdentity} onChange={event=>setOwnerIdentity(event.target.value)}/>
        <TextField label="Желаемый результат" value={desiredOutcome} onChange={event=>setDesiredOutcome(event.target.value)}/>
        {selectedPlan?<SelectField label="Статус плана" value={String(planStatus)} onChange={event=>setPlanStatus(Number(event.target.value) as SuccessPlanStatus)}>
          <option value={SuccessPlanStatus.DRAFT}>Черновик</option>
          <option value={SuccessPlanStatus.ACTIVE}>Активен</option>
          <option value={SuccessPlanStatus.COMPLETED}>Завершён</option>
          <option value={SuccessPlanStatus.CANCELLED}>Отменён</option>
        </SelectField>:null}
        <TextField label="Дата продления (UTC)" value={renewalDate} onChange={event=>setRenewalDate(event.target.value)} />
        <SelectField label="Этап продления" value={String(renewalStage)} onChange={event=>setRenewalStage(Number(event.target.value) as RenewalStage)}>
          <option value={RenewalStage.UNSPECIFIED}>Не задан</option>
          <option value={RenewalStage.PLANNING}>Планирование</option>
          <option value={RenewalStage.REVIEW}>Проверка</option>
          <option value={RenewalStage.DECISION}>Решение</option>
          <option value={RenewalStage.RENEWED}>Продлено</option>
          <option value={RenewalStage.NOT_RENEWING}>Не продлевается</option>
        </SelectField>
        <SelectField label="Явно заданный риск продления" value={String(renewalRisk)} onChange={event=>setRenewalRisk(Number(event.target.value) as RenewalRisk)}>
          <option value={RenewalRisk.UNSPECIFIED}>Не оценён</option>
          <option value={RenewalRisk.NONE}>Нет известного риска</option>
          <option value={RenewalRisk.LOW}>Низкий</option>
          <option value={RenewalRisk.MEDIUM}>Средний</option>
          <option value={RenewalRisk.HIGH}>Высокий</option>
          <option value={RenewalRisk.CRITICAL}>Критический</option>
        </SelectField>
        <TextField label="Следующее действие по продлению" value={renewalNextAction} onChange={event=>setRenewalNextAction(event.target.value)}/>
      </FormGrid>
      <label>Блокеры продления, по одному на строку
        <textarea value={renewalBlockers} onChange={event=>setRenewalBlockers(event.target.value)} rows={3}/>
      </label>
      {canWrite?<div className="crm-actions">
        {selectedPlan?
          <Button disabled={planMutation.busy||planMutation.pending} onClick={updatePlan}>Сохранить план</Button>:
          <Button disabled={planMutation.busy||planMutation.pending||!accountId.trim()} onClick={createPlan}>Создать план</Button>}
      </div>:<p>Режим просмотра: изменение данных недоступно.</p>}
      <MutationNotice state={planMutation}/>
    </Card>

    {accountId.trim()?<CustomerSuccessReviews key={accountId.trim()} accountId={accountId.trim()} canWrite={canWrite} onTasksChanged={tasksQuery.reload} snapshotRevision={latestHealth?.snapshotId??""}/>:null}
    {selectedPlan?<>
      <Card title="Онбординг и контрольные этапы">
        <p>{onboardingStatusLabel(onboarding?.status)} · завершено {onboarding?.completedMilestones??0} из {onboarding?.totalMilestones??0}
          {" · "}{onboarding?.completionPercent??0}%</p>
        <p>Следующий срок: {dateText(onboarding?.nextDueAt)}</p>
        <QueryNotice query={milestonesQuery}/>
        {milestones.map(item=><div key={item.milestoneId} className="crm-record-row">
          <label><input type="radio" name="customer-success-milestone" checked={selectedMilestoneId===item.milestoneId}
            onChange={()=>{setSelectedMilestoneId(item.milestoneId);setMilestoneEvidence("");}}/>{" "}
            <strong>{item.title}</strong>{" · "}{milestoneStatusLabel(item.status)}{" · "}
            {item.ownerIdentity}{" · "}{dateText(item.dueAt)}
          </label>
          {item.completionEvidence?<p>Подтверждение: {item.completionEvidence}</p>:null}
          {item.lastReason?<p>Причина: {item.lastReason}</p>:null}
        </div>)}
        <FormGrid>
          <TextField label="Название контрольного этапа" value={milestoneTitle} onChange={event=>setMilestoneTitle(event.target.value)}/>
          <TextField label="Ответственный" value={milestoneOwner} onChange={event=>setMilestoneOwner(event.target.value)}/>
          <TextField label="Срок" value={milestoneDue} onChange={event=>setMilestoneDue(event.target.value)}/>
        </FormGrid>
        {canWrite?<Button disabled={milestoneMutation.busy||milestoneMutation.pending||!milestoneTitle.trim()||!milestoneOwner.trim()}
          onClick={createMilestone}>Добавить этап</Button>:null}
        {selectedMilestone&&canWrite?<>
          <FormGrid>
            <TextField label="Причина блокировки / отмены / повторного открытия" value={milestoneReason} onChange={event=>setMilestoneReason(event.target.value)}/>
            <SelectField label="Завершённая задача Activities — подтверждение" value={milestoneEvidence} onChange={event=>setMilestoneEvidence(event.target.value)}>
              <option value="">Выберите завершённую задачу</option>
              {completedTasks.map(task=><option key={task.taskId} value={task.taskId}>{task.subject} · {task.taskId}</option>)}
            </SelectField>
          </FormGrid>
          <p>Подтверждением может быть только завершённая задача Activities этого Account; текстовое описание не принимается.</p>
          <div className="crm-actions">
            {selectedMilestone.status===OnboardingMilestoneStatus.NOT_STARTED?
              <Button variant="secondary" disabled={milestoneMutation.busy||milestoneMutation.pending} onClick={()=>updateMilestone(OnboardingMilestoneCommand.START)}>Начать</Button>:null}
            {[OnboardingMilestoneStatus.NOT_STARTED,OnboardingMilestoneStatus.IN_PROGRESS].includes(selectedMilestone.status)?
              <Button variant="secondary" disabled={milestoneMutation.busy||milestoneMutation.pending||!milestoneReason.trim()} onClick={()=>updateMilestone(OnboardingMilestoneCommand.BLOCK)}>Заблокировать</Button>:null}
            {selectedMilestone.status===OnboardingMilestoneStatus.IN_PROGRESS?
              <Button variant="secondary" disabled={milestoneMutation.busy||milestoneMutation.pending||!completedTasks.some(task=>task.taskId===milestoneEvidence)} onClick={()=>updateMilestone(OnboardingMilestoneCommand.COMPLETE)}>Завершить с доказательством</Button>:null}
            {selectedMilestone.status===OnboardingMilestoneStatus.BLOCKED?
              <Button variant="secondary" disabled={milestoneMutation.busy||milestoneMutation.pending||!milestoneReason.trim()} onClick={()=>updateMilestone(OnboardingMilestoneCommand.REOPEN)}>Возобновить</Button>:null}
            {[OnboardingMilestoneStatus.NOT_STARTED,OnboardingMilestoneStatus.IN_PROGRESS,OnboardingMilestoneStatus.BLOCKED].includes(selectedMilestone.status)?
              <Button variant="secondary" disabled={milestoneMutation.busy||milestoneMutation.pending||!milestoneReason.trim()} onClick={()=>updateMilestone(OnboardingMilestoneCommand.CANCEL)}>Отменить этап</Button>:null}
          </div>
        </>:null}
        <MutationNotice state={milestoneMutation}/>
      </Card>

      <Card title="Customer Health Score">
        <div className="crm-health-score">
          <strong>{latestHealth?.score===undefined?"—":latestHealth.score+"/100"}</strong>
          <span>{healthBandLabel(latestHealth?.band)}</span>
          <span>{latestHealth?.status===HealthSnapshotStatus.INSUFFICIENT_DATA?"Недостаточно исходных данных":latestHealth?"Снимок полный":"Нет снимков"}</span>
        </div>
        {latestHealth?<>
          <p>Рубрика: {latestHealth.rubricVersion} · версия снимка {latestHealth.version}</p>
          <p>Пороги: хорошее здоровье ≥ {latestHealth.healthyThreshold}; наблюдение ≥ {latestHealth.watchThreshold}.</p>
          <h4>Факторы</h4>
          {factors.map(factor=><div key={factor.key} className="crm-record-row">
            <strong>{factor.key}</strong>{" · "}{factor.contribution}/{factor.maximum}
            <p>{factor.explanation}</p>
            <small>{factor.sourceOwner} · {factor.reasonCode}</small>
          </div>)}
          <h4>Использование услуг и подписок</h4>
          {latestHealth.inputs?.adoption?<>
            <p>Показатель использования: {latestHealth.inputs.adoption.usageCoveragePercent===undefined?"не определён":latestHealth.inputs.adoption.usageCoveragePercent+"%"} · {latestHealth.inputs.adoption.usedGrants} из {latestHealth.inputs.adoption.measuredGrants} измеряемых действующих прав использованы.</p>
            <p>Формула {latestHealth.inputs.adoption.formulaVersion}: доля прав с положительным учтённым использованием в действующем периоде. Не влияет на cs-health-v1 и не подтверждает право на будущую услугу.</p>
            {!latestHealth.inputs.adoption.complete&&<p>Источники неполны. Отсутствие данных не означает нулевое использование.</p>}
            {latestHealth.inputs.adoption.subscriptions.map(sub=><details key={sub.subscriptionId}>
              <summary>{sub.planId} · v{sub.planVersion.toString()} · {sub.state} · {dateText(sub.periodStart)} — {dateText(sub.periodEnd)}</summary>
              <p><a href={"#contracts?accountId="+encodeURIComponent(latestHealth.accountId)+"&contractId="+encodeURIComponent(sub.contractId)}>Договор v{sub.contractVersion.toString()}</a> · Подписка {sub.subscriptionId} v{sub.version.toString()} · {dateText(sub.observedAt)}</p>
              {sub.grants.map(grant=><p key={grant.grantCode}>{grant.grantCode}: {grant.used?.toString()??"неизвестно"} / {grant.limit.toString()} {grant.unit}</p>)}
              <h5>История учтённых событий</h5>
              {sub.usage.map(event=><p key={event.subscriptionVersion.toString()} style={{overflowWrap:"anywhere"}}>
                {dateText(event.recordedAt)} · {event.grantCode} · {event.amount.toString()} {event.unit} · период с {dateText(event.periodStart)} · v{event.subscriptionVersion.toString()} · источник {event.sourceReference} · запрос {event.originalRequestId}
                {event.caseId&&<> · <a href={"#service?caseId="+encodeURIComponent(event.caseId)}>Обращение</a></>}
              </p>)}
              {!sub.historyComplete&&<p>История получена не полностью.</p>}
              {sub.historyComplete&&!sub.usage.length&&<p>Учтённых событий использования нет.</p>}
            </details>)}
            {!latestHealth.inputs.adoption.subscriptions.length&&<p>Нет подписок в снимке. Использование не измеряется.</p>}
          </>:<p>Исторический снимок не содержит данных использования.</p>}
          {latestHealth.inputs?.adoption?.retention&&<RetentionEvidencePanel key={latestHealth.snapshotId} accountId={latestHealth.accountId} retention={latestHealth.inputs.adoption.retention}/>}
          <h4>Причины и риски</h4>
          {latestHealth.reasonCodes.length?
            <ul>{latestHealth.reasonCodes.map(code=><li key={code}>{code}</li>)}</ul>:
            <p>Нет дополнительных причин риска.</p>}
          <details>
            <summary>Состав исходного снимка</summary>
            <p>Account version: {latestHealth.inputs?.accountVersion??"—"}; Customer360 version: {latestHealth.inputs?.customer360AccountVersion??"—"}.</p>
            <p>Support: {latestHealth.inputs?.supportCaseCount??0} cases / {latestHealth.inputs?.supportEventCount??0} events.</p>
            <p>Sales: {latestHealth.inputs?.salesDealCount??0} deals.</p>
            <p>Полнота: Support {latestHealth.inputs?.supportComplete?"OK":"неполно"}, Sales {latestHealth.inputs?.salesComplete?"OK":"неполно"}.</p>
            <ul>{latestHealth.sources.map(source=><li key={source.owner+":"+source.resourceId}>{source.owner} · {source.resourceId} · v{source.version} · {dateText(source.observedAt)}</li>)}</ul>
          </details>
        </>:<p>Снимок здоровья ещё не рассчитан.</p>}
        {canWrite?<Button disabled={healthMutation.busy||healthMutation.pending} onClick={refreshHealth}>Обновить Health Score</Button>:null}
        <MutationNotice state={healthMutation}/>
        <h4>История снимков</h4>
        {healthSnapshots.map(snapshot=><div key={snapshot.snapshotId} className="crm-record-row">
          <strong>{snapshot.score===undefined?"—":snapshot.score+"/100"}</strong>{" · "}
          {healthBandLabel(snapshot.band)}{" · "}{dateText(snapshot.createdAt)}{" · "}
          <code>{snapshot.snapshotId}</code>
          {snapshot.snapshotId!==latestHealth?.snapshotId&&snapshot.inputs?.adoption?.retention&&<details><summary>Исторический retention</summary><RetentionEvidencePanel accountId={snapshot.accountId} retention={snapshot.inputs.adoption.retention}/></details>}
        </div>)}
      </Card>

      <Card title="Renewal Readiness">
        <p><strong>{renewalLabel(readiness?.status)}</strong></p>
        <p>Дата: {readiness?.renewalDateEpochDays===undefined?"не задана":epochDayText(readiness.renewalDateEpochDays)}
          {" · "}{readiness?renewalStageLabel(readiness.stage):"—"}
          {" · "}{readiness?renewalRiskLabel(readiness.risk):"—"}</p>
        <p>Health Score: {readiness?.healthScore===undefined?"недостаточно данных":readiness.healthScore+"/100"}</p>
        <p>Следующее действие: {readiness?.nextAction??"не задано"}</p>
        {blockers.length?<><h4>Блокеры</h4><ul>{blockers.map((item,index)=><li key={item+index}>{item}</li>)}</ul></>:null}
        {readiness?.reasonCodes.length?<><h4>Причины статуса</h4><ul>{readiness.reasonCodes.map(code=><li key={code}>{code}</li>)}</ul></>:null}
        <QueryNotice query={readinessQuery}/>
      </Card>

      <Card title="Activities · задачи Account">
        <QueryNotice query={tasksQuery}/>
        {tasks.map(task=><div key={task.taskId} className="crm-record-row">
          <label><input type="radio" name="customer-success-task" checked={selectedTaskId===task.taskId}
            onChange={()=>{setSelectedTaskId(task.taskId);setTaskSubject(task.subject);setTaskDescription(task.description);setTaskPriority(task.priority);setTaskDue(timestampInput(task.dueAt));}}/>{" "}
            <strong>{task.subject}</strong>{" · "}{taskStatusLabel(task.status)}{" · "}{taskPriorityLabel(task.priority)}
          </label>
          <p>{task.description}</p>
          <small>Срок: {dateText(task.dueAt)} · версия {task.version}</small>
        </div>)}
        <FormGrid>
          <TextField label="Задача" value={taskSubject} onChange={event=>setTaskSubject(event.target.value)}/>
          <TextField label="Описание" value={taskDescription} onChange={event=>setTaskDescription(event.target.value)}/>
          <TextField label="Срок" value={taskDue} onChange={event=>setTaskDue(event.target.value)}/>
          <SelectField label="Приоритет" value={String(taskPriority)} onChange={event=>setTaskPriority(Number(event.target.value) as TaskPriority)}>
            <option value={TaskPriority.LOW}>Низкий</option>
            <option value={TaskPriority.NORMAL}>Обычный</option>
            <option value={TaskPriority.HIGH}>Высокий</option>
            <option value={TaskPriority.URGENT}>Срочный</option>
          </SelectField>
        </FormGrid>
        {canWrite?<div className="crm-actions">
          <Button disabled={taskMutation.busy||taskMutation.pending||!taskSubject.trim()||!taskDue}
            onClick={createTask}>Создать follow-up Task</Button>
          {selectedTask?<Button variant="secondary" disabled={taskMutation.busy||taskMutation.pending||!taskSubject.trim()||!taskDue}
            onClick={updateTask}>Обновить выбранную задачу</Button>:null}
        </div>:null}
        <p>Задачи создаются только отдельной командой пользователя. Обновление Health Score не создаёт задач или напоминаний.</p>
        <MutationNotice state={taskMutation}/>
      </Card>

      <Card title="История плана и контрольных этапов">
        <QueryNotice query={historyQuery}/>
        {history.map((event,index)=><div key={event.aggregateKind+":"+event.aggregateId+":"+event.version+":"+index} className="crm-record-row">
          <strong>{historyLabel(event)}</strong>
          <p>{event.aggregateKind==="plan"?event.plan?.name:event.milestone?.title}</p>
          <small>{event.actor} · {dateText(event.occurredAt)} · {event.aggregateId}</small>
        </div>)}
      </Card>
    </>:null}
  </>;
}

const retentionLabels:Readonly<Record<string,string>>={renewed:"Продлено",terminated:"Подписка прекращена",ended_unconfirmed:"Период закончился — результат не подтверждён",not_due:"Срок ещё не наступил",unactivated:"Не активировалась"};
function RetentionEvidencePanel({accountId,retention}:{accountId:string;retention:HealthRetentionEvidence}){
  const [from,setFrom]=useState("");
  const [to,setTo]=useState("");
  const valid=!from||!to||from<=to;
  const rows=valid?retention.periods.filter(period=>{
    const day=period.periodEnd?new Date(Number(period.periodEnd.seconds)*1000).toISOString().slice(0,10):"";
    return (!from||day>=from)&&(!to||day<=to);
  }):[];
  const renewed=rows.filter(p=>p.outcome==="renewed").length,terminated=rows.filter(p=>p.outcome==="terminated").length,unknown=rows.filter(p=>p.outcome==="ended_unconfirmed").length;
  const rate=valid&&retention.complete&&renewed+terminated>0?Math.floor(renewed*100/(renewed+terminated)):undefined;
  const stampKey=(value:HealthRetentionEvidence["periods"][number]["periodStart"])=>value?String(value.seconds)+":"+String(value.nanos):"";
  const categoryCounts=new Map<ChurnReasonCategory,number>();
  for(const period of rows.filter(p=>p.outcome==="terminated")){
    const categories=new Set(retention.churnSignals.filter(signal=>
      (signal.decision==="churned"||signal.decision==="not_renewing")&&
      signal.commercialPeriod?.subscriptionId===period.subscriptionId&&
      stampKey(signal.commercialPeriod.start)===stampKey(period.periodStart)&&
      stampKey(signal.commercialPeriod.end)===stampKey(period.periodEnd)
    ).map(signal=>signal.churnCategory));
    const category=retention.churnSignalsComplete&&categories.size===1?[...categories][0]??ChurnReasonCategory.UNSPECIFIED:ChurnReasonCategory.UNSPECIFIED;
    categoryCounts.set(category,(categoryCounts.get(category)??0)+1);
  }
  return <section aria-label="Retention и причины оттока">
    <h4>Retention и причины оттока</h4>
    <p>Формула {retention.formulaVersion}: продлённые периоды / (продлённые + прекращённые), только подтверждённые исходы, округление вниз. Не равно удержанию всех клиентов или оплате.</p>
    <FormGrid><TextField label="Окончание периода с (UTC)" type="date" value={from} onChange={event=>setFrom(event.target.value)}/><TextField label="Окончание периода по (UTC)" type="date" value={to} onChange={event=>setTo(event.target.value)}/></FormGrid>
    {!valid&&<p role="alert">Дата начала должна быть не позже даты окончания.</p>}
    <p>Доля подтверждённых исходов: {rate===undefined?"не определена":rate+"%"} · продлено {renewed} · прекращено {terminated} · окончание без подтверждения {unknown}</p>
    {!retention.complete&&<p>Источники неполны — доля не рассчитывается.</p>}
    <RetentionCohortTable evidence={retention} from={from} to={to}/>
    {rows.map(period=><details key={period.subscriptionId+":"+String(period.periodStart?.seconds)+":"+String(period.periodStart?.nanos)}>
      <summary>{retentionLabels[period.outcome]??period.outcome} · {dateText(period.periodStart)} — {dateText(period.periodEnd)}</summary>
      <p><a href={"#contracts?accountId="+encodeURIComponent(accountId)+"&contractId="+encodeURIComponent(period.contractId)}>Договор v{period.contractVersion.toString()}</a> · подписка {period.subscriptionId} v{period.subscriptionVersion.toString()}</p>
      {period.originalRequestId&&<p>Исходное событие v{period.outcomeVersion?.toString()} · {dateText(period.outcomeAt)} · запрос {period.originalRequestId}</p>}
    </details>)}
    {!rows.length&&<p>В выбранном диапазоне нет наблюдаемых периодов.</p>}
    <h5>Причины прекращения подписок в выбранном диапазоне</h5>
    <p>Один подтверждённый прекращённый период учитывается один раз. Без точной привязки, при конфликте причин или неполных источниках причина не классифицирована.</p>
    {categoryCounts.size>0?<ul>{[...categoryCounts].map(([category,count])=><li key={category}>{churnCategoryLabel(category)}: {count}</li>)}</ul>:<p>Нет подтверждённых прекращений.</p>}
    <h5>Документированные причины оттока/удержания</h5>
    {!retention.churnSignalsComplete&&<p>Список причин неполон.</p>}
    {retention.churnSignals.map(signal=><details key={signal.recordId}>
      <summary>{signal.decision} · {dateText(signal.recordedAt)} · {churnCategoryLabel(signal.churnCategory)} · {signal.reason}</summary>
      <p>{signal.evidence}</p><p>Координация {signal.recordId} · v{signal.version.toString()} · запрос {signal.originalRequestId}</p>
      {signal.commercialPeriod?<p>Подписка {signal.commercialPeriod.subscriptionId} · {dateText(signal.commercialPeriod.start)} — {dateText(signal.commercialPeriod.end)}</p>:<p>Нет точной договорной привязки — не учитывается как коммерческий исход.</p>}
    </details>)}
    {!retention.churnSignals.length&&<p>Документированных причин пока нет.</p>}
  </section>;
}
