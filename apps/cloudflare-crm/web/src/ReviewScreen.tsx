import {useCallback,useState} from "react";
import {SharedContactKind,UnmergeLinkKind} from "@ultimate-crm/client/cloudflare";
import {Button,Card,FeedbackPanel,FormGrid,PageHeader,SelectField} from "@ultimate-crm/ui";
import {api,field,newId} from "./api";
import {useQuery,useReadAction,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {PartyPicker} from "./Pickers";
import {accountHref,partyHref,serviceHref,dealHref,documentRevisionHref,ordersHref,contractsHref} from "./routes";

const referenceLabels:Record<string,string>={account:"Клиенты",contact_point:"Контакты",relationship:"Связи",
  candidate_case:"Решения о кандидатах",consent:"Согласия",source_identity:"Идентификаторы источника",source_field_observation:"История наблюдений полей",lead:"Лиды",lead_history:"История лидов",
  support_case:"Обращения",quality_evaluation:"Проверки качества",quality_finding:"Замечания качества",
  export_selection:"Выборки экспорта",import_row:"Строки импорта",privacy_case:"Privacy-обращения",
  account_case:"Обращения через клиента",account_deal:"Сделки через клиента",account_document:"Документы через клиента",
  account_order:"Заказы через клиента",account_contract:"Договоры через клиента",telegram_conversation:"Связанные диалоги Telegram"};

type MergeRead=Awaited<ReturnType<typeof api.identityResolution.getMergeOperation>>;
type LinkReview=NonNullable<MergeRead["linkReview"]>;
type Link=LinkReview["links"][number];
function originalLink(row:Link){
  switch(row.kind){
    case UnmergeLinkKind.SUPPORT_CASE: case UnmergeLinkKind.ACCOUNT_CASE:return {title:"Обращение",href:serviceHref({caseId:row.resourceId})};
    case UnmergeLinkKind.ACCOUNT_DEAL:return {title:"Сделка",href:dealHref(row.resourceId)};
    case UnmergeLinkKind.ACCOUNT_DOCUMENT:return {title:"Документ",href:documentRevisionHref({documentId:row.resourceId,version:row.resourceVersion})};
    case UnmergeLinkKind.ACCOUNT_ORDER:return {title:"Заказ",href:ordersHref(row.accountId,row.resourceId)};
    case UnmergeLinkKind.ACCOUNT_CONTRACT:return {title:"Договор",href:contractsHref(row.accountId,row.resourceId)};
    default:throw Error("Неизвестный вид исходной связи");
  }
}
function OriginalLinks({links}:{links:Link[]}){
  const groups=new Map<string,Link[]>();
  for(const row of links){
    const key=row.kind+":"+row.resourceId+":"+row.accountId;
    const group=groups.get(key);
    if(group)group.push(row);else groups.set(key,[row]);
  }
  return <ul style={{overflowWrap:"anywhere"}}>{[...groups.entries()].map(([key,rows])=>{
    const row=rows[0];if(!row)return null;
    const link=originalLink(row);
    return <li key={key}>
      <a href={link.href}>{link.title} {row.resourceId}</a> · версия {row.resourceVersion.toString()}
      {row.accountId&&<> · <a href={accountHref(row.accountId)}>Исходный клиент</a> · версия клиента {row.accountVersion.toString()}</>}
      <p>{row.kind===UnmergeLinkKind.SUPPORT_CASE?"Исходный участник: ":"Связанные участники: "}
        {rows.map((member,i)=><span key={member.partyId}>{i>0?", ":""}<a href={partyHref(member.partyId)}>{member.partyId}</a></span>)}</p>
      {row.kind!==UnmergeLinkKind.SUPPORT_CASE&&<p>{rows.length>1?"Неоднозначная принадлежность участнику: ":""}запись сохраняется у исходного клиента. Участник не назначается автоматически.</p>}
    </li>;
  })}</ul>;
}
async function loadMergeReview(operationId:string,signal?:AbortSignal):Promise<MergeRead>{
  const options=signal?{signal}:{};
  const first=await api.identityResolution.getMergeOperation({operationId,page:{pageSize:100}},options);
  const review=first.linkReview;
  if(!review)return first;
  const links=[...review.links],seen=new Set<string>();
  let token=first.pageInfo?.nextPageToken??"",complete=review.complete;
  while(token){
    if(seen.has(token))throw Error("Повторился курсор исходных связей");
    seen.add(token);
    const next=await api.identityResolution.getMergeOperation({operationId,page:{pageSize:100,pageToken:token}},options);
    if(!next.linkReview||next.operation?.version!==first.operation?.version||next.linkReview.committed!==review.committed)
      throw Error("Состояние объединения изменилось; повторите чтение");
    links.push(...next.linkReview.links);
    token=next.pageInfo?.nextPageToken??"";complete=next.linkReview.complete;
  }
  return {...first,pageInfo:undefined,linkReview:{...review,links,complete}};
}

export function ReviewScreen({initialPartyId=""}:{initialPartyId?:string}) {
  const [cursor,setCursor]=useState("");
  const [contactKind,setContactKind]=useState(SharedContactKind.EMAIL);
  const [selectedCandidate,setSelectedCandidate]=useState("");
  const [reviewAttested,setReviewAttested]=useState(false);
  const [mergeSource,setMergeSource]=useState("");
  const [useNameRule,setUseNameRule]=useState(false);
  const [confirmedIdentity,setConfirmedIdentity]=useState(false);
  const [mergeId,setMergeId]=useState(newId);
  const [unmergeReason,setUnmergeReason]=useState("incorrect_merge");
  const [unmergeReview,setUnmergeReview]=useState<{operationId:string;review:LinkReview}>();
  const [unmergeAttested,setUnmergeAttested]=useState(false);
  const [readingReview,setReadingReview]=useState(false);
  const quality=useReadAction<Awaited<ReturnType<typeof api.dataQuality.evaluatePartyName>>>();
  const comparison=useReadAction<Awaited<ReturnType<typeof api.identityResolution.compareParties>>>();
  const referenceHistory=useReadAction<Awaited<ReturnType<typeof api.identityResolution.getMergeOperation>>>();
  const [referenceOperationId,setReferenceOperationId]=useState("");
  const candidates=useQuery(useCallback((signal:AbortSignal)=>api.identityResolution.findSharedEmailCandidates({contactKind,page:{pageSize:25,pageToken:cursor}},{signal}),[cursor,contactKind]));
  const activeCandidate=candidates.data?.candidates.find(c=>
    c.firstContactPointId+":"+c.secondContactPointId===selectedCandidate);
  const reviewFirst=activeCandidate?.firstParty?.partyId??comparison.data?.firstParty?.partyId??"";
  const reviewSecond=activeCandidate?.secondParty?.partyId??comparison.data?.secondParty?.partyId??"";
  const candidateReview=useQuery(useCallback(async(signal:AbortSignal)=>
    reviewFirst&&reviewSecond?api.identityResolution.getDuplicateCandidateCase({
      firstPartyId:reviewFirst,secondPartyId:reviewSecond
    },{signal}):undefined,[reviewFirst,reviewSecond]));
  const reviewMutation=useMutation({
    storageKey:"crm.identity.candidate-review.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.identityResolution.getDuplicateCandidateCase({
      caseId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await candidateReview.reload();}
  });
  const reviewAction=(action:"register"|"refresh"|"confirm"|"dismiss"|"reopen")=>void reviewMutation.runIntent(()=>{
    const c=activeCandidate,record=candidateReview.data;
    if(!c?.firstParty||!c.secondParty||!record?.caseId)throw Error("Выберите пару и прочитайте решение.");
    if(action==="confirm"&&!reviewAttested)throw Error("Требуется ручная проверка оператора.");
    return prepareMutation(api.identityResolution.reviewDuplicateCandidate,{
      leftPartyId:c.firstParty.partyId,rightPartyId:c.secondParty.partyId,
      leftPartyVersion:c.firstParty.version,rightPartyVersion:c.secondParty.version,
      leftContactPointId:c.firstContactPointId,rightContactPointId:c.secondContactPointId,
      leftContactVersion:c.firstContactVersion,rightContactVersion:c.secondContactVersion,
      action,precondition:{idempotencyKey:reviewMutation.key,expectedVersion:record.candidateCase?.version}
    },record.caseId);
  },async()=>{setReviewAttested(false);await candidateReview.reload();});
  const focusPartyId=comparison.data?.firstParty?.partyId??initialPartyId;
  const lineage=useQuery(useCallback(async(signal:AbortSignal)=>focusPartyId?
    api.identityResolution.listMergeOperationsByParty({partyId:focusPartyId,page:{pageSize:50}},{signal}):
    undefined,[focusPartyId]));
  const currentCanonical=useQuery(useCallback(async(signal:AbortSignal)=>focusPartyId?
    api.identityResolution.resolveCanonicalParty({partyId:focusPartyId},{signal}):undefined,[focusPartyId]));
  const mergeMutation=useMutation({
    storageKey:"crm.identity.merge.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.identityResolution.getMergeOperation({
      operationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await lineage.reload();await currentCanonical.reload();}
  });
  const unmergeMutation=useMutation({
    storageKey:"crm.identity.unmerge.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.identityResolution.getMergeOperation({
      operationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await lineage.reload();await currentCanonical.reload();}
  });
  const refreshComparison=async()=>{
    const first=comparison.data?.firstParty?.partyId,second=comparison.data?.secondParty?.partyId;
    if(first&&second)await comparison.run(signal=>api.identityResolution.compareParties({
      firstPartyId:first,secondPartyId:second
    },{signal}));
  };
  const source=comparison.data?.firstParty?.partyId===mergeSource?
    comparison.data.firstParty:comparison.data?.secondParty?.partyId===mergeSource?
    comparison.data.secondParty:undefined;
  const survivor=source?.partyId===comparison.data?.firstParty?.partyId?
    comparison.data?.secondParty:source?comparison.data?.firstParty:undefined;
  const mergeReview=candidateReview.data?.candidateCase;
  const matchingReview=mergeReview&&source&&survivor&&
    [mergeReview.leftPartyId,mergeReview.rightPartyId].includes(source.partyId)&&
    [mergeReview.leftPartyId,mergeReview.rightPartyId].includes(survivor.partyId)?mergeReview:undefined;
  const nameReview=comparison.data?.displayNameReview;
  const preferredNameParty=nameReview?.outcome==="preferred"?
    [comparison.data?.firstParty,comparison.data?.secondParty].find(p=>p?.partyId===nameReview.preferredPartyId):
    undefined;
  const preferredNameSources=(comparison.data?.sourceFieldObservations??[]).filter(row=>
    row.partyId===preferredNameParty?.partyId&&row.fieldPath==="display_name"&&row.currentValueCreatedFromSource);
  const nameRuleAvailable=!!survivor&&nameReview?.outcome==="preferred"&&nameReview.preferredPartyId===survivor.partyId;
  const reviewFreshness=candidateReview.data?.reviewFreshness;
  const reviewAllowsMerge=matchingReview?reviewFreshness==="current":reviewFreshness==="absent";
  const recordMerge=()=>void mergeMutation.runIntent(()=> {
    if(!confirmedIdentity||!source||!survivor||!reviewAllowsMerge)throw Error("Необходимо проверить актуальность решения и выбрать исходную запись.");
    return prepareMutation(api.identityResolution.mergeParty,{
      operationId:mergeId,
      sourcePartyId:source.partyId,sourcePartyVersion:source.version,
      survivorPartyId:survivor.partyId,survivorPartyVersion:survivor.version,
      reason:"manual_identity_review",
      reviewedCandidate:matchingReview?{caseId:matchingReview.caseId,caseVersion:matchingReview.version}:undefined,
      displayNameRule:useNameRule&&nameRuleAvailable?nameReview?.rule:undefined,
      precondition:{idempotencyKey:mergeMutation.key}
    },mergeId);
  },async()=>{
    setConfirmedIdentity(false);setMergeSource("");setMergeId(newId());
    await lineage.reload();await currentCanonical.reload();await refreshComparison();
  });
  const undoMerge=async(operation:{
    operationId:string;sourcePartyId:string;survivorPartyId:string;version:bigint;
  })=>{
    try {
      setReadingReview(true);
      const [sourceRecord,survivorRecord,mergeRecord]=await Promise.all([
        api.partyRecords.getParty({partyId:operation.sourcePartyId}),
        api.partyRecords.getParty({partyId:operation.survivorPartyId}),
        loadMergeReview(operation.operationId)
      ]);
      if(!sourceRecord.party||!survivorRecord.party||!mergeRecord.operation?.active||!mergeRecord.linkReview)throw Error("Исходная запись недоступна.");
      const review=mergeRecord.linkReview;
      if(!review.complete)throw Error("Список новых или изменённых исходных связей неполон; отмена объединения заблокирована.");
      if(review.links.length>0){
        const same=unmergeReview?.operationId===operation.operationId&&unmergeReview.review.links.length===review.links.length&&
          review.links.every((row,i)=>{const prior=unmergeReview.review.links[i];return prior?.resourceId===row.resourceId&&prior.kind===row.kind&&prior.partyId===row.partyId&&prior.accountId===row.accountId&&prior.resourceVersion===row.resourceVersion&&prior.accountVersion===row.accountVersion;});
        if(!same||!unmergeAttested){setUnmergeReview({operationId:operation.operationId,review});setUnmergeAttested(false);return;}
      }
      void unmergeMutation.runIntent(()=>prepareMutation(api.identityResolution.unmergeParty,{
        operationId:operation.operationId,
        sourcePartyVersion:sourceRecord.party!.version,
        survivorPartyVersion:survivorRecord.party!.version,
        reason:unmergeReason,reviewedLinks:review.links,
        precondition:{expectedVersion:operation.version,idempotencyKey:unmergeMutation.key}
      },operation.operationId),async()=>{
        setUnmergeReview(undefined);setUnmergeAttested(false);
        await lineage.reload();await currentCanonical.reload();await refreshComparison();
      });
    }catch(error){await unmergeMutation.reportError(error);}
    finally{setReadingReview(false);}
  };
  const comparisonResult=comparison.data&&<p>
    {comparison.data.firstParty&&<a href={partyHref(comparison.data.firstParty.partyId)}>{comparison.data.firstParty.displayName}</a>}
    {" / "}
    {comparison.data.secondParty&&<a href={partyHref(comparison.data.secondParty.partyId)}>{comparison.data.secondParty.displayName}</a>}:
    {comparison.data.samePartyId?" одна запись":" разные записи"}; {comparison.data.identityConfirmed?"личность подтверждена":"личность не подтверждена"}.
    {" "}{comparison.data.operatorConfirmed?
      "Оператор связал записи каноническим решением.":"Активного решения об объединении нет."}
    {" "}Имя: {comparison.data.firstParty?.displayName===comparison.data.secondParty?.displayName?
      "совпадает (не доказательство личности)":"различается"}.
  </p>;
  return <>
    <PageHeader title="Качество и совпадения" description="Проверки помогают заметить проблему. Совпадение email или телефона не подтверждает личность и не объединяет записи."/>
    <Card title="Проверить имя"><form onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget);
      void quality.run(signal=>api.dataQuality.evaluatePartyName({partyId:field(data,"partyId")},{signal}));
    }}><FormGrid><PartyPicker initialPartyId={initialPartyId}/></FormGrid><Button type="submit" disabled={quality.busy}>Проверить качество</Button></form>
      {quality.error&&<FeedbackPanel tone="danger" title={quality.error}/>}
      {quality.data&&<><h3>{quality.data.party?.displayName}</h3><p>Не пройдено: {quality.data.failedCount}</p>
        <ul>{quality.data.checks.map(c=><li key={c.ruleKey}>{c.passed?"✓":"!"} {c.title}{!c.passed&&" — "+c.remediation}</li>)}</ul>
        {quality.data.failedCount>0&&quality.data.party&&<p><a href={partyHref(quality.data.party.partyId)}>Открыть карточку и исправить</a></p>}</>}
    </Card>
    <Card title="Сравнить участников"><form onSubmit={e=>{
      e.preventDefault();setSelectedCandidate("");const data=new FormData(e.currentTarget);
      setMergeSource("");setUseNameRule(false);setConfirmedIdentity(false);void comparison.run(signal=>api.identityResolution.compareParties({firstPartyId:field(data,"first"),secondPartyId:field(data,"second")},{signal}));
    }}><FormGrid><PartyPicker name="first" label="Первый участник"/><PartyPicker name="second" label="Второй участник"/></FormGrid>
      <Button type="submit" disabled={comparison.busy}>Сравнить</Button></form>
      {!selectedCandidate&&comparison.error&&<FeedbackPanel tone="danger" title={comparison.error}/>}
      {!selectedCandidate&&comparisonResult}
    </Card>

    {(comparison.data?.firstParty&&comparison.data?.secondParty||initialPartyId)&&<Card title="Каноническая запись и история объединений">
      <p><strong>Без переноса данных:</strong> объединение помечает каноническую запись.
        Обе исходные карточки, контакты, связи, клиенты, сделки и задачи сохраняют свои ID,
        остаются доступными, а объединение можно отменить.</p>
      <QueryNotice query={lineage}/><QueryNotice query={currentCanonical}/>
      {currentCanonical.data&&currentCanonical.data.canonicalPartyId!==currentCanonical.data.requestedPartyId&&
        <p>Каноническая запись: <a href={partyHref(currentCanonical.data.canonicalPartyId)}>
          Открыть выбранного участника</a>.</p>}
      {!!comparison.data?.firstParty&&!!comparison.data.secondParty&&<>
        <SelectField label="Запись-дубликат (неосновная)" value={mergeSource}
          onChange={e=>{setMergeSource(e.target.value);setUseNameRule(false);setConfirmedIdentity(false);mergeMutation.changed();}}>
          <option value="">Выберите запись</option>
          <option value={comparison.data.firstParty.partyId}>{comparison.data.firstParty.displayName}</option>
          <option value={comparison.data.secondParty.partyId}>{comparison.data.secondParty.displayName}</option>
        </SelectField>
        <h3>Прямые исходные ссылки</h3>
        <p>Текущая инвентаризация известных типов записей. Ссылки не переносятся; закрытые ресурсы и косвенные связи остаются у исходных владельцев.</p>
        {comparison.data.originalReferences.length===0?<p>В проверенных типах ссылок не найдено.</p>:
          <ul>{comparison.data.originalReferences.map(r=><li key={r.partyId+":"+r.resourceKind}>
            <a href={partyHref(r.partyId)}>{r.partyId===comparison.data?.firstParty?.partyId?
              comparison.data.firstParty.displayName:comparison.data?.secondParty?.displayName??r.partyId}</a>
            {" · "}{referenceLabels[r.resourceKind]??r.resourceKind}: {r.referenceCount.toString()}
          </li>)}</ul>}
        <h3>Источники полей и версии</h3>
        <p>Совпадение версии и значения означает наблюдение источником, но не независимое подтверждение личности.</p>
        {comparison.data.sourceFieldObservations.length===0?
          <p>Доказательства именованного источника отсутствуют; происхождение имени и типа не установлено.</p>:
          <ul>{comparison.data.sourceFieldObservations.map(r=><li key={r.partyId+":"+r.sourceId+":"+r.fieldPath}>
            <a href={partyHref(r.partyId)}>Участник</a>{" · "}{r.fieldPath==="display_name"?"Имя или название":r.fieldPath==="kind"?"Тип участника":r.fieldPath}{" · источник "}{r.sourceId}
            {" · версия привязки "}{r.boundPartyVersion.toString()}
            {" · "}{r.observationCount===0n?"Историческое доказательство отсутствует":
              "Последнее наблюдение версии "+r.latestObservedPartyVersion.toString()}
            {" · "}{r.currentValueCreatedFromSource?"Текущее значение создано этим импортом":
              r.currentValueObserved?"Текущее значение наблюдалось; авторство не установлено":
                "Текущая версия не подтверждена источником"}
          </li>)}</ul>}
        {[comparison.data.firstParty,comparison.data.secondParty].map(p=>
          p&&!comparison.data?.sourceFieldObservations.some(r=>r.partyId===p.partyId)&&
            <p key={p.partyId}><a href={partyHref(p.partyId)}>{p.displayName}</a>: происхождение имени и типа не установлено.</p>)}
        {nameReview&&<p>Приоритет имени ({nameReview.rule}): {nameReview.outcome==="preferred"?
          <>предпочтение {preferredNameParty?
            <><a href={partyHref(preferredNameParty.partyId)}>{preferredNameParty.displayName}</a>
              {" · версия "+preferredNameParty.version.toString()}{preferredNameSources.length>0&&
              <>{" · источник авторства: "+preferredNameSources.map(row=>row.sourceId).join(", ")}</>}</>:
            "значение не подтверждено"}.</>:
          nameReview.outcome==="equal_values"?"Имена совпадают; приоритет не нужен.":
          nameReview.outcome==="incompatible_kinds"?"Несовместимые типы участников.":
          "Конфликт не разрешён источниками; нужен выбор оператора."}
          {" "}Наблюдение не означает авторство или подтверждение личности.</p>}
        {nameRuleAvailable&&<label><input type="checkbox" checked={useNameRule}
          onChange={e=>{setUseNameRule(e.target.checked);setConfirmedIdentity(false);mergeMutation.changed();}}/>
          Зафиксировать правило приоритета источника v1 в истории решения</label>}
        {survivor&&<p>Основная запись останется: <a href={partyHref(survivor.partyId)}>{survivor.displayName}</a>.
          {" "}Имя канонической записи — из выбранного участника, версия {survivor.version.toString()}.
          {" "}Исходное имя не перезаписывается.</p>}
        <QueryNotice query={candidateReview}/>
        {matchingReview&&<p>Решение о кандидате: {matchingReview.status} · версия {matchingReview.version.toString()}.
          {" "}{reviewFreshness==="current"?"Доказательства актуальны на момент проверки.":
            reviewFreshness==="party_changed"?"Изменились исходные участники. Объединение заблокировано.":
            reviewFreshness==="witness_changed"?"Изменились или истекли контактные доказательства. Объединение заблокировано.":
            "Для объединения требуется подтверждённое и актуальное решение."}</p>}
        <label><input type="checkbox" checked={confirmedIdentity}
          onChange={e=>{setConfirmedIdentity(e.target.checked);mergeMutation.changed();}}/>
          Я вручную проверил личность/организацию и подтверждаю, что это дубликат; совпадение контакта не является достаточным основанием.</label>{" "}
        <Button disabled={!confirmedIdentity||!source||!survivor||
          !reviewAllowsMerge||mergeMutation.busy||mergeMutation.pending}
          onClick={recordMerge}>Подтвердить объединение</Button>
      </>}
      <MutationNotice state={mergeMutation}/>
      <h3>История решений</h3>
      {lineage.data?.operations.length===0&&<p>Объединений пока нет.</p>}
      <ul>{lineage.data?.operations.map(operation=><li key={operation.operationId}>
        {operation.active?"Активно":"Отменено"}:{" "}
        <a href={partyHref(operation.sourcePartyId)}>Исходная запись</a>{" → "}
        <a href={partyHref(operation.survivorPartyId)}>каноническая запись</a>
        {" · "}{operation.reason}
        {operation.reviewedCandidate&&<p>Решение кандидата: {operation.reviewedCandidate.caseId} · версия {operation.reviewedCandidate.caseVersion.toString()}</p>}
        {operation.survivorship.length===0?<p>Происхождение полей для прежнего решения не записано.</p>:
          <ul>{operation.survivorship.map(field=><li key={field.fieldPath}>
            {field.fieldPath==="display_name"?"Имя":field.fieldPath==="kind"?"Тип участника":field.fieldPath}:{" "}
            <a href={partyHref(field.sourcePartyId)}>исходный участник</a>
            {" · версия "}{field.sourcePartyVersion.toString()}
            {" · "}{field.evidenceRef==="operator_selected_survivor_v1"?"выбор оператора (правило v1)":
              field.evidenceRef==="prefer_source_authorship_v1"?"приоритет авторства источника (правило v1)":
              field.evidenceRef==="same_kind_owner_v1"?"совпадение неизменяемого типа (правило v1)":field.evidenceRef}
          </li>)}</ul>}
        <Button variant="secondary" disabled={referenceHistory.busy} onClick={()=>{
          setReferenceOperationId(operation.operationId);
          void referenceHistory.run(signal=>loadMergeReview(operation.operationId,signal));
        }}>Снимок исходных ссылок</Button>
        {referenceOperationId===operation.operationId&&referenceHistory.error&&
          <FeedbackPanel tone="danger" title={referenceHistory.error}/>}
        {referenceOperationId===operation.operationId&&referenceHistory.data?.operation?.operationId===operation.operationId&&
          (referenceHistory.data.originalReferenceSnapshot?
            <div><p>Состав известных прямых ссылок в момент объединения (правило v{referenceHistory.data.originalReferenceSnapshot.scopeVersion}).
              Косвенные связи не включены; оригинальные записи не переносились.</p>
              {referenceHistory.data.originalReferenceSnapshot.references.length===0?
                <p>Прямых ссылок в проверенных типах не было.</p>:
                <ul>{referenceHistory.data.originalReferenceSnapshot.references.map(r=><li key={r.partyId+":"+r.resourceKind}>
                  <a href={partyHref(r.partyId)}>Участник</a>{" · "}{referenceLabels[r.resourceKind]??r.resourceKind}: {r.referenceCount.toString()}
                </li>)}</ul>}</div>:
            <p>Для прежнего решения исторический снимок не записан.</p>)}
        {referenceOperationId===operation.operationId&&referenceHistory.data?.operation?.operationId===operation.operationId&&referenceHistory.data.linkReview?.committed&&referenceHistory.data.linkReview.links.length>0&&<div>
          <h4>Сохранённые связи при отмене объединения</h4>
          <OriginalLinks links={referenceHistory.data.linkReview.links}/>
        </div>}
        {operation.active&&<>
          {unmergeReview?.operationId===operation.operationId&&<section aria-label="Проверка новых исходных связей">
            <h4>Новые или изменённые связи</h4>
            <p>Проверьте каждую исходную связь. Запись останется у исходного владельца. Если у клиента есть связи с обоими участниками, это не означает, что запись принадлежит одному из них.</p>
            {!unmergeReview.review.originalSnapshotAvailable&&<p>Исторический снимок отсутствует; показаны все текущие связи в проверяемой области.</p>}
            <OriginalLinks links={unmergeReview.review.links}/>
            <label><input type="checkbox" checked={unmergeAttested} onChange={event=>{setUnmergeAttested(event.target.checked);unmergeMutation.changed();}}/>Я проверил все перечисленные связи; сохранить исходную принадлежность записей.</label>
          </section>}
          <SelectField label="Причина отмены" value={unmergeReason}
            onChange={e=>{setUnmergeReason(e.target.value);unmergeMutation.changed();}}>
            <option value="incorrect_merge">Ошибочное объединение</option>
            <option value="identity_changed">Уточнены сведения</option>
          </SelectField>
          <Button variant="secondary" disabled={readingReview||unmergeMutation.busy||unmergeMutation.pending||(unmergeReview?.operationId===operation.operationId&&!unmergeAttested)}
            onClick={()=>void undoMerge(operation)}>{unmergeReview?.operationId===operation.operationId?"Подтвердить разъединение":"Отменить объединение"}</Button>
        </>}
      </li>)}</ul>
      <MutationNotice state={unmergeMutation}/>
    </Card>}
    <Card title={contactKind===SharedContactKind.EMAIL?"Совпадающие email":"Совпадающие телефоны"}>
      <SelectField label="Тип совпадения" value={String(contactKind)} onChange={event=>{
        setContactKind(event.target.value===String(SharedContactKind.PHONE)?SharedContactKind.PHONE:SharedContactKind.EMAIL);
        setCursor("");setSelectedCandidate("");setReviewAttested(false);setConfirmedIdentity(false);setMergeSource("");
      }}><option value={String(SharedContactKind.EMAIL)}>Email</option><option value={String(SharedContactKind.PHONE)}>Телефон</option></SelectField>
      <p>Один номер может принадлежать нескольким разным организациям. Сверьте исходные карточки; подтверждение контакта не подтверждает тождество участников.</p>
      <QueryNotice query={candidates}/>
      <ul>{candidates.data?.candidates.map(c=>{
        const key=c.firstContactPointId+":"+c.secondContactPointId;
        return <li key={key}>
          {c.firstParty&&<a href={partyHref(c.firstParty.partyId)}>{c.firstParty.displayName}</a>}
          {" ↔ "}
          {c.secondParty&&<a href={partyHref(c.secondParty.partyId)}>{c.secondParty.displayName}</a>}
          {" · "}{c.bothContactsVerified?"оба контакта подтверждены":"есть неподтверждённые контакты"}{" "}
          {c.firstParty&&c.secondParty&&<Button variant="secondary" disabled={comparison.busy}
            onClick={()=>{
              setSelectedCandidate(key);setMergeSource("");setConfirmedIdentity(false);setReviewAttested(false);reviewMutation.changed();
              void comparison.run(signal=>api.identityResolution.compareParties({
                firstPartyId:c.firstParty!.partyId,secondPartyId:c.secondParty!.partyId
              },{signal}));
            }}>Сравнить пару</Button>}
          {selectedCandidate===key&&!comparison.busy&&comparison.error&&<FeedbackPanel tone="danger" title={comparison.error}/>}
          {selectedCandidate===key&&!comparison.busy&&comparisonResult}
          {selectedCandidate===key&&<div>
            <QueryNotice query={candidateReview}/>
            <p>Решение оператора не является независимым доказательством личности и не объединяет записи.</p>
            {candidateReview.data&&!candidateReview.data.candidateCase&&
              <Button variant="secondary" disabled={reviewMutation.busy||reviewMutation.pending}
                onClick={()=>reviewAction("register")}>Зарегистрировать кандидата</Button>}
            {candidateReview.data?.candidateCase&&<>
              <p>Решение: {candidateReview.data.candidateCase.status} · версия {candidateReview.data.candidateCase.version.toString()}</p>
              <ul>{candidateReview.data.candidateCase.evidenceHistory.map((e,i)=><li key={i}>
                Версии участников {e.leftPartyVersion.toString()} / {e.rightPartyVersion.toString()} · {e.signalKinds.join(", ")}
              </li>)}</ul>
              {candidateReview.data.candidateCase.supersededDecisions.length>0&&<ul>
                {candidateReview.data.candidateCase.supersededDecisions.map(d=><li key={d.version.toString()}>
                  Предыдущее решение v{d.version.toString()}: {d.status} · {d.reason}
                </li>)}
              </ul>}
              {candidateReview.data.candidateCase.status!=="open"&&
                <Button variant="secondary" disabled={reviewMutation.busy||reviewMutation.pending}
                  onClick={()=>reviewAction("reopen")}>Новое рассмотрение (изменённые доказательства)</Button>}
              {candidateReview.data.candidateCase.status==="open"&&<>
                <Button variant="secondary" disabled={reviewMutation.busy||reviewMutation.pending}
                  onClick={()=>reviewAction("refresh")}>Обновить доказательства</Button>{" "}
                <Button variant="secondary" disabled={reviewMutation.busy||reviewMutation.pending}
                  onClick={()=>reviewAction("dismiss")}>Отклонить кандидата</Button>
                <label><input type="checkbox" checked={reviewAttested}
                  onChange={e=>{setReviewAttested(e.target.checked);reviewMutation.changed();}}/>
                  Я самостоятельно проверил записи и подтверждаю решение оператора.</label>
                <Button disabled={!reviewAttested||!c.bothContactsVerified||reviewMutation.busy||reviewMutation.pending}
                  onClick={()=>reviewAction("confirm")}>Подтвердить дубликат</Button>
              </>}
            </>}
          </div>}
        </li>;
      })}</ul>
      <MutationNotice state={reviewMutation}/>
      {candidates.data?.candidates.length===0&&<p>Совпадений не найдено.</p>}
      <Paging next={candidates.data?.pageInfo?.nextPageToken??""} busy={candidates.busy} onFirst={()=>setCursor("")}
        onNext={()=>setCursor(candidates.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
  </>;
}
