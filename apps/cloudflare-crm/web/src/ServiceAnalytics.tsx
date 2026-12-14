import {useCallback,useState} from "react";
import {Button,Card,FormGrid,SelectField,TextField,ScrollTable} from "@ultimate-crm/ui";
import {CasePriority,CaseStatus,FeedbackEvidenceOutcome,FeedbackEvidenceSource,FeedbackMeasurement,ReportClockState,ReportObservationState} from "@ultimate-crm/client/cloudflare";
import type {Case,CaseFeedbackEvidence,FeedbackMeasurementSummary,FeedbackSurvey,Member,ReportClock,ReportClockSummary,ReportMilestone,ReportMilestoneSummary,SupportQueue} from "@ultimate-crm/client/cloudflare";
import {api,dateText,field} from "./api";
import {casePriorityLabels,caseStatusLabels} from "./businessPresentation";
import {enumValue} from "./enumFields";
import {serviceReportHref,validServiceReportSelection} from "./routes";
import type {ServiceReportSelection} from "./routes";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";

const statuses=[CaseStatus.OPEN,CaseStatus.IN_PROGRESS,CaseStatus.RESOLVED] as const;
const priorities=[CasePriority.LOW,CasePriority.NORMAL,CasePriority.HIGH,CasePriority.URGENT] as const;
const sources=[FeedbackEvidenceSource.CONTACT_NOTE,FeedbackEvidenceSource.DOCUMENT_REFERENCE,FeedbackEvidenceSource.STAFF_ATTESTATION] as const;
const outcomes=[FeedbackEvidenceOutcome.ANSWER,FeedbackEvidenceOutcome.NO_RESPONSE] as const;
const sourceLabel:Readonly<Record<number,string>>={
  [FeedbackEvidenceSource.CONTACT_NOTE]:"Запись контакта",
  [FeedbackEvidenceSource.DOCUMENT_REFERENCE]:"Документ",
  [FeedbackEvidenceSource.STAFF_ATTESTATION]:"Свидетельство сотрудника",
};
const measurementLabel:Readonly<Record<number,string>>={
  [FeedbackMeasurement.CSAT]:"CSAT (%)",[FeedbackMeasurement.NPS]:"NPS (п. п.)",[FeedbackMeasurement.CES]:"CES (среднее)",
};
const clockLabel:Readonly<Record<number,string>>={
  [ReportClockState.UNKNOWN]:"Неизвестно",[ReportClockState.RUNNING]:"Идёт",
  [ReportClockState.PAUSED]:"Пауза",[ReportClockState.COMPLETED]:"Завершено",
};
const observationLabel:Readonly<Record<number,string>>={
  [ReportObservationState.RECORDED]:"Зафиксировано",
  [ReportObservationState.OUTSIDE_INTERVAL]:"Вне периода",
  [ReportObservationState.UNKNOWN]:"Неизвестно",
  [ReportObservationState.NOT_APPLICABLE]:"Неприменимо",
};
const seconds=(value:bigint|number|undefined)=>value===undefined?"—":Number(value).toFixed(0)+" с";
const meanSeconds=(value:bigint|undefined)=>value===undefined?"—":(Number(value)/1000).toFixed(3)+" с";
const utc=(value:bigint)=>new Date(Number(value)*1000).toISOString();
const inputDate=(value:number)=>new Date(value).toISOString().slice(0,16);
function parseUtc(value:string):bigint {
  const ms=Date.parse(value+"Z");
  if(!Number.isFinite(ms))throw Error("Некорректная дата UTC");
  return BigInt(Math.floor(ms/1000));
}
function milestoneText(value:ReportMilestone|undefined){
  if(!value)return "Неизвестно";
  return (observationLabel[value.state]??"Неизвестно")+
    (value.occurredAtUnixSeconds===undefined?"":" · "+utc(value.occurredAtUnixSeconds))+
    " · календарное время "+seconds(value.wallSeconds)+" · рабочее время "+seconds(value.businessSeconds)+
    (value.breached===undefined?" · SLA неизвестен":value.breached?" · нарушение SLA":" · без нарушения SLA")+
    (value.caseEventVersion===undefined?"":" · событие обращения v"+value.caseEventVersion.toString())+
    (value.slaEventVersion===undefined?"":" · событие SLA v"+value.slaEventVersion.toString());
}
function clockText(value:ReportClock|undefined){
  if(!value)return "Неизвестно";
  return (clockLabel[value.state]??"Неизвестно")+
    (value.breached===undefined?" · нарушение неизвестно":value.breached?" · нарушен":" · не нарушен")+
    (value.slaVersion===undefined?"":" · SLA v"+value.slaVersion.toString());
}
function MilestoneSummary({title,value}:{title:string;value:ReportMilestoneSummary|undefined}){
  if(!value)return null;
  return <p>{title}: {value.samples} наблюдений, среднее календарное {meanSeconds(value.wallMeanMillis)}, рабочее {meanSeconds(value.businessMeanMillis)} ({value.slaSamples} наблюдений SLA, {value.slaBreached} нарушений, {value.slaUnknown} неизвестно); вне периода {value.outsideInterval}, неизвестно {value.unknown}, неприменимо {value.notApplicable}.</p>;
}
function ClockSummary({title,value}:{title:string;value:ReportClockSummary|undefined}){
  if(!value)return null;
  return <p>{title}: идёт {value.running}, пауза {value.paused}, завершено {value.completed}, неизвестно {value.unknown}; нарушено {value.breached}, не нарушено {value.notBreached}.</p>;
}
type Filter={from:string;to:string;queue:string;status:string;priority:string;assignee:string};
type Report=Awaited<ReturnType<typeof api.support.getServiceReport>>;
function sameScope(a:Report,b:Report){
  return a.completeScope&&b.completeScope&&a.cases.length===b.cases.length&&
    a.cases.every((row,i)=>{
      const other=b.cases[i];
      return other!==undefined&&row.caseId===other.caseId&&row.caseVersion===other.caseVersion&&
        row.firstPublicReplyVersion===other.firstPublicReplyVersion&&
        row.responseClock?.slaVersion===other.responseClock?.slaVersion&&
        row.resolutionClock?.slaVersion===other.resolutionClock?.slaVersion;
    });
}
function ServicePeriodComparison({current,previous}:{current:Report;previous:Report}){
  const a=current.summary,b=previous.summary;
  if(!a||!b||!sameScope(current,previous))return <p role="status">Сравнение недоступно: нужна полная неизменившаяся выборка обращений. Уточните очередь, статус или клиента и повторите отчёт.</p>;
  const metrics=[
    {label:"Первый внутренний ответ",current:a.firstResponse,previous:b.firstResponse},
    {label:"Первый опубликованный ответ",current:a.firstPublicResponse,previous:b.firstPublicResponse},
    {label:"Первое решение",current:a.firstResolution,previous:b.firstResolution},
  ];
  return <section aria-label="Сравнение периодов обращений">
    <h3>Сравнение периодов обращений</h3>
    <p>Предыдущий период: {utc(previous.fromUnixSeconds)} — {utc(previous.toUnixSeconds)}. Текущий: {utc(current.fromUnixSeconds)} — {utc(current.toUnixSeconds)}. Выборка: {a.cases} обращений с одинаковыми текущими версиями. Снимки прочитаны {utc(previous.capturedAtUnixSeconds)} и {utc(current.capturedAtUnixSeconds)}.</p>
    <p>Сравниваются только события в указанных интервалах. Текущий backlog, возраст и часы SLA не являются историческими показателями.</p>
    <ScrollTable label="Сравнение событий и SLA"><table><thead><tr><th>Событие</th><th>Наблюдения ранее / сейчас</th><th>Изменение числа</th><th>Нарушения / наблюдения SLA ранее</th><th>Нарушения / наблюдения SLA сейчас</th><th>Среднее рабочее время ранее / сейчас</th><th>Неизвестно ранее / сейчас</th></tr></thead><tbody>
      {metrics.map(m=><tr key={m.label}><th scope="row">{m.label}</th><td>{m.previous?.samples??"—"} / {m.current?.samples??"—"}</td><td>{m.previous&&m.current?m.current.samples-m.previous.samples:"—"}</td><td>{m.previous?.slaBreached??"—"} / {m.previous?.slaSamples??"—"}</td><td>{m.current?.slaBreached??"—"} / {m.current?.slaSamples??"—"}</td><td>{meanSeconds(m.previous?.businessMeanMillis)} / {meanSeconds(m.current?.businessMeanMillis)}</td><td>{m.previous?.unknown??"—"} / {m.current?.unknown??"—"}</td></tr>)}
      <tr><th scope="row">Повторно открытые обращения</th><td>{b.reopenedCases} / {a.reopenedCases}</td><td>{a.reopenedCases-b.reopenedCases}</td><td>—</td><td>—</td><td>—</td><td>—</td></tr>
    </tbody></table></ScrollTable>
  </section>;
}
export function ServiceAnalytics({queues,members,partyId,accountId,initial}:{queues:SupportQueue[];members:Member[];partyId:string;accountId:string;initial?:ServiceReportSelection|undefined}){
  const [filter,setFilter]=useState<Filter>(()=>initial??({from:inputDate(Date.now()-30*86400000),to:inputDate(Date.now()),queue:"",status:"",priority:"",assignee:""}));
  const [requested,setRequested]=useState<ServiceReportSelection|undefined>(initial);
  const [compare,setCompare]=useState(initial?.compare??false);
  const [cursor,setCursor]=useState("");
  const request=useCallback(async(signal:AbortSignal,previous:boolean)=>{
    if(!requested||previous&&!requested.compare)return undefined;
    const from=parseUtc(requested.from),to=parseUtc(requested.to);
    return api.support.getServiceReport({
      fromUnixSeconds:previous?from-(to-from):from,toUnixSeconds:previous?from:to,
      page:{pageSize:requested.compare?100:25,pageToken:previous?"":cursor},
      ...(requested.queue?{queueId:requested.queue}:{}),
      ...(requested.status?{status:enumValue(requested.status,statuses,"Статус")}:{}),
      ...(requested.priority?{priority:enumValue(requested.priority,priorities,"Приоритет")}:{}),
      ...(requested.assignee?{assigneeIdentity:requested.assignee}:{}),
      ...(partyId?{partyId}:{}),...(accountId?{accountId}:{}),
    },{signal});
  },[requested,cursor,partyId,accountId]);
  const query=useQuery(useCallback((signal:AbortSignal)=>request(signal,false),[request]));
  const baseline=useQuery(useCallback((signal:AbortSignal)=>request(signal,true),[request]));
  const set=(key:keyof Filter,value:string)=>setFilter(old=>({...old,[key]:value}));
  const queueName=(id:string)=>queues.find(q=>q.queueId===id)?.name??id;
  const report=query.data;
  const summary=report?.summary;
  return <section aria-label="Аналитика обращений" style={{overflowWrap:"anywhere"}}><Card title="Аналитика обращений">
    <p>Текущая очередь, статус и ответственный; возраст незакрытых обращений на момент отчёта. История первых ответа и решения за период [начало, конец), UTC; повторное открытие не заменяет первые события. Внутренний этап SLA и первый опубликованный ответ сотрудника учитываются отдельно; публикация не подтверждает внешнюю доставку. При отсутствии доказательства время неизвестно, а не равно нулю.</p>
    <form onSubmit={event=>{event.preventDefault();if(!validServiceReportSelection({...filter,compare}))return;setCursor("");setRequested({...filter,compare});}}>
      <FormGrid>
        <TextField label="Отчёт: начало UTC" type="datetime-local" value={filter.from} onChange={e=>set("from",e.target.value)} required/>
        <TextField label="Отчёт: конец UTC" type="datetime-local" value={filter.to} onChange={e=>set("to",e.target.value)} required/>
        <SelectField label="Отчёт: очередь" value={filter.queue} onChange={e=>set("queue",e.target.value)}><option value="">Все очереди</option>{queues.map(q=><option key={q.queueId} value={q.queueId}>{q.name}</option>)}</SelectField>
        <SelectField label="Отчёт: статус" value={filter.status} onChange={e=>set("status",e.target.value)}><option value="">Все статусы</option>{statuses.map(s=><option key={s} value={s}>{caseStatusLabels[s]}</option>)}</SelectField>
        <SelectField label="Отчёт: приоритет" value={filter.priority} onChange={e=>set("priority",e.target.value)}><option value="">Все приоритеты</option>{priorities.map(p=><option key={p} value={p}>{casePriorityLabels[p]}</option>)}</SelectField>
        <SelectField label="Отчёт: ответственный" value={filter.assignee} onChange={e=>set("assignee",e.target.value)}><option value="">Все ответственные</option>{members.map(m=><option key={m.email} value={m.email}>{m.email}</option>)}</SelectField>
      </FormGrid>
      <p><label><input type="checkbox" checked={compare} onChange={event=>setCompare(event.target.checked)}/> Сравнить события с предшествующим периодом той же длительности</label></p>
      <Button type="submit" disabled={query.busy||baseline.busy||!validServiceReportSelection({...filter,compare})}>Сформировать отчёт</Button>
    </form>
    <QueryNotice query={query}/>{requested?.compare&&<QueryNotice query={baseline}/>}
    {report&&!query.stale&&!query.error&&summary&&<>
      {requested&&<p><a href={serviceReportHref(partyId,accountId,requested)}>Постоянная ссылка на фильтр обращений</a> · текущие права и источники проверяются заново.</p>}
      <p>Снимок: {utc(report.capturedAtUnixSeconds)}. Период: {utc(report.fromUnixSeconds)} — {utc(report.toUnixSeconds)}.</p>
      <p>{report.completeScope?"Полный результат выбранной области":"Частичный результат: показатели только для текущей страницы, не итог всей области"}.</p>
      <p>Обращений: {summary.cases} · Backlog: {summary.backlog} · Решено: {summary.resolved} · Повторно открыто за период: {summary.reopenedCases}.</p>
      <p>Средний возраст backlog: {meanSeconds(summary.ageMeanMillis)} ({summary.ageSamples} наблюдений, {summary.ageUnknown} неизвестно).</p>
      <MilestoneSummary title="Внутренний этап ответа" value={summary.firstResponse}/><MilestoneSummary title="Первый опубликованный ответ" value={summary.firstPublicResponse}/><MilestoneSummary title="Первое решение" value={summary.firstResolution}/>
      <ClockSummary title="Внутренний SLA ответа" value={summary.responseClock}/><ClockSummary title="Текущий SLA решения" value={summary.resolutionClock}/>
      {requested?.compare&&baseline.data&&!baseline.stale&&!baseline.error&&
        baseline.data.toUnixSeconds===report.fromUnixSeconds&&
        baseline.data.fromUnixSeconds===report.fromUnixSeconds-(report.toUnixSeconds-report.fromUnixSeconds)&&
        <ServicePeriodComparison current={report} previous={baseline.data}/>}
      <h3>Backlog по текущему назначению</h3>
      {summary.groups.map(g=><p key={JSON.stringify([g.queueId,g.assigneeIdentity,g.status,g.priority])}>{queueName(g.queueId)} · {g.assigneeIdentity??"Не назначен"} · {caseStatusLabels[g.status]} · {casePriorityLabels[g.priority]}: {g.count}</p>)}
      <h3>Источники показателей</h3>
      {report.cases.map(c=><div key={c.caseId}>
        <p><a href={"#service?caseId="+encodeURIComponent(c.caseId)}>Источник: {c.subject}</a> · v{c.caseVersion.toString()} · {queueName(c.queueId)} · {c.assigneeIdentity??"Не назначен"} · {caseStatusLabels[c.status]} · {casePriorityLabels[c.priority]} · возраст {seconds(c.ageSeconds)}</p>
        <p>Внутренний этап ответа: {milestoneText(c.firstResponse)}</p>
        <p>Первый опубликованный ответ: {milestoneText(c.firstPublicResponse)}{c.firstPublicReplyVersion===undefined?"":" · ответ v"+c.firstPublicReplyVersion.toString()}</p>
        <p>Первое решение: {milestoneText(c.firstResolution)} · повторное открытие в периоде: {c.reopenedInInterval?"да":"нет"}</p>
        <p>Внутренний SLA ответа: {clockText(c.responseClock)} · SLA решения: {clockText(c.resolutionClock)}</p>
      </div>)}
      <Paging next={report.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(report.pageInfo?.nextPageToken??"")}/>
    </>}
  </Card></section>;
}
function FeedbackMetric({value}:{value:FeedbackMeasurementSummary}){
  return <p>{measurementLabel[value.measurement]??"Неизвестная метрика"}: {value.metricMilli===undefined?"—":(Number(value.metricMilli)/1000).toFixed(1)} · ответов {value.responses} из {value.attempts} документированных попыток; без ответа {value.noResponse}.</p>;
}
function FeedbackRecord({value}:{value:CaseFeedbackEvidence}){
  return <div><p>{value.reference} · {value.surveyId} v{value.surveyVersion.toString()} · запись v{value.version.toString()} · обращение v{value.caseVersion.toString()} · {measurementLabel[value.measurement]} · {sourceLabel[value.source]} · {value.outcome===FeedbackEvidenceOutcome.NO_RESPONSE?"Без ответа":"Оценка "+String(value.score)}</p>
    <p>{value.evidence} · {value.actor} · {dateText(value.occurredAt)} · {value.requestId}</p>{value.correction&&<p>Причина исправления: {value.correction}</p>}</div>;
}
export function CaseFeedbackEvidencePanel({record,surveys,parentLocked}:{record:Case;surveys:FeedbackSurvey[];parentLocked:boolean}){
  const caseId=record.caseId;
  const [cursor,setCursor]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const [edit,setEdit]=useState<CaseFeedbackEvidence>();
  const [outcome,setOutcome]=useState<FeedbackEvidenceOutcome>(FeedbackEvidenceOutcome.ANSWER);
  const query=useQuery(useCallback((signal:AbortSignal)=>api.supportDepth.listCaseFeedbackEvidence({caseId,page:{pageSize:25,pageToken:cursor}},{signal}),[caseId,cursor,record.version]));
  const history=useQuery(useCallback((signal:AbortSignal)=>api.supportDepth.listCaseFeedbackEvidence({caseId,includeHistory:true,page:{pageSize:25,pageToken:historyCursor}},{signal}),[caseId,historyCursor,record.version]));
  const refresh=async()=>{setEdit(undefined);setOutcome(FeedbackEvidenceOutcome.ANSWER);await Promise.all([query.reload(),history.reload()]);};
  const mutation=useMutation({storageKey:"crm.support.feedback.evidence.pending.v1."+caseId,
    lookup:async({resourceId,key},signal)=>(await api.supportDepth.getCaseDepthReceipt({resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh,
  });
  const canWrite=query.data?.canWrite===true&&!query.stale&&record.status===CaseStatus.RESOLVED;
  const locked=parentLocked||mutation.busy||mutation.pending||query.stale;
  return <section aria-label="Документированная обратная связь" style={{overflowWrap:"anywhere"}}>
    <h4>Документированная обратная связь</h4>
    <p>Сотрудник фиксирует источник. Это не подтверждённая идентификация клиента и не автоматическая отправка опроса. Отсутствие ответа не является оценкой.</p>
    <QueryNotice query={query}/><MutationNotice state={mutation}/>
    {query.data&&!query.stale&&<>
      <p>{query.data.completeScope?"Полный результат обращения":"Метрики только текущей страницы"}.</p>
      <section aria-label="Текущие показатели обратной связи">{query.data.summary.map(s=><FeedbackMetric key={s.measurement} value={s}/>)}</section>
      <section aria-label="Текущие свидетельства">{query.data.records.map(f=><div key={JSON.stringify([f.surveyId,f.reference])}>
        <FeedbackRecord value={f}/>
        {canWrite&&<Button variant="secondary" disabled={locked} onClick={()=>{mutation.changed();setEdit(f);setOutcome(f.outcome);}}>Исправить {f.reference}</Button>}
      </div>)}</section>
      <Paging next={query.data.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    </>}
    {canWrite&&<form key={edit?.requestId??"new"} onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const survey=edit?undefined:surveys.find(s=>s.surveyId===field(data,"survey"));
        const surveyId=edit?.surveyId??survey?.surveyId,surveyVersion=edit?.surveyVersion??survey?.version;
        if(!surveyId||surveyVersion===undefined)throw Error("Выберите активный опрос");
        const selectedOutcome=enumValue(String(outcome),outcomes,"Результат");
        const score=selectedOutcome===FeedbackEvidenceOutcome.ANSWER?Number(field(data,"score")):undefined;
        if(score!==undefined&&!Number.isSafeInteger(score))throw Error("Введите целую оценку");
        return prepareMutation(api.supportDepth.recordCaseFeedbackEvidence,{
          caseId,caseVersion:record.version,surveyId,surveyVersion,reference:edit?.reference??field(data,"reference"),
          source:enumValue(field(data,"source"),sources,"Источник"),outcome:selectedOutcome,
          ...(score===undefined?{}:{score}),evidence:field(data,"evidence"),correction:edit?field(data,"correction"):"",
          precondition:{idempotencyKey:mutation.key,...(edit?{expectedVersion:edit.version}:{})},
        },caseId);
      },refresh);
    }}>
      <FormGrid>
        {edit?<p>Исправление {edit.reference} · версия {edit.version.toString()}</p>:<>
          <SelectField name="survey" label="Опрос для документирования" required><option value="">Выберите опрос</option>{surveys.map(s=><option key={s.surveyId} value={s.surveyId}>{s.kind.toUpperCase()} · {s.question}</option>)}</SelectField>
          <TextField name="reference" label="Ссылка на источник" required maxLength={200}/>
        </>}
        <SelectField name="source" label="Вид источника" defaultValue={String(edit?.source??FeedbackEvidenceSource.CONTACT_NOTE)}>{sources.map(s=><option key={s} value={s}>{sourceLabel[s]}</option>)}</SelectField>
        <SelectField label="Результат обратной связи" value={String(outcome)} onChange={event=>setOutcome(enumValue(event.target.value,outcomes,"Результат"))}><option value={FeedbackEvidenceOutcome.ANSWER}>Ответ</option><option value={FeedbackEvidenceOutcome.NO_RESPONSE}>Без ответа</option></SelectField>
        {outcome===FeedbackEvidenceOutcome.ANSWER&&<TextField name="score" label="Документированная оценка" type="number" defaultValue={edit?.score?.toString()??""} required/>}
        <TextField name="evidence" label="Описание свидетельства" defaultValue={edit?.evidence??""} required maxLength={4000}/>
        {edit&&<TextField name="correction" label="Причина исправления" required maxLength={4000}/>}
      </FormGrid>
      <Button type="submit" disabled={locked||(!edit&&!surveys.length)}>Сохранить свидетельство</Button>
      {edit&&<Button variant="secondary" disabled={locked} onClick={()=>{mutation.changed();setEdit(undefined);setOutcome(FeedbackEvidenceOutcome.ANSWER);}}>Отмена исправления</Button>}
    </form>}
    {record.status!==CaseStatus.RESOLVED&&<p>Документирование доступно после решения обращения.</p>}
    <h4>История свидетельств</h4>
    <QueryNotice query={history}/>
    {history.data&&!history.stale&&<>
      <section aria-label="Версии свидетельств">{history.data.records.map(f=><FeedbackRecord key={f.requestId} value={f}/>)}</section>
      <Paging next={history.data.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
    </>}
  </section>;
}
