import {useCallback,useEffect,useMemo,useState} from "react";
import {Button,Card,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import type {Party} from "@ultimate-crm/client/cloudflare";
import {MemberRole} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import styles from "./QualityScreen.module.css";
import {allMembers,humanMember} from "./memberCatalog";
import {partyHref,scopeHref} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";

export type DataQualityGovernanceClient=typeof api.dataQualityGovernance;
type RuleSet=NonNullable<Awaited<ReturnType<DataQualityGovernanceClient["getLatestPartyRuleSetVersion"]>>["ruleSetVersion"]>;
type Profile=NonNullable<Awaited<ReturnType<DataQualityGovernanceClient["getLatestPartyCompletenessProfileVersion"]>>["completenessProfileVersion"]>;
type RuleSetDefinition=NonNullable<Parameters<DataQualityGovernanceClient["publishPartyRuleSetVersion"]>[0]["definition"]>;
type ProfileDefinition=NonNullable<Parameters<DataQualityGovernanceClient["publishPartyCompletenessProfileVersion"]>[0]["definition"]>;
type FindingView=NonNullable<Awaited<ReturnType<DataQualityGovernanceClient["getDataQualityFinding"]>>["finding"]>;
const FindingStatus={OPEN:1,ACKNOWLEDGED:2,WAIVED:3,REMEDIATED:4} as const;
const Severity={INFO:1,WARNING:2,ERROR:3,CRITICAL:4} as const;
const SemanticVersionV1=1;
const statusLabel=(value:number)=>({
  [FindingStatus.OPEN]:"Открыто",
  [FindingStatus.ACKNOWLEDGED]:"Принято в работу",
  [FindingStatus.WAIVED]:"Снято с контроля",
  [FindingStatus.REMEDIATED]:"Исправлено",
  [0]:"Неизвестно",
}[value]??"Неизвестно");
const reasonLabel=(code:string|undefined)=>({
  DATA_QUALITY_PARTY_DISPLAY_NAME_TOO_SHORT:"Название короче установленного порога UTF-8.",
  DATA_QUALITY_PARTY_DISPLAY_NAME_PLACEHOLDER:"Название совпадает со служебной заглушкой."
} as Record<string,string>)[code??""]??(code||"Причина не сохранена");
const severityLabel=(value:number)=>({
  [Severity.INFO]:"Информация",
  [Severity.WARNING]:"Предупреждение",
  [Severity.ERROR]:"Ошибка",
  [Severity.CRITICAL]:"Критично",
  [0]:"Неизвестно",
}[value]??"Неизвестно");

export function QualityScreen({initialPartyId="",dataQuality}:{initialPartyId?:string;dataQuality:DataQualityGovernanceClient}) {
  const [jobId,setJobId]=useState("");
  const [evaluationBusy,setEvaluationBusy]=useState(false);
  const [statusFilter,setStatusFilter]=useState("");
  const [severityFilter,setSeverityFilter]=useState("");
  const [findingCursor,setFindingCursor]=useState("");
  const [assignedCursor,setAssignedCursor]=useState("");
  const [assignee,setAssignee]=useState("");
  const [waiverReason,setWaiverReason]=useState("");
  const [minimumNameBytes,setMinimumNameBytes]=useState("3");
  const [minimumWeight,setMinimumWeight]=useState("5000");
  const [placeholderWeight,setPlaceholderWeight]=useState("5000");
  useEffect(()=>{
    setJobId("");
    setFindingCursor("");
    setAssignedCursor("");
    setStatusFilter("");
    setSeverityFilter("");
  },[initialPartyId]);
  const party=useQuery(useCallback(async(signal:AbortSignal):Promise<Party|undefined>=>{
    if(!initialPartyId)return undefined;
    return (await api.partyRecords.getParty({partyId:initialPartyId},{signal})).party;
  },[initialPartyId]));
  const coverage=useQuery(useCallback(async(signal:AbortSignal)=>
    initialPartyId?api.dataQuality.evaluatePartyName({partyId:initialPartyId},{signal}):undefined,
    [initialPartyId]));
  const latestRules=useQuery(useCallback((signal:AbortSignal)=>
    dataQuality.getLatestPartyRuleSetVersion({}, {signal}),[dataQuality]));
  const latestProfile=useQuery(useCallback((signal:AbortSignal)=>
    dataQuality.getLatestPartyCompletenessProfileVersion({}, {signal}),[dataQuality]));
  const membership=useQuery(useCallback((signal:AbortSignal)=>
    api.members.getMyMembership({}, {signal}),[]));
  const roster=useQuery(useCallback((signal:AbortSignal)=>allMembers(signal),[]));
  const rules:RuleSet|undefined=latestRules.data?.ruleSetVersion;
  const profile:Profile|undefined=latestProfile.data?.completenessProfileVersion;
  const minimumRule=rules?.definition?.rules.find(rule=>rule.ruleKey==="party.name.minimum.3bytes");
  const minimumRuleBytes=minimumRule?.evaluator?.case==="displayNameMinUtf8Bytes"?
    minimumRule.evaluator.value?.minimumUtf8Bytes:undefined;
  const configuredMinimumWeight=profile?.definition?.components?.find(component=>component.componentKey==="party.name.minimum")?.weightBasisPoints;
  const configuredPlaceholderWeight=profile?.definition?.components?.find(component=>component.componentKey==="party.name.not_placeholder")?.weightBasisPoints;
  useEffect(()=>{
    if(minimumRuleBytes!==undefined)setMinimumNameBytes(String(minimumRuleBytes));
  },[minimumRuleBytes]);
  useEffect(()=>{
    if(configuredMinimumWeight!==undefined)setMinimumWeight(String(configuredMinimumWeight));
    if(configuredPlaceholderWeight!==undefined)setPlaceholderWeight(String(configuredPlaceholderWeight));
  },[configuredMinimumWeight,configuredPlaceholderWeight]);
  const minimumNameBytesValue=Number(minimumNameBytes);
  const minimumNameBytesValid=Number.isInteger(minimumNameBytesValue)&&minimumNameBytesValue>=1&&minimumNameBytesValue<=128;
  const minimumWeightValue=Number(minimumWeight);
  const placeholderWeightValue=Number(placeholderWeight);
  const profileWeightsValid=Number.isInteger(minimumWeightValue)&&Number.isInteger(placeholderWeightValue)&&
    minimumWeightValue>0&&placeholderWeightValue>0&&minimumWeightValue<=10000&&placeholderWeightValue<=10000&&
    minimumWeightValue+placeholderWeightValue===10000;
  const profileMatches=!!rules&&!!profile&&
    profile.definition?.ruleSetVersionRef?.ruleSetVersionId===rules.ruleSetVersionRef?.ruleSetVersionId;
  const actor=membership.data?.member?.email??"";
  const isAdmin=membership.data?.member?.role===MemberRole.ADMIN&&
    membership.data?.member?.active===true&&humanMember(actor);
  const admins=useMemo(()=> (roster.data??[]).filter(m=>m.active&&m.role===MemberRole.ADMIN&&humanMember(m.email)),[roster.data]);
  const findings=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!initialPartyId)return undefined;
    return dataQuality.listDataQualityFindingsByParty({
      partyId:initialPartyId,page:{pageSize:50,pageToken:findingCursor},
      ...(statusFilter?{status:Number(statusFilter) as number}:{}),
      ...(severityFilter?{severity:Number(severityFilter) as number}:{})
    },{signal});
  },[dataQuality,initialPartyId,statusFilter,severityFilter,findingCursor]));
  const assigned=useQuery(useCallback((signal:AbortSignal)=>
    dataQuality.listAssignedDataQualityFindings({page:{pageSize:50,pageToken:assignedCursor}},{signal}),
  [dataQuality,assignedCursor]));
  const job=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!initialPartyId)return undefined;
    return jobId?
      dataQuality.getPartyEvaluationJob({evaluationJobRef:{evaluationJobId:jobId},partyId:initialPartyId},{signal}):
      dataQuality.getPartyEvaluationJob({partyId:initialPartyId},{signal});
  },[dataQuality,jobId,initialPartyId]));
  const activeJobId=jobId||job.data?.evaluationJob?.evaluationJobRef?.evaluationJobId||"";
  const completeness=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!activeJobId)return undefined;
    return dataQuality.getPartyCompletenessResult({evaluationJobRef:{evaluationJobId:activeJobId}},{signal});
  },[dataQuality,activeJobId]));
  const refreshMutation=async(resourceId:string,key:string)=>{
    if(resourceId==="rule-set"){
      await latestRules.reload();
      await latestProfile.reload().catch(()=>undefined);
      return;
    }
    if(resourceId==="profile"){
      await latestProfile.reload();
      return;
    }
    if(resourceId.startsWith("evaluation:")){
      const partyId=resourceId.slice("evaluation:".length);
      const response=await dataQuality.getPartyEvaluationJob({partyId,receiptIdempotencyKey:key});
      const id=response.evaluationJob?.evaluationJobRef?.evaluationJobId??"";
      if(!id)throw Error("Подтверждённая оценка не содержит идентификатор задания.");
      if(initialPartyId===partyId)setJobId(id);
      await Promise.all([findings.reload(),assigned.reload()]);
      return;
    }
    if(resourceId.startsWith("finding:")){
      await Promise.all([findings.reload(),assigned.reload()]);
      return;
    }
    throw Error("Неизвестный тип операции Data Quality.");
  };
  const mutation=useMutation({
    storageKey:"crm.data-quality.pending.v1",
    lookup:async(marker,signal)=>{
      if(marker.resourceId==="rule-set")
        return (await dataQuality.getLatestPartyRuleSetVersion({receiptIdempotencyKey:marker.key},{signal})).confirmedMutation;
      if(marker.resourceId==="profile")
        return (await dataQuality.getLatestPartyCompletenessProfileVersion({receiptIdempotencyKey:marker.key},{signal})).confirmedMutation;
      if(marker.resourceId.startsWith("evaluation:")){
        const partyId=marker.resourceId.slice("evaluation:".length);
        return (await dataQuality.getPartyEvaluationJob({partyId,receiptIdempotencyKey:marker.key},{signal})).confirmedMutation;
      }
      if(marker.resourceId.startsWith("finding:")){
        const [,action,findingId]=marker.resourceId.split(":",3);
        if(!action||!findingId)return undefined;
        return (await dataQuality.getDataQualityFinding({
          findingRef:{findingId},receiptIdempotencyKey:marker.key
        },{signal})).confirmedMutation;
      }
      return undefined;
    },
    refresh:marker=>refreshMutation(marker.resourceId,marker.key)
  });
  const publishRules=()=>{
    if(!minimumNameBytesValid){
      mutation.reportError(Error("Минимальная длина должна быть целым числом от 1 до 128 байт."));
      return;
    }
    const definition:RuleSetDefinition={
      evaluatorSemanticVersion:SemanticVersionV1,
      rules:[
        {ruleKey:"party.name.minimum.3bytes",severity:Severity.WARNING,
          evaluator:{case:"displayNameMinUtf8Bytes",value:{minimumUtf8Bytes:minimumNameBytesValue}},
          title:"Название не короче "+minimumNameBytesValue+" байт",
          remediationGuidance:"Уточните настоящее название. Проверяется длина UTF-8, а не количество букв."},
        {ruleKey:"party.name.placeholder",severity:Severity.WARNING,
          evaluator:{case:"displayNamePlaceholderExactAsciiCasefold",value:{placeholderTokens:["unknown","n/a","tbd"]}},
          title:"Название не является заглушкой",
          remediationGuidance:"Замените точную заглушку unknown, n/a или tbd на настоящее название."}
      ]
    };
    void mutation.runIntent(()=>prepareMutation(dataQuality.publishPartyRuleSetVersion,{
      definition,precondition:{idempotencyKey:mutation.key}
    },"rule-set"),()=>refreshMutation("rule-set",mutation.key));
  };
  const publishProfile=()=>{
    const ruleSetId=rules?.ruleSetVersionRef?.ruleSetVersionId??"";
    if(!ruleSetId)return;
    if(!profileWeightsValid){
      mutation.reportError(Error("Сумма весов компонентов должна быть ровно 10000 bps."));
      return;
    }
    const definition:ProfileDefinition={
      completenessSemanticVersion:SemanticVersionV1,
      ruleSetVersionRef:{ruleSetVersionId:ruleSetId},
      components:[
        {componentKey:"party.name.minimum",ruleKey:"party.name.minimum.3bytes",weightBasisPoints:minimumWeightValue},
        {componentKey:"party.name.not_placeholder",ruleKey:"party.name.placeholder",weightBasisPoints:placeholderWeightValue}
      ]
    };
    void mutation.runIntent(()=>prepareMutation(dataQuality.publishPartyCompletenessProfileVersion,{
      definition,precondition:{idempotencyKey:mutation.key}
    },"profile"),()=>refreshMutation("profile",mutation.key));
  };
  const startEvaluation=()=>{
    const ruleSetId=rules?.ruleSetVersionRef?.ruleSetVersionId;
    const completenessProfileId=profile?.completenessProfileVersionRef?.completenessProfileVersionId;
    if(!party.data||!ruleSetId||!completenessProfileId||!profileMatches)return;
    if(evaluationBusy||mutation.busy||mutation.pending)return;
    setEvaluationBusy(true);
    const resourceId="evaluation:"+party.data.partyId;
    void mutation.runIntent(()=>prepareMutation(dataQuality.requestPartyEvaluation,{
      partyId:party.data!.partyId,
      ruleSetVersionRef:{ruleSetVersionId:ruleSetId},
      completenessProfileVersionRef:{completenessProfileVersionId:completenessProfileId},
      expectedPartyResourceVersion:party.data!.version,
      precondition:{idempotencyKey:mutation.key}
    },resourceId),()=>refreshMutation(resourceId,mutation.key))
      .finally(()=>setEvaluationBusy(false));
  };
  const assignFinding=(item:FindingView)=>{
    const finding=item.finding;
    if(!finding||!assignee)return;
    const resourceId="finding:assign:"+finding.findingRef!.findingId;
    void mutation.runIntent(()=>prepareMutation(dataQuality.assignDataQualityFinding,{
      findingRef:finding.findingRef!,assignedActorId:assignee,
      precondition:{idempotencyKey:mutation.key,expectedVersion:finding.resourceVersion}
    },resourceId),()=>refreshMutation(resourceId,mutation.key));
  };
  const acknowledge=(item:FindingView)=>{
    const finding=item.finding;
    const observationRef=item.currentObservation?.findingObservationRef;
    if(!finding||!observationRef)return;
    const resourceId="finding:acknowledge:"+finding.findingRef!.findingId;
    void mutation.runIntent(()=>prepareMutation(dataQuality.acknowledgeDataQualityFinding,{
      findingRef:finding.findingRef!,
      expectedCurrentObservationRef:observationRef,
      precondition:{idempotencyKey:mutation.key,expectedVersion:finding.resourceVersion}
    },resourceId),()=>refreshMutation(resourceId,mutation.key));
  };
  const waive=(item:FindingView)=>{
    const finding=item.finding;
    const observationRef=item.currentObservation?.findingObservationRef;
    if(!finding||!observationRef||!waiverReason.trim())return;
    const resourceId="finding:waive:"+finding.findingRef!.findingId;
    void mutation.runIntent(()=>prepareMutation(dataQuality.waiveDataQualityFinding,{
      findingRef:finding.findingRef!,
      expectedCurrentObservationRef:observationRef,
      reason:waiverReason.trim(),
      precondition:{idempotencyKey:mutation.key,expectedVersion:finding.resourceVersion}
    },resourceId),async()=>{setWaiverReason("");await refreshMutation(resourceId,mutation.key);});
  };
  const findingCard=(item:FindingView)=>{
    const finding=item.finding;
    if(!finding)return null;
    const isAssignedToMe=finding.assignedActorId===actor;
    const canSteward=isAdmin&&membership.data?.member?.active===true&&humanMember(actor)&&isAssignedToMe&&
      finding.status!==FindingStatus.REMEDIATED&&finding.status!==FindingStatus.WAIVED;
    return <Card key={finding.findingRef?.findingId} title={item.ruleTitle||finding.ruleKey}>
      <p className={styles.qualityMeta}>{severityLabel(finding.severity)} · {statusLabel(finding.status)} · версия Party {finding.evaluatedPartyResourceVersion.toString()}</p>
      <p>{reasonLabel(item.currentObservation?.reasonCode)}</p>
      <p>{item.remediationGuidance}</p>
      {finding.assignedActorId&&<p>Ответственный: <strong>{finding.assignedActorId}</strong></p>}
      {finding.waiverReason&&<p>Причина снятия: {finding.waiverReason}</p>}
      {finding.remediatedByRuleOutcomeId&&<p>Подтверждение исправления: {finding.remediatedByRuleOutcomeId}</p>}
      <p><a href={partyHref(finding.partyId)}>Открыть исходную Party</a></p>
      {isAdmin&&finding.status!==FindingStatus.REMEDIATED&&<div className={styles.qualityActions}>
        <SelectField label="Назначить активному Admin" value={finding.assignedActorId??""}
          onChange={event=>setAssignee(event.target.value)}>
          <option value="">Выберите сотрудника</option>
          {admins.map(member=><option key={member.email} value={member.email}>{member.email}</option>)}
        </SelectField>
        <Button variant="secondary" disabled={!assignee||mutation.busy||mutation.pending}
          onClick={()=>assignFinding(item)}>Назначить / переназначить</Button>
      </div>}
      {canSteward&&<div className={styles.qualityActions}>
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
    {initialPartyId&&<Card title="Текущее покрытие источников">
      <QueryNotice query={coverage}/>
      <Button variant="secondary" disabled={coverage.busy} onClick={()=>void coverage.reload()}>Обновить покрытие</Button>
      {coverage.data?.coverage&&<div>
        <p>Проверка источников на момент чтения, не оценка обязательности контактов и не доказательство личности.</p>
        <p>Имя: {coverage.data.coverage.nameProvenance==="authored"?"Авторство именованного источника установлено":
          coverage.data.coverage.nameProvenance==="observed"?"Значение наблюдалось источником":"Происхождение неизвестно"}.
          {" "}<a href={partyHref(initialPartyId)}>Исходная карточка</a></p>
        {coverage.data.coverage.nameSourceIds.length>0&&<p>Источники имени: {coverage.data.coverage.nameSourceIds.join(", ")}</p>}
        <p>Тип участника: {coverage.data.coverage.kindProvenance==="authored"?"Авторство именованного источника установлено":
          coverage.data.coverage.kindProvenance==="observed"?"Значение наблюдалось источником":"Происхождение неизвестно"}.</p>
        {coverage.data.coverage.kindSourceIds.length>0&&<p>Источники типа: {coverage.data.coverage.kindSourceIds.join(", ")}</p>}
        <ul>{coverage.data.coverage.contacts.map(c=><li key={c.kind}>
          {({email:"Email",phone:"Телефон",postal:"Адрес",web:"Сайт",messaging:"Мессенджеры",social:"Профили соцсетей"} as Record<string,string>)[c.kind]??c.kind}:
          {" "}{({missing:"Нет записей",not_current:"Нет действующих контактов",unverified:"Не подтверждено",verified_available:"Есть подтверждённый контакт"} as Record<string,string>)[c.status]??"Неизвестно"}.
          {" "}Записано {c.recordedCount.toString()}, действующих {c.usableCount.toString()}, подтверждено {c.verifiedCount.toString()}.
        </li>)}</ul>
        <a href={scopeHref("contacts",initialPartyId)}>Открыть исходные контакты</a>
      </div>}
    </Card>}
    <section aria-label="Версии правил и полноты">
      <h2>Правила качества и профиль полноты</h2>
      <QueryNotice query={latestRules}/><QueryNotice query={latestProfile}/>
      {rules&&<p>Набор правил: <strong>{rules.ruleSetVersionRef?.ruleSetVersionId}</strong> · {rules.definition?.rules.length??0} правил.</p>}
      {profile&&<p>Профиль полноты: <strong>{profile.completenessProfileVersionRef?.completenessProfileVersionId}</strong> · {profile.definition?.components?.length??0} компонентов.</p>}
      {isAdmin&&<div className={styles.qualityActions}>
        <TextField label="Минимум UTF-8 байт в названии" type="number" min={1} max={128} step={1}
          value={minimumNameBytes} onChange={event=>setMinimumNameBytes(event.target.value)}/>
        <Button disabled={!minimumNameBytesValid||mutation.busy||mutation.pending} onClick={publishRules}>
          {rules?"Опубликовать новую версию правил":"Опубликовать базовый набор правил"}
        </Button>
      </div>}
      {isAdmin&&rules&&<div className={styles.qualityActions}>
        <TextField label="Вес правила длины (bps)" type="number" min={1} max={9999} step={1}
          value={minimumWeight} onChange={event=>setMinimumWeight(event.target.value)}/>
        <TextField label="Вес правила заглушки (bps)" type="number" min={1} max={9999} step={1}
          value={placeholderWeight} onChange={event=>setPlaceholderWeight(event.target.value)}/>
        <Button disabled={!profileWeightsValid||mutation.busy||mutation.pending} onClick={publishProfile}>
          {profileMatches?"Опубликовать новую версию профиля":"Опубликовать профиль полноты для текущих правил"}
        </Button>
        <p>Сумма весов компонентов должна составлять 10000 bps.</p>
      </div>}
      {rules&&profileMatches&&<p>Активная пара версий согласована. Публикация новых версий не меняет уже сохранённые оценки.</p>}
    </section>
    {initialPartyId&&<section aria-label="Оценка выбранной Party">
      <h2>Оценка участника</h2>
      <QueryNotice query={party}/>
      {party.data&&<p><strong>{party.data.displayName}</strong> · версия {party.data.version.toString()} · <a href={partyHref(party.data.partyId)}>Открыть Party</a></p>}
      <Button disabled={!isAdmin||!party.data||!profileMatches||evaluationBusy||mutation.busy||mutation.pending}
        onClick={startEvaluation}>{evaluationBusy?"Оцениваем…":"Выполнить оценку текущей версии Party"}</Button>
      {initialPartyId&&<QueryNotice query={job}/>}
      {activeJobId&&<><QueryNotice query={completeness}/>
        {job.data?.evaluationJob&&<p>
          Версии оценки: правила {job.data.evaluationJob.ruleSetVersionRef?.ruleSetVersionId??"—"} ·
          профиль {job.data.evaluationJob.completenessProfileVersionRef?.completenessProfileVersionId??"—"}
        </p>}
        {job.data?.evaluationJob?.evaluatedPartyResourceVersion!==undefined&&party.data&&
          (job.data.evaluationJob.evaluatedPartyResourceVersion!==party.data.version||
           (!!rules&&job.data.evaluationJob.ruleSetVersionRef?.ruleSetVersionId!==rules.ruleSetVersionRef?.ruleSetVersionId)||
           (!!profile&&job.data.evaluationJob.completenessProfileVersionRef?.completenessProfileVersionId!==profile.completenessProfileVersionRef?.completenessProfileVersionId))&&
          <p role="status">Последняя оценка относится к прежней версии Party, правил или профиля. Выполните повторную оценку.</p>}
        {completeness.data?.completenessResult&&<div className={styles.qualityScore}>
          <strong>Полнота: {(completeness.data.completenessResult.scoreBasisPoints/100).toFixed(2)}%</strong>
          <p>Версия Party: {completeness.data.completenessResult.evaluatedPartyResourceVersion.toString()} · профиль: {completeness.data.completenessResult.completenessProfileVersionRef?.completenessProfileVersionId}</p>
          <ul>{completeness.data.completenessResult.components.map(component=><li key={component.componentKey}>
            {component.componentKey}: начислено {component.awardedBasisPoints.toString()} bps · правило {component.ruleKey} · outcome {component.ruleOutcomeId}
          </li>)}</ul>
        </div>}
      </>}
    </section>}
    <section aria-label="Findings по выбранной Party">
      <h2>Findings</h2>
      {initialPartyId&&<>
        <div className={styles.qualityFilters}>
          <SelectField label="Статус" value={statusFilter} onChange={event=>{setStatusFilter(event.target.value);setFindingCursor("");}}>
            <option value="">Все статусы</option>
            <option value={FindingStatus.OPEN}>Открыто</option>
            <option value={FindingStatus.ACKNOWLEDGED}>Принято в работу</option>
            <option value={FindingStatus.WAIVED}>Снято с контроля</option>
            <option value={FindingStatus.REMEDIATED}>Исправлено</option>
          </SelectField>
          <SelectField label="Критичность" value={severityFilter} onChange={event=>{setSeverityFilter(event.target.value);setFindingCursor("");}}>
            <option value="">Любая</option>
            <option value={Severity.INFO}>Информация</option>
            <option value={Severity.WARNING}>Предупреждение</option>
            <option value={Severity.ERROR}>Ошибка</option>
            <option value={Severity.CRITICAL}>Критично</option>
          </SelectField>
        </div>
        <QueryNotice query={findings}/>
        {(findings.data?.findings??[]).map(findingCard)}
        <Paging next={findings.data?.pageInfo?.nextPageToken??""} busy={findings.busy}
          onFirst={()=>setFindingCursor("")} onNext={()=>setFindingCursor(findings.data?.pageInfo?.nextPageToken??"")}/>
        {!findings.busy&&!findings.error&&(findings.data?.findings.length??0)===0&&<p>Для выбранной Party нет findings по этому фильтру.</p>}
      </>}
      {!initialPartyId&&<p>Откройте раздел качества из карточки Party, чтобы увидеть её полноту и findings.</p>}
    </section>
    <section aria-label="Моя очередь stewardship">
      <h2>Назначенные мне findings</h2>
      <QueryNotice query={assigned}/>
      {(assigned.data?.findings??[]).map(findingCard)}
      <Paging next={assigned.data?.pageInfo?.nextPageToken??""} busy={assigned.busy}
        onFirst={()=>setAssignedCursor("")} onNext={()=>setAssignedCursor(assigned.data?.pageInfo?.nextPageToken??"")}/>
      {!assigned.busy&&!assigned.error&&(assigned.data?.findings.length??0)===0&&<p>На вас не назначены findings.</p>}
    </section>
    <MutationNotice state={mutation}/>
  </>;
}
