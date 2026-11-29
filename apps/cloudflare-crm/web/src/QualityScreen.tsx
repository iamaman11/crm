import {useCallback,useMemo,useState} from "react";
import type {Client} from "@connectrpc/connect";
import {Button,Card,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import type {Party} from "@ultimate-crm/client/cloudflare";
import {
  DataQualityFindingStatus,MemberRole,PartyCompletenessSemanticVersion,
  PartyQualityEvaluatorSemanticVersion,QualitySeverity
} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import styles from "./QualityScreen.module.css";
import {DataQualityDefinitionService,DataQualityEvaluationService,DataQualityFindingService} from "../../../../packages/client/gen/crm/data_quality/v3/quality_pb.js";
import {allMembers,humanMember} from "./memberCatalog";
import {partyHref} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

type DataQualityGovernanceClient = Client<typeof DataQualityDefinitionService> &
  Client<typeof DataQualityEvaluationService> & Client<typeof DataQualityFindingService>;
type RuleSet = Awaited<ReturnType<DataQualityGovernanceClient["getLatestPartyRuleSetVersion"]>>["ruleSetVersion"];
type Profile = Awaited<ReturnType<DataQualityGovernanceClient["getLatestPartyCompletenessProfileVersion"]>>["completenessProfileVersion"];
type FindingView = Awaited<ReturnType<DataQualityGovernanceClient["listDataQualityFindingsByParty"]>>["findings"][number];

const statusLabel=(value:DataQualityFindingStatus)=>({
  [DataQualityFindingStatus.OPEN]:"Открыто",
  [DataQualityFindingStatus.ACKNOWLEDGED]:"Принято в работу",
  [DataQualityFindingStatus.WAIVED]:"Снято с контроля",
  [DataQualityFindingStatus.REMEDIATED]:"Исправлено",
  [DataQualityFindingStatus.UNSPECIFIED]:"Неизвестно",
}[value]??"Неизвестно");
const severityLabel=(value:QualitySeverity)=>({
  [QualitySeverity.INFO]:"Информация",
  [QualitySeverity.WARNING]:"Предупреждение",
  [QualitySeverity.ERROR]:"Ошибка",
  [QualitySeverity.CRITICAL]:"Критично",
  [QualitySeverity.UNSPECIFIED]:"Неизвестно",
}[value]??"Неизвестно");

export function QualityScreen({initialPartyId="",dataQuality}:{initialPartyId?:string;dataQuality:DataQualityGovernanceClient}) {
  const [jobId,setJobId]=useState("");
  const [evaluationBusy,setEvaluationBusy]=useState(false);
  const [statusFilter,setStatusFilter]=useState("");
  const [severityFilter,setSeverityFilter]=useState("");
  const [assignee,setAssignee]=useState("");
  const [waiverReason,setWaiverReason]=useState("");
  const mutation=useMutation();
  const party=useQuery(useCallback(async(signal:AbortSignal):Promise<Party|undefined>=>{
    if(!initialPartyId)return undefined;
    return (await api.partyRecords.getParty({partyId:initialPartyId},{signal})).party;
  },[initialPartyId]));
  const latestRules=useQuery(useCallback((signal:AbortSignal)=>
    dataQuality.getLatestPartyRuleSetVersion({}, {signal}),[dataQuality]));
  const latestProfile=useQuery(useCallback((signal:AbortSignal)=>
    api.dataQualityGovernance.getLatestPartyCompletenessProfileVersion({}, {signal}),[]));
  const membership=useQuery(useCallback((signal:AbortSignal)=>
    api.members.getMyMembership({}, {signal}),[]));
  const roster=useQuery(useCallback((signal:AbortSignal)=>allMembers(signal),[]));
  const rules:RuleSet|undefined=latestRules.data?.ruleSetVersion;
  const profile:Profile|undefined=latestProfile.data?.completenessProfileVersion;
  const profileMatches=!!rules&&!!profile&&
    profile.definition?.ruleSetVersionRef?.ruleSetVersionId===rules.ruleSetVersionRef?.ruleSetVersionId;
  const isAdmin=membership.data?.member?.role===MemberRole.ADMIN;
  const actor=membership.data?.member?.email??"";
  const admins=useMemo(()=> (roster.data??[]).filter(m=>m.active&&m.role===MemberRole.ADMIN&&humanMember(m.email)),[roster.data]);
  const findings=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!initialPartyId)return undefined;
    return api.dataQualityGovernance.listDataQualityFindingsByParty({
      partyId:initialPartyId,page:{pageSize:50,pageToken:""},
      ...(statusFilter?{status:Number(statusFilter) as DataQualityFindingStatus}:{}),
      ...(severityFilter?{severity:Number(severityFilter) as QualitySeverity}:{})
    },{signal});
  },[dataQuality,initialPartyId,statusFilter,severityFilter]));
  const assigned=useQuery(useCallback((signal:AbortSignal)=>
    api.dataQualityGovernance.listAssignedDataQualityFindings({page:{pageSize:50,pageToken:""}},{signal}),[]));
  const completeness=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!jobId)return undefined;
    return api.dataQualityGovernance.getPartyCompletenessResult({evaluationJobRef:{evaluationJobId:jobId}},{signal});
  },[dataQuality,jobId]));
  const job=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!jobId)return undefined;
    return api.dataQualityGovernance.getPartyEvaluationJob({evaluationJobRef:{evaluationJobId:jobId}},{signal});
  },[jobId]));
  const publishRules=()=>{
    void mutation.runIntent(()=>prepareMutation(api.dataQualityGovernance.publishPartyRuleSetVersion,{
      definition:{
        evaluatorSemanticVersion:PartyQualityEvaluatorSemanticVersion.V1,
        rules:[
          {ruleKey:"party.name.minimum.3bytes",severity:QualitySeverity.WARNING,
            evaluator:{case:"displayNameMinUtf8Bytes",value:{minimumUtf8Bytes:3}},
            title:"Название содержит не менее 3 байт UTF-8",
            remediationGuidance:"Уточните короткое название. Проверяется длина UTF-8, а не количество букв."},
          {ruleKey:"party.name.placeholder",severity:QualitySeverity.WARNING,
            evaluator:{case:"displayNamePlaceholderExactAsciiCasefold",value:{placeholderTokens:["unknown","n/a","tbd"]}},
            title:"Название не является служебной заглушкой",
            remediationGuidance:"Замените точную заглушку unknown, n/a или tbd на настоящее название."}
        ]
      },
      precondition:{idempotencyKey:mutation.key}
    },newId()),async()=>{await latestRules.reload();await latestProfile.reload();});
  };
  const publishProfile=()=>{
    const ruleSetId=rules?.ruleSetVersionRef?.ruleSetVersionId??"";
    if(!ruleSetId)return;
    void mutation.runIntent(()=>prepareMutation(api.dataQualityGovernance.publishPartyCompletenessProfileVersion,{
      definition:{
        completenessSemanticVersion:PartyCompletenessSemanticVersion.V1,
        ruleSetVersionRef:{ruleSetVersionId:ruleSetId},
        components:[
          {componentKey:"party.name.minimum",ruleKey:"party.name.minimum.3bytes",weightBasisPoints:5000},
          {componentKey:"party.name.not_placeholder",ruleKey:"party.name.placeholder",weightBasisPoints:5000}
        ]
      },
      precondition:{idempotencyKey:mutation.key}
    },newId()),async()=>{await latestProfile.reload();});
  };
  const startEvaluation=async()=>{
    if(!party.data||!rules||!profileMatches)return;
    if(evaluationBusy||mutation.busy||mutation.pending)return;
    setEvaluationBusy(true);
    try{
      const response=await api.dataQualityGovernance.requestPartyEvaluation({
        partyId:party.data.partyId,
        ruleSetVersionRef:{ruleSetVersionId:rules.ruleSetVersionRef!.ruleSetVersionId},
        completenessProfileVersionRef:{completenessProfileVersionId:profile!.completenessProfileVersionRef!.completenessProfileVersionId},
        expectedPartyResourceVersion:party.data.version,
        precondition:{idempotencyKey:newId()}
      });
      const id=response.evaluationJob?.evaluationJobRef?.evaluationJobId??"";
      if(!id||!response.receipt||response.receipt.resourceVersion!==1n)
        throw Error("Оценка не подтверждена сохранённой квитанцией.");
      setJobId(id);
      await Promise.all([findings.reload(),assigned.reload()]);
    }catch(error){await mutation.reportError(error);}
    finally{setEvaluationBusy(false);}
  };
  const assignFinding=(item:FindingView)=>{
    const finding=item.finding;
    if(!finding||!assignee)return;
    void mutation.runIntent(()=>prepareMutation(api.dataQualityGovernance.assignDataQualityFinding,{
      findingRef:finding.findingRef!,assignedActorId:assignee,
      precondition:{idempotencyKey:mutation.key,expectedVersion:finding.resourceVersion}
    },finding.findingRef!.findingId),async()=>{await findings.reload();await assigned.reload();});
  };
  const acknowledge=(item:FindingView)=>{
    const finding=item.finding;
    if(!finding||!item.currentObservation)return;
    void mutation.runIntent(()=>prepareMutation(api.dataQualityGovernance.acknowledgeDataQualityFinding,{
      findingRef:finding.findingRef!,
      expectedCurrentObservationRef:item.currentObservation.findingObservationRef!,
      precondition:{idempotencyKey:mutation.key,expectedVersion:finding.resourceVersion}
    },finding.findingRef!.findingId),async()=>{await findings.reload();await assigned.reload();});
  };
  const waive=(item:FindingView)=>{
    const finding=item.finding;
    if(!finding||!item.currentObservation||!waiverReason.trim())return;
    void mutation.runIntent(()=>prepareMutation(api.dataQualityGovernance.waiveDataQualityFinding,{
      findingRef:finding.findingRef!,
      expectedCurrentObservationRef:item.currentObservation.findingObservationRef!,
      reason:waiverReason.trim(),
      precondition:{idempotencyKey:mutation.key,expectedVersion:finding.resourceVersion}
    },finding.findingRef!.findingId),async()=>{setWaiverReason("");await findings.reload();await assigned.reload();});
  };
  const findingCard=(item:FindingView)=>{
    const finding=item.finding;
    if(!finding)return null;
    const isAssignedToMe=finding.assignedActorId===actor;
    const canSteward=isAdmin&&membership.data?.member?.active===true&&humanMember(actor)&&isAssignedToMe&&finding.status!==DataQualityFindingStatus.REMEDIATED;
    return <Card key={finding.findingRef?.findingId} title={item.ruleTitle||finding.ruleKey}>
      <p className={styles.qualityMeta}>{severityLabel(finding.severity)} · {statusLabel(finding.status)} · версия Party {finding.evaluatedPartyResourceVersion.toString()}</p>
      <p>{item.currentObservation?.reasonCode??"Причина не сохранена"}</p>
      <p>{item.remediationGuidance}</p>
      {finding.assignedActorId&&<p>Ответственный: <strong>{finding.assignedActorId}</strong></p>}
      {finding.waiverReason&&<p>Причина снятия: {finding.waiverReason}</p>}
      {finding.remediatedByRuleOutcomeId&&<p>Подтверждение исправления: {finding.remediatedByRuleOutcomeId}</p>}
      <p><a href={partyHref(finding.partyId)}>Открыть исходную Party</a></p>
      {isAdmin&&finding.status!==DataQualityFindingStatus.REMEDIATED&&<div className={styles.qualityActions}>
        <SelectField label="Назначить активному Admin" value={finding.assignedActorId??""}
          onChange={event=>setAssignee(event.target.value)}>
          <option value="">Выберите сотрудника</option>
          {admins.map(member=><option key={member.email} value={member.email}>{member.email}</option>)}
        </SelectField>
        <Button variant="secondary" disabled={!assignee||mutation.busy||mutation.pending}
          onClick={()=>assignFinding(item)}>Назначить / переназначить</Button>
      </div>}
      {canSteward&&<div className="qualityActions">
        <Button variant="secondary" disabled={mutation.busy||mutation.pending}
          onClick={()=>acknowledge(item)}>Подтвердить работу</Button>
        <TextField label="Причина waiver" value={waiverReason} onChange={event=>setWaiverReason(event.target.value)}/>
        <Button variant="secondary" disabled={!waiverReason.trim()||mutation.busy||mutation.pending}
          onClick={()=>waive(item)}>Снять с контроля</Button>
      </div>}
    </Card>;
  };
  return <>
    <PageHeader title="Качество данных" description="Версионированные правила, полнота Party и очередь исправлений. Источник Party и список сотрудников принадлежат исходным владельцам."/>
    <section aria-label="Версии правил и полноты">
      <h2>Правила качества и профиль полноты</h2>
      <QueryNotice query={latestRules}/><QueryNotice query={latestProfile}/>
      {rules&&<p>Набор правил: <strong>{rules.ruleSetVersionRef?.ruleSetVersionId}</strong> · {rules.definition?.rules.length??0} правил.</p>}
      {profile&&<p>Профиль полноты: <strong>{profile.completenessProfileVersionRef?.completenessProfileVersionId}</strong> · {profile.definition?.components.length??0} компонентов.</p>}
      {isAdmin&&!rules&&<Button disabled={mutation.busy||mutation.pending} onClick={publishRules}>Опубликовать базовый набор правил</Button>}
      {isAdmin&&rules&&!profileMatches&&<Button disabled={mutation.busy||mutation.pending} onClick={publishProfile}>Опубликовать профиль полноты для текущих правил</Button>}
      {rules&&profileMatches&&<p>Активная пара версий согласована. Публикация новых версий не меняет уже сохранённые оценки.</p>}
    </section>
    {initialPartyId&&<section aria-label="Оценка выбранной Party">
      <h2>Оценка участника</h2>
      <QueryNotice query={party}/>
      {party.data&&<p><strong>{party.data.displayName}</strong> · версия {party.data.version.toString()} · <a href={partyHref(party.data.partyId)}>Открыть Party</a></p>}
      <Button disabled={!isAdmin||!party.data||!profileMatches||evaluationBusy||mutation.busy||mutation.pending}
        onClick={startEvaluation}>{evaluationBusy?"Оцениваем…":"Выполнить оценку текущей версии Party"}</Button>
      {jobId&&<><QueryNotice query={job}/><QueryNotice query={completeness}/>
        {completeness.data?.completenessResult&&<div className={styles.qualityScore}>
          <strong>Полнота: {(completeness.data.completenessResult.scoreBasisPoints/100).toFixed(2)}%</strong>
          <ul>{completeness.data.completenessResult.components.map(component=><li key={component.componentKey}>
            {component.componentKey}: {component.awardedBasisPoints.toString()} / 10000 bps
          </li>)}</ul>
        </div>}
      </>}
    </section>}
    <section aria-label="Findings по выбранной Party">
      <h2>Findings</h2>
      {initialPartyId&&<>
        <div className={styles.qualityFilters}>
          <SelectField label="Статус" value={statusFilter} onChange={event=>setStatusFilter(event.target.value)}>
            <option value="">Все статусы</option>
            <option value={DataQualityFindingStatus.OPEN}>Открыто</option>
            <option value={DataQualityFindingStatus.ACKNOWLEDGED}>Принято в работу</option>
            <option value={DataQualityFindingStatus.WAIVED}>Снято с контроля</option>
            <option value={DataQualityFindingStatus.REMEDIATED}>Исправлено</option>
          </SelectField>
          <SelectField label="Критичность" value={severityFilter} onChange={event=>setSeverityFilter(event.target.value)}>
            <option value="">Любая</option>
            <option value={QualitySeverity.INFO}>Информация</option>
            <option value={QualitySeverity.WARNING}>Предупреждение</option>
            <option value={QualitySeverity.ERROR}>Ошибка</option>
            <option value={QualitySeverity.CRITICAL}>Критично</option>
          </SelectField>
        </div>
        <QueryNotice query={findings}/>
        {(findings.data?.findings??[]).map(findingCard)}
        {!findings.busy&&!findings.error&&(findings.data?.findings.length??0)===0&&<p>Для выбранной Party нет findings по этому фильтру.</p>}
      </>}
      {!initialPartyId&&<p>Откройте раздел качества из карточки Party, чтобы увидеть её полноту и findings.</p>}
    </section>
    <section aria-label="Моя очередь stewardship">
      <h2>Назначенные мне findings</h2>
      <QueryNotice query={assigned}/>
      {(assigned.data?.findings??[]).map(findingCard)}
      {!assigned.busy&&!assigned.error&&(assigned.data?.findings.length??0)===0&&<p>На вас не назначены открытые findings.</p>}
    </section>
    <MutationNotice state={mutation}/>
  </>;
}
