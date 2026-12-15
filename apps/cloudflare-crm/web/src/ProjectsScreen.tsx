import {useCallback,useRef,useState} from "react";
import type {FormEvent} from "react";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {MemberRole,ProjectKind,ProjectStatus,ProjectRecordKind,AutomationTrigger,AutomationRunStatus,AutomationCalendarFrequency,TaskStatus,OperationalFieldKind} from "@ultimate-crm/client/cloudflare";
import type {Project,Milestone,OperationalCaseField,OperationalCase,Task} from "@ultimate-crm/client/cloudflare";
import {api,newId,field,dateText,timestamp} from "./api";
import {useMutation,useQuery,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {AccountPicker,AccountName} from "./Pickers";
import {ownerLabel,ownerWire} from "./ownerCatalog";
import {allPages,dateBounds,localDateTime,numberOrUnknown,OwnerPicker,requiredOwner,useOwners,useStaff} from "./projectFields";
import {enumValue} from "./enumFields";
import {projectHref,customerProjectHref,scopeHref,taskHref,scheduledTasksHref} from "./routes";
import type {ProjectSelection,ProjectView} from "./routes";
import {navigateTo} from "./navigation";
import {SearchField} from "./SearchField";

const kinds=[ProjectKind.CUSTOMER_DELIVERY,ProjectKind.INTERNAL_OPERATIONS,ProjectKind.IMPLEMENTATION] as const;
const statuses=[ProjectStatus.PLANNED,ProjectStatus.ACTIVE,ProjectStatus.PAUSED,ProjectStatus.COMPLETED,ProjectStatus.CANCELLED] as const;
const statusLabel=(value:ProjectStatus)=>({[ProjectStatus.PLANNED]:"План",[ProjectStatus.ACTIVE]:"В работе",
  [ProjectStatus.PAUSED]:"Пауза",[ProjectStatus.COMPLETED]:"Завершён",[ProjectStatus.CANCELLED]:"Отменён",
  [ProjectStatus.UNSPECIFIED]:"Не определён"})[value];
const kindLabel=(value:ProjectKind)=>({[ProjectKind.CUSTOMER_DELIVERY]:"Работа для клиента",[ProjectKind.INTERNAL_OPERATIONS]:"Внутренние операции",
  [ProjectKind.IMPLEMENTATION]:"Внедрение",[ProjectKind.UNSPECIFIED]:"Не определён"})[value];
const recordKinds=[ProjectRecordKind.RISK,ProjectRecordKind.ISSUE,ProjectRecordKind.DECISION] as const;
const recordLabel=(value:ProjectRecordKind)=>({[ProjectRecordKind.RISK]:"Риск",[ProjectRecordKind.ISSUE]:"Проблема",
  [ProjectRecordKind.DECISION]:"Решение",[ProjectRecordKind.UNSPECIFIED]:"Не определён"})[value];
const views:ReadonlyArray<{value:ProjectView;label:string}>=[{value:"list",label:"Список"},{value:"kanban",label:"Канбан"},{value:"calendar",label:"Календарь"},{value:"timeline",label:"Хронология"}];
type Change=NonNullable<Extract<Parameters<typeof api.projects.changeProject>[0],{$typeName?:never}>["change"]>;
type Mutation=ReturnType<typeof useMutation>;
type Choices=NonNullable<ReturnType<typeof useOwners>["data"]>["choices"];
type FormSubmit=(data:FormData)=>Change;
const form=(event:FormEvent<HTMLFormElement>)=>{event.preventDefault();return new FormData(event.currentTarget);};
const emptySelection:ProjectSelection={projectId:"",view:"list",accountId:"",owner:"",search:"",day:"",status:""};

async function loadTemplates(signal:AbortSignal) {
  return allPages(async(pageToken)=>{
    const r=await api.projects.listWorkTemplates({page:{pageSize:100,pageToken}},{signal});
    return {rows:r.templates,next:r.pageInfo?.nextPageToken??""};
  });
}
function projectDetails(data:FormData) {
  const deadline=timestamp(field(data,"deadline"));
  return {title:field(data,"title").trim(),description:field(data,"description"),owner:requiredOwner(field(data,"owner")),
    ...(deadline?{deadline}:{}),customerVisible:data.has("customerVisible")};
}
function DetailFields({project,choices}:{project?:Project;choices:Choices}) {
  return <FormGrid>
    <TextField name="title" label="Название проекта" required maxLength={240} defaultValue={project?.details?.title??""}/>
    <label>Описание<textarea name="description" maxLength={4000} defaultValue={project?.details?.description??""}/></label>
    <OwnerPicker choices={choices} value={project?.details?.owner}/>
    <TextField name="deadline" label="Срок" type="datetime-local" step="1" defaultValue={localDateTime(project?.details?.deadline)}/>
    <label><input name="customerVisible" type="checkbox" defaultChecked={project?.details?.customerVisible??false}/> Разрешить ограниченную клиентскую видимость</label>
  </FormGrid>;
}
function ProjectSummary({project,selection,choices}:{project:Project;selection:ProjectSelection;choices:Choices}) {
  const complete=project.milestones.filter(m=>m.completedAt).length;
  return <Card title={project.details?.title??"Проект"}>
    <p>{statusLabel(project.status)} · {kindLabel(project.kind)} · этапы {complete}/{project.milestones.length}</p>
    {project.operationalCase&&<p>Рабочее дело: {project.operationalCase.title} · v{project.operationalCase.typeVersion.toString()}</p>}
    <p>Клиент: <AccountName accountId={project.accountId}/> · {ownerLabel(project.details?.owner,choices)}</p>
    <p>Срок: {dateText(project.details?.deadline)} · обновлён {dateText(project.updatedAt)}</p>
    <a href={projectHref({...selection,projectId:project.projectId})}>Открыть проект</a>
  </Card>;
}
// Calendar and timeline are projections of the same filtered, paged Project
// records. No client-side schedule or synthetic status is persisted.
type ProjectDate={id:string;project:Project;title:string;kind:string;at:{seconds:bigint;nanos:number}|undefined;done:boolean};
function ProjectDates({rows,selection,timeline}:{rows:Project[];selection:ProjectSelection;timeline:boolean}) {
  const events:ProjectDate[]=rows.flatMap(project=>{
    const title=project.details?.title??"Проект";
    const dates:ProjectDate[]=[{id:project.projectId+"/deadline",project,title,kind:"Срок проекта",at:project.details?.deadline,done:project.status===ProjectStatus.COMPLETED}];
    for(const m of project.milestones){
      dates.push({id:project.projectId+"/milestone/"+m.milestoneId,project,title:m.title,kind:"Срок этапа",at:m.deadline,done:!!m.completedAt});
      if(timeline&&m.completedAt)dates.push({id:project.projectId+"/completed/"+m.milestoneId,project,title:m.title,kind:"Этап выполнен",at:m.completedAt,done:true});
    }
    if(timeline){
      dates.push({id:project.projectId+"/created",project,title,kind:"Проект создан",at:project.createdAt,done:true});
      for(const r of project.records){
        dates.push({id:project.projectId+"/record/"+r.recordId,project,title:r.title,kind:recordLabel(r.kind),at:r.createdAt,done:!!r.resolvedAt});
        if(r.resolvedAt)dates.push({id:project.projectId+"/resolved/"+r.recordId,project,title:r.title,kind:"Запись закрыта",at:r.resolvedAt,done:true});
      }
    }
    return dates;
  });
  const grouped=new Map<string,ProjectDate[]>();
  const day=(item:ProjectDate)=>item.at?localDateTime(item.at).slice(0,10):"";
  for(const item of events.filter(item=>!selection.day||day(item)===selection.day).sort((a,b)=>{
    if(!a.at)return b.at?1:0;
    if(!b.at)return -1;
    return a.at.seconds<b.at.seconds?-1:a.at.seconds>b.at.seconds?1:a.at.nanos-b.at.nanos;
  })){
    const key=day(item);const group=grouped.get(key)??[];group.push(item);grouped.set(key,group);
  }
  return <section aria-label={timeline?"Хронология проектов":"Календарь проектов"}>
    <h2>{timeline?"Хронология проектов":"Календарь сроков"}</h2>
    <p>{timeline?"События и сроки из текущих карточек. Полная история версий находится в проекте.":"Сроки проектов и этапов по дням."} Текущая страница выбранных проектов.</p>
    {grouped.size===0&&<p>Нет событий на выбранную дату.</p>}
    {[...grouped].map(([key,items])=><Card key={key||"undated"} title={key||"Без срока"}><ul>{items.map(item=><li key={item.id}>
      <a href={projectHref({...selection,projectId:item.project.projectId})}>{item.title}</a>
      {" · "}{item.kind} · {dateText(item.at)} · {item.project.details?.title??"Проект"}{item.done?" · выполнено":""}
    </li>)}</ul></Card>)}
  </section>;
}
function Portfolio({accountId}:{accountId:string}) {
  const q=useQuery(useCallback((signal:AbortSignal)=>api.projects.getProjectPortfolio(accountId?{accountId}:{},{signal}),[accountId]));
  const v=!q.busy&&!q.error&&!q.stale?q.data:undefined;
  return <Card title="Портфель проектов"><QueryNotice query={q}/>{v&&<>
    <p>Всего: {v.projectCount.toString()} · активных {v.activeCount.toString()} · завершённых {v.completedCount.toString()} · просрочено {v.overdueCount.toString()}</p>
    <p>Этапы: {v.completedMilestoneCount.toString()}/{v.milestoneCount.toString()} · учтённое время: {v.observedSeconds===undefined?"неизвестно":v.observedSeconds.toString()+" с"}</p>
    <p>Наблюдений: {v.observationCount.toString()} · время неизвестно: {v.unknownDurationCount.toString()} · затраты неизвестны: {v.unknownCostCount.toString()}</p>
    {v.costs.map(c=><p key={c.currencyCode}>{c.currencyCode}: {c.minorUnits.toString()} минимальных единиц · {c.observationCount.toString()} наблюдений</p>)}
    <p>На {dateText(v.asOf)}. Только зарегистрированные наблюдения, не бухгалтерское списание.</p>
  </>}</Card>;
}
export function ProjectsScreen({selection=emptySelection}:{selection?:ProjectSelection}) {
  const me=useStaff();const admin=!me.busy&&!me.error&&!me.stale&&me.data?.active===true&&me.data.role===MemberRole.ADMIN;
  const owners=useOwners();const choices=owners.data?.choices??[];
  const [cursor,setCursor]=useState("");const [creating,setCreating]=useState(false);const [draftId,setDraftId]=useState(newId);
  const [portfolioRevision,setPortfolioRevision]=useState(0);
  const list=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(selection.projectId)return undefined;
    const owner=ownerWire(selection.owner);const bounds=dateBounds(selection.day);
    return api.projects.listProjects({page:{pageSize:25,pageToken:cursor},
      ...(selection.accountId?{accountId:selection.accountId}:{}),...(owner?{owner}:{}),
      ...(selection.status?{status:enumValue(selection.status,statuses,"Статус проекта")}:{}),
      ...(selection.search?{search:selection.search}:{}),...(bounds.start?{deadlineAfter:bounds.start}:{}),
      ...(bounds.end?{deadlineBefore:bounds.end}:{})},{signal});
  },[selection.projectId,selection.accountId,selection.owner,selection.status,selection.search,selection.day,cursor]));
  const selectedId=selection.projectId||selection.selectedProjectId||"";
  const detail=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedId)return undefined;
    return (await api.projects.getProject({projectId:selectedId},{signal})).project;
  },[selectedId]));
  const selectedProject=!detail.busy&&!detail.error&&!detail.stale&&detail.data?.projectId===selectedId?detail.data:undefined;
  const openedProject=!detail.error&&detail.data?.projectId===selection.projectId?detail.data:undefined;
  const refresh=async()=>{await Promise.all([list.reload(),detail.reload()]);setPortfolioRevision(v=>v+1);};
  const mutation=useMutation({storageKey:"crm.projects.pending.v1",lookup:async({resourceId,key},signal)=>{
    const [kind="",id=""]=resourceId.split("/");
    if(kind==="project")return (await api.projects.getProject({projectId:id,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    if(kind==="template")return (await api.projects.getWorkTemplate({templateId:id,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    if(kind==="grant")return (await api.projects.getProjectGrant({grantId:id,receiptIdempotencyKey:key},{signal})).confirmedMutation;
    return undefined;
  },refresh});
  const busy=mutation.busy||mutation.pending;
  const setFilter=(patch:Partial<ProjectSelection>)=>{if(navigateTo(projectHref({...selection,...patch})))setCursor("");};
  const confirmedList=!list.busy&&!list.error&&!list.stale?list.data:undefined;
  const rows=confirmedList?.projects??[];
  return <>
    <PageHeader title={openedProject?.details?.title??"Проекты"} description="Проекты, этапы, ответственность, задачи, сроки и результат."/>
    <QueryNotice query={me}/><QueryNotice query={owners}/><MutationNotice state={mutation}/>
    {selection.projectId?<><p><a href={projectHref({...selection,projectId:"",selectedProjectId:selection.projectId})}>К портфелю</a></p><QueryNotice query={detail}/>
      {openedProject&&<ProjectDetail key={openedProject.projectId} project={openedProject} choices={choices} admin={admin} current={!detail.busy&&!detail.error&&!detail.stale&&!me.busy&&!me.error&&!me.stale} mutation={mutation} refresh={refresh}/>}</>:<>
      <Portfolio key={portfolioRevision} accountId={selection.accountId}/>
      <AccountPicker label="Клиент: фильтр" required={false} value={selection.accountId} onSelect={accountId=>setFilter({accountId})}/>
      <FormGrid>
        <SelectField label="Ответственный: фильтр" value={selection.owner} onChange={e=>setFilter({owner:e.target.value})}><option value="">Все</option>{choices.map(c=><option key={c.value} value={c.value}>{c.label}</option>)}</SelectField>
        <SelectField label="Статус" value={selection.status} onChange={e=>setFilter({status:e.target.value})}><option value="">Все</option>{statuses.map(s=><option key={s} value={s}>{statusLabel(s)}</option>)}</SelectField>
        <TextField label="Дата срока проекта или этапа" type="date" value={selection.day} onChange={e=>setFilter({day:e.target.value})}/>
      </FormGrid>
      <SearchField label="Поиск проектов" submitted={selection.search} onSearch={search=>setFilter({search})}/>
      <p>{views.map(v=><span key={v.value}><a aria-current={v.value===selection.view?"page":undefined} href={projectHref({...selection,view:v.value})}>{v.label}</a>{" · "}</span>)}</p>
      {selection.selectedProjectId&&<section aria-label="Выбранный проект">
        <h2>Выбранный проект</h2>
        <p>Выбор сохраняется при смене представления. Это отдельное чтение исходного проекта, независимо от текущей страницы и фильтров.</p>
        <QueryNotice query={{...detail,stale:false}}/>
        {selectedProject&&<><p>{selectedProject.details?.title??"Проект"}</p>
          <p>ID: {selectedProject.projectId}</p><p>Срок: {dateText(selectedProject.details?.deadline)}</p>
          <p><a href={projectHref({...selection,projectId:selectedProject.projectId})}>Открыть выбранный проект</a></p>
        </>}
        <p><a href={projectHref({...selection,selectedProjectId:""})}>Снять выбор проекта</a></p>
      </section>}
      {admin&&<Button disabled={busy} onClick={()=>{setCreating(!creating);mutation.changed();}}>Новый проект</Button>}
      {creating&&admin&&<Card title="Новый проект"><form key={draftId} onChange={mutation.changed} onSubmit={event=>{
        const data=form(event);void mutation.runIntent(()=>prepareMutation(api.projects.createProject,{
          projectId:draftId,accountId:field(data,"accountId"),kind:enumValue(field(data,"kind"),kinds,"Вид проекта"),
          details:projectDetails(data),precondition:{idempotencyKey:mutation.key}
        },"project/"+draftId),async()=>{setCreating(false);setDraftId(newId());await refresh();});
      }}><fieldset disabled={busy}><AccountPicker initialAccountId={selection.accountId}/>
        <SelectField label="Вид проекта" name="kind">{kinds.map(k=><option key={k} value={k}>{kindLabel(k)}</option>)}</SelectField>
        <DetailFields choices={choices}/><Button type="submit">Создать проект</Button>
      </fieldset></form></Card>}
      <Button variant="secondary" disabled={busy||list.busy} onClick={()=>{setPortfolioRevision(v=>v+1);void list.reload().catch(()=>{});if(selection.selectedProjectId)void detail.reload().catch(()=>{});}}>Обновить проекты</Button>
      <QueryNotice query={list}/>
      {confirmedList&&rows.length===0&&<p>Проектов не найдено.</p>}
      {confirmedList&&(selection.view==="kanban"?<FormGrid>{statuses.map(status=><section key={status}><h2>{statusLabel(status)}</h2>
        {rows.filter(p=>p.status===status).map(p=><ProjectSummary key={p.projectId} project={p} selection={selection} choices={choices}/>)}</section>)}</FormGrid>:
      selection.view==="calendar"||selection.view==="timeline"?<ProjectDates rows={rows} selection={selection} timeline={selection.view==="timeline"}/>:
      rows.map(p=><ProjectSummary key={p.projectId} project={p} selection={selection} choices={choices}/>))}
      {confirmedList&&<Paging busy={busy} next={confirmedList.pageInfo?.nextPageToken??""} onFirst={()=>setCursor("")} onNext={()=>setCursor(confirmedList.pageInfo?.nextPageToken??"")}/> }
    </>}
  </>;
}

type RecurringLink=(task:Task,milestoneId:string)=>void;
function RecurringRuns({project,ruleId,version,tasks,editable,busy,onLink}:{project:Project;ruleId:string;version:bigint;tasks:Task[]|undefined;editable:boolean;busy:boolean;onLink:RecurringLink}){
  const [cursor,setCursor]=useState("");
  const runs=useQuery(useCallback((signal:AbortSignal)=>api.automations.listAutomationRuns({ruleId,page:{pageSize:25,pageToken:cursor}},{signal}),[ruleId,cursor]));
  const confirmed=!runs.busy&&!runs.error&&!runs.stale?runs.data:undefined;
  const rows=confirmed?.runs.filter(run=>run.ruleVersion===version)??[];
  const next=confirmed?.pageInfo?.nextPageToken??"";
  const milestones=project.milestones.filter(m=>!m.completedAt);
  return <section aria-label="Запуски расписания">
    <QueryNotice query={{...runs,stale:false}}/>
    <Button variant="secondary" disabled={runs.busy} onClick={()=>void runs.reload().catch(()=>{})}>Обновить запуски</Button>
    <p>Запуски версии {version.toString()}. История разделена на страницы; прежние версии не смешиваются с текущей.</p>
    {confirmed&&rows.length===0&&<p>{cursor||next?"На этой странице нет запусков текущей версии.":"Запусков текущей версии пока нет."}</p>}
    {confirmed&&<ul>{rows.map(run=>{
      const committed=!run.omitPrimaryTask&&run.status===AutomationRunStatus.COMMITTED&&!!run.taskId&&!!run.taskRequestId;
      const task=committed?tasks?.find(t=>t.taskId===run.taskId&&t.accountId===project.accountId):undefined;
      const linked=project.tasks.find(t=>t.taskId===run.taskId);
      return <li key={run.sourceEventId+"/"+run.ruleVersion.toString()}>
        {new Date(Number(run.createdAtUnixMillis)).toLocaleString("ru")} · {committed?
          <a href={taskHref(run.taskId,project.accountId)}>Открыть созданную задачу</a>:
          run.status===AutomationRunStatus.CANCELLED?"Отменён":run.status===AutomationRunStatus.NO_ACTION?"Без действия":"Ожидает подтверждения"}
        {committed&&linked&&<p>Связана с этапом: {project.milestones.find(m=>m.milestoneId===linked.milestoneId)?.title??"Этап проекта"}</p>}
        {committed&&!linked&&!task&&<p>Актуальная задача не подтверждена. Обновите связанные задачи.</p>}
        {task&&<p>{task.subject} · версия {task.version.toString()} · срок {dateText(task.dueAt)}</p>}
        {editable&&task&&!linked&&milestones.length>0&&<form onSubmit={event=>{
          const data=form(event),milestoneId=field(data,"milestone");
          if(!busy&&milestones.some(m=>m.milestoneId===milestoneId))onLink(task,milestoneId);
        }}><fieldset disabled={busy}>
          <SelectField label="Этап для периодической задачи" name="milestone" required><option value="">Выберите</option>{milestones.map(m=><option key={m.milestoneId} value={m.milestoneId}>{m.title}</option>)}</SelectField>
          <Button type="submit">Связать периодическую задачу</Button>
        </fieldset></form>}
      </li>;
    })}</ul>}
    {confirmed&&<Paging busy={false} next={next} onFirst={()=>setCursor("")} onNext={()=>setCursor(next)}/>}
  </section>;
}
function RecurringTasks({project,admin,tasks,editable,busy,onLink}:{project:Project;admin:boolean;tasks:Task[]|undefined;editable:boolean;busy:boolean;onLink:RecurringLink}) {
  const accountId=project.accountId;
  const [ruleId,setRuleId]=useState("");
  const rules=useQuery(useCallback(async(signal:AbortSignal)=>{
    const rows=await allPages(async(pageToken)=>{
      const r=await api.automations.listAutomationRules({page:{pageSize:100,pageToken}},{signal});
      return {rows:r.rules,next:r.pageInfo?.nextPageToken??""};
    });
    return rows.filter(r=>r.trigger===AutomationTrigger.SCHEDULE_DUE&&r.scheduleAccountId===accountId&&!r.omitPrimaryTask);
  },[accountId]));
  const confirmed=!rules.busy&&!rules.error&&!rules.stale?rules.data:undefined;
  const selected=confirmed?.find(r=>r.ruleId===ruleId);
  return <section aria-label="Расписание задач клиента">
    <h3>Расписание задач клиента</h3>
    <p>Повторяющиеся задачи создаёт штатный планировщик Activities. Подтверждённую задачу можно связать с открытым этапом проекта. Шаблон проекта применяется отдельно.</p>
    {admin&&<p><a href={scheduledTasksHref(accountId)}>Настроить повторяющуюся задачу</a></p>}
    <QueryNotice query={{...rules,stale:false}}/>
    <Button variant="secondary" disabled={rules.busy} onClick={()=>void rules.reload().catch(()=>{})}>Обновить расписания</Button>
    {confirmed?.length===0&&<p>Нет расписаний для этого клиента.</p>}
    <ul>{confirmed?.map(r=><li key={r.ruleId}>
      {r.taskSubject} · {r.enabled?"активно":"отключено"} · {r.assigneeEmail} · {r.scheduleCalendarFrequency===AutomationCalendarFrequency.UNSPECIFIED?
        (r.scheduleIntervalSeconds===0n?"однократно":"каждые "+r.scheduleIntervalSeconds.toString()+" с"):
        ({[AutomationCalendarFrequency.DAILY]:"дни",[AutomationCalendarFrequency.WEEKLY]:"недели",[AutomationCalendarFrequency.MONTHLY]:"месяцы"}[r.scheduleCalendarFrequency])+" · интервал "+r.scheduleCalendarInterval.toString()+" · повторов "+r.scheduleCalendarCount.toString()}
      {" "}<Button variant="secondary" onClick={()=>setRuleId(r.ruleId===ruleId?"":r.ruleId)}>{r.ruleId===ruleId?"Скрыть запуски":"Показать запуски"}</Button>
    </li>)}</ul>
    {selected&&<RecurringRuns key={selected.ruleId+"/"+selected.version.toString()} project={project} ruleId={selected.ruleId} version={selected.version} tasks={tasks} editable={editable} busy={busy} onLink={onLink}/>}
  </section>;
}

type CaseField=Pick<OperationalCaseField,"fieldId"|"label"|"kind"|"required">;
const fieldKinds=[OperationalFieldKind.TEXT,OperationalFieldKind.FLAG] as const;
function CaseFieldEditor({initial,onChanged}:{initial:readonly CaseField[];onChanged:()=>void}) {
  const [rows,setRows]=useState<CaseField[]>(()=>initial.map(f=>({...f})));
  return <section aria-label="Поля типа рабочего дела">
    <h4>Дополнительные поля рабочего дела</h4>
    <p>Без дополнительных полей это обычный повторяемый шаблон. До 12 полей, текст до 240 байт или ответ «Да / Нет».</p>
    {rows.map((row,index)=><FormGrid key={row.fieldId}>
      <input type="hidden" name="caseFieldId" value={row.fieldId}/>
      <TextField name={"caseLabel/"+row.fieldId} label={"Название поля "+(index+1)} required maxLength={120} defaultValue={row.label}/>
      <SelectField name={"caseKind/"+row.fieldId} label={"Тип поля "+(index+1)} defaultValue={row.kind}>
        <option value={OperationalFieldKind.TEXT}>Текст</option><option value={OperationalFieldKind.FLAG}>Да / Нет</option>
      </SelectField>
      <label><input type="checkbox" name={"caseRequired/"+row.fieldId} defaultChecked={row.required}/> Обязательное поле</label>
      <Button type="button" variant="secondary" onClick={()=>{setRows(old=>old.filter(f=>f.fieldId!==row.fieldId));onChanged();}}>Удалить поле {index+1}</Button>
    </FormGrid>)}
    <Button type="button" variant="secondary" disabled={rows.length>=12} onClick={()=>{setRows(old=>[...old,{fieldId:newId(),label:"",kind:OperationalFieldKind.TEXT,required:false}]);onChanged();}}>Добавить поле рабочего дела</Button>
  </section>;
}
function readCaseFields(data:FormData):CaseField[] {
  return data.getAll("caseFieldId").map(raw=>{
    const fieldId=String(raw);
    return {fieldId,label:field(data,"caseLabel/"+fieldId),kind:enumValue(field(data,"caseKind/"+fieldId),fieldKinds,"Тип поля"),required:data.has("caseRequired/"+fieldId)};
  });
}
function CaseIntake({fields}:{fields:readonly CaseField[]}) {
  return <FormGrid>{fields.map(f=>f.kind===OperationalFieldKind.TEXT?
    <TextField key={f.fieldId} label={f.label} name={"caseValue/"+f.fieldId} required={f.required} maxLength={240}/>:
    <SelectField key={f.fieldId} label={f.label} name={"caseValue/"+f.fieldId} required={f.required}><option value="">Не указано</option><option value="yes">Да</option><option value="no">Нет</option></SelectField>)}</FormGrid>;
}
type CaseValue={fieldId:string;value:{case:"text";value:string}|{case:"flag";value:boolean}};
function readCaseValues(fields:readonly CaseField[],data:FormData):CaseValue[] {
  const result:CaseValue[]=[];
  for(const f of fields){
    const value=field(data,"caseValue/"+f.fieldId);
    if(!value){if(f.required)throw Error("Заполните обязательное поле: "+f.label);continue;}
    if(f.kind===OperationalFieldKind.TEXT){
      if(new TextEncoder().encode(value).length>240)throw Error("Текст поля слишком длинный: "+f.label);
      result.push({fieldId:f.fieldId,value:{case:"text",value}});
    }else if(f.kind===OperationalFieldKind.FLAG&&(value==="yes"||value==="no")){
      result.push({fieldId:f.fieldId,value:{case:"flag",value:value==="yes"}});
    }else throw Error("Некорректное значение поля: "+f.label);
  }
  return result;
}
function OperationalCaseSummary({instance}:{instance:OperationalCase}){
  return <Card title="Рабочее дело">
    <p>Тип: {instance.title} · версия типа {instance.typeVersion.toString()}</p>
    <p>Исходные значения зафиксированы при регистрации. Состояние, исполнители и этапы — в этом проекте.</p>
    <dl>{instance.fields.map(f=>{
      const value=instance.values.find(v=>v.fieldId===f.fieldId)?.value;
      return <div key={f.fieldId}><dt>{f.label}</dt><dd>{value?.case==="text"?value.value:value?.case==="flag"?value.value?"Да":"Нет":"Не указано"}</dd></div>;
    })}</dl>
  </Card>;
}

function AppliedTemplate({application:a}:{application:Project["applications"][number]}) {
  const [expanded,setExpanded]=useState(false);
  const revision=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!expanded)return undefined;
    const result=await api.projects.getWorkTemplate({templateId:a.templateId,version:a.templateVersion},{signal});
    const template=result.template;
    if(!template||template.templateId!==a.templateId||template.version!==a.templateVersion)throw Error("Редакция шаблона не подтверждена.");
    return template;
  },[expanded,a.templateId,a.templateVersion]));
  const confirmed=expanded&&!revision.busy&&!revision.error&&!revision.stale?revision.data:undefined;
  return <section aria-label={"Применение шаблона "+a.applicationId}>
    <p>ID шаблона: {a.templateId} · версия {a.templateVersion.toString()} · период {a.periodKey}</p>
    <Button variant="secondary" onClick={()=>setExpanded(value=>!value)}>{expanded?"Скрыть редакцию шаблона":"Открыть применённую редакцию"}</Button>
    {expanded&&<><QueryNotice query={revision}/>{confirmed&&<p>Применённый шаблон: {confirmed.title} · v{confirmed.version.toString()}</p>}</>}
  </section>;
}

function ProjectDetail({project:p,choices,admin,current,mutation,refresh}:{project:Project;choices:Choices;admin:boolean;current:boolean;mutation:Mutation;refresh:()=>Promise<unknown>}) {
  const busy=mutation.busy||mutation.pending;
  const editable=admin&&current&&p.status!==ProjectStatus.COMPLETED&&p.status!==ProjectStatus.CANCELLED;
  const [milestoneId,setMilestoneId]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const [grantCursor,setGrantCursor]=useState("");
  const [templateId,setTemplateId]=useState("");
  const [grantId,setGrantId]=useState(newId);
  const [draftMilestone,setDraftMilestone]=useState(newId);
  const [draftStream,setDraftStream]=useState(newId);
  const [draftRecord,setDraftRecord]=useState(newId);
  const recordHeadings=useRef(new Map<string,HTMLHeadingElement>());
  const [draftObservation,setDraftObservation]=useState(newId);
  const [draftApplication,setDraftApplication]=useState(newId);
  const [period,setPeriod]=useState("");
  const [draftTemplate,setDraftTemplate]=useState(newId);
  const templates=useQuery(useCallback(loadTemplates,[]));
  const history=useQuery(useCallback((signal:AbortSignal)=>api.projects.listProjectHistory({projectId:p.projectId,page:{pageSize:25,pageToken:historyCursor}},{signal}),[p.projectId,p.version,historyCursor]));
  const grants=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!admin)return undefined;
    return api.projects.listProjectGrants({projectId:p.projectId,page:{pageSize:25,pageToken:grantCursor}},{signal});
  },[admin,p.projectId,p.version,grantCursor]));
  const confirmedHistory=!history.busy&&!history.error&&!history.stale?history.data:undefined;
  const confirmedGrants=admin&&current&&!grants.busy&&!grants.error&&!grants.stale?grants.data:undefined;
  const tasks=useQuery(useCallback(async(signal:AbortSignal)=>allPages(async(pageToken)=>{
    const r=await api.tasks.listTasks({accountId:p.accountId,page:{pageSize:100,pageToken}},{signal});
    return {rows:r.tasks,next:r.pageInfo?.nextPageToken??""};
  }),[p.accountId,p.version]));
  const confirmedTasks=!tasks.busy&&!tasks.error&&!tasks.stale?tasks.data:undefined;
  const submit=(make:()=>Change,after?:()=>void)=>void mutation.runIntent(()=>prepareMutation(api.projects.changeProject,{
    projectId:p.projectId,change:make(),precondition:{expectedVersion:p.version,idempotencyKey:mutation.key}
  },"project/"+p.projectId),async()=>{after?.();await refresh();});
  const onForm=(make:FormSubmit,after?:()=>void)=>(event:FormEvent<HTMLFormElement>)=>{const data=form(event);submit(()=>make(data),after);};
  const selected=p.milestones.find(m=>m.milestoneId===milestoneId);
  const transitions=p.status===ProjectStatus.PLANNED?[ProjectStatus.ACTIVE,ProjectStatus.CANCELLED]:
    p.status===ProjectStatus.ACTIVE?[ProjectStatus.PAUSED,ProjectStatus.COMPLETED,ProjectStatus.CANCELLED]:
    p.status===ProjectStatus.PAUSED?[ProjectStatus.ACTIVE,ProjectStatus.CANCELLED]:[];
  const confirmedTemplates=!templates.busy&&!templates.error&&!templates.stale?templates.data:undefined;
  const template=confirmedTemplates?.find(t=>t.templateId===templateId);
  const templateReady=!!confirmedTemplates&&(!templateId||!!template);
  const appliedPeriod=template&&period?p.applications.find(a=>a.templateId===template.templateId&&a.periodKey===period):undefined;
  const saveTemplate=(data:FormData)=>void mutation.runIntent(()=>{
    if(!templateReady)throw Error("Список шаблонов или выбранная редакция не подтверждены.");
    const target=template?.templateId??draftTemplate;
    const title=field(data,"title");
    return prepareMutation(api.projects.publishWorkTemplate,{
      templateId:target,title,caseFields:readCaseFields(data),workstreams:p.workstreams.map(s=>({workstreamId:s.workstreamId,title:s.title})),
      milestones:p.milestones.map(m=>({milestoneId:m.milestoneId,workstreamId:m.workstreamId,title:m.title,dependencyIds:m.dependencyIds,
        checklist:m.checklist.map(c=>({itemId:c.itemId,title:c.title,completed:false}))})),
      precondition:{idempotencyKey:mutation.key,...(template?{expectedVersion:template.version}:{})}
    },"template/"+target);
  },async()=>{setDraftTemplate(newId());await templates.reload();});
  const canIssueGrant=admin&&current&&!!confirmedGrants&&p.details?.customerVisible===true&&p.kind!==ProjectKind.INTERNAL_OPERATIONS&&p.status!==ProjectStatus.CANCELLED;
  const publishGrant=(data:FormData)=>void mutation.runIntent(()=>{
    if(!canIssueGrant)throw Error("Актуальные разрешения проекта не подтверждены.");
    const expiresAt=timestamp(field(data,"expiresAt"));if(!expiresAt)throw Error("Укажите срок доступа");
    return prepareMutation(api.projects.changeProjectGrant,{grantId,change:{case:"issue",value:{projectId:p.projectId,subject:field(data,"subject"),expiresAt}},precondition:{idempotencyKey:mutation.key}},"grant/"+grantId);
  },async()=>{setGrantId(newId());await grants.reload();});
  return <>
    <Card title="Состояние и ответственность"><p>ID: {p.projectId}</p><p>{kindLabel(p.kind)} · {statusLabel(p.status)} · версия {p.version.toString()}</p>
      <p>Клиент: <AccountName accountId={p.accountId}/> · {ownerLabel(p.details?.owner,choices)} · срок {dateText(p.details?.deadline)}</p>
      <p>{p.details?.description}</p>
      {editable&&<>{transitions.map(status=><Button key={status} disabled={busy} variant="secondary" onClick={()=>submit(()=>({case:"transition",value:status}))}>{statusLabel(status)}</Button>)}
        <details><summary>Изменить проект</summary><form key={p.version.toString()} onChange={mutation.changed} onSubmit={onForm(data=>({case:"edit",value:projectDetails(data)}))}>
          <fieldset disabled={busy}><DetailFields project={p} choices={choices}/><Button type="submit">Сохранить</Button></fieldset>
        </form></details></>}
    </Card>
    {p.operationalCase&&<OperationalCaseSummary instance={p.operationalCase}/>}
    <Card title="Рабочие направления и этапы">
      <QueryNotice query={tasks}/><Button variant="secondary" disabled={tasks.busy||busy} onClick={()=>void tasks.reload().catch(()=>{})}>Обновить связанные задачи</Button>
      {p.workstreams.length===0&&<p>Пока нет направлений.</p>}
      {p.workstreams.map(stream=><section key={stream.workstreamId}><h3>{stream.title}</h3>
        {p.milestones.filter(m=>m.workstreamId===stream.workstreamId).map(m=><div key={m.milestoneId}>
          <h4>{m.title} · {m.completedAt?"Выполнен":"Открыт"}</h4>
          <p>Ответственный: {ownerLabel(m.owner,choices)} · срок {dateText(m.deadline)}</p>
          <p>Зависимости: {m.dependencyIds.map(id=>p.milestones.find(x=>x.milestoneId===id)?.title??id).join(", ")||"нет"}</p>
          {m.checklist.map(c=><label key={c.itemId}><input type="checkbox" checked={c.completed} disabled={!editable||busy||!!m.completedAt}
            onChange={e=>submit(()=>({case:"setChecklist",value:{milestoneId:m.milestoneId,itemId:c.itemId,completed:e.target.checked}}))}/>{c.title}</label>)}
          <ul>{p.tasks.filter(t=>t.milestoneId===m.milestoneId).map(t=>{
            const task=confirmedTasks?.find(x=>x.taskId===t.taskId);
            return <li key={t.taskId}>{task?<a href={taskHref(t.taskId,p.accountId)}>{task.subject}</a>:<span>Связанная задача · {t.taskId}</span>}
              {task?<p>{task.status===TaskStatus.COMPLETED?"Задача выполнена":"Задача открыта"} · Ответственный: {ownerLabel(task.owner,choices)} · срок {dateText(task.dueAt)} · текущая версия {task.version.toString()}</p>:<p>Актуальное состояние задачи не подтверждено.</p>}
              <small>Исходная версия связи: {t.linkedTaskVersion.toString()}</small>
            </li>;
          })}</ul>
          {editable&&!m.completedAt&&<><Button variant="secondary" disabled={busy} onClick={()=>{setMilestoneId(m.milestoneId);mutation.changed();}}>Изменить этап</Button>{" "}
            {p.status===ProjectStatus.ACTIVE&&<Button disabled={busy} onClick={()=>submit(()=>({case:"completeMilestoneId",value:m.milestoneId}))}>Завершить этап</Button>}</>}
        </div>)}
      </section>)}
      {editable&&<><form key={draftStream} onChange={mutation.changed} onSubmit={onForm(data=>({case:"addWorkstream",value:{workstreamId:draftStream,title:field(data,"title")}}),()=>setDraftStream(newId()))}>
        <fieldset disabled={busy}><TextField label="Название нового направления" name="title" required maxLength={240}/><Button type="submit">Добавить направление</Button></fieldset></form>
      {p.workstreams.length>0&&<><Button variant="secondary" disabled={busy} onClick={()=>{setMilestoneId("");setDraftMilestone(newId());mutation.changed();}}>Новый этап</Button>
        <MilestoneEditor key={(selected?.milestoneId??draftMilestone)+"/"+p.version.toString()} project={p} selected={selected} draftId={draftMilestone} choices={choices}
          disabled={busy} onChanged={mutation.changed} onSubmit={onForm(data=>{
            const deadline=timestamp(field(data,"deadline"));
            const checks=field(data,"newChecks").split("\n").map(v=>v.trim()).filter(Boolean).map(title=>({itemId:newId(),title,completed:false}));
            return {case:"saveMilestone",value:{milestoneId:selected?.milestoneId??draftMilestone,workstreamId:field(data,"stream"),
              title:field(data,"title"),owner:requiredOwner(field(data,"owner")),...(deadline?{deadline}:{}),
              dependencyIds:data.getAll("dependencies").map(String),checklist:[...(selected?.checklist??[]),...checks],customerVisible:data.has("customerVisible")}};
          },()=>{setMilestoneId("");setDraftMilestone(newId());})}/></>}
        <form onChange={mutation.changed} onSubmit={onForm(data=>{
          const task=confirmedTasks?.find(t=>t.taskId===field(data,"task"));if(!task)throw Error("Выберите задачу");
          return {case:"linkTask",value:{milestoneId:field(data,"milestone"),taskId:task.taskId,expectedTaskVersion:task.version}};
        })}><fieldset disabled={busy||tasks.busy||!!tasks.error||p.milestones.length===0}><FormGrid>
          <SelectField label="Этап для задачи" name="milestone" required><option value="">Выберите</option>{p.milestones.filter(m=>!m.completedAt).map(m=><option key={m.milestoneId} value={m.milestoneId}>{m.title}</option>)}</SelectField>
          <SelectField label="Существующая задача клиента" name="task" required><option value="">Выберите задачу</option>{confirmedTasks?.filter(t=>!p.tasks.some(x=>x.taskId===t.taskId)).map(t=><option key={t.taskId} value={t.taskId}>{t.subject}</option>)}</SelectField>
        </FormGrid><Button type="submit">Связать задачу</Button> <a href={scopeHref("tasks",p.accountId)}>Создать или открыть задачи клиента</a></fieldset></form>
      </>}
    </Card>
    <Card title="Риски, проблемы и решения">
      {p.records.length===0&&<p>Нет зарегистрированных записей.</p>}
      {p.records.map(r=>{
        const source=p.records.find(x=>x.recordId===r.sourceRecordId);
        return <section key={r.recordId}><h3 tabIndex={-1} ref={element=>{
          if(element)recordHeadings.current.set(r.recordId,element);
          else recordHeadings.current.delete(r.recordId);
        }}>{recordLabel(r.kind)}: {r.title}</h3><p>{r.description}</p>
        <p>ID: {r.recordId}</p>
        <p>{ownerLabel(r.owner,choices)} · {dateText(r.createdAt)} · источник {source?.title??(r.sourceRecordId?"не подтверждён":"—")}</p>
        {current&&source&&<Button variant="secondary" onClick={()=>recordHeadings.current.get(source.recordId)?.focus()}>Перейти к источнику: {source.title}</Button>}
        {r.resolvedAt?<p>{dateText(r.resolvedAt)}: {r.resolution}</p>:editable&&<form onChange={mutation.changed} onSubmit={onForm(data=>({case:"resolveRecord",value:{recordId:r.recordId,resolution:field(data,"reason")}}))}>
          <fieldset disabled={busy}><TextField label="Решение / результат" name="reason" required/><Button type="submit">Закрыть запись</Button></fieldset></form>}
      </section>;})}
      {editable&&<form key={draftRecord} onChange={mutation.changed} onSubmit={onForm(data=>{
        const source=field(data,"source");
        return {case:"recordRiskIssueDecision",value:{recordId:draftRecord,kind:enumValue(field(data,"kind"),recordKinds,"Вид записи"),title:field(data,"title"),
          description:field(data,"description"),owner:requiredOwner(field(data,"owner")),...(source?{sourceRecordId:source}:{})}};
      },()=>setDraftRecord(newId()))}><fieldset disabled={busy}><FormGrid>
        <SelectField label="Вид записи" name="kind">{recordKinds.map(k=><option key={k} value={k}>{recordLabel(k)}</option>)}</SelectField>
        <TextField label="Название" name="title" required/><label>Описание<textarea name="description"/></label><OwnerPicker choices={choices}/>
        <SelectField label="Исходный риск / проблема" name="source"><option value="">Нет</option>{p.records.map(r=><option value={r.recordId} key={r.recordId}>{r.title}</option>)}</SelectField>
      </FormGrid><Button type="submit">Добавить запись</Button></fieldset></form>}
    </Card>
    <Card title="Фактическое время и затраты">
      {p.observations.map(o=><p key={o.observationId}>{p.milestones.find(m=>m.milestoneId===o.milestoneId)?.title} · {o.elapsedSeconds===undefined?"Время неизвестно":o.elapsedSeconds.toString()+" с"} · {o.cost?o.cost.minorUnits.toString()+" "+o.cost.currencyCode+" (мин. единицы)":"Затраты неизвестны"} · источник {o.sourceReference} · {dateText(o.recordedAt)}</p>)}
      {editable&&<form key={draftObservation} onChange={mutation.changed} onSubmit={onForm(data=>{
        const elapsedSeconds=numberOrUnknown(field(data,"seconds")),minorUnits=numberOrUnknown(field(data,"cost"));
        return {case:"recordObservation",value:{observationId:draftObservation,milestoneId:field(data,"milestone"),sourceReference:field(data,"source"),
          ...(elapsedSeconds!==undefined?{elapsedSeconds}:{}),...(minorUnits!==undefined?{cost:{minorUnits,currencyCode:field(data,"currency").toUpperCase()}}:{})}};
      },()=>setDraftObservation(newId()))}><fieldset disabled={busy||p.milestones.length===0}><FormGrid>
        <SelectField label="Этап" name="milestone" required><option value="">Выберите этап</option>{p.milestones.map(m=><option key={m.milestoneId} value={m.milestoneId}>{m.title}</option>)}</SelectField>
        <TextField label="Источник наблюдения" name="source" required/>
        <TextField label="Фактическое время, секунды (пусто — неизвестно)" name="seconds" inputMode="numeric"/>
        <TextField label="Сумма в минимальных единицах (пусто — неизвестно)" name="cost" inputMode="numeric"/>
        <TextField label="Валюта ISO 4217" name="currency" maxLength={3}/>
      </FormGrid><Button type="submit">Записать наблюдение</Button></fieldset></form>}
    </Card>
    <Card title="Повторяемые работы и шаблоны"><RecurringTasks project={p} admin={admin&&current} tasks={confirmedTasks} editable={editable&&current} busy={busy} onLink={(task,milestoneId)=>submit(()=>({case:"linkTask",value:{milestoneId,taskId:task.taskId,expectedTaskVersion:task.version}}))}/><QueryNotice query={templates}/>
      {p.applications.map(a=><AppliedTemplate key={a.applicationId} application={a}/>)}
      {admin&&<SelectField label="Шаблон" value={templateId} disabled={!confirmedTemplates||busy} onChange={e=>{setTemplateId(e.target.value);setPeriod("");mutation.changed();}}><option value="">Новый шаблон</option>{templateId&&!template&&<option value={templateId} disabled>Выбранная редакция не подтверждена</option>}{confirmedTemplates?.map(t=><option key={t.templateId} value={t.templateId}>{t.title} · v{t.version.toString()}{t.caseFields.length?" · тип рабочего дела":""}</option>)}</SelectField>}
      {admin&&confirmedTemplates&&templateId&&!template&&<p>Выберите существующий шаблон или явно выберите новый.</p>}
      {admin&&templateReady&&<form key={(template?.templateId??draftTemplate)+"/"+(template?.version.toString()??"0")} onChange={mutation.changed} onSubmit={event=>saveTemplate(form(event))}><fieldset disabled={busy||p.milestones.length===0}>
        <TextField label="Название версии шаблона" name="title" required key={templateId} defaultValue={template?.title??p.details?.title??""}/>
        <p>Сохранить направления, этапы, зависимости и незаполненные чек-листы из текущего проекта.</p>
        <CaseFieldEditor initial={template?.caseFields??[]} onChanged={mutation.changed}/>
        <Button type="submit">Опубликовать {template?"новую версию":"шаблон"}</Button>
      </fieldset></form>}
      {editable&&template&&<form key={draftApplication+"/"+template.templateId+"/"+template.version.toString()} onChange={mutation.changed} onSubmit={onForm(data=>{
        const chosenPeriod=field(data,"period");
        if(!chosenPeriod||p.applications.some(a=>a.templateId===template.templateId&&a.periodKey===chosenPeriod))throw Error("Шаблон уже применён на этот период или период не указан.");
        return {case:"applyTemplate",value:{templateId:template.templateId,templateVersion:template.version,periodKey:chosenPeriod,applicationId:draftApplication,caseValues:readCaseValues(template.caseFields,data)}};
      },()=>{setDraftApplication(newId());setPeriod("");})}><fieldset disabled={busy||templates.busy||!!templates.error||template.caseFields.length>0&&(!!p.operationalCase||p.status!==ProjectStatus.PLANNED||p.workstreams.length>0||p.applications.length>0||p.records.length>0)}>
        <TextField label={template.caseFields.length?"Дата регистрации рабочего дела":"Период выполнения"} name="period" type="date" required value={period} onChange={e=>setPeriod(e.target.value)}/>
        {appliedPeriod&&<p role="status">Шаблон уже применён на этот период · версия {appliedPeriod.templateVersion.toString()} · применение {appliedPeriod.applicationId}. Выберите другой период.</p>}
        <CaseIntake fields={template.caseFields}/>
        <Button type="submit" disabled={!period||!!appliedPeriod}>{template.caseFields.length?"Зарегистрировать рабочее дело":"Применить выбранную версию"}</Button></fieldset>
        {template.caseFields.length>0&&(!!p.operationalCase||p.status!==ProjectStatus.PLANNED||p.workstreams.length>0||p.applications.length>0||p.records.length>0)&&<p>Для нового рабочего дела создайте пустой проект со статусом «План».</p>}
      </form>}
    </Card>
    {admin&&<Card title="Клиентский доступ"><QueryNotice query={{...grants,stale:false}}/>
      <p>Только явно видимые проект и этапы, без внутренних описаний, задач и затрат. Ссылка не заменяет подписанную личность.</p>
      <Button variant="secondary" disabled={grants.busy||busy} onClick={()=>void grants.reload().catch(()=>{})}>Обновить разрешения</Button>
      {confirmedGrants?.grants.length===0&&<p>{grantCursor?"На этой странице разрешений нет.":"Клиентские разрешения не выданы."}</p>}
      {confirmedGrants?.grants.map(g=><p key={g.grantId}>{g.subject} · до {dateText(g.expiresAt)} · {g.revokedAt?"отозван":"выдан"}{" "}
        {!g.revokedAt&&<><a href={customerProjectHref(g.grantId)}>Клиентское представление</a>{" "}
          <Button disabled={busy} variant="secondary" onClick={()=>void mutation.runIntent(()=>{
            if(!confirmedGrants?.grants.some(row=>row.grantId===g.grantId&&row.version===g.version&&!row.revokedAt))throw Error("Актуальное разрешение не подтверждено.");
            return prepareMutation(api.projects.changeProjectGrant,{
              grantId:g.grantId,change:{case:"revoke",value:true},precondition:{expectedVersion:g.version,idempotencyKey:mutation.key}
            },"grant/"+g.grantId);
          },()=>grants.reload())}>Отозвать</Button></>}</p>)}
      <Paging busy={grants.busy||busy} next={confirmedGrants?.pageInfo?.nextPageToken??""} onFirst={()=>setGrantCursor("")} onNext={()=>setGrantCursor(confirmedGrants?.pageInfo?.nextPageToken??"")}/>
      {p.details?.customerVisible&&p.kind!==ProjectKind.INTERNAL_OPERATIONS&&p.status!==ProjectStatus.CANCELLED&&<form key={grantId} onChange={mutation.changed} onSubmit={event=>publishGrant(form(event))}>
        <fieldset disabled={busy||!canIssueGrant}><TextField label="Подписанная email-личность клиента" name="subject" type="email" required/>
          <TextField label="Доступ до" name="expiresAt" type="datetime-local" step="1" required/><Button type="submit">Выдать доступ</Button></fieldset></form>}
    </Card>}
    <Card title="История проекта"><QueryNotice query={{...history,stale:false}}/>
      <Button variant="secondary" disabled={history.busy} onClick={()=>void history.reload().catch(()=>{})}>Обновить историю проекта</Button>
      {confirmedHistory?.entries.length===0&&<p>На этой странице событий нет.</p>}
      {confirmedHistory?.entries.map(e=><p key={e.version.toString()}>v{e.version.toString()} · {e.action} · {dateText(e.occurredAt)} · {e.actor} · запрос {e.originalRequestId}</p>)}
      <Paging busy={history.busy} next={confirmedHistory?.pageInfo?.nextPageToken??""} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(confirmedHistory?.pageInfo?.nextPageToken??"")}/>
    </Card>
  </>;
}
function MilestoneEditor({project,selected,draftId,choices,disabled,onSubmit,onChanged}:{project:Project;selected:Milestone|undefined;draftId:string;choices:Choices;disabled:boolean;onSubmit:(event:FormEvent<HTMLFormElement>)=>void;onChanged:()=>void}) {
  return <form data-milestone-id={draftId} onChange={onChanged} onSubmit={onSubmit}><fieldset disabled={disabled}>
    <h3>{selected?"Изменить этап":"Добавить этап"}</h3><FormGrid>
      <SelectField label="Направление" name="stream" defaultValue={selected?.workstreamId??""} required><option value="">Выберите</option>{project.workstreams.map(s=><option key={s.workstreamId} value={s.workstreamId}>{s.title}</option>)}</SelectField>
      <TextField label="Название этапа" name="title" defaultValue={selected?.title??""} required/>
      <OwnerPicker value={selected?.owner??project.details?.owner} choices={choices}/>
      <TextField label="Срок этапа" name="deadline" type="datetime-local" step="1" defaultValue={localDateTime(selected?.deadline)}/>
      <SelectField label="Предшествующие этапы" name="dependencies" multiple defaultValue={selected?.dependencyIds??[]}>{project.milestones.filter(m=>m.milestoneId!==selected?.milestoneId).map(m=><option key={m.milestoneId} value={m.milestoneId}>{m.title}</option>)}</SelectField>
      <label>Новые пункты чек-листа (по строке)<textarea name="newChecks"/></label>
      <label><input type="checkbox" name="customerVisible" defaultChecked={selected?.customerVisible??false}/> Видно клиенту</label>
    </FormGrid><Button type="submit">Сохранить этап</Button></fieldset></form>;
}
export function CustomerProjectScreen({grantId}:{grantId:string}) {
  const q=useQuery(useCallback((signal:AbortSignal)=>api.projects.getCustomerProject({grantId},{signal}),[grantId]));
  const project=!q.busy&&!q.error&&!q.stale?q.data?.project:undefined;
  return <main><PageHeader title={project?.title??"Проект клиента"} description="Доступное состояние и этапы проекта."/>
    <Button variant="secondary" disabled={q.busy} onClick={()=>void q.reload().catch(()=>{})}>Обновить проект клиента</Button>
    <QueryNotice query={q}/>
    {project&&<Card title={statusLabel(project.status)}><p>Срок: {dateText(project.deadline)}</p>
      <ul>{project.milestones.map((m,i)=><li key={i}>{m.title} · {dateText(m.deadline)} · {m.completed?"Завершён":"Открыт"}</li>)}</ul></Card>}
  </main>;
}
