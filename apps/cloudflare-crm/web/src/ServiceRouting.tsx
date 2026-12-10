import {useCallback,useEffect,useMemo,useState} from "react";
import type {FormEvent} from "react";
import {Button,Card,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import {
  CaseStatus,MemberRole,RoutingExclusionReason,RoutingStrategy,
} from "@ultimate-crm/client/cloudflare";
import type {
  Case,Member,MemberRoutingProfile,RoutingCandidate,CaseRoutingDecision,SupportQueue,SupportSkill,
} from "@ultimate-crm/client/cloudflare";
import {api,dateText,field,newId} from "./api";
import {MutationNotice,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";
import {humanMember} from "./memberCatalog";

type Props={
  queues:SupportQueue[];
  members:Member[];
  record?:Case|undefined;
  canWrite:boolean;
  parentLocked:boolean;
  refreshCase:()=>Promise<unknown>;
};

const exclusionLabels:Record<RoutingExclusionReason,string>={
  [RoutingExclusionReason.UNSPECIFIED]:"Не определено",
  [RoutingExclusionReason.QUEUE_INACTIVE]:"Очередь отключена",
  [RoutingExclusionReason.TEAM_INACTIVE]:"Команда отключена",
  [RoutingExclusionReason.SERVICE_IDENTITY]:"Сервисная учётная запись",
  [RoutingExclusionReason.NOT_IN_QUEUE_TEAM]:"Не состоит в команде очереди",
  [RoutingExclusionReason.MEMBER_INACTIVE]:"Сотрудник отключён",
  [RoutingExclusionReason.MEMBER_ROLE_UNSUPPORTED]:"Роль не допускает назначение",
  [RoutingExclusionReason.PROFILE_NOT_CONFIGURED]:"Профиль не настроен",
  [RoutingExclusionReason.PROFILE_INACTIVE]:"Профиль отключён",
  [RoutingExclusionReason.CAPACITY_NOT_CONFIGURED]:"Ёмкость не настроена",
  [RoutingExclusionReason.MISSING_REQUIRED_SKILL]:"Нет обязательного навыка",
  [RoutingExclusionReason.SKILL_VERSION_STALE]:"Устаревшая версия навыка",
  [RoutingExclusionReason.AT_CAPACITY]:"Достигнута ёмкость",
};

type SkillData={skills:SupportSkill[];canWrite:boolean};
type ProfileData={profiles:MemberRoutingProfile[];canWrite:boolean};

async function loadSkills(signal:AbortSignal):Promise<SkillData>{
  const result:SupportSkill[]=[];let cursor="";let canWrite=false;const seen=new Set<string>();
  do{
    const page=await api.supportRouting.listSupportSkills({
      page:{pageSize:100,pageToken:cursor},includeInactive:true,
    },{signal});
    result.push(...page.skills);canWrite=page.canWrite;cursor=page.pageInfo?.nextPageToken??"";
    if(cursor&&seen.has(cursor))throw Error("Повторный курсор навыков");
    if(cursor)seen.add(cursor);
  }while(cursor);
  return {skills:result,canWrite};
}

async function loadProfiles(signal:AbortSignal):Promise<ProfileData>{
  const result:MemberRoutingProfile[]=[];let cursor="";let canWrite=false;const seen=new Set<string>();
  do{
    const page=await api.supportRouting.listMemberRoutingProfiles({
      page:{pageSize:100,pageToken:cursor},includeInactive:true,
    },{signal});
    result.push(...page.profiles);canWrite=page.canWrite;cursor=page.pageInfo?.nextPageToken??"";
    if(cursor&&seen.has(cursor))throw Error("Повторный курсор профилей маршрутизации");
    if(cursor)seen.add(cursor);
  }while(cursor);
  return {profiles:result,canWrite};
}

function SkillChecks({skills,selected}:{skills:SupportSkill[];selected:string[]}){
  return <label>Навыки
    <select name="skillIds" multiple size={Math.min(6,Math.max(3,skills.length))}
      defaultValue={selected} aria-label="Навыки сотрудника">
      {skills.filter(skill=>skill.active).map(skill=>
        <option key={skill.skillId} value={skill.skillId}>{skill.name} · {skill.skillId} · v{skill.version.toString()}</option>)}
    </select>
  </label>;
}

function Candidates({candidates}:{candidates:RoutingCandidate[]}){
  return <div className="crm-table-scroll"><table>
    <thead><tr><th>Сотрудник</th><th>Результат</th><th>Открыто / ёмкость</th><th>Навыки</th></tr></thead>
    <tbody>{candidates.map(candidate=><tr key={candidate.memberEmail}>
      <td>{candidate.memberEmail}</td>
      <td>{candidate.eligible?"Подходит":exclusionLabels[candidate.exclusionReason]??"Исключён"}</td>
      <td>{candidate.openCaseCount.toString()} / {candidate.capacity.toString()} · свободно {candidate.remainingCapacity.toString()}</td>
      <td>{candidate.matchedSkillIds.length?("Совпали: "+candidate.matchedSkillIds.join(", ")):"—"}
        {candidate.missingSkillIds.length>0&&<p>Нет: {candidate.missingSkillIds.join(", ")}</p>}
        {candidate.staleSkillIds.length>0&&<p>Устарели: {candidate.staleSkillIds.join(", ")}</p>}
      </td>
    </tr>)}</tbody>
  </table></div>;
}

function DecisionHistory({decisions}:{decisions:CaseRoutingDecision[]}){
  if(!decisions.length)return <p>Автоматических назначений пока нет.</p>;
  return <ol>{decisions.map(decision=><li key={decision.decisionId}>
    <strong>v{decision.caseVersion.toString()} · {decision.selectedMemberEmail}</strong>
    <p>Политика v{decision.policyVersion.toString()} · профиль v{decision.profileVersion.toString()} ·
      нагрузка {decision.selectedOpenCaseCount.toString()}/{decision.selectedCapacity.toString()}</p>
    <p>{dateText(decision.occurredAt)} · {decision.actor} · запрос {decision.requestId}</p>
    <details><summary>Кандидаты и причины</summary><Candidates candidates={decision.candidates}/></details>
  </li>)}</ol>;
}

export function ServiceRouting({queues,members,record,canWrite,parentLocked,refreshCase}:Props){
  const [queueId,setQueueId]=useState("");
  const [memberEmail,setMemberEmail]=useState("");
  const [editingSkillId,setEditingSkillId]=useState<string>();
  const [newSkillId,setNewSkillId]=useState(newId);
  const [historyCursor,setHistoryCursor]=useState("");
  const skills=useQuery(useCallback(loadSkills,[]));
  const profiles=useQuery(useCallback(loadProfiles,[]));
  useEffect(()=>{
    if(!queues.some(queue=>queue.queueId===queueId))
      setQueueId(queues.find(queue=>queue.active)?.queueId??queues[0]?.queueId??"");
  },[queues,queueId]);
  const assignableMembers=useMemo(()=>members.filter(member=>member.active&&member.role===MemberRole.ADMIN&&humanMember(member.email)),[members]);
  useEffect(()=>{
    if(!assignableMembers.some(member=>member.email===memberEmail))
      setMemberEmail(assignableMembers[0]?.email??"");
  },[assignableMembers,memberEmail]);
  const policy=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!queueId)return undefined;
    return api.supportRouting.getQueueRoutingPolicy({queueId},{signal});
  },[queueId]));
  const workload=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!queueId)return undefined;
    return api.supportRouting.getQueueWorkload({queueId},{signal});
  },[queueId]));
  const preview=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!record)return undefined;
    return api.supportRouting.previewCaseRouting({caseId:record.caseId},{signal});
  },[record?.caseId,record?.version]));
  const history=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!record)return undefined;
    return api.supportRouting.listCaseRoutingHistory({
      caseId:record.caseId,page:{pageSize:25,pageToken:historyCursor},
    },{signal});
  },[record?.caseId,historyCursor]));
  const mutation=useMutation({
    storageKey:"crm.support.routing.pending.v1",
    lookup:async({key},signal)=>(await api.supportRouting.getRoutingReceipt({
      idempotencyKey:key,
    },{signal})).confirmedMutation,
    refresh:async()=>{
      await refreshCase();
      await Promise.all([skills.reload(),profiles.reload(),policy.reload(),workload.reload(),
        preview.reload(),history.reload()]);
    },
  });
  const locked=parentLocked||mutation.busy||mutation.pending;
  const writable=canWrite&&skills.data!==undefined&&profiles.data!==undefined&&
    skills.data.canWrite===true&&profiles.data.canWrite===true&&
    !skills.busy&&!skills.error&&!skills.stale&&!profiles.busy&&!profiles.error&&!profiles.stale;
  const skillRows=skills.data?.skills??[];
  const activeSkills=skillRows.filter(skill=>skill.active);
  const profileRows=profiles.data?.profiles??[];
  const selectedProfile=profileRows.find(profile=>profile.memberEmail===memberEmail);
  const selectedPolicy=policy.data?.policy;
  const editingSkill=skillRows.find(skill=>skill.skillId===editingSkillId);
  const skillFormKey=editingSkill?editingSkill.skillId+"-"+editingSkill.version.toString():"new-"+newSkillId;
  useEffect(()=>setHistoryCursor(""),[record?.caseId]);
  const refreshRead=async()=>{
    await refreshCase();
    await Promise.all([skills.reload(),profiles.reload(),policy.reload(),workload.reload(),
      preview.reload(),history.reload()]);
  };
  const submitSkill=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();const data=new FormData(event.currentTarget);
    void mutation.runIntent(()=>{
      const skillId=editingSkill?.skillId??field(data,"skillId");
      return prepareMutation(api.supportRouting.saveSupportSkill,{
        skillId,name:field(data,"name"),description:field(data,"description"),
        active:field(data,"active")==="true",
        precondition:{idempotencyKey:mutation.key,...(editingSkill?{expectedVersion:editingSkill.version}:{})},
      },skillId);
    },async()=>{
      setEditingSkillId(undefined);setNewSkillId(newId());
      await refreshRead();
    });
  };
  const submitProfile=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();const data=new FormData(event.currentTarget);
    void mutation.runIntent(()=>{
      const chosenMember=field(data,"memberEmail");
      const formVersion=field(data,"profileVersion");
      if(!writable||!chosenMember||chosenMember!==memberEmail||
        formVersion!==(selectedProfile?.version.toString()??"new"))
        throw Error("Сотрудник или версия профиля изменились. Проверьте текущий профиль перед сохранением.");
      const skillIds=data.getAll("skillIds").filter((value):value is string=>typeof value==="string");
      return prepareMutation(api.supportRouting.setMemberRoutingProfile,{
        memberEmail,skillIds,maxOpenCases:BigInt(field(data,"maxOpenCases")),
        active:field(data,"active")==="true",
        precondition:{idempotencyKey:mutation.key,...(selectedProfile?{expectedVersion:selectedProfile.version}:{})},
      },memberEmail);
    },refreshRead);
  };
  const submitPolicy=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();const data=new FormData(event.currentTarget);
    void mutation.runIntent(()=>{
      const requiredSkillIds=data.getAll("requiredSkillIds").filter((value):value is string=>typeof value==="string");
      return prepareMutation(api.supportRouting.saveQueueRoutingPolicy,{
        queueId,active:field(data,"active")==="true",requiredSkillIds,
        strategy:RoutingStrategy.LEAST_UTILIZED_V1,
        precondition:{idempotencyKey:mutation.key,...(selectedPolicy?{expectedVersion:selectedPolicy.version}:{})},
      },queueId);
    },refreshRead);
  };
  const canDispatch=!!record&&writable&&!locked&&!preview.stale&&
    record.status!==CaseStatus.RESOLVED&&!!preview.data?.selectedMemberEmail&&
    !!preview.data.policy&&preview.data.policyActive&&preview.data.policyCurrent&&
    preview.data.case?.version===record.version;

  return <Card title="Навыки и маршрутизация">
    <QueryNotice query={skills}/><QueryNotice query={profiles}/>
    <QueryNotice query={policy}/><QueryNotice query={workload}/>
    <h3>Навыки поддержки</h3>
    {skillRows.map(skill=><div key={skill.skillId}>
      <strong>{skill.name}</strong> · {skill.skillId} · v{skill.version.toString()} ·
      {skill.active?"Активен":"Неактивен"}
      {skill.description&&<p>{skill.description}</p>}
      {writable&&<Button variant="secondary" disabled={locked}
        onClick={()=>{mutation.changed();setEditingSkillId(skill.skillId);}}>Новая версия</Button>}
    </div>)}
    {!skills.busy&&!skillRows.length&&<p>Навыки ещё не созданы.</p>}
    {writable&&<form key={skillFormKey} aria-label="Редактировать навык поддержки"
      onChange={mutation.changed} onSubmit={submitSkill}>
      <FormGrid>
        {!editingSkill&&<TextField name="skillId" label="ID навыка" required defaultValue={newSkillId} maxLength={128}/>}
        {editingSkill&&<p>ID навыка: {editingSkill.skillId} · новая версия после v{editingSkill.version.toString()}</p>}
        <TextField name="name" label="Название навыка" required defaultValue={editingSkill?.name??""} maxLength={120}/>
        <TextField name="description" label="Описание навыка" defaultValue={editingSkill?.description??""} maxLength={1000}/>
        <SelectField name="active" label="Активность" defaultValue={String(editingSkill?.active??true)}>
          <option value="true">Активен</option><option value="false">Неактивен</option>
        </SelectField>
      </FormGrid>
      <Button type="submit" disabled={locked}>Сохранить навык</Button>
      {editingSkill&&<Button type="button" variant="secondary" disabled={locked}
        onClick={()=>{setEditingSkillId(undefined);setNewSkillId(newId());}}>Отмена</Button>}
    </form>}
    <h3>Профили маршрутизации сотрудников</h3>
    <Button variant="secondary" disabled={locked||profiles.busy} onClick={()=>void profiles.reload().catch(()=>{})}>Обновить профили маршрутизации</Button>
    {(!profiles.busy&&!profiles.error&&!profiles.stale?profileRows:[]).map(profile=><p key={profile.memberEmail}>
      <strong>{profile.memberEmail}</strong> · v{profile.version.toString()} ·
      {profile.active?"Активен":"Неактивен"} · максимум {profile.maxOpenCases.toString()} ·
      навыки {profile.skills.map(skill=>skill.skillId+"@v"+skill.skillVersion.toString()).join(", ")||"нет"}
    </p>)}
    {writable&&<form key={memberEmail+"-"+(selectedProfile?.version.toString()??"new")}
      aria-label="Настроить профиль маршрутизации сотрудника" onChange={mutation.changed} onSubmit={submitProfile}>
      <input type="hidden" name="profileVersion" value={selectedProfile?.version.toString()??"new"}/>
      <p>{selectedProfile?"Версия профиля: "+selectedProfile.version.toString():"Новый профиль"}</p>
      <FormGrid>
        <SelectField name="memberEmail" label="Сотрудник" value={memberEmail}
          onChange={event=>setMemberEmail(event.target.value)}>
          {assignableMembers.map(member=><option key={member.email} value={member.email}>{member.email}</option>)}
        </SelectField>
        <SkillChecks skills={activeSkills} selected={selectedProfile?.skills.map(skill=>skill.skillId)??[]}/>
        <TextField name="maxOpenCases" label="Максимум открытых обращений" type="number"
          required defaultValue={String(selectedProfile?.maxOpenCases??5)}/>
        <SelectField name="active" label="Активность" defaultValue={String(selectedProfile?.active??true)}>
          <option value="true">Активен</option><option value="false">Неактивен</option>
        </SelectField>
      </FormGrid>
      <Button type="submit" disabled={locked||!memberEmail}>Сохранить профиль</Button>
    </form>}
    <h3>Политика маршрутизации очереди</h3>
    <FormGrid>
      <SelectField label="Очередь маршрутизации" value={queueId}
        onChange={event=>{setQueueId(event.target.value);mutation.changed();}}>
        {queues.map(queue=><option key={queue.queueId} value={queue.queueId}>{queue.name}</option>)}
      </SelectField>
    </FormGrid>
    {selectedPolicy&&<p>Политика v{selectedPolicy.version.toString()} ·
      {selectedPolicy.active?"Активна":"Неактивна"} ·
      {policy.data?.current?"Версии навыков актуальны":"Версии навыков требуют обновления"}</p>}
    {writable&&queueId&&<form key={queueId+"-"+(selectedPolicy?.version.toString()??"new")}
      aria-label="Настроить политику очереди" onChange={mutation.changed} onSubmit={submitPolicy}>
      <FormGrid>
        <label>Обязательные навыки
          <select name="requiredSkillIds" multiple size={Math.min(6,Math.max(3,activeSkills.length))}
            defaultValue={selectedPolicy?.requiredSkills.map(skill=>skill.skillId)??[]}
            aria-label="Обязательные навыки">
            {activeSkills.map(skill=><option key={skill.skillId} value={skill.skillId}>
              {skill.name} · {skill.skillId} · v{skill.version.toString()}
            </option>)}
          </select>
        </label>
        <SelectField name="active" label="Активность" defaultValue={String(selectedPolicy?.active??true)}>
          <option value="true">Активна</option><option value="false">Неактивна</option>
        </SelectField>
        <p>Стратегия: наименьшая доля открытой нагрузки от индивидуальной ёмкости.</p>
      </FormGrid>
      <Button type="submit" disabled={locked}>Сохранить политику</Button>
    </form>}
    <MutationNotice state={mutation}/>
    {workload.data&&<section>
      <h3>Нагрузка очереди</h3>
      <p>Открытых обращений: {workload.data.openCaseCount.toString()} · без исполнителя: {workload.data.unassignedCaseCount.toString()}</p>
      <p>{workload.data.explanation}</p>
      <Candidates candidates={workload.data.candidates}/>
    </section>}
    {record&&<section>
      <h3>Предварительный маршрут</h3>
      <QueryNotice query={preview}/>
      <p>{preview.data?.explanation??"Предварительный расчёт недоступен."}</p>
      {preview.data?.selectedMemberEmail&&<p>Предлагаемый исполнитель: {preview.data.selectedMemberEmail}</p>}
      {preview.data&&<Candidates candidates={preview.data.candidates}/>}
      <Button variant="secondary" disabled={locked||preview.busy||!record}
        onClick={()=>void preview.reload().catch(()=>{})}>Рассчитать маршрут</Button>
      {canDispatch&&<Button disabled={locked||preview.busy} onClick={()=>{
        const current=preview.data;
        const currentPolicy=current?.policy;
        if(!current||!currentPolicy||!current.selectedMemberEmail)return;
        void mutation.runIntent(()=>prepareMutation(api.supportRouting.dispatchCaseRouting,{
          caseId:record.caseId,expectedPolicyVersion:currentPolicy.version,
          precondition:{idempotencyKey:mutation.key,expectedVersion:record.version},
        },record.caseId),refreshCase);
      }}>Назначить автоматически</Button>}
      <h3>История автоматической маршрутизации</h3>
      <QueryNotice query={history}/>
      <DecisionHistory decisions={history.data?.decisions??[]}/>
      <p><Button variant="secondary" disabled={history.busy||!historyCursor}
        onClick={()=>setHistoryCursor("")}>В начало</Button>{" "}
        <Button variant="secondary" disabled={history.busy||!history.data?.pageInfo?.nextPageToken}
          onClick={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}>Следующая страница</Button>
      </p>
    </section>}
  </Card>;
}
