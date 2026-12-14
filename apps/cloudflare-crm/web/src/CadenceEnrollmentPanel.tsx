import {useCallback,useState} from "react";
import {Button,Card,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {CadenceEnrollmentCommand as C,CadenceEnrollmentStatus as S,CadenceActionKind as A,CadenceConditionKind as K,DealStatus,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {CadenceDefinitionVersion,CadenceParticipation} from "@ultimate-crm/client/cloudflare";
import {api,field,newId} from "./api";
import {AccountPicker,PartyPicker,ContactPointPicker,PartyName,AccountName} from "./Pickers";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {allMembers,humanMember} from "./memberCatalog";
import {dealHref,taskHref} from "./routes";
import {CadenceBatchPanel} from "./CadenceBatchPanel";
import type {BatchAudience} from "./CadenceBatchPanel";

async function activeTeams(signal:AbortSignal){
  const all:Awaited<ReturnType<typeof api.members.listTeams>>["teams"]=[];
  let next="";
  const seen=new Set<string>();
  do{
    const page=await api.members.listTeams({includeInactive:false,page:{pageSize:100,pageToken:next}},{signal});
    all.push(...page.teams.filter(t=>t.active));
    next=page.pageInfo?.nextPageToken??"";
    if(next&&seen.has(next))throw Error("Повторный курсор команд");
    if(next)seen.add(next);
  }while(next);
  return all;
}

const statuses:Record<number,string>={[S.ACTIVE]:"Активно",[S.PAUSED]:"Пауза",[S.CLAIMED]:"Ожидает подтверждения действия",[S.UNKNOWN]:"Результат уточняется",[S.COMPLETED]:"Завершено",[S.STOPPED]:"Остановлено"};
const actionNames:Record<number,string>={[A.TASK]:"Задача",[A.CALL]:"Звонок",[A.MEETING]:"Встреча",[A.EMAIL_INTENT]:"Подготовить email",[A.MANUAL]:"Ручное действие",[A.WAIT]:"Ожидание"};
const conditionNames:Record<number,string>={[K.ALWAYS]:"Всегда",[K.ACTIVITY_COMPLETED]:"Предыдущее действие выполнено",[K.STAGE_EQUALS]:"Этап сделки",[K.SCORE_AT_LEAST]:"Ручная оценка не ниже",[K.DEAL_PROBABILITY_AT_LEAST]:"Вероятность сделки не ниже"};
export function CadenceProgress({participation:v}:{participation:CadenceParticipation}){
  const step=v.plannedStep;
  return <><p>{statuses[v.status]??"Неизвестный статус"} · версия {String(v.version)} · шаг {Math.min(v.step+1,v.totalSteps)} из {v.totalSteps} · {v.assigneeIdentity}</p>
    {v.dueAtUnixNanos!==undefined&&<p>Следующее действие: {new Date(Number(v.dueAtUnixNanos/1000000n)).toLocaleString("ru-RU",{timeZone:v.timezone})} ({v.timezone})</p>}
    {step&&<p>Запланированный шаг: {actionNames[step.action]??"Неизвестное действие"}{step.subject&&" · "+step.subject}{step.templateId&&" · шаблон "+step.templateId+" v"+String(step.templateVersion)}. Условие: {conditionNames[step.condition]??"Неизвестное условие"}{step.stageId&&" · "+step.stageId}{step.minimumScore!==undefined&&" "+step.minimumScore}{step.minimumDealProbabilityBasisPoints!==undefined&&" "+step.minimumDealProbabilityBasisPoints/100+"%"}. Выполнение проверяет планировщик.</p>}
    {v.outcomeCode&&<p>{v.outcomeCode}</p>}
    <p>Ручная оценка: {v.assessmentScore===undefined?"не задана":v.assessmentScore+"/100"}{v.assessmentReason&&" · "+v.assessmentReason}</p>
    {v.lastTaskId&&<a href={taskHref(v.lastTaskId,v.accountId)}>Открыть подтверждённую задачу</a>}</>;
}
function CadenceDealPicker({accountId}:{accountId:string}){
  const [cursor,setCursor]=useState("");
  const [selected,setSelected]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>accountId?api.deals.listDeals({accountId,status:DealStatus.OPEN,page:{pageSize:25,pageToken:cursor}},{signal}):Promise.resolve(undefined),[accountId,cursor]));
  return <div>
    <SelectField name="cadenceDeal" label="Открытая сделка (необязательно)" value={selected} disabled={!accountId||query.busy||!!query.error} onChange={event=>setSelected(event.target.value)}>
      <option value="">Без сделки</option>{query.data?.deals.map(deal=><option key={deal.dealId} value={deal.dealId}>{deal.name}</option>)}
    </SelectField>
    <QueryNotice query={query}/>
    {query.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" disabled={query.busy} onClick={()=>{setSelected("");setCursor(query.data?.pageInfo?.nextPageToken??"");}}>Другие сделки</Button>}
    {cursor&&<Button type="button" variant="secondary" onClick={()=>{setSelected("");setCursor("");}}>В начало списка</Button>}
  </div>;
}
export function CadenceEnrollmentPanel({definition,campaign,audience}:{definition:CadenceDefinitionVersion;campaign?:{id:string;version:bigint};audience?:BatchAudience}){
  const [cursor,setCursor]=useState("");
  const [draft,setDraft]=useState<string>();
  const [followupKind,setFollowupKind]=useState("");
  const [statusFilter,setStatusFilter]=useState<S|undefined>();
  const [ownerFilter,setOwnerFilter]=useState("");
  const [teamFilter,setTeamFilter]=useState("");
  const [batchBlocked,setBatchBlocked]=useState(false);
  const [party,setParty]=useState("");
  const [account,setAccount]=useState("");
  const [reassign,setReassign]=useState<string>();
  const [assess,setAssess]=useState<string>();
  const [historyId,setHistoryId]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const members=useQuery(useCallback(allMembers,[]));
  const teams=useQuery(useCallback(activeTeams,[]));
  const campaignId=campaign?.id??"";
  const query=useQuery(useCallback((signal:AbortSignal)=>api.cadenceEnrollments.listCadenceEnrollments({cadenceId:definition.cadenceId,...(campaignId?{campaignId}:{}),...(statusFilter===undefined?{}:{status:statusFilter}),...(ownerFilter?{assigneeIdentity:ownerFilter}:{}),...(teamFilter?{teamId:teamFilter}:{}),orderByDue:true,page:{pageSize:20,pageToken:cursor}},{signal}),[definition.cadenceId,campaignId,cursor,statusFilter,ownerFilter,teamFilter]));
  const history=useQuery(useCallback((signal:AbortSignal)=>historyId?api.cadenceEnrollments.listCadenceEnrollments({enrollmentId:historyId,page:{pageSize:20,pageToken:historyCursor}},{signal}):Promise.resolve(undefined),[historyId,historyCursor]));
  const refresh=async()=>{await query.reload();await history.reload();};
  const mutation=useMutation({storageKey:"crm.cadence.enrollment.pending."+(campaignId||definition.cadenceId),lookup:async({resourceId,key},signal)=>(await api.cadenceEnrollments.getCadenceEnrollment({enrollmentId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,refresh});
  const admin=me.data?.active===true&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email);
  const singleBlocked=mutation.busy||mutation.pending;
  const blocked=singleBlocked||batchBlocked;
  const change=(v:CadenceParticipation,command:C,assigneeIdentity?:string)=>void mutation.runIntent(()=>prepareMutation(api.cadenceEnrollments.changeCadenceEnrollment,{
    enrollmentId:v.enrollmentId,command,...(assigneeIdentity?{assigneeIdentity}:{}),precondition:{idempotencyKey:mutation.key,expectedVersion:v.version}
  },v.enrollmentId),async()=>{setReassign(undefined);await refresh();});
  const options=members.data?.filter(m=>m.active&&humanMember(m.email)).map(m=><option key={m.email} value={m.email}>{m.email}</option>);
  return <section aria-label="Участники сценария">
    <h3>Участники сценария</h3>
    <p>Порядок очереди: ближайший запланированный срок, затем завершённые и остановленные участники.</p>
    <p>Участие закрепляется за опубликованной редакцией. Задачи создаются штатным планировщиком после проверки действующего согласия; автоматической отправки нет.{campaign&&" Зачисляются только участники назначенной группы из актуального состава кампании."}</p>
    <QueryNotice query={query}/><QueryNotice query={me}/>
    <FormGrid>
      <SelectField name="cadenceStatusFilter" label="Статус участия" value={statusFilter===undefined?"":String(statusFilter)} disabled={blocked} onChange={event=>{setCursor("");setStatusFilter(event.target.value?Number(event.target.value) as S:undefined);}}><option value="">Все статусы</option>{Object.entries(statuses).map(([value,label])=><option key={value} value={value}>{label}</option>)}</SelectField>
      <SelectField name="cadenceOwnerFilter" label="Ответственный в очереди" value={ownerFilter} disabled={blocked||members.busy||!!members.error} onChange={event=>{setCursor("");setOwnerFilter(event.target.value);}}><option value="">Все ответственные</option>{members.data?.filter(m=>humanMember(m.email)).map(m=><option key={m.email} value={m.email}>{m.email}</option>)}</SelectField>
      <SelectField name="cadenceTeamFilter" label="Команда ответственного" value={teamFilter} disabled={blocked||teams.busy||!!teams.error} onChange={event=>{setCursor("");setTeamFilter(event.target.value);}}><option value="">Все команды</option>{teams.data?.map(t=><option key={t.teamId} value={t.teamId}>{t.name}</option>)}</SelectField>
    </FormGrid>
    <QueryNotice query={members}/><QueryNotice query={teams}/>
    {!query.busy&&!query.error&&query.data?.enrollments.length===0&&<p>Нет участников по выбранным условиям.</p>}
    {admin&&<Button disabled={blocked||!!draft} onClick={()=>{mutation.changed();setParty("");setAccount("");setFollowupKind("");setDraft(newId());}}>Добавить участника</Button>}{" "}
    <Button variant="secondary" disabled={query.busy} onClick={()=>void refresh().catch(()=>{})}>Обновить участников</Button>
    {draft&&admin&&<form key={draft} onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      const deal=data.get("cadenceDeal");
      void mutation.runIntent(()=>prepareMutation(api.cadenceEnrollments.enrollCadence,{
        enrollmentId:draft,cadenceId:definition.cadenceId,cadenceVersion:definition.version,partyId:field(data,"partyId"),contactPointId:field(data,"cadenceContact"),accountId:field(data,"accountId"),assigneeIdentity:field(data,"cadenceOwner"),timezone:field(data,"cadenceTimezone"),
        ...(typeof deal==="string"&&deal?{dealId:deal}:{}),...(followupKind==="case"?{followupSource:{source:{case:"supportCase",value:{caseId:field(data,"followupCase"),caseVersion:BigInt(field(data,"followupCaseVersion"))}}}}:followupKind==="risk"?{followupSource:{source:{case:"riskEvaluation",value:{playbookId:field(data,"followupPlaybook"),playbookVersion:BigInt(field(data,"followupPlaybookVersion")),snapshotId:field(data,"followupSnapshot")}}}}:{}),...(campaign?{campaignId:campaign.id,campaignVersion:campaign.version}:{}),precondition:{idempotencyKey:mutation.key}
      },draft),async()=>{setDraft(undefined);await refresh();});
    }}>
      <FormGrid>
        <PartyPicker onSelect={setParty}/>
        <ContactPointPicker key={party} partyId={party} name="cadenceContact" label="Подтверждённый email" emailOnly verifiedOnly required/>
        <AccountPicker onSelect={setAccount}/>
        <CadenceDealPicker key={account} accountId={account}/>
        <SelectField name="followupKind" label="Источник follow-up" value={followupKind} onChange={event=>setFollowupKind(event.target.value)}><option value="">Не указан</option><option value="case">Обращение Service</option><option value="risk">Оценка RiskPlaybook</option></SelectField>
        {followupKind==="case"&&<><TextField name="followupCase" label="ID обращения" required/><TextField name="followupCaseVersion" label="Версия обращения" type="number" min={1} required/></>}
        {followupKind==="risk"&&<><TextField name="followupPlaybook" label="ID RiskPlaybook" required/><TextField name="followupPlaybookVersion" label="Версия RiskPlaybook" type="number" min={1} required/><TextField name="followupSnapshot" label="ID снимка здоровья" required/></>}
        <TextField name="cadenceTimezone" label="Часовой пояс (IANA)" defaultValue={Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC"} required/>
        <SelectField name="cadenceOwner" label="Ответственный" defaultValue={me.data?.email??""} required><option value="">Выберите сотрудника</option>{options}</SelectField>
      </FormGrid>
      <QueryNotice query={members}/>
      <Button type="submit" disabled={blocked}>Зачислить</Button>{" "}
      <Button type="button" variant="secondary" disabled={blocked} onClick={()=>setDraft(undefined)}>Отмена</Button>
    </form>}
    {admin&&<CadenceBatchPanel key={(campaignId||definition.cadenceId)+":"+String(campaign?.version??definition.version)} definition={definition} campaign={campaign} audience={audience} enrollments={query.data?.enrollments??[]} disabled={singleBlocked||!!draft||!!assess||!!reassign} refresh={refresh} onBlocked={setBatchBlocked}/>}
    {query.data?.enrollments.map(v=><Card title="Участник" key={v.enrollmentId}>
      <p><PartyName partyId={v.partyId}/> · <AccountName accountId={v.accountId}/> · редакция {String(v.cadenceVersion)}{v.campaignId&&" · кампания "+v.campaignId+" v"+String(v.campaignVersion)}</p>
      {v.segmentId&&<p>Сегмент {v.segmentId} · снимок {String(v.segmentVersion)}</p>}
      {v.dealId&&<p><a href={dealHref(v.dealId)}>Связанная сделка</a></p>}
      {v.followupEvidence&&<p>Источник: {v.followupEvidence.source?.source.case==="supportCase"?"Обращение "+v.followupEvidence.source.source.value.caseId+" v"+String(v.followupEvidence.source.source.value.caseVersion):v.followupEvidence.source?.source.case==="riskEvaluation"?"RiskPlaybook "+v.followupEvidence.source.source.value.playbookId+" v"+String(v.followupEvidence.source.source.value.playbookVersion):"—"} · квитанция {v.followupEvidence.originalRequestId}{v.followupEvidence.taskId&&" · исходная задача "+v.followupEvidence.taskId}</p>}
      <CadenceProgress participation={v}/>
      {admin&&(v.status===S.CLAIMED||v.status===S.UNKNOWN)&&<Button variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();change(v,C.CANCEL);}}>Остановить, если действие ещё не создано</Button>}
      {admin&&(v.status===S.ACTIVE||v.status===S.PAUSED)&&<>
        <Button variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();change(v,v.status===S.ACTIVE?C.PAUSE:C.RESUME);}}>{v.status===S.ACTIVE?"Приостановить":"Продолжить"}</Button>{" "}
        <Button variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();change(v,C.CANCEL);}}>Остановить</Button>{" "}
        <Button variant="secondary" disabled={blocked} onClick={()=>{mutation.changed();setReassign(v.enrollmentId);}}>Сменить ответственного</Button>
        {" "}<Button variant="secondary" disabled={blocked||!!draft||!!reassign} onClick={()=>{mutation.changed();setAssess(v.enrollmentId);}}>Записать оценку</Button>
        {assess===v.enrollmentId&&<form key={v.enrollmentId+":"+String(v.version)} onChange={mutation.changed} onSubmit={event=>{
          event.preventDefault();const data=new FormData(event.currentTarget);
          void mutation.runIntent(()=>prepareMutation(api.cadenceEnrollments.changeCadenceEnrollment,{enrollmentId:v.enrollmentId,command:C.ASSESS,assessmentScore:Number(field(data,"score")),assessmentReason:field(data,"reason"),precondition:{idempotencyKey:mutation.key,expectedVersion:v.version}},v.enrollmentId),async()=>{setAssess(undefined);await refresh();});
        }}><FormGrid><TextField name="score" label="Ручная оценка (0–100)" type="number" min={0} max={100} defaultValue={v.assessmentScore===undefined?"":String(v.assessmentScore)} required/><TextField name="reason" label="Основание оценки" defaultValue={v.assessmentReason??""} required/></FormGrid><Button type="submit" disabled={blocked}>Сохранить оценку</Button>{" "}<Button type="button" variant="secondary" disabled={blocked} onClick={()=>setAssess(undefined)}>Отмена</Button></form>}
        {reassign===v.enrollmentId&&<form onChange={mutation.changed} onSubmit={event=>{event.preventDefault();change(v,C.REASSIGN,field(new FormData(event.currentTarget),"newOwner"));}}>
          <SelectField name="newOwner" label="Новый ответственный" required defaultValue={v.assigneeIdentity}>{options}</SelectField>
          <Button type="submit" disabled={blocked}>Сохранить</Button>
        </form>}
      </>}
      {" "}<Button variant="secondary" onClick={()=>{setHistoryId(v.enrollmentId);setHistoryCursor("");}}>История участия</Button>
    </Card>)}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {historyId&&<Card title="История участия"><QueryNotice query={history}/>
      {history.data?.enrollments.map(v=><section key={String(v.version)}><CadenceProgress participation={v}/></section>)}
      <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" onClick={()=>setHistoryId("")}>Закрыть историю</Button>
    </Card>}
    <MutationNotice state={mutation}/>
  </section>;
}
