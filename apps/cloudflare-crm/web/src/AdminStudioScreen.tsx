import {useCallback,useEffect,useRef,useState} from "react";
import {Button,Card,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {exportWorkspaceProfile,parseWorkspaceProfile,AccountCalculationOperation,AccountFieldKind,AccountStatus,AdministrativeAuditScope,CompiledPermission,MemberRole} from "@ultimate-crm/client/cloudflare";
import type {PreviewWorkspaceSettingsResponse,SalesDealView,SalesPipeline,WorkspaceSettings} from "@ultimate-crm/client/cloudflare";
import {api,dateMillisText,workspaceDisplayTimezones} from "./api";
import {automationRuleHref,salesPipelineHref,salesViewHref} from "./routes";
import {dealStatusText} from "./DealRecord";
import {ownerValue} from "./ownerCatalog";
import {allPipelines,allSalesViews} from "./salesPipelineCatalog";
import {downloadCsv} from "./downloadCsv";
import {accountSections,accountSectionLabel,canCollapseSection,describeSections,sameSections,accountFormFields,accountFormLabel,describeForm,sameForm} from "./accountLayout";
import type {SectionLayout,FormFieldLayout} from "./accountLayout";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";

type Calculation={operation:AccountCalculationOperation;leftKey:string;rightKey:string};
type FieldDefinition={key:string;label:string;kind:AccountFieldKind;required:boolean;textMaxLength:number|undefined;integerMin:number|undefined;integerMax:number|undefined;calculation:Calculation|undefined;subjectDisclosable:boolean};
const calculationLabels:Record<AccountCalculationOperation,string>={
  [AccountCalculationOperation.UNSPECIFIED]:"Не выбрано",[AccountCalculationOperation.ADD]:"+",
  [AccountCalculationOperation.SUBTRACT]:"−",[AccountCalculationOperation.MULTIPLY]:"×",[AccountCalculationOperation.DIVIDE_EXACT]:"÷ (точное)"
};
const fieldKinds:Record<AccountFieldKind,string>={
  [AccountFieldKind.UNSPECIFIED]:"Не выбран",[AccountFieldKind.TEXT]:"Текст",[AccountFieldKind.INTEGER]:"Целое число",[AccountFieldKind.BOOLEAN]:"Да/нет"
};
const fieldDescription=(f:FieldDefinition)=>`${f.key}: ${f.label} · ${fieldKinds[f.kind]} · ${f.required?"обязательное":"необязательное"}${f.kind===AccountFieldKind.TEXT?" · до "+(f.textMaxLength??240):f.kind===AccountFieldKind.INTEGER?" · "+(f.integerMin??-2147483648)+"…"+(f.integerMax??2147483647):""}${f.calculation?" · "+f.calculation.leftKey+" "+calculationLabels[f.calculation.operation]+" "+f.calculation.rightKey:""}${f.subjectDisclosable?" · данные субъекта":""}`;
const describeFields=(fields:readonly FieldDefinition[])=>fields.map(fieldDescription).join("; ")||"Нет полей";
type ListView={key:string;name:string;search:string;status:AccountStatus};
type Values={workspaceName:string;formatLocale:string;homeSection:string;navigationProfile:string;displayTimezone:string;automationHistoryView:string;automationPaused:boolean;accountSections:SectionLayout[];accountFormFields:FormFieldLayout[];accountListViews:ListView[];accountFields:FieldDefinition[];processTextField:string;processNumberField:string;processNumberMin:number|undefined;processNumberMax:number|undefined;processTextMaxLength:number|undefined};
const defaults:Values={workspaceName:"CRM",formatLocale:"ru-RU",homeSection:"accounts",navigationProfile:"standard",displayTimezone:"",automationHistoryView:"",automationPaused:false,accountSections:[],accountFormFields:[],accountListViews:[],accountFields:[],processTextField:"",processNumberField:"",processNumberMin:undefined,processNumberMax:undefined,processTextMaxLength:undefined};
const homeLabels:Record<string,string>={accounts:"Клиенты",workday:"Рабочий день",sales:"Сделки",tasks:"Задачи",service:"Обращения",projects:"Проекты","customer-success":"Успех клиентов",insights:"Аналитика бизнеса"};
const navigationLabels:Record<string,string>={standard:"Стандартный",sales:"Продажи",service:"Сервис",operations:"Операции"};
// Draft values are plain initialization data, never a spread generated message.
const readValues=(settings:Pick<WorkspaceSettings,"values">):Values=>{
  const v=settings.values;
  if(!v)return defaults;
  return {workspaceName:v.workspaceName,formatLocale:v.formatLocale,homeSection:v.homeSection,
    navigationProfile:v.navigationProfile||"standard",displayTimezone:v.displayTimezone??"",
    automationHistoryView:v.automationHistoryView??"",automationPaused:v.automationPaused??false,
    accountSections:v.accountSections.map(s=>({kind:s.kind,collapseWhenEmpty:s.collapseWhenEmpty})),
    accountFormFields:v.accountFormFields.map(f=>({kind:f.kind,guidance:f.guidance})),
    accountListViews:v.accountListViews.map(s=>({key:s.key,name:s.name,search:s.search,status:s.status})),
    accountFields:v.accountFields.map(f=>({key:f.key,label:f.label,kind:f.kind,required:f.required,textMaxLength:f.textMaxLength,integerMin:f.integerMin,integerMax:f.integerMax,subjectDisclosable:f.subjectDisclosable,calculation:f.calculation?{operation:f.calculation.operation,leftKey:f.calculation.leftKey,rightKey:f.calculation.rightKey}:undefined})),
    processTextField:v.processTextField??"",processNumberField:v.processNumberField??"",
    processNumberMin:v.processNumberMin,processNumberMax:v.processNumberMax,processTextMaxLength:v.processTextMaxLength};
};
const historyViewLabels:Record<string,string>={"":"Все запуски",pending:"Незавершённые",errors:"С ошибками в истории",cancelled:"Отменённые",
  committed:"Подтверждённые",no_action:"Без действия",unknown_admissions:"С неизвестными исходами допусков",
  reconcile:"Требуется сверка квитанции",stopped:"Отказ или исчерпанный лимит"};
const historyViewLabel=(value:string)=>historyViewLabels[value]??value;
const timezoneLabel=(value:string)=>value||"Часовой пояс браузера";
const accountViewStatusLabels:Record<AccountStatus,string>={
  [AccountStatus.UNSPECIFIED]:"Все", [AccountStatus.ACTIVE]:"Активные", [AccountStatus.INACTIVE]:"Неактивные"
};
const describeViews=(views:readonly ListView[])=>views.map(v=>v.key+": "+v.name+" · "+accountViewStatusLabels[v.status]+" · "+(v.search||"Без поиска")).join("; ")||"Нет списков";
const sameViews=(a:readonly ListView[],b:readonly ListView[])=>a.length===b.length&&a.every((v,i)=>v.key===b[i]?.key&&v.name===b[i]?.name&&v.search===b[i]?.search&&v.status===b[i]?.status);
const sameFields=(a:readonly FieldDefinition[],b:readonly FieldDefinition[])=>a.length===b.length&&a.every((f,i)=>f.key===b[i]?.key&&f.label===b[i]?.label&&f.kind===b[i]?.kind&&f.required===b[i]?.required&&f.textMaxLength===b[i]?.textMaxLength&&f.integerMin===b[i]?.integerMin&&f.integerMax===b[i]?.integerMax&&f.subjectDisclosable===b[i]?.subjectDisclosable&&f.calculation?.operation===b[i]?.calculation?.operation&&f.calculation?.leftKey===b[i]?.calculation?.leftKey&&f.calculation?.rightKey===b[i]?.calculation?.rightKey);
const workspaceFields:ReadonlyArray<{key:Exclude<keyof Values,"accountFields"|"accountListViews"|"accountSections"|"accountFormFields">;label:string;display?:(value:string)=>string}>=[
  {key:"workspaceName",label:"Название"},
  {key:"formatLocale",label:"Локаль"},
  {key:"displayTimezone",label:"Часовой пояс отображения",display:timezoneLabel},
  {key:"automationHistoryView",label:"Представление журнала процессов",display:historyViewLabel},
  {key:"automationPaused",label:"Исполнение автоматизации",display:value=>value==="true"?"Приостановлено":"Включено"},
  {key:"processTextField",label:"Текстовое поле процесса",display:value=>value||"Выключено"},
  {key:"processTextMaxLength",label:"Максимальная длина текста",display:value=>value||"240 (по умолчанию)"},
  {key:"processNumberField",label:"Числовое поле процесса",display:value=>value||"Выключено"},
  {key:"processNumberMin",label:"Минимум числа процесса",display:value=>value||"0 (по умолчанию)"},
  {key:"processNumberMax",label:"Максимум числа процесса",display:value=>value||"1 000 000 (по умолчанию)"},
  {key:"homeSection",label:"Стартовый раздел",display:value=>homeLabels[value]??value},
  {key:"navigationProfile",label:"Профиль навигации",display:value=>navigationLabels[value]??value},
];
function WorkspaceDiff({previous,current}:{previous:WorkspaceSettings;current:WorkspaceSettings}){
  const before=readValues(previous),after=readValues(current);
  const changed=workspaceFields.filter(field=>before[field.key]!==after[field.key]);
  const formChanged=!sameForm(before.accountFormFields,after.accountFormFields);
  const layoutChanged=!sameSections(before.accountSections,after.accountSections);
  const schemaChanged=!sameFields(before.accountFields,after.accountFields);
  const viewsChanged=!sameViews(before.accountListViews,after.accountListViews);
  return <section aria-label="Сравнение версий настроек">
    <h4>Версия {previous.version.toString()} → текущая {current.version.toString()}</h4>
    {changed.length===0&&!schemaChanged&&!viewsChanged&&!layoutChanged&&!formChanged?<p>Настройки совпадают.</p>:<dl>{changed.map(field=>{
      const display=field.display??((value:string)=>value);
      return <div key={field.key}><dt>{field.label}</dt><dd>{display(String(before[field.key]??""))} → {display(String(after[field.key]??""))}</dd></div>;
    })}{layoutChanged&&<div><dt>Представление карточки клиента</dt><dd>{describeSections(before.accountSections)} → {describeSections(after.accountSections)}</dd></div>}{formChanged&&<div><dt>Формы клиента</dt><dd>{describeForm(before.accountFormFields)} → {describeForm(after.accountFormFields)}</dd></div>}{viewsChanged&&<div><dt>Общие списки клиентов</dt><dd>{describeViews(before.accountListViews)} → {describeViews(after.accountListViews)}</dd></div>}{schemaChanged&&<div><dt>Схема атрибутов клиентов</dt><dd>{describeFields(before.accountFields)} → {describeFields(after.accountFields)}</dd></div>}</dl>}
    <p>Сравнение не изменяет настройки и права.</p>
  </section>;
}
const validVersion=(value:string)=>/^(0|[1-9][0-9]{0,15})$/.test(value)&&BigInt(value)<=9_007_199_254_740_991n;

export function AdminStudioScreen({current,reload}:{current:WorkspaceSettings|undefined;reload:()=>Promise<unknown>}) {
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({}, {signal})).member,[]));
  const isAdmin=!me.busy&&!me.stale&&!me.error&&me.data?.active===true&&me.data.role===MemberRole.ADMIN;
  return <>
    <PageHeader title="Администрирование" description="Управление рабочей областью, настройками и действующими полномочиями."/>
    <QueryNotice query={me}/>
    <Card title="Рабочая область">
      {!current?<><p>Настройки пока не получены.</p><Button variant="secondary" onClick={()=>void reload().catch(()=>{})}>Обновить настройки</Button></>:
        <WorkspaceEditor current={current} reload={reload} isAdmin={isAdmin}/>}
    </Card>
    {isAdmin&&<><PipelinePublications/><SalesViewPublications/><CompiledPermissions/><AdministrativeAudit version={current?.version??0n}/></>}
    <Card title="Встроенные модули">
      <p>Переход к исходным владельцам настроек. Настройки оформления не предоставляют дополнительных прав.</p>
      <ul>
        <li><a href="#team">Сотрудники, роли, команды и узкие полномочия</a></li>
        <li><a href="#automation">Процессы, тестирование и версии правил</a></li>
        <li><a href="#sales">Воронки и представления сделок</a></li>
        <li><a href="#service">Очереди, SLA и рабочие календари</a></li>
        <li><a href="#knowledge">База знаний и локализованные публикации</a></li>
      </ul>
      <p>Admin публикует поддерживаемые настройки. Viewer читает бизнес-данные и использует только явно разрешённые ограниченные операции. Произвольные права, скрипты и SQL отсутствуют.</p>
    </Card>
  </>;
}

function criteriaText(criteria:{requireAmount:boolean;requirePrimaryContact:boolean;requireExpectedCloseDate:boolean;adminOnly:boolean}|undefined):string{
  return [criteria?.requireAmount?"Сумма сделки":"",criteria?.requirePrimaryContact?"Основной контакт":"",
    criteria?.requireExpectedCloseDate?"Дата закрытия":"",criteria?.adminOnly?"Администратор":""].filter(Boolean).join(", ")||"Нет дополнительных условий";
}
function PipelineEdition({pipeline}:{pipeline:SalesPipeline}){
  return <section aria-label={"Версия воронки "+pipeline.version.toString()}>
    <h4>{pipeline.name} · версия {pipeline.version.toString()}{pipeline.archived?" (архив)":""}</h4>
    <ol>{pipeline.stages.map(stage=><li key={stage.stageId}>
      {stage.name} · {stage.stageId} · {stage.probabilityBasisPoints/100}%{stage.archived?" (архив)":""}
      {stage.rules&&<ul>
        <li>Целевой срок: {stage.rules.targetDurationSeconds??"—"} сек. · SLA: {stage.rules.slaDurationSeconds??"—"} сек.</li>
        <li>Условия входа: {criteriaText(stage.rules.entry)}</li>
        <li>Условия выхода: {criteriaText(stage.rules.exit)}</li>
        {stage.rules.exitChecklist.map(item=><li key={item.itemId}>{item.label}</li>)}
      </ul>}
    </li>)}</ol>
  </section>;
}
function PipelinePublicationReader(){
  const catalog=useQuery(useCallback(allPipelines,[]));
  const [pipelineId,setPipelineId]=useState("");
  const [version,setVersion]=useState("");
  const [selectedVersion,setSelectedVersion]=useState<bigint>();
  const [beforeVersion,setBeforeVersion]=useState<bigint>();
  const history=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!pipelineId)return undefined;
    return api.deals.getPipeline({pipelineId,history:{pageSize:10,...(beforeVersion===undefined?{}:{beforeVersion})}},{signal});
  },[pipelineId,beforeVersion]));
  const current=!history.busy&&!history.stale&&!history.error?history.data?.pipeline:undefined;
  const publications=current?history.data?.history:undefined;
  const revision=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!pipelineId||selectedVersion===undefined)return undefined;
    return (await api.deals.getPipeline({pipelineId,version:selectedVersion},{signal})).pipeline;
  },[pipelineId,selectedVersion]));
  const valid=validVersion(version)&&BigInt(version)>0n&&!!current&&BigInt(version)<=current.version;
  return <>
    <QueryNotice query={catalog}/>
    <SelectField label="Опубликованная воронка" value={pipelineId} onChange={event=>{
      setPipelineId(event.target.value);setVersion("");setSelectedVersion(undefined);setBeforeVersion(undefined);
    }}><option value="">Выберите воронку</option>
      {catalog.data?.pipelines.map(p=><option key={p.pipelineId} value={p.pipelineId}>{p.name}{p.archived?" (архив)":""}</option>)}
    </SelectField>
    <Button variant="secondary" disabled={catalog.busy||history.busy} onClick={()=>{
      void catalog.reload().catch(()=>{});
      if(beforeVersion!==undefined)setBeforeVersion(undefined);else void history.reload().catch(()=>{});
    }}>Обновить опубликованные воронки</Button>
    <QueryNotice query={history}/>
    {current&&<>
      <PipelineEdition pipeline={current}/>
      <a href={salesPipelineHref("",current.pipelineId)}>Открыть настройки исходной воронки</a>
      {publications&&<section aria-label="История публикаций воронки">
        <h4>История публикаций</h4>
        <ul>{publications.publications.map(item=><li key={item.version.toString()}>
          <Button variant="secondary" onClick={()=>{setVersion(item.version.toString());setSelectedVersion(item.version);}}>
            Версия {item.version.toString()} · {item.name}{item.archived?" (архив)":""}
          </Button>
        </li>)}</ul>
        {beforeVersion!==undefined&&<Button variant="secondary" onClick={()=>setBeforeVersion(undefined)}>К последним версиям воронки</Button>}
        {publications.nextBeforeVersion!==undefined&&<Button variant="secondary" onClick={()=>setBeforeVersion(publications.nextBeforeVersion)}>Следующие версии воронки</Button>}
      </section>}
      <TextField label="Номер опубликованной версии" value={version} onChange={event=>{setVersion(event.target.value);setSelectedVersion(undefined);}}/>
      <Button variant="secondary" disabled={!valid||revision.busy} onClick={()=>setSelectedVersion(BigInt(version))}>Прочитать версию воронки</Button>
      <QueryNotice query={revision}/>
      {!revision.busy&&!revision.error&&!revision.stale&&revision.data&&revision.data.version!==current.version&&<PipelineEdition pipeline={revision.data}/>}
    </>}
  </>;
}
function PipelinePublications(){
  const [open,setOpen]=useState(false);
  return <Card title="Опубликованные воронки">
    <p>Текущая конфигурация и точные исторические редакции исходного владельца Sales. Изменения выполняются только в его штатном редакторе.</p>
    <Button variant="secondary" onClick={()=>setOpen(!open)}>{open?"Закрыть воронки":"Просмотреть воронки"}</Button>
    {open&&<PipelinePublicationReader/>}
  </Card>;
}

function SalesViewEdition({view}:{view:SalesDealView}){
  return <section aria-label={"Версия представления "+view.version.toString()}>
    <h4>{view.name} · версия {view.version.toString()}{view.archived?" (архив)":""}</h4>
    <dl><dt>Воронка</dt><dd>{view.pipelineId??"Все"}</dd>
      <dt>Статус</dt><dd>{view.status===undefined?"Все":dealStatusText(view.status)}</dd>
      <dt>Клиент</dt><dd>{view.accountId??"Все"}</dd>
      <dt>Ответственный</dt><dd>{ownerValue(view.ownerFilter)||"Все"}</dd>
    </dl>
  </section>;
}
function SalesViewPublicationReader(){
  const catalog=useQuery(useCallback((signal:AbortSignal)=>allSalesViews(signal,true),[]));
  const [viewId,setViewId]=useState("");
  const [version,setVersion]=useState("");
  const [selectedVersion,setSelectedVersion]=useState<bigint>();
  const currentQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!viewId)return undefined;
    return (await api.deals.getSalesView({viewId},{signal})).view;
  },[viewId]));
  const current=!currentQuery.busy&&!currentQuery.error&&!currentQuery.stale?currentQuery.data:undefined;
  const revision=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!viewId||selectedVersion===undefined)return undefined;
    return (await api.deals.getSalesView({viewId,version:selectedVersion},{signal})).view;
  },[viewId,selectedVersion]));
  const valid=validVersion(version)&&BigInt(version)>0n&&!!current&&BigInt(version)<=current.version;
  return <>
    <QueryNotice query={catalog}/>
    <SelectField label="Опубликованное представление" value={viewId} onChange={event=>{
      setViewId(event.target.value);setVersion("");setSelectedVersion(undefined);
    }}><option value="">Выберите представление</option>
      {catalog.data?.map(view=><option key={view.viewId} value={view.viewId}>{view.name}{view.archived?" (архив)":""}</option>)}
    </SelectField>
    <Button variant="secondary" disabled={catalog.busy||currentQuery.busy} onClick={()=>{
      void catalog.reload().catch(()=>{});void currentQuery.reload().catch(()=>{});
    }}>Обновить опубликованные представления</Button>
    <QueryNotice query={currentQuery}/>
    {current&&<>
      <SalesViewEdition view={current}/>
      {!current.archived&&<a href={salesViewHref("",current.viewId)}>Открыть действующее представление</a>}
      <TextField label="Номер версии представления" value={version} onChange={event=>{setVersion(event.target.value);setSelectedVersion(undefined);}}/>
      <Button variant="secondary" disabled={!valid||revision.busy} onClick={()=>setSelectedVersion(BigInt(version))}>Прочитать версию представления</Button>
      <QueryNotice query={revision}/>
      {!revision.busy&&!revision.error&&!revision.stale&&revision.data&&revision.data.version!==current.version&&<SalesViewEdition view={revision.data}/>}
    </>}
  </>;
}
function SalesViewPublications(){
  const [open,setOpen]=useState(false);
  return <Card title="Опубликованные представления продаж">
    <p>Исторические определения читаются из исходных квитанций Sales. Они не изменяют действующие фильтры и не открывают архивные представления как активные.</p>
    <Button variant="secondary" onClick={()=>setOpen(!open)}>{open?"Закрыть представления":"Просмотреть представления"}</Button>
    {open&&<SalesViewPublicationReader/>}
  </Card>;
}

const permissionLabels:Record<number,string>={
  [CompiledPermission.READ]:"Чтение",
  [CompiledPermission.ADMIN_READ]:"Чтение администратора",
  [CompiledPermission.WRITE]:"Изменение администратором",
  [CompiledPermission.SELF_WRITE]:"Ограниченная операция",
};
function CompiledPermissions(){
  const [service,setService]=useState("");
  const [permission,setPermission]=useState(CompiledPermission.UNSPECIFIED);
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback(async(signal:AbortSignal)=>
    api.members.listCompiledOperations({service,permission,page:{pageSize:25,pageToken:cursor}},{signal}),[service,permission,cursor]));
  return <section aria-label="Действующие полномочия" style={{minWidth:0,overflowWrap:"anywhere"}}>
    <Card title="Действующие полномочия">
      <p>Каталог штатных операций из действующей серверной политики. Ограниченная операция требует дополнительных проверок владельца данных; наличие в списке не означает право изменять любую запись.</p>
      <SelectField label="Сервис" value={service} onChange={event=>{setService(event.target.value);setCursor("");}}>
        <option value="">Все сервисы</option>
        {(query.data?.services??[]).map(name=><option key={name} value={name}>{name}</option>)}
      </SelectField>
      <SelectField label="Тип полномочия" value={String(permission)} onChange={event=>{setPermission(Number(event.target.value) as CompiledPermission);setCursor("");}}>
        <option value={CompiledPermission.UNSPECIFIED}>Все типы</option>
        {Object.entries(permissionLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </SelectField>
      <QueryNotice query={query}/>
      {query.data&&<>
        {query.data.operations.length===0&&<p>Нет операций по выбранным условиям.</p>}
        <ul aria-label="Штатные операции">{query.data.operations.map(operation=><li key={operation.service+"/"+operation.method}>
          <strong>{operation.method}</strong> · {permissionLabels[operation.permission]??"Неизвестный тип"}
          <p>{operation.service}</p>
        </li>)}</ul>
        <Paging next={query.data.pageInfo?.nextPageToken??""} busy={query.busy}
          onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
      </>}
      <p>Роли и ограниченные назначения изменяются в <a href="#team">разделе команды</a>. Этот каталог не изменяет доступ.</p>
    </Card>
  </section>;
}
const auditLabels:Record<string,string>={
  "access.member.provision":"Подключение сотрудника",
  "access.member.update":"Изменение сотрудника",
  "access.team.create":"Создание команды",
  "access.team.update":"Изменение команды",
  "access.workspace.publish":"Публикация настроек",
  "automation.draft.save":"Сохранение черновика процесса",
  "activities.automation.rule.create":"Публикация правила",
  "activities.automation.rule.update":"Изменение правила",
  "activities.automation.run.cancel":"Отмена запуска",
  "activities.automation.approval.approve":"Одобрение действия или запуска",
  "activities.automation.approval.reject":"Отказ в согласовании",
  "activities.automation.approval.delegate":"Передача согласования",
  "activities.automation.approval.escalate":"Эскалация согласования",
  "activities.automation.approval.expire":"Истечение срока согласования",
  "activities.automation.action.recovery":"Разрешение дополнительной попытки действия",
};

// The existing audit owner emits UTC timestamps. Preserve the exact source
// value for investigation, while presenting the tenant's selected date format.
function AuditTime({value}:{value:string}){
  const normalized=value.replace(" ","T");
  const instant=/(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized)?normalized:normalized+"Z";
  const ms=Date.parse(instant);
  if(!Number.isFinite(ms))return <span>{value} UTC</span>;
  return <time dateTime={new Date(ms).toISOString()} title={value}>{dateMillisText(ms,"UTC")} UTC</time>;
}

function AdministrativeAudit({version}:{version:bigint}){
  const [scope,setScope]=useState(AdministrativeAuditScope.UNSPECIFIED);
  const [cursor,setCursor]=useState("");
  const [search,setSearch]=useState("");
  const [operationId,setOperationId]=useState("");
  const [subjectSearch,setSubjectSearch]=useState("");
  const [subjectId,setSubjectId]=useState("");
  const audit=useQuery(useCallback(async(signal:AbortSignal)=>
    api.members.listAdministrativeAudit({scope,operationId,subjectId,page:{pageSize:25,pageToken:cursor}},{signal}),[scope,cursor,version,operationId,subjectId]));
  return <section aria-label="Журнал администрирования" style={{minWidth:0,overflowWrap:"anywhere"}}>
    <Card title="Журнал администрирования">
      <p>Подтверждённые операции из исходного журнала CRM: настройки, доступ, публикации, согласования, отмены и разрешения восстановления. Обычные попытки исполнения доступны в <a href="#automation">журнале процессов</a>. Содержимое записей и секреты не выдаются.</p>
      <SelectField label="Область журнала" value={String(scope)} onChange={event=>{
        setScope(Number(event.target.value) as AdministrativeAuditScope);setCursor("");
      }}>
        <option value={AdministrativeAuditScope.UNSPECIFIED}>Все административные операции</option>
        <option value={AdministrativeAuditScope.ACCESS}>Доступ и рабочая область</option>
        <option value={AdministrativeAuditScope.AUTOMATION}>Автоматизация</option>
      </SelectField>
      <form aria-label="Поиск операции" onSubmit={event=>{event.preventDefault();setCursor("");setOperationId(search.trim());setSubjectId(subjectSearch.trim());}}>
        <TextField label="ID операции или запроса" value={search} onChange={event=>setSearch(event.target.value)}/>
        <TextField label="ID объекта журнала" value={subjectSearch} onChange={event=>setSubjectSearch(event.target.value)}/>
        <Button type="submit" variant="secondary" disabled={audit.busy||search.trim().length>200||subjectSearch.trim().length>200}>Найти операцию</Button>{" "}
        <Button type="button" variant="secondary" onClick={()=>{setSearch("");setOperationId("");setSubjectSearch("");setSubjectId("");setCursor("");}}>Сбросить поиск</Button>
      </form>
      {subjectId&&<p>История объекта: {subjectId}</p>}
      <Button variant="secondary" disabled={audit.busy} onClick={()=>void audit.reload().catch(()=>{})}>Обновить журнал</Button>
      <QueryNotice query={audit}/>
      {audit.data&&<>
        {audit.data.events.length===0&&<p>Нет операций в выбранной области.</p>}
        <ol aria-label="Подтверждённые операции">{audit.data.events.map(event=><li key={event.auditId}>
          <strong>{auditLabels[event.action]??event.action}</strong>
          <p><AuditTime value={event.createdAt}/> · {event.actor||"Автор не указан"} · {event.subjectId}</p>
          <p>ID операции: {event.auditId} · ID запроса: {event.requestId||"Не указан"}</p>
          {event.subjectId&&<Button variant="secondary" disabled={audit.busy} onClick={()=>{
            setSearch("");setOperationId("");setSubjectSearch(event.subjectId);setSubjectId(event.subjectId);setCursor("");
          }}>История объекта</Button>}
        </li>)}</ol>
        <Paging next={audit.data.pageInfo?.nextPageToken??""} busy={audit.busy}
          onFirst={()=>setCursor("")} onNext={()=>setCursor(audit.data?.pageInfo?.nextPageToken??"")}/>
      </>}
    </Card>
  </section>;
}

function WorkspaceEditor({current,reload,isAdmin}:{current:WorkspaceSettings;reload:()=>Promise<unknown>;isAdmin:boolean}) {
  const original=readValues(current);
  const [values,setValues]=useState<Values>(original);
  const [preview,setPreview]=useState<PreviewWorkspaceSettingsResponse>();
  const [previewBusy,setPreviewBusy]=useState(false);
  const [previewError,setPreviewError]=useState("");
  const [impactAfter,setImpactAfter]=useState("");
  const [historyVersion,setHistoryVersion]=useState(current.version>0n?(current.version-1n).toString():"0");
  const [history,setHistory]=useState<WorkspaceSettings>();
  const [historyError,setHistoryError]=useState("");
  const [historyBusy,setHistoryBusy]=useState(false);
  const [profileDigest,setProfileDigest]=useState("");
  const [profileError,setProfileError]=useState("");
  const profileGeneration=useRef(0);
  const [beforeVersion,setBeforeVersion]=useState<bigint>();
  const previewGeneration=useRef(0);
  const historyGeneration=useRef(0);
  const publications=useQuery(useCallback(async(signal:AbortSignal)=>{
    return api.members.listWorkspaceSettings({pageSize:10,beforeVersion},{signal});
  },[beforeVersion,current.version]));
  const mutation=useMutation({
    storageKey:"crm.access.workspace.pending.v1",readOnlyRecovery:true,
    lookup:async({key},signal)=>(await api.members.getWorkspaceSettings({receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:reload
  });
  const pending=mutation.busy||mutation.pending;
  useEffect(()=>{
    previewGeneration.current++;historyGeneration.current++;profileGeneration.current++;
    setProfileDigest("");setProfileError("");
    setPreviewBusy(false);setHistoryBusy(false);
    setValues(readValues(current));setPreview(undefined);setPreviewError("");setImpactAfter("");
    setHistoryVersion(current.version>0n?(current.version-1n).toString():"0");
    setHistory(undefined);setHistoryError("");setBeforeVersion(undefined);
  },[current]);
  const change=(patch:Partial<Values>)=>{
    profileGeneration.current++;setProfileDigest("");setProfileError("");
    previewGeneration.current++;setPreviewBusy(false);
    setValues(old=>({...old,...patch}));setPreview(undefined);setPreviewError("");setImpactAfter("");mutation.changed();
  };
  const exportProfile=(settings:WorkspaceSettings)=>{
    try{
      downloadCsv(new TextEncoder().encode(exportWorkspaceProfile(settings)),"crm-workspace-"+settings.version.toString()+".json","application/json;charset=utf-8");
      setProfileError("");
    }catch(error){setProfileError(api.describeError(error));}
  };
  const importProfile=async(file:File)=>{
    const generation=++profileGeneration.current;
    try{
      if(file.size>128*1024)throw Error("Файл настроек превышает 128 КиБ.");
      const profile=parseWorkspaceProfile(await file.text());
      if(generation!==profileGeneration.current)return;
      if(!profile.values)throw Error("Нет настроек в пакете.");
      change(readValues({values:profile.values}));
      setProfileDigest(profile.contentDigest);
    }catch(error){if(generation===profileGeneration.current)setProfileError(api.describeError(error));}
  };
  const validate=async(afterRuleId="")=>{
    const generation=++previewGeneration.current;
    setPreviewBusy(true);setPreviewError("");
    if(!afterRuleId)setPreview(undefined);
    try{
      const result=await api.members.previewWorkspaceSettings({baseVersion:current.version,values,impactAfterRuleId:afterRuleId,expectedContentDigest:profileDigest});
      if(generation===previewGeneration.current){setPreview(result);setImpactAfter(afterRuleId);}
    }
    catch(error){if(generation===previewGeneration.current)setPreviewError(api.describeError(error));}
    finally{if(generation===previewGeneration.current)setPreviewBusy(false);}
  };
  const loadHistory=async()=>{
    if(!validVersion(historyVersion)||BigInt(historyVersion)>current.version)return;
    const generation=++historyGeneration.current;
    setHistoryBusy(true);setHistory(undefined);setHistoryError("");
    try{
      const result=await api.members.getWorkspaceSettings({version:BigInt(historyVersion)});
      if(generation===historyGeneration.current)setHistory(result.settings);
    }
    catch(error){if(generation===historyGeneration.current)setHistoryError(api.describeError(error));}
    finally{if(generation===historyGeneration.current)setHistoryBusy(false);}
  };
  return <section aria-label="Настройки рабочей области" style={{minWidth:0,overflowWrap:"anywhere"}}>
    <p>Текущая версия: {current.version.toString()} · {original.workspaceName} · {original.formatLocale} · {homeLabels[original.homeSection]??original.homeSection} · {navigationLabels[original.navigationProfile]??original.navigationProfile}</p>
    <p data-workspace-content-digest={current.contentDigest}>SHA-256 настроек: {current.contentDigest}</p>
    <p>Часовой пояс отображения: {timezoneLabel(original.displayTimezone)}</p>
    <p>Представление журнала процессов: {historyViewLabel(original.automationHistoryView)}</p>
    <p>Представление карточки клиента: {describeSections(original.accountSections)}</p>
    <p>Формы клиента: {describeForm(original.accountFormFields)}</p>
    <p>Общие списки клиентов: {describeViews(original.accountListViews)}</p>
    <p>Схема атрибутов клиентов: {describeFields(original.accountFields)}</p>
    <p>Исполнение автоматизации: {original.automationPaused?"Приостановлено":"Включено"}</p>
    <p>Поля процесса: {original.processTextField||"Текстовое выключено"} · {original.processNumberField||"Числовое выключено"}</p>
    <p>Пример отображения: <time dateTime="2026-07-01T12:00:00Z" data-workspace-date-example>{dateMillisText(Date.UTC(2026,6,1,12))}</time></p>
    {current.publishedBy&&<p>Автор: {current.publishedBy} · ID публикации: {current.publicationRequestId}</p>}
    <p>Локаль определяет формат дат, язык схемы автоматизации, основных полей редактора, симуляции, управления версиями и активностью, фильтров и состояний запусков. Другие части интерфейса пока на русском. Стартовый раздел применяется при открытии CRM без явной ссылки.</p>
    <Button variant="secondary" disabled={pending||previewBusy||historyBusy} onClick={()=>void reload().catch(()=>{})}>Обновить настройки</Button>
    {isAdmin&&<fieldset style={{minInlineSize:0}}>
      <legend>Перенос опубликованных настроек</legend>
      <p>Пакет содержит только настройки, включая общие поисковые критерии. Не передавайте его в неразрешённую среду. Импорт загружает черновик; публикация возможна после сверки SHA-256 и проверки влияния в целевой организации.</p>
      <Button type="button" variant="secondary" disabled={pending||previewBusy||!current.contentDigest} onClick={()=>exportProfile(current)}>Скачать текущие настройки</Button>
      <label>Пакет настроек <input type="file" accept=".json,application/json" disabled={pending||previewBusy}
        onChange={event=>{const file=event.target.files?.[0];event.target.value="";if(file)void importProfile(file);}}/></label>
      {profileDigest&&<p data-workspace-profile-digest={profileDigest}>SHA-256 импортированного пакета: {profileDigest}. Изменение черновика отменяет привязку к пакету.</p>}
      {profileError&&<p role="alert">{profileError}</p>}
    </fieldset>}
    <fieldset style={{minInlineSize:0}}>
      <legend>История публикаций</legend>
      <QueryNotice query={publications}/>
      {publications.data&&<>
        {publications.data.settings.length===0&&<p>На этой странице нет опубликованных версий. Исходная версия: 0.</p>}
        <ul aria-label="Опубликованные версии">
          {publications.data.settings.map(setting=><li key={setting.version.toString()}>
            <Button type="button" variant="secondary" disabled={historyBusy}
              onClick={()=>{setHistoryVersion(setting.version.toString());setHistory(setting);setHistoryError("");}}>
              Версия {setting.version.toString()}
            </Button>
            <span> · {readValues(setting).workspaceName} · {readValues(setting).formatLocale}</span>
            {setting.version===current.version&&<span> · действующая</span>}
          </li>)}
        </ul>
        <Button type="button" variant="secondary" disabled={beforeVersion===undefined}
          onClick={()=>setBeforeVersion(undefined)}>К новым версиям</Button>
        <Button type="button" variant="secondary" disabled={publications.data.nextBeforeVersion===undefined}
          onClick={()=>setBeforeVersion(publications.data?.nextBeforeVersion)}>Более ранние версии</Button>
      </>}
      <p>Открытие истории не меняет действующие настройки.</p>
      <TextField label="Версия настроек" type="number" value={historyVersion} disabled={historyBusy}
        onChange={event=>{setHistoryVersion(event.target.value);setHistory(undefined);setHistoryError("");}}/>
      <Button variant="secondary" disabled={historyBusy||!validVersion(historyVersion)||BigInt(historyVersion)>current.version}
        onClick={()=>void loadHistory()}>Открыть версию</Button>
      {historyError&&<p role="alert">{historyError}</p>}
      {history&&<><p>Версия {history.version.toString()}: {readValues(history).workspaceName} · {readValues(history).formatLocale} · {homeLabels[readValues(history).homeSection]??readValues(history).homeSection} · {navigationLabels[readValues(history).navigationProfile]??readValues(history).navigationProfile}</p>
        {history.publicationRequestId&&<p>ID публикации: {history.publicationRequestId}</p>}
        <p>SHA-256 настроек: {history.contentDigest}</p>
        {isAdmin&&<Button type="button" variant="secondary" disabled={pending||previewBusy||!history.contentDigest} onClick={()=>exportProfile(history)}>Скачать выбранную версию</Button>}
        <WorkspaceDiff previous={history} current={current}/>
        {isAdmin&&<Button variant="secondary" disabled={pending||previewBusy} onClick={()=>change(readValues(history))}>Восстановить в черновике</Button>}
      </>}
    </fieldset>
    {isAdmin&&<form aria-label="Черновик настроек" onSubmit={event=>{
      event.preventDefault();
      if(!preview?.candidate||!preview.candidateContentDigest||preview.current?.version!==current.version)return;
      void mutation.runIntent(()=>prepareMutation(api.members.publishWorkspaceSettings,{
        values:preview.candidate,
        expectedContentDigest:preview.candidateContentDigest,
        precondition:{idempotencyKey:mutation.key,...(current.version>0n?{expectedVersion:current.version}:{})}
      },"workspace"),async()=>{setPreview(undefined);await reload();});
    }}>
      <TextField label="Название рабочей области" value={values.workspaceName} required disabled={pending||previewBusy}
        onChange={event=>change({workspaceName:event.target.value})}/>
      <SelectField label="Формат дат" value={values.formatLocale} disabled={pending||previewBusy}
        onChange={event=>change({formatLocale:event.target.value})}>
        <option value="ru-RU">Русский (Россия)</option><option value="en-GB">English (UK)</option><option value="pl-PL">Polski</option>
      </SelectField>
      <SelectField label="Часовой пояс отображения" value={values.displayTimezone} disabled={pending||previewBusy}
        onChange={event=>change({displayTimezone:event.target.value})}>
        {workspaceDisplayTimezones.map(zone=><option key={zone} value={zone}>{timezoneLabel(zone)}</option>)}
      </SelectField>
      <p>Меняется только отображение дат. Ввод времени использует часовой пояс браузера; сроки, расписания и рабочие календари не изменяются.</p>
      <SelectField label="Представление журнала процессов" value={values.automationHistoryView} disabled={pending||previewBusy}
        onChange={event=>change({automationHistoryView:event.target.value})}>
        {Object.entries(historyViewLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </SelectField>
      <p>При открытии автоматизации выбранный фильтр применяется к журналу. Сотрудник может изменить фильтр на экране; права доступа не меняются.</p>
      <fieldset style={{minInlineSize:0}}>
        <legend>Представление карточки клиента</legend>
        {accountSections(values.accountSections).map((section,i,sections)=><div key={section.kind}>
          <span>{i+1}. {accountSectionLabel(section.kind)}</span>{" "}
          {canCollapseSection(section.kind)&&<label><input type="checkbox" checked={section.collapseWhenEmpty} disabled={pending||previewBusy}
            onChange={event=>change({accountSections:sections.map((item,n)=>n===i?{...item,collapseWhenEmpty:event.target.checked}:item)})}/> Свернуть пустой раздел {accountSectionLabel(section.kind)}</label>}{" "}
          <Button type="button" variant="secondary" disabled={pending||previewBusy||i===0}
            onClick={()=>change({accountSections:sections.map((item,n)=>n===i-1?section:n===i?sections[i-1]!:item)})}>Поднять раздел {accountSectionLabel(section.kind)}</Button>
          <Button type="button" variant="secondary" disabled={pending||previewBusy||i===sections.length-1}
            onClick={()=>change({accountSections:sections.map((item,n)=>n===i+1?section:n===i?sections[i+1]!:item)})}>Опустить раздел {accountSectionLabel(section.kind)}</Button>
        </div>)}
        <Button type="button" variant="secondary" disabled={pending||previewBusy||values.accountSections.length===0}
          onClick={()=>change({accountSections:[]})}>Стандартный порядок карточки</Button>
        <p>Меняется порядок и начальное раскрытие пустых разделов. Все разрешённые сведения и ссылки доступны.</p>
      </fieldset>
      <fieldset style={{minInlineSize:0}}>
        <legend>Формы клиента</legend>
        {accountFormFields(values.accountFormFields).map((field,i,fields)=><div key={field.kind}>
          <span>{i+1}. {accountFormLabel(field.kind)}</span>
          <TextField label={"Подсказка: "+accountFormLabel(field.kind)} value={field.guidance} disabled={pending||previewBusy}
            onChange={event=>change({accountFormFields:fields.map((item,n)=>n===i?{...item,guidance:event.target.value}:item)})}/>
          <Button type="button" variant="secondary" disabled={pending||previewBusy||i===0}
            onClick={()=>change({accountFormFields:fields.map((item,n)=>n===i-1?field:n===i?fields[i-1]!:item)})}>Поднять поле {accountFormLabel(field.kind)}</Button>
          <Button type="button" variant="secondary" disabled={pending||previewBusy||i===fields.length-1}
            onClick={()=>change({accountFormFields:fields.map((item,n)=>n===i+1?field:n===i?fields[i+1]!:item)})}>Опустить поле {accountFormLabel(field.kind)}</Button>
        </div>)}
        <Button type="button" variant="secondary" disabled={pending||previewBusy||values.accountFormFields.length===0}
          onClick={()=>change({accountFormFields:[]})}>Стандартные формы клиента</Button>
        <p>Создание использует название и участника, редактирование — название и статус. Порядок и подсказки не меняют обязательность, права или серверную проверку.</p>
      </fieldset>
      <fieldset style={{minInlineSize:0}}>
        <legend>Общие сохранённые списки клиентов</legend>
        {values.accountListViews.map((v,i)=>{
          const patch=(p:Partial<ListView>)=>change({accountListViews:values.accountListViews.map((item,n)=>n===i?{...item,...p}:item)});
          return <fieldset key={i} style={{minInlineSize:0}}>
            <legend>Список {i+1}</legend>
            <TextField label={"Ключ общего списка "+(i+1)} value={v.key} disabled={pending||previewBusy} onChange={event=>patch({key:event.target.value})}/>
            <TextField label={"Название общего списка клиентов "+(i+1)} value={v.name} disabled={pending||previewBusy} onChange={event=>patch({name:event.target.value})}/>
            <TextField label={"Поиск общего списка клиентов "+(i+1)} value={v.search} disabled={pending||previewBusy} onChange={event=>patch({search:event.target.value})}/>
            <SelectField label={"Статус общего списка клиентов "+(i+1)} value={String(v.status)} disabled={pending||previewBusy} onChange={event=>patch({status:Number(event.target.value) as AccountStatus})}>
              {Object.entries(accountViewStatusLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
            </SelectField>
            <Button type="button" variant="secondary" disabled={pending||previewBusy||i===0}
              onClick={()=>change({accountListViews:values.accountListViews.map((item,n)=>n===i-1?v:n===i?values.accountListViews[i-1]!:item)})}>Поднять список {i+1}</Button>
            <Button type="button" variant="secondary" disabled={pending||previewBusy||i===values.accountListViews.length-1}
              onClick={()=>change({accountListViews:values.accountListViews.map((item,n)=>n===i+1?v:n===i?values.accountListViews[i+1]!:item)})}>Опустить список {i+1}</Button>
            <Button type="button" variant="secondary" disabled={pending||previewBusy} onClick={()=>change({accountListViews:values.accountListViews.filter((_,n)=>n!==i)})}>Удалить список {i+1}</Button>
          </fieldset>;
        })}
        <Button type="button" variant="secondary" disabled={pending||previewBusy||values.accountListViews.length>=32}
          onClick={()=>change({accountListViews:[...values.accountListViews,{key:"",name:"",search:"",status:AccountStatus.UNSPECIFIED}]})}>Добавить общий список</Button>
        <p>Сотрудники могут открыть любой опубликованный список и затем изменить фильтры. Права доступа не изменяются.</p>
      </fieldset>
      <fieldset style={{minInlineSize:0}}>
        <legend>Схема дополнительных атрибутов клиентов</legend>
        <p>Значения и расчёты проверяются исходным владельцем Accounts при сохранении клиента. Формула использует целые числа из этой же карточки.</p>
        {values.accountFields.map((f,i)=>{
          const patch=(p:Partial<FieldDefinition>)=>change({accountFields:values.accountFields.map((item,n)=>n===i?{...item,...p}:item)});
          return <fieldset key={i} style={{minInlineSize:0}}>
            <legend>Атрибут {i+1}</legend>
            <TextField label={"Ключ атрибута "+(i+1)} value={f.key} disabled={pending||previewBusy} onChange={event=>patch({key:event.target.value})}/>
            <TextField label={"Название атрибута "+(i+1)} value={f.label} disabled={pending||previewBusy} onChange={event=>patch({label:event.target.value})}/>
            <SelectField label={"Тип атрибута "+(i+1)} value={String(f.kind)} disabled={pending||previewBusy}
              onChange={event=>patch({kind:Number(event.target.value) as AccountFieldKind,textMaxLength:undefined,integerMin:undefined,integerMax:undefined,calculation:undefined})}>
              {Object.entries(fieldKinds).filter(([id])=>id!=="0").map(([id,label])=><option key={id} value={id}>{label}</option>)}
            </SelectField>
            <label><input type="checkbox" checked={f.required} disabled={pending||previewBusy} onChange={event=>patch({required:event.target.checked})}/> Обязательный атрибут</label>
            <label><input type="checkbox" checked={f.subjectDisclosable} disabled={pending||previewBusy} onChange={event=>patch({subjectDisclosable:event.target.checked})}/> Данные субъекта Privacy (только согласованное раскрытие личной записи)</label>
            {f.kind===AccountFieldKind.TEXT&&<TextField label={"Максимальная длина атрибута "+(i+1)} type="number" value={f.textMaxLength?.toString()??""}
              disabled={pending||previewBusy} onChange={event=>patch({textMaxLength:event.target.value===""?undefined:Number(event.target.value)})}/>}
            {f.kind===AccountFieldKind.INTEGER&&<>
              <TextField label={"Минимум атрибута "+(i+1)} type="number" value={f.integerMin?.toString()??""}
                disabled={pending||previewBusy} onChange={event=>patch({integerMin:event.target.value===""?undefined:Number(event.target.value)})}/>
              <TextField label={"Максимум атрибута "+(i+1)} type="number" value={f.integerMax?.toString()??""}
                disabled={pending||previewBusy} onChange={event=>patch({integerMax:event.target.value===""?undefined:Number(event.target.value)})}/>
              <SelectField label={"Расчёт атрибута "+(i+1)} value={String(f.calculation?.operation??0)} disabled={pending||previewBusy}
                onChange={event=>{
                  const operation=Number(event.target.value) as AccountCalculationOperation;
                  patch({calculation:operation===AccountCalculationOperation.UNSPECIFIED?undefined:{operation,leftKey:f.calculation?.leftKey??"",rightKey:f.calculation?.rightKey??""}});
                }}>
                <option value="0">Ввод сотрудником</option>
                {Object.entries(calculationLabels).filter(([id])=>id!=="0").map(([id,label])=><option key={id} value={id}>{label}</option>)}
              </SelectField>
              {f.calculation&&<>
                <SelectField label={"Левый операнд "+(i+1)} value={f.calculation.leftKey} disabled={pending||previewBusy} onChange={event=>patch({calculation:{...f.calculation!,leftKey:event.target.value}})}>
                  <option value="">Не выбран</option>
                  {values.accountFields.filter(item=>item!==f&&item.kind===AccountFieldKind.INTEGER&&item.key).map(item=><option key={item.key} value={item.key}>{item.label||item.key}</option>)}
                </SelectField>
                <SelectField label={"Правый операнд "+(i+1)} value={f.calculation.rightKey} disabled={pending||previewBusy} onChange={event=>patch({calculation:{...f.calculation!,rightKey:event.target.value}})}>
                  <option value="">Не выбран</option>
                  {values.accountFields.filter(item=>item!==f&&item.kind===AccountFieldKind.INTEGER&&item.key).map(item=><option key={item.key} value={item.key}>{item.label||item.key}</option>)}
                </SelectField>
              </>}
            </>}
            <Button type="button" variant="secondary" disabled={pending||previewBusy} onClick={()=>change({accountFields:values.accountFields.filter((_,n)=>n!==i)})}>Удалить атрибут {i+1}</Button>
          </fieldset>;
        })}
        <Button type="button" variant="secondary" disabled={pending||previewBusy||values.accountFields.length>=32}
          onClick={()=>change({accountFields:[...values.accountFields,{key:"",label:"",kind:AccountFieldKind.TEXT,required:false,textMaxLength:undefined,integerMin:undefined,integerMax:undefined,calculation:undefined,subjectDisclosable:false}]})}>Добавить атрибут</Button>
      </fieldset>
      <SelectField label="Исполнение автоматизации" value={values.automationPaused?"paused":"enabled"} disabled={pending||previewBusy}
        onChange={event=>change({automationPaused:event.target.value==="paused"})}>
        <option value="enabled">Включено</option><option value="paused">Приостановлено</option>
      </SelectField>
      <p>Приостановка запрещает новые эффекты процессов этой организации, в том числе по расписанию. История, черновики, симуляция и сверка квитанций остаются доступны. После включения применяются прежние правила, сроки и полномочия; ранее отклонённые действия не восстанавливаются автоматически.</p>
      <fieldset style={{minInlineSize:0}}>
        <legend>Дополнительные поля процесса</legend>
        <p>Пустое название отключает поле. При новой активной публикации значение включённого поля обязательно; прежние версии процессов сохраняются.</p>
        <TextField label="Название текстового поля процесса" value={values.processTextField} disabled={pending||previewBusy}
          onChange={event=>change({processTextField:event.target.value,...(!event.target.value?{processTextMaxLength:undefined}:{})})}/>
        {values.processTextField&&<TextField label="Максимальная длина текста (символов)" type="number" value={values.processTextMaxLength?.toString()??""}
          disabled={pending||previewBusy} onChange={event=>change({processTextMaxLength:event.target.value===""?undefined:Number(event.target.value)})}/>}
        <TextField label="Название числового поля процесса" value={values.processNumberField} disabled={pending||previewBusy}
          onChange={event=>change({processNumberField:event.target.value,...(!event.target.value?{processNumberMin:undefined,processNumberMax:undefined}:{})})}/>
        {values.processNumberField&&<>
          <TextField label="Минимальное число (включительно)" type="number" value={values.processNumberMin?.toString()??""} disabled={pending||previewBusy}
            onChange={event=>change({processNumberMin:event.target.value===""?undefined:Number(event.target.value)})}/>
          <TextField label="Максимальное число (включительно)" type="number" value={values.processNumberMax?.toString()??""} disabled={pending||previewBusy}
            onChange={event=>change({processNumberMax:event.target.value===""?undefined:Number(event.target.value)})}/>
        </>}
        <p>Текст: до 240 символов. Целое число: от 0 до 1 000 000. Пустые границы используют значения по умолчанию.</p>
      </fieldset>
      <SelectField label="Стартовый раздел" value={values.homeSection} disabled={pending||previewBusy}
        onChange={event=>change({homeSection:event.target.value})}>
        {Object.entries(homeLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </SelectField>
      <SelectField label="Профиль навигации" value={values.navigationProfile} disabled={pending||previewBusy}
        onChange={event=>change({navigationProfile:event.target.value})}>
        {Object.entries(navigationLabels).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </SelectField>
      <p>Профиль переносит часто используемые разделы в начало меню. Все разделы и прямые ссылки остаются доступны согласно действующим правам.</p>
      <Button type="button" variant="secondary" disabled={pending||previewBusy||!values.workspaceName.trim()}
        onClick={()=>void validate()}>Проверить влияние</Button>
      {previewError&&<p role="alert">{previewError}</p>}
      {preview?.candidate&&<div role="status">
        <p data-workspace-preview-digest={preview.candidateContentDigest}>SHA-256 проверенных настроек: {preview.candidateContentDigest}</p>
        <p>Проверено без записи. Будущая версия: {(current.version+1n).toString()}.</p>
        <p>Название: {preview.brandingChanged?original.workspaceName+" → "+preview.candidate.workspaceName:"без изменений"}</p>
        <p>Формат дат: {preview.dateFormatChanged?original.formatLocale+" → "+preview.candidate.formatLocale:"без изменений"}</p>
        <p>Часовой пояс: {preview.displayTimezoneChanged?timezoneLabel(original.displayTimezone)+" → "+timezoneLabel(preview.candidate.displayTimezone):"без изменений"}</p>
        <p>Представление журнала: {preview.automationHistoryViewChanged?historyViewLabel(original.automationHistoryView)+" → "+historyViewLabel(preview.candidate.automationHistoryView):"без изменений"}</p>
        <p>Формы клиента: {preview.accountFormChanged?describeForm(original.accountFormFields)+" → "+describeForm(preview.candidate.accountFormFields):"без изменений"}</p>
        <p>Карточка клиента: {preview.accountRecordLayoutChanged?describeSections(original.accountSections)+" → "+describeSections(preview.candidate.accountSections):"без изменений"}</p>
        <p>Общие списки клиентов: {preview.accountListViewChanged?describeViews(original.accountListViews)+" → "+describeViews(preview.candidate.accountListViews):"без изменений"}</p>
        <p>Схема атрибутов клиентов: {preview.accountFieldsChanged?"Изменена":"без изменений"}</p>
        <p>Исполнение автоматизации: {preview.automationExecutionChanged?(preview.candidate.automationPaused?"Будет приостановлено":"Будет включено"):"без изменений"}</p>
        <p>Поля процесса: {preview.processFieldsChanged?"Изменены; будут проверяться при новых активных публикациях":"без изменений"}</p>
        <section aria-label="Влияние на активные правила">
          <p>Активных правил, несовместимых с предложенной схемой при следующей публикации: {preview.incompatibleActiveRuleCount.toString()}.</p>
          {preview.incompatibleActiveRules.length>0&&<ul>
            {preview.incompatibleActiveRules.map(rule=><li key={rule.ruleId}>
              <a href={automationRuleHref(rule.ruleId)}>{rule.ruleId}</a> · версия при проверке {rule.ruleVersion.toString()} · {[
                rule.textLabelMismatch?"Изменено текстовое поле":"",
                rule.numberLabelMismatch?"Изменено числовое поле":"",
                rule.numberRangeMismatch?"Число вне диапазона":"",
                rule.textLengthMismatch?"Текст длиннее допустимого":""
              ].filter(Boolean).join("; ")}
            </li>)}
          </ul>}
          {preview.incompatibleActiveRules.length===0&&<p>На этой странице нет несовместимых правил.</p>}
          <p>Показано правил на странице: {preview.incompatibleActiveRules.length}. Список отражает текущие активные версии.</p>
          {impactAfter&&<Button type="button" variant="secondary" disabled={pending||previewBusy} onClick={()=>void validate()}>Первая страница влияния</Button>}{" "}
          {preview.nextImpactAfterRuleId&&<Button type="button" variant="secondary" disabled={pending||previewBusy}
            onClick={()=>void validate(preview.nextImpactAfterRuleId)}>Следующие правила влияния</Button>}
          <p>Действующие версии не изменяются. Перед следующей активной публикацией потребуется привести указанные поля в соответствие со схемой.</p>
        </section>
        <p>Стартовый раздел: {preview.homeChanged?original.homeSection+" → "+preview.candidate.homeSection:"без изменений"}</p>
        <p>Профиль навигации: {preview.navigationChanged?(navigationLabels[original.navigationProfile]??original.navigationProfile)+" → "+(navigationLabels[preview.candidate.navigationProfile]??preview.candidate.navigationProfile):"без изменений"}</p>
        <p>Роли, записи и версии правил не изменяются. Выбранная политика исполнения применяется после публикации.</p>
      </div>}
      <Button type="submit" disabled={pending||previewBusy||!!previewError||!preview?.candidate||!preview.candidateContentDigest||preview.current?.version!==current.version}>Опубликовать настройки</Button>
      <p>Восстановление прежней конфигурации создаёт новую версию. Предыдущие версии и квитанции сохраняются.</p>
    </form>}
    <MutationNotice state={mutation}/>
  </section>;
}
