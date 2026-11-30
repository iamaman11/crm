import {useCallback,useEffect,useState} from "react";
import {
  HealthBand,HealthSnapshotStatus,OnboardingMilestoneCommand,OnboardingMilestoneStatus,
  OnboardingStatus,RenewalReadinessStatus,RenewalRisk,RenewalStage,SuccessPlanStatus,TaskPriority,TaskStatus,
  StakeholderRole,CustomerReviewKind,RiskDecision
} from "@ultimate-crm/client/cloudflare";
import type {
  HealthSnapshot,CustomerSuccessHistoryEntry,CustomerReview,RiskPlaybook
} from "@ultimate-crm/client/cloudflare";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {api,dateText,newId,timestamp} from "./api";
import {
  MutationNotice,QueryNotice,prepareMutation,useMutation,useQuery
} from "./hooks";

function epochDay(value:string):number|undefined {
  if(!value)return undefined;
  const time=Date.parse(value+"T00:00:00Z");
  if(!Number.isFinite(time))throw Error("Некорректная дата продления.");
  return Math.floor(time/86_400_000);
}
function epochDayText(value:number|undefined):string {
  return value===undefined?"":new Date(value*86_400_000).toISOString().slice(0,10);
}
function timestampInput(value?:{seconds:bigint|number,nanos:number}):string {
  if(!value)return "";
  const date=new Date(Number(value.seconds)*1000+value.nanos/1_000_000);
  if(!Number.isFinite(date.getTime()))return "";
  const pad=(part:number)=>String(part).padStart(2,"0");
  return date.getFullYear()+"-"+pad(date.getMonth()+1)+"-"+pad(date.getDate())+
    "T"+pad(date.getHours())+":"+pad(date.getMinutes());
}
function planStatusLabel(value:SuccessPlanStatus):string {
  switch(value){
    case SuccessPlanStatus.DRAFT:return "Черновик";
    case SuccessPlanStatus.ACTIVE:return "Активен";
    case SuccessPlanStatus.COMPLETED:return "Завершён";
    case SuccessPlanStatus.CANCELLED:return "Отменён";
    default:return "Не задан";
  }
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
function renewalStageLabel(value:RenewalStage):string {
  switch(value){
    case RenewalStage.PLANNING:return "Планирование";
    case RenewalStage.REVIEW:return "Проверка";
    case RenewalStage.DECISION:return "Решение";
    case RenewalStage.RENEWED:return "Продлено";
    case RenewalStage.NOT_RENEWING:return "Не продлевается";
    default:return "Не задано";
  }
}
function renewalRiskLabel(value:RenewalRisk):string {
  switch(value){
    case RenewalRisk.NONE:return "Нет известного риска";
    case RenewalRisk.LOW:return "Низкий";
    case RenewalRisk.MEDIUM:return "Средний";
    case RenewalRisk.HIGH:return "Высокий";
    case RenewalRisk.CRITICAL:return "Критический";
    default:return "Не оценён";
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
  [StakeholderRole.EXECUTIVE_SPONSOR,"Executive sponsor"],
  [StakeholderRole.DECISION_MAKER,"Decision maker"],
  [StakeholderRole.CHAMPION,"Champion"],
  [StakeholderRole.TECHNICAL_OWNER,"Technical owner"],
  [StakeholderRole.FINANCE_CONTACT,"Finance contact"],
] as const;
const roleName=(role:StakeholderRole)=>reviewRoles.find(([value])=>value===role)?.[1]??"—";
const splitRefs=(value:string)=>value.split(/[,\n]/).map(item=>item.trim()).filter(Boolean);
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
  const [reviewKind,setReviewKind]=useState(CustomerReviewKind.BUSINESS_REVIEW);
  const [reviewAt,setReviewAt]=useState("");
  const [participants,setParticipants]=useState("");
  const [agenda,setAgenda]=useState("");
  const [outcomes,setOutcomes]=useState("");
  const [decisions,setDecisions]=useState("");
  const [risks,setRisks]=useState("");
  const [nextAction,setNextAction]=useState("");
  const [followUps,setFollowUps]=useState("");
  const [playbookId,setPlaybookId]=useState("");
  const [playbookTitle,setPlaybookTitle]=useState("");
  const [threshold,setThreshold]=useState("40");
  const [actionSubject,setActionSubject]=useState("");
  const [actionDescription,setActionDescription]=useState("");
  const [snapshotId,setSnapshotId]=useState("");
  const [evaluationPlaybook,setEvaluationPlaybook]=useState("");
  const accountQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.accounts.getAccount({accountId},{signal}),[accountId]));
  const mapsQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.customerSuccess.listStakeholderMaps({accountId,page:{pageSize:100}},{signal}),[accountId]));
  const reviewsQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.customerSuccess.listCustomerReviews({accountId,page:{pageSize:100}},{signal}),[accountId]));
  const playbooksQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.customerSuccess.listRiskPlaybooks({accountId,page:{pageSize:100}},{signal}),[accountId]));
  const snapshotsQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.customerSuccess.listHealthSnapshots({accountId,page:{pageSize:100}},{signal}),[accountId,snapshotRevision]));
  const evaluationsQuery=useQuery(useCallback((signal:AbortSignal)=>
    api.customerSuccess.listRiskEvaluations({accountId,page:{pageSize:100}},{signal}),[accountId]));
  const maps=mapsQuery.data?.maps??[];
  const currentMap=maps[0];
  const reviews=reviewsQuery.data?.reviews??[];
  const playbooks=playbooksQuery.data?.playbooks??[];
  const snapshots=snapshotsQuery.data?.snapshots??[];
  const evaluations=evaluationsQuery.data?.evaluations??[];
  const activeReviews=reviews.filter((entry,index)=>reviews.findIndex(item=>item.reviewId===entry.reviewId)===index);
  const activePlaybooks=playbooks.filter((entry,index)=>playbooks.findIndex(item=>item.playbookId===entry.playbookId)===index);
  const editingReview=activeReviews.find(item=>item.reviewId===reviewId);
  const editingPlaybook=activePlaybooks.find(item=>item.playbookId===playbookId);
  const selectedPlaybook=playbooks.find(item=>item.playbookId+"@"+item.version===evaluationPlaybook);
  const accountVersion=accountQuery.data?.account?.version;
  const writable=canWrite&&accountVersion!==undefined&&accountVersion>0n&&mapsQuery.data?.canWrite===true;
  const refresh=async()=>{
    await Promise.all([mapsQuery.reload(),reviewsQuery.reload(),playbooksQuery.reload(),evaluationsQuery.reload(),onTasksChanged()]);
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
    if(!writable||accountVersion===undefined)return;
    const previous=currentMap?.version??0n;
    const stakeholders=currentMap?.stakeholders.filter((_,index)=>index!==removeIndex)??[];
    const request={map:{accountId,accountVersion,version:previous+1n,
      stakeholders:removeIndex===undefined?[...stakeholders,{partyId:partyId.trim(),...(contactId.trim()?{contactPointId:contactId.trim()}:{}),role}]:stakeholders},
      precondition:precondition(previous)};
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.saveStakeholderMap,request,accountId),refresh);
  };
  const selectReview=(item:CustomerReview|undefined)=>{
    setReviewId(item?.reviewId??"");
    setReviewKind(item?.kind??CustomerReviewKind.BUSINESS_REVIEW);
    setReviewAt(timestampInput(item?.scheduledAt));
    setParticipants(item?.participantPartyIds.join(", ")??"");
    setAgenda(item?.agenda??"");setOutcomes(item?.outcomes??"");setDecisions(item?.decisions??"");
    setRisks(item?.risks??"");setNextAction(item?.nextAction??"");setFollowUps(item?.followUpTaskIds.join(", ")??"");
  };
  const saveReview=()=>{
    if(!writable||accountVersion===undefined)return;
    const id=editingReview?.reviewId??newId();
    const previous=editingReview?.version??0n;
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.saveCustomerReview,{
      review:{reviewId:id,accountId,accountVersion,version:previous+1n,kind:reviewKind,
        scheduledAt:timestamp(reviewAt),participantPartyIds:splitRefs(participants),agenda,outcomes,decisions,risks,nextAction,
        followUpTaskIds:splitRefs(followUps)},
      precondition:precondition(previous),
    },id),async()=>{setReviewId(id);await refresh();});
  };
  const selectPlaybook=(item:RiskPlaybook|undefined)=>{
    setPlaybookId(item?.playbookId??"");setPlaybookTitle(item?.title??"");
    setThreshold(String(item?.scoreAtOrBelow??40));setActionSubject(item?.actionSubject??"");
    setActionDescription(item?.actionDescription??"");
  };
  const savePlaybook=()=>{
    if(!writable||accountVersion===undefined)return;
    const id=editingPlaybook?.playbookId??newId();
    const previous=editingPlaybook?.version??0n;
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.saveRiskPlaybook,{
      playbook:{playbookId:id,accountId,accountVersion,version:previous+1n,title:playbookTitle,
        scoreAtOrBelow:Number(threshold),actionSubject,actionDescription},precondition:precondition(previous),
    },id),async()=>{setPlaybookId(id);await refresh();});
  };
  const evaluate=()=>{
    if(!writable||!selectedPlaybook||!snapshots.some(item=>item.snapshotId===snapshotId))return;
    void mutation.runIntent(()=>prepareMutation(api.customerSuccess.evaluateRiskPlaybook,{
      accountId,playbookId:selectedPlaybook.playbookId,playbookVersion:selectedPlaybook.version,snapshotId,
      precondition:precondition(0n),
    },snapshotId),refresh);
  };
  return <>
    <Card title="Stakeholder Maps">
      <p>Account: {accountId} · версия {accountVersion?.toString()??"—"}</p>
      <QueryNotice query={accountQuery}/><QueryNotice query={mapsQuery}/>
      <p>Отсутствующие роли: {currentMap?currentMap.missingRoles.map(roleName).join(", ")||"Все роли покрыты":reviewRoles.map(([,label])=>label).join(", ")}</p>
      {currentMap?.stakeholders.map((item,index)=><div className="crm-record-row" key={item.partyId+":"+item.role}>
        <strong>{roleName(item.role)}</strong> · Party {item.partyId} · ContactPoint {item.contactPointId??"—"}
        {writable?<Button variant="secondary" disabled={blocked} onClick={()=>saveMap(index)}>Удалить роль</Button>:null}
      </div>)}
      {writable?<><FormGrid>
        <TextField label="Stakeholder Party ID" value={partyId} onChange={event=>setPartyId(event.target.value)}/>
        <TextField label="Stakeholder ContactPoint ID" value={contactId} onChange={event=>setContactId(event.target.value)}/>
        <SelectField label="Stakeholder role" value={String(role)} onChange={event=>setRole(Number(event.target.value) as StakeholderRole)}>
          {reviewRoles.map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </SelectField>
      </FormGrid><Button disabled={blocked||!partyId.trim()} onClick={()=>saveMap()}>Добавить Stakeholder</Button></>:null}
      <details><summary>История Stakeholder Maps</summary>{maps.map(item=><div key={item.version.toString()} className="crm-record-row">
        <strong>v{item.version.toString()}</strong> · Account v{item.accountVersion.toString()}
        {item.stakeholders.map(entry=><p key={entry.partyId+":"+entry.role}>{roleName(entry.role)} · {entry.partyId} · {entry.contactPointId??"—"}</p>)}
      </div>)}</details>
    </Card>
    <Card title="Business Reviews и Touch Plans">
      <QueryNotice query={reviewsQuery}/>
      {activeReviews.map(item=><div className="crm-record-row" key={item.reviewId}>
        <strong>{item.agenda}</strong> · {item.kind===CustomerReviewKind.BUSINESS_REVIEW?"Business Review":"Touch Plan"} · v{item.version.toString()}
        <p>{dateText(item.scheduledAt)} · Участники: {item.participantPartyIds.join(", ")}</p>
        <p>Результаты: {item.outcomes} · Решения: {item.decisions} · Риски: {item.risks}</p>
        <p>Следующее действие: {item.nextAction} · Tasks: {item.followUpTaskIds.join(", ")}</p>
      </div>)}
      {writable?<><FormGrid>
        <SelectField label="Редактируемый Business Review" value={reviewId} onChange={event=>selectReview(activeReviews.find(item=>item.reviewId===event.target.value))}>
          <option value="">Новая запись</option>{activeReviews.map(item=><option key={item.reviewId} value={item.reviewId}>{item.agenda}</option>)}
        </SelectField>
        <SelectField label="Тип встречи" value={String(reviewKind)} disabled={!!editingReview} onChange={event=>setReviewKind(Number(event.target.value) as CustomerReviewKind)}>
          <option value={CustomerReviewKind.BUSINESS_REVIEW}>Business Review</option><option value={CustomerReviewKind.TOUCH_PLAN}>Touch Plan</option>
        </SelectField>
        <TextField label="Дата встречи" value={reviewAt} onChange={event=>setReviewAt(event.target.value)}/>
        <TextField label="Участники Party IDs" value={participants} onChange={event=>setParticipants(event.target.value)}/>
        <TextField label="Повестка" value={agenda} onChange={event=>setAgenda(event.target.value)}/>
        <TextField label="Результаты встречи" value={outcomes} onChange={event=>setOutcomes(event.target.value)}/>
        <TextField label="Решения встречи" value={decisions} onChange={event=>setDecisions(event.target.value)}/>
        <TextField label="Риски встречи" value={risks} onChange={event=>setRisks(event.target.value)}/>
        <TextField label="Следующее действие встречи" value={nextAction} onChange={event=>setNextAction(event.target.value)}/>
        <TextField label="Follow-up Task IDs" value={followUps} onChange={event=>setFollowUps(event.target.value)}/>
      </FormGrid><Button disabled={blocked||!agenda.trim()||!reviewAt||!participants.trim()||!nextAction.trim()} onClick={saveReview}>Сохранить Business Review</Button></>:null}
      <details><summary>История Business Reviews</summary>{reviews.map(item=><div key={item.reviewId+":"+item.version} className="crm-record-row">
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
      {writable?<><FormGrid>
        <SelectField label="Редактируемый Risk Playbook" value={playbookId} onChange={event=>selectPlaybook(activePlaybooks.find(item=>item.playbookId===event.target.value))}>
          <option value="">Новый playbook</option>{activePlaybooks.map(item=><option key={item.playbookId} value={item.playbookId}>{item.title}</option>)}
        </SelectField>
        <TextField label="Название Risk Playbook" value={playbookTitle} onChange={event=>setPlaybookTitle(event.target.value)}/>
        <TextField label="Порог Health Score" value={threshold} onChange={event=>setThreshold(event.target.value)}/>
        <TextField label="Название задачи риска" value={actionSubject} onChange={event=>setActionSubject(event.target.value)}/>
        <TextField label="Описание задачи риска" value={actionDescription} onChange={event=>setActionDescription(event.target.value)}/>
      </FormGrid><Button disabled={blocked||!playbookTitle.trim()||!actionSubject.trim()||!actionDescription.trim()||!/^\d+$/.test(threshold)||Number(threshold)>100} onClick={savePlaybook}>Утвердить Risk Playbook</Button>
      <FormGrid>
        <SelectField label="Версия Risk Playbook" value={evaluationPlaybook} onChange={event=>setEvaluationPlaybook(event.target.value)}>
          <option value="">Выберите версию</option>{playbooks.map(item=><option key={item.playbookId+"@"+item.version} value={item.playbookId+"@"+item.version}>{item.title} · v{item.version.toString()}</option>)}
        </SelectField>
        <SelectField label="Health snapshot для оценки" value={snapshotId} onChange={event=>setSnapshotId(event.target.value)}>
          <option value="">Выберите снимок</option>{snapshots.map(item=><option key={item.snapshotId} value={item.snapshotId}>{item.snapshotId} · {item.score??"—"}</option>)}
        </SelectField>
      </FormGrid><Button disabled={blocked||!selectedPlaybook||!snapshotId} onClick={evaluate}>Выполнить Risk Playbook</Button></>:null}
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

export function CustomerSuccessScreen({initialAccountId=""}:{initialAccountId?:string}={}) {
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

  const plansQuery=useQuery(useCallback(async(signal:AbortSignal)=>
    api.customerSuccess.listSuccessPlans({
      page:{pageSize:100,pageToken:""},
      ...(accountId.trim()?{accountId:accountId.trim()}:{}),
    },{signal}),[accountId]));
  const plans=plansQuery.data?.plans??[];
  const canWrite=plansQuery.data?.canWrite===true;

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
    return api.customerSuccess.listOnboardingMilestones({
      planId:selectedPlan.planId,page:{pageSize:100,pageToken:""}
    },{signal});
  },[selectedPlan?.planId]));
  const milestones=milestonesQuery.data?.milestones??[];
  const onboarding=milestonesQuery.data?.onboarding;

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
    return api.customerSuccess.listSuccessPlanHistory({
      planId:selectedPlan.planId,page:{pageSize:50,pageToken:""}
    },{signal});
  },[selectedPlan?.planId]));
  const history=historyQuery.data?.events??[];

  const tasksQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedPlan)return undefined;
    return api.customerSuccess.listAccountTasks({
      planId:selectedPlan.planId,page:{pageSize:50,pageToken:""}
    },{signal});
  },[selectedPlan?.planId]));
  const tasks=tasksQuery.data?.tasks??[];
  const completedTasks=tasks.filter(task=>task.status===TaskStatus.COMPLETED);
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
        <TextField label="Account ID" value={accountId} onChange={event=>setAccountId(event.target.value)}/>
        <SelectField label="План успеха" value={selectedPlanId} onChange={event=>selectPlan(event.target.value)}>
          <option value="">Выберите план</option>
          {plans.map(plan=><option key={plan.planId} value={plan.planId}>{plan.name} · {planStatusLabel(plan.status)}</option>)}
        </SelectField>
      </FormGrid>
      <QueryNotice query={plansQuery}/>
      {plans.length===0&&!plansQuery.busy?<p>Для выбранного Account пока нет планов успеха.</p>:null}
    </Card>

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
