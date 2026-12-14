import type {AccountStatus} from "@ultimate-crm/client/cloudflare";
import {AutomationTrigger,CasePriority,CaseStatus,SalesQuotaCadence,SalesScorecardAxis} from "@ultimate-crm/client/cloudflare";
import type {api} from "./api";
import {inputDate,parseDate} from "./calendarInput";
import {boundedInt,enumValue} from "./enumFields";

export type ScorecardFilters=Omit<Extract<Parameters<typeof api.deals.getSalesScorecard>[0],{$typeName?:never}>,"detail">;

export const sectionLabels={
  parties:"Участники",
  contacts:"Контакты",
  relationships:"Связи",
  sales:"Сделки",
  leads:"Лиды",
  tasks:"Задачи",
  automation:"Автоматизация",
  team:"Команда",
  "admin-studio":"Администрирование",
  telegram:"Коммуникации",
  "external-calendar":"Внешний календарь",
  consents:"Коммуникации",
  review:"Качество и совпадения",
  privacy:"Запросы о данных",
  enrichment:"Обогащение",
  data:"Импорт и экспорт",
  catalog:"Каталог и цены",
  orders:"Заказы",
  contracts:"Договоры",
  documents:"Документы",
  knowledge:"База знаний",
  projects:"Проекты",
  "field-service":"Выездные работы",
  "customer-success":"Успех клиентов",
  quality:"Качество данных",
  service:"Обращения",
} as const;
export type Section=keyof typeof sectionLabels;
export type CommercialSourceKind="quote"|"order"|"contract";
export const searchSources=["all","parties","accounts","sales","tasks","knowledge","documents"] as const;
export type SearchSource=typeof searchSources[number];
export type PhoneSelection={sourceId:string;threadId:string;recordId:string;manage:boolean};
export type WebChatSelection={sourceId:string;threadId:string;entryId:string;manage:boolean};
export type AutomationRunSelection={ruleId:string;sourceId:string;sourceType:AutomationTrigger;ruleVersion:bigint};
export type QuoteReviewSelection={accountId:string;dealId:string;quoteId:string;quoteRevision:bigint;quoteVersion:bigint};
export type ExternalCalendarSelection={sourceId:string;eventId:string};
export type EmailSelection={accountId:string;draftId:string;manage:boolean;observationId?:string};
export type KnowledgeSelection={articleId:string;locale:string;revisionId:string};
export type DocumentSelection={documentId:string;version:bigint};
export type CatalogSelection={itemId:string;versionId:string};
export function isSearchSource(value:string):value is SearchSource {return searchSources.some(source=>source===value);}
export function isDiscoveryQuery(value:string):boolean {return [...value].length<=200&&!/\p{Cc}/u.test(value);}
export function supportsTypoSearch(query:string,source:SearchSource):boolean {
  const count=[...query.trim().normalize("NFC")].length;
  return (source==="all"||source==="parties"||source==="accounts")&&count>=4&&count<=32&&isDiscoveryQuery(query);
}
export type AccountFilterStatus = AccountStatus.ACTIVE | AccountStatus.INACTIVE;
export type AccountFilters = {search:string;status:AccountFilterStatus|null;cursor:string};
export type ServiceFilters={queueId:string;status:string;priority:string;teamId:string;assigneeIdentity:string;cursor:string};
export const emptyServiceFilters:ServiceFilters={queueId:"",status:"",priority:"",teamId:"",assigneeIdentity:"",cursor:""};
export const serviceCaseStatuses=[CaseStatus.OPEN,CaseStatus.IN_PROGRESS,CaseStatus.RESOLVED] as const;
export const serviceCasePriorities=[CasePriority.LOW,CasePriority.NORMAL,CasePriority.HIGH,CasePriority.URGENT] as const;
export type ProjectView = "list"|"kanban"|"calendar"|"timeline";
export type ProjectSelection = {projectId:string;selectedProjectId?:string;view:ProjectView;accountId:string;owner:string;search:string;day:string;status:string};
export type FieldSelection = {workOrderId:string;appointmentId:string;tab:"orders"|"schedule"|"resources";accountId:string;day:string;mine:boolean};
// Bookmarkable criteria only: no report rows, receipts, cursors or authority in URLs.
export type EconomicsSelection={start:string;end:string;compare:boolean};
export type ServiceReportSelection={from:string;to:string;queue:string;status:string;priority:string;assignee:string;compare:boolean};
export function validEconomicsSelection(value:EconomicsSelection):boolean{
  const valid=(day:string)=>/^\d{4}-\d{2}-\d{2}$/.test(day)&&day>="2000-01-01"&&day<="2100-12-31"&&
    Number.isFinite(Date.parse(day+"T00:00:00Z"))&&new Date(day+"T00:00:00Z").toISOString().slice(0,10)===day;
  return valid(value.start)&&valid(value.end)&&value.start<value.end;
}
export function validServiceReportSelection(value:ServiceReportSelection):boolean{
  const valid=(time:string)=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(time)&&time>="2000-01-01T00:00"&&time<="2100-12-31T23:59"&&
    Number.isFinite(Date.parse(time+"Z"))&&new Date(time+"Z").toISOString().slice(0,16)===time;
  return valid(value.from)&&valid(value.to)&&value.from<value.to&&
    (!value.queue||validTeamId(value.queue))&&
    (!value.status||[CaseStatus.OPEN,CaseStatus.IN_PROGRESS,CaseStatus.RESOLVED].some(v=>String(v)===value.status))&&
    (!value.priority||[CasePriority.LOW,CasePriority.NORMAL,CasePriority.HIGH,CasePriority.URGENT].some(v=>String(v)===value.priority))&&
    value.assignee.length<=254&&!/\p{Cc}/u.test(value.assignee)&&value.assignee===value.assignee.trim();
}
export type Route =
  | {kind:"customer-project";grantId:string}
  | {kind:"insights";start:string;end:string;pipelineId:string;includeArchived:boolean;compare:boolean;owner?:string;historyZone?:string}
  | {kind:"workday";day:string;mine:boolean;teamId?:string;exceptions?:boolean}
  | ({kind:"accounts"} & AccountFilters)
  | {kind:"account";accountId:string;interactionId?:string}
  | {kind:"account-create";partyId:string}
  | {kind:"deal";dealId:string;quoteId?:string}
  | {kind:"buyer-quote";grantId:string;grantVersion:bigint}
  | {kind:"buyer-document";deliveryId:string;documentVersion:bigint}
  | {kind:"partner-portal";grantId:string;grantVersion:bigint}
  | {kind:"search";query:string;source?:SearchSource;cursor?:string;typos?:boolean}
  | {kind:"section";screen:Section;partyId:string;accountId:string;interactionId?:string;automationRuleId?:string;automationSelection?:AutomationRunSelection;quoteReviewSelection?:QuoteReviewSelection;renewalId?:string;conversationId?:string;telegramEntryKey?:string;telegramInbox?:boolean;emailSelection?:EmailSelection;webChatSelection?:WebChatSelection;phoneSelection?:PhoneSelection;calendarSelection?:ExternalCalendarSelection;taskId?:string;dealId?:string;caseId?:string;serviceFilters?:ServiceFilters;contactPointId?:string;relationshipId?:string;search?:string;overdue?:boolean;viewId?:string;pipelineId?:string;assigneeEmail?:string;mine?:boolean;teamId?:string;owner?:string;reportId?:string;scorecard?:ScorecardFilters;documentSource?:{kind:CommercialSourceKind;id:string};documentSelection?:DocumentSelection;knowledgeSelection?:KnowledgeSelection;catalogSelection?:CatalogSelection;orderId?:string;contractId?:string;economicsSelection?:EconomicsSelection;serviceReportSelection?:ServiceReportSelection;projectSelection?:ProjectSelection;fieldSelection?:FieldSelection}
  | {kind:"service-portal";grantId:string;caseId:string}
  | {kind:"not-found";path:string};

function isSection(path:string):path is Section {return Object.prototype.hasOwnProperty.call(sectionLabels,path);}

/** The URL/HTML boundary must accept only known generated AccountStatus members. */
export function accountFilterStatus(raw:string|null,allowed:readonly AccountFilterStatus[]):AccountFilterStatus|null {
  if(raw===null||raw==="")return null;
  const status=allowed.find(value=>String(value)===raw);
  if(status===undefined)throw Error("Недопустимый статус клиента в маршруте");
  return status;
}
function validSalesOwner(value:string):boolean {
  if(!value)return true;
  if(value.startsWith("team:"))return validTeamId(value.slice(5));
  if(!value.startsWith("actor:"))return false;
  const id=value.slice(6);
  return !!id&&id.length<=254&&id===id.trim()&&!id.includes("/")&&!id.includes("\\")&&!id.includes("%");
}
function validTeamId(id:string):boolean {
  return !!id&&id.length<=128&&!id.includes("/")&&!id.includes("\\")&&!id.includes("%")&&id!=="."&&id!=="..";
}
export function parseRoute(hash:string,allowedStatuses:readonly AccountFilterStatus[]):Route {
  const source=hash.replace(/^#/,"")||"accounts";
  const question=source.indexOf("?");
  const path=question<0?source:source.slice(0,question);
  const params=new URLSearchParams(question<0?"":source.slice(question+1));
  if(path.startsWith("partner/")){
    const parts=path.split("/");
    const grantId=parts[1]??"",version=parts[2]??"";
    if(parts.length!==3||!validTeamId(grantId)||!/^\d{1,18}$/.test(version)||BigInt(version)<1n||question>=0)
      return {kind:"not-found",path:source};
    return {kind:"partner-portal",grantId,grantVersion:BigInt(version)};
  }
  if(path.startsWith("buyer-document/")){
    const parts=path.split("/");
    const deliveryId=parts[1]??"",version=parts[2]??"";
    if(parts.length!==3||!validTeamId(deliveryId)||!/^\d{1,18}$/.test(version)||BigInt(version)<1n||question>=0)
      return {kind:"not-found",path:source};
    return {kind:"buyer-document",deliveryId,documentVersion:BigInt(version)};
  }
  if(path.startsWith("buyer/")){
    const parts=path.split("/");
    const grantId=parts[1]??"",version=parts[2]??"";
    if(parts.length!==3||!validTeamId(grantId)||!/^\d{1,18}$/.test(version)||BigInt(version)<1n||question>=0)
      return {kind:"not-found",path:source};
    return {kind:"buyer-quote",grantId,grantVersion:BigInt(version)};
  }
  if(path==="service-portal"){
    const grantId=params.get("grantId")??"",caseId=params.get("caseId")??"";
    if([...params.keys()].some(key=>!["grantId","caseId"].includes(key)||params.getAll(key).length!==1)||
      ![grantId,caseId].every(validTeamId))return {kind:"not-found",path:source};
    return {kind:"service-portal",grantId,caseId};
  }
  if(path==="external-calendar"){
    const sources=params.getAll("source"),events=params.getAll("event");
    const sourceId=sources[0]??"",eventId=events[0]??"";
    if([...params.keys()].some(key=>key!=="source"&&key!=="event")||
      sources.length>1||events.length>1||
      (sources.length===1&&!validTeamId(sourceId))||
      (events.length===1&&(!sourceId||!eventId||eventId.trim()!==eventId||
        new TextEncoder().encode(eventId).length>512||/\p{Cc}/u.test(eventId))))
      return {kind:"not-found",path:source};
    return {kind:"section",screen:"external-calendar",partyId:"",accountId:"",calendarSelection:{sourceId,eventId}};
  }
  if(path==="workday"){
    const dates=params.getAll("date");
    const day=dates[0]??"";
    let invalid=false;
    params.forEach((_,key)=>{if(key!=="date"&&key!=="scope"&&key!=="teamId"&&key!=="view")invalid=true;});
    const teams=params.getAll("teamId");
    const teamId=teams[0]??"";
    const scopes=params.getAll("scope");
    const views=params.getAll("view");
    if(views.length>1||views.some(value=>value!=="exceptions")||(views.length>0&&scopes.length>0)||
      dates.length>1||scopes.length>1||scopes.some(x=>x!=="mine")||invalid||teams.length>1||
      (teams.length>0&&(!validTeamId(teamId)||scopes.length>0)))
      return {kind:"not-found",path:source};
    if(day){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return {kind:"not-found",path:source};
      const [year,month,date]=day.split("-").map(Number);
      if(year===undefined||month===undefined||date===undefined||
        year<2000||year>2100)return {kind:"not-found",path:source};
      const valid=new Date(Date.UTC(year,month-1,date));
      if(valid.getUTCFullYear()!==year||valid.getUTCMonth()!==month-1||
        valid.getUTCDate()!==date)return {kind:"not-found",path:source};
    }
    return {kind:"workday",day,mine:scopes[0]==="mine",...(teamId?{teamId}:{}),...(views.length?{exceptions:true}:{})};
  }
  if(path==="insights"){
    const allowed=new Set(["start","end","pipelineId","includeArchived","compare","owner","historyZone"]);
    let invalid=false;
    params.forEach((_,key)=>{if(!allowed.has(key)||params.getAll(key).length!==1)invalid=true;});
    const start=params.get("start")??"",end=params.get("end")??"";
    const pipelineId=params.get("pipelineId")??"";
    const include=params.get("includeArchived")??"";
    const compare=params.get("compare")??"";
    const owner=params.get("owner")??"";
    const historyZone=params.get("historyZone")??"";
    if(historyZone.length>128)return {kind:"not-found",path:source};
    const validDate=(day:string)=>{
      if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return false;
      const [y,m,d]=day.split("-").map(Number);
      if(y===undefined||m===undefined||d===undefined||y<2000||y>2100)return false;
      const date=new Date(Date.UTC(y,m-1,d));
      return date.getUTCFullYear()===y&&date.getUTCMonth()===m-1&&date.getUTCDate()===d;
    };
    if(invalid||!validSalesOwner(owner)||(!!start!==!!end)||(start&&(!validDate(start)||!validDate(end)||start>end))||
       (pipelineId&&(pipelineId.length>128||pipelineId.includes("/")||
         pipelineId.includes("\\")||pipelineId.includes("%")||
         pipelineId==="."||pipelineId===".."))||
       (include!==""&&include!=="1")||(compare!==""&&compare!=="1")||
       (compare==="1"&&!start))return {kind:"not-found",path:source};
    return {kind:"insights",start,end,pipelineId,includeArchived:include==="1",compare:compare==="1",...(owner?{owner}:{}),...(historyZone?{historyZone}:{})};
  }
  if(path==="search"){
    const queries=params.getAll("query");
    const query=queries[0]??"";
    const sources=params.getAll("source"),cursors=params.getAll("cursor");
    const selected=sources[0]??"all",cursor=cursors[0]??"";
    const typoFlags=params.getAll("typos"),typos=typoFlags.length===1&&typoFlags[0]==="1";
    let unknownParameter=false;
    params.forEach((_,key)=>{if(!["query","source","cursor","typos"].includes(key))unknownParameter=true;});
    if(queries.length>1||sources.length>1||cursors.length>1||unknownParameter||!isDiscoveryQuery(query)||
       !isSearchSource(selected)||(typoFlags.length>0&&(!typos||!supportsTypoSearch(query,selected)))||
       (cursors.length>0&&(!query.trim()||!cursor||
       selected==="all"||
       !/^[A-Za-z0-9_.:-]{1,180}$/.test(cursor))))
      return {kind:"not-found",path:source};
    return {kind:"search",query,...(selected!=="all"?{source:selected}:{}),...(cursor?{cursor}:{}),...(typos?{typos:true}:{})};
  }
  if(path==="accounts"){
    try {
      const status=accountFilterStatus(params.get("status"),allowedStatuses);
      return {kind:"accounts",search:params.get("search")??"",status,cursor:params.get("cursor")??""};
    }catch{return {kind:"not-found",path:source};}
  }
  if(path==="accounts/new"){
    const ids=params.getAll("partyId");
    const partyId=ids[0];
    if(ids.length===1&&partyId&&partyId.length<=128&&!partyId.includes("/")&&
       !partyId.includes("\\")&&partyId!=="."&&partyId!==".."&&!partyId.includes("%"))
      return {kind:"account-create",partyId};
    return {kind:"not-found",path:source};
  }
  if(path.startsWith("accounts/")){
    try {
      const id=decodeURIComponent(path.slice("accounts/".length));
      const ids=params.getAll("interactionId"),interactionId=ids[0];
      let invalid=false;
      params.forEach((_,key)=>{if(key!=="interactionId")invalid=true;});
      const validId=(value:string)=>!!value&&!value.includes("/")&&!value.includes("\\")&&value!=="."&&value!=="..";
      if(validId(id)&&!invalid&&ids.length<=1&&(question<0||interactionId!==undefined&&interactionId.length<=180&&validId(interactionId)&&!interactionId.includes("|")))
        return {kind:"account",accountId:id,...(interactionId?{interactionId}:{})};
    }catch {/* Invalid percent-encoding must never crash React. */}
  }
  if(path.startsWith("sales/")){
    try {
      const id=decodeURIComponent(path.slice("sales/".length));
      const quotes=params.getAll("quoteId");
      let invalid=false;
      params.forEach((_,key)=>{if(key!=="quoteId")invalid=true;});
      const quoteId=quotes[0];
      const validCommercialId=(value:string)=>!!value&&value.length<=128&&!value.includes("/")&&!value.includes("\\")&&value!=="."&&value!=="..";
      if(validCommercialId(id)&&!invalid&&quotes.length<=1&&
        (question<0||quoteId!==undefined&&validCommercialId(quoteId)))
        return {kind:"deal",dealId:id,...(quoteId?{quoteId}:{})};
    }catch {/* Malformed URLs do not reach API. */}
  }
  if(path==="team"&&question>=0){
    if(params.has("scoreAxis")){
      const keys=["scoreAxis","currency","pipeline","first","zone","cadence","count"];
      let invalid=false;
      params.forEach((_,key)=>{if(!keys.includes(key)||params.getAll(key).length!==1)invalid=true;});
      try{
        const firstDate=parseDate(params.get("first")??"");
        const currencyCode=params.get("currency")??"";
        const pipelineId=params.get("pipeline")??"";
        const timeZone=params.get("zone")??"";
        if(invalid||!firstDate||!(/^[A-Z]{3}$/).test(currencyCode)||!timeZone||timeZone.length>128||
          (pipelineId&&!validTeamId(pipelineId)))throw Error("Некорректный фильтр");
        const axis=enumValue(params.get("scoreAxis")??"",[SalesScorecardAxis.ORGANIZATION,SalesScorecardAxis.ACTOR,SalesScorecardAxis.TEAM,SalesScorecardAxis.TERRITORY],"Измерение");
        const cadence=enumValue(params.get("cadence")??"",[SalesQuotaCadence.MONTHLY,SalesQuotaCadence.QUARTERLY],"Период");
        const periodCount=boundedInt(params.get("count")??"",1,24,"Число периодов");
        return {kind:"section",screen:"team",partyId:"",accountId:"",scorecard:{axis,currencyCode,...(pipelineId?{pipelineId}:{}),firstDate,timeZone,cadence,periodCount}};
      }catch{return {kind:"not-found",path:source};}
    }
    const ids=params.getAll("reportId"),id=ids[0]??"";
    let invalid=false;
    params.forEach((_,key)=>{if(key!=="reportId")invalid=true;});
    if(invalid||ids.length!==1||!validTeamId(id))return {kind:"not-found",path:source};
    return {kind:"section",screen:"team",partyId:"",accountId:"",reportId:id};
  }
  if(path==="automation"){
    // A commercial selection only fills the editor. Rust resolves the exact
    // submitted revision, account and review authority before publication.
    if(["quoteId","quoteRevision","quoteVersion","dealId"].some(key=>params.has(key))){
      const keys=["accountId","dealId","quoteId","quoteRevision","quoteVersion"];
      const accountId=params.get("accountId")??"",dealId=params.get("dealId")??"",quoteId=params.get("quoteId")??"";
      const revision=params.get("quoteRevision")??"",version=params.get("quoteVersion")??"";
      const validId=(id:string)=>validTeamId(id)&&id===id.trim()&&!/\p{Cc}/u.test(id);
      const validVersion=(value:string)=>/^\d{1,19}$/.test(value)&&BigInt(value)>0n&&BigInt(value)<9223372036854775807n;
      if([...params.keys()].some(key=>!keys.includes(key))||keys.some(key=>params.getAll(key).length!==1)||
        ![accountId,dealId,quoteId].every(validId)||!validVersion(revision)||!validVersion(version)||BigInt(version)<BigInt(revision))
        return {kind:"not-found",path:source};
      return {kind:"section",screen:"automation",partyId:"",accountId,
        quoteReviewSelection:{accountId,dealId,quoteId,quoteRevision:BigInt(revision),quoteVersion:BigInt(version)}};
    }
    // Exact original run selection. No browser authority or new rule is inferred.
    if(["sourceId","sourceType","ruleVersion"].some(key=>params.has(key))){
      const keys=["ruleId","sourceId","sourceType","ruleVersion"];
      const ruleId=params.get("ruleId")??"",sourceId=params.get("sourceId")??"";
      const version=params.get("ruleVersion")??"",type=params.get("sourceType")??"";
      const sourceType=Object.values(AutomationTrigger).find((value):value is AutomationTrigger=>
        typeof value==="number"&&value!==AutomationTrigger.UNSPECIFIED&&String(value)===type);
      if([...params.keys()].some(key=>!keys.includes(key))||keys.some(key=>params.getAll(key).length!==1)||
        !validTeamId(ruleId)||!sourceId||sourceId.length>512||sourceId.trim()!==sourceId||/\p{Cc}/u.test(sourceId)||
        sourceType===undefined||!/^\d{1,19}$/.test(version)||BigInt(version)<=0n||BigInt(version)>9223372036854775807n)
        return {kind:"not-found",path:source};
      return {kind:"section",screen:"automation",partyId:"",accountId:"",
        automationSelection:{ruleId,sourceId,sourceType,ruleVersion:BigInt(version)}};
    }
    const ruleIds=params.getAll("ruleId"),ruleId=ruleIds[0]??"";
    if(ruleIds.length>0){
      if(ruleIds.length!==1||[...params.keys()].some(key=>key!=="ruleId")||!ruleId||
        ruleId.trim()!==ruleId||new TextEncoder().encode(ruleId).length>200||ruleId.includes("/")||/\p{Cc}/u.test(ruleId))
        return {kind:"not-found",path:source};
      return {kind:"section",screen:"automation",partyId:"",accountId:"",automationRuleId:ruleId};
    }
    const ids=params.getAll("interactionId"),id=ids[0]??"";
    const accounts=params.getAll("accountId"),accountId=accounts[0]??"";
    let invalid=false;
    params.forEach((_,key)=>{if(key!=="interactionId"&&key!=="accountId")invalid=true;});
    if(invalid||ids.length>1||accounts.length>1||
      (accounts.length>0&&(ids.length>0||!validTeamId(accountId)))||
      (id&&(id.length>180||id.includes("/")||
      id.includes("\\")||id.includes("%")||id==="."||id===".."||id!==id.trim())))
      return {kind:"not-found",path:source};
    return {kind:"section",screen:"automation",partyId:"",accountId,
      ...(id?{interactionId:id}:{})};
  }
  if(path==="catalog"&&question>=0){
    const itemId=params.get("itemId")??"",versionId=params.get("versionId")??"";
    if([...params.keys()].some(key=>key!=="itemId"&&key!=="versionId")||
      params.getAll("itemId").length!==1||params.getAll("versionId").length!==1||
      !validTeamId(itemId)||!validTeamId(versionId))return {kind:"not-found",path:source};
    return {kind:"section",screen:"catalog",partyId:"",accountId:"",catalogSelection:{itemId,versionId}};
  }
  if(path==="orders"&&params.has("economics")){
    const allowed=["accountId","economics","start","end","compare"];
    const accountId=params.get("accountId")??"",compare=params.get("compare");
    const selection={start:params.get("start")??"",end:params.get("end")??"",compare:compare==="1"};
    if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1)||
       params.get("economics")!=="1"||(params.has("accountId")&&!validTeamId(accountId))||
       (compare!==null&&compare!=="1")||!validEconomicsSelection(selection))return {kind:"not-found",path:source};
    return {kind:"section",screen:"orders",partyId:"",accountId,economicsSelection:selection};
  }
  if(path==="service"&&params.has("report")){
    const allowed=["partyId","accountId","report","from","to","queue","status","priority","assignee","compare"];
    const partyId=params.get("partyId")??"",accountId=params.get("accountId")??"",compare=params.get("compare");
    const selection={from:params.get("from")??"",to:params.get("to")??"",queue:params.get("queue")??"",
      status:params.get("status")??"",priority:params.get("priority")??"",assignee:params.get("assignee")??"",compare:compare==="1"};
    if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1)||
       params.get("report")!=="1"||(params.has("partyId")&&!validTeamId(partyId))||
       (params.has("accountId")&&!validTeamId(accountId))||(compare!==null&&compare!=="1")||
       !validServiceReportSelection(selection))return {kind:"not-found",path:source};
    return {kind:"section",screen:"service",partyId,accountId,serviceReportSelection:selection};
  }
  if(path==="orders"||path==="contracts"){
    const key=path==="orders"?"orderId":"contractId";
    const accounts=params.getAll("accountId"),records=params.getAll(key);
    const accountId=accounts[0]??"",id=records[0]??"";
    if([...params.keys()].some(k=>k!=="accountId"&&k!==key)||
      accounts.length>1||records.length>1||(accounts.length>0&&!validTeamId(accountId))||
      (records.length>0&&!validTeamId(id)))return {kind:"not-found",path:source};
    return {kind:"section",screen:path,partyId:"",accountId,
      ...(id?(path==="orders"?{orderId:id}:{contractId:id}):{})};
  }
  if(path==="knowledge"&&question>=0){
    const articleId=params.get("articleId")??"",locale=params.get("locale")??"",revisionId=params.get("revisionId")??"";
    const allowed=["articleId","locale","revisionId"];
    if([...params.keys()].some(key=>!allowed.includes(key)||params.getAll(key).length!==1)||
       !/^[A-Za-z0-9_.-]{1,120}$/.test(articleId)||!/^([a-z]{2,8})(-[a-z0-9]{1,8})*$/.test(locale)||locale.length>35||
       !/^[A-Za-z0-9_.-]{1,120}$/.test(revisionId))return {kind:"not-found",path:source};
    return {kind:"section",screen:"knowledge",partyId:"",accountId:"",knowledgeSelection:{articleId,locale,revisionId}};
  }
  if(path==="documents"&&(params.has("documentId")||params.has("version"))){
    const documentId=params.get("documentId")??"",raw=params.get("version")??"";
    if([...params.keys()].some(key=>!["documentId","version"].includes(key)||params.getAll(key).length!==1)||
       !/^[A-Za-z0-9_.:-]{1,180}$/.test(documentId)||documentId==="."||documentId===".."||
       !/^[1-9][0-9]{0,18}$/.test(raw))return {kind:"not-found",path:source};
    const version=BigInt(raw);
    if(version>9223372036854775807n)return {kind:"not-found",path:source};
    return {kind:"section",screen:"documents",partyId:"",accountId:"",documentSelection:{documentId,version}};
  }
  if(path==="documents"){
    const accountId=params.get("accountId")??"",id=params.get("sourceId")??"",kind=params.get("sourceKind");
    const allowed=new Set(["accountId","sourceId","sourceKind"]);
    let invalid=false;
    params.forEach((_,key)=>{if(!allowed.has(key)||params.getAll(key).length!==1)invalid=true;});
    if(invalid||(accountId&&!validTeamId(accountId))||(!!id!==!!kind)||
      (id&&!validTeamId(id))||(kind!==null&&kind!=="quote"&&kind!=="order"&&kind!=="contract"))
      return {kind:"not-found",path:source};
    return {kind:"section",screen:"documents",partyId:"",accountId,
      ...(id&&kind?{documentSource:{id,kind}}:{})};
  }
  if(path==="telegram"){
    const channels=params.getAll("channel");
    if(channels.length===1&&channels[0]==="inbox"){
      const parties=params.getAll("partyId"),partyId=parties[0]??"";
      if([...params.keys()].some(key=>!["channel","partyId"].includes(key))||parties.length>1||
         (parties.length>0&&!validTeamId(partyId)))return {kind:"not-found",path:source};
      return {kind:"section",screen:"telegram",partyId,accountId:"",telegramInbox:true};
    }
    if(channels.length===1&&channels[0]==="phone"){
      const sources=params.getAll("source"),threads=params.getAll("thread"),records=params.getAll("record"),settings=params.getAll("manage");
      const sourceId=sources[0]??"",threadId=threads[0]??"",recordId=records[0]??"";
      if([...params.keys()].some(key=>!["channel","source","thread","record","manage"].includes(key))||
         [sources,threads,records,settings].some(values=>values.length>1)||
         (sources.length>0&&!validTeamId(sourceId))||
         (threads.length>0&&(!sourceId||!/^phone-thread-[a-f0-9]{64}$/.test(threadId)))||
         (records.length>0&&(!threadId||!(/^phone-record-[a-f0-9]{64}$/.test(recordId)||(recordId.startsWith("reply:")&&validTeamId(recordId.slice(6))))))||
         settings.some(value=>value!=="1")||(settings.length>0&&!!threadId))
        return {kind:"not-found",path:source};
      return {kind:"section",screen:"telegram",partyId:"",accountId:"",phoneSelection:{sourceId,threadId,recordId,manage:settings.length>0}};
    }
    if(channels.length===1&&channels[0]==="web-chat"){
      const sources=params.getAll("source"),threads=params.getAll("thread"),entries=params.getAll("entry"),settings=params.getAll("manage");
      const sourceId=sources[0]??"",threadId=threads[0]??"",entryId=entries[0]??"";
      if([...params.keys()].some(key=>!["channel","source","thread","entry","manage"].includes(key))||
         [sources,threads,entries,settings].some(values=>values.length>1)||
         (sources.length>0&&!validTeamId(sourceId))||
         (threads.length>0&&(!sourceId||!/^web-chat-thread-[a-f0-9]{64}$/.test(threadId)))||
         (entries.length>0&&(!threadId||!(/^web-chat-entry-[a-f0-9]{64}$/.test(entryId)||(entryId.startsWith("reply:")&&validTeamId(entryId.slice(6))))))||
         settings.some(value=>value!=="1")||(settings.length>0&&!!threadId))
        return {kind:"not-found",path:source};
      return {kind:"section",screen:"telegram",partyId:"",accountId:"",webChatSelection:{sourceId,threadId,entryId,manage:settings.length>0}};
    }
    if(channels.length){
      const ids=params.getAll("accountId"),drafts=params.getAll("draftId"),settings=params.getAll("manage"),observations=params.getAll("observationId");
      const accountId=ids[0]??"",draftId=drafts[0]??"",manage=settings[0]==="1",observationId=observations[0]??"";
      if(channels.length!==1||channels[0]!=="email"||
        [...params.keys()].some(key=>!["channel","accountId","draftId","manage","observationId"].includes(key))||
        ids.length>1||drafts.length>1||settings.length>1||observations.length>1||settings.some(value=>value!=="1")||
        (ids.length>0&&!validTeamId(accountId))||(drafts.length>0&&(!accountId||!validTeamId(draftId)||manage))||
        (observations.length>0&&(!accountId||drafts.length>0||manage||!/^[a-f0-9]{64}$/.test(observationId))))
        return {kind:"not-found",path:source};
      return {kind:"section",screen:"telegram",partyId:"",accountId:"",emailSelection:{accountId,draftId,manage,...(observationId?{observationId}:{})}};
    }
    const ids=params.getAll("conversationId"),id=ids[0]??"";
    const parties=params.getAll("partyId"),partyId=parties[0]??"";
    const entries=params.getAll("entryKey"),entryKey=entries[0]??"";
    const entryId=entryKey.startsWith("message:")?entryKey.slice(8):entryKey.startsWith("outbox:")?entryKey.slice(7):"";
    if([...params.keys()].some(key=>!["conversationId","partyId","entryKey"].includes(key))||ids.length>1||parties.length>1||entries.length>1||
      (ids.length>0&&!validTeamId(id))||(parties.length>0&&!validTeamId(partyId))||
      (entries.length>0&&(!id||!validTeamId(entryId))))
      return {kind:"not-found",path:source};
    return {kind:"section",screen:"telegram",partyId,accountId:"",...(id?{conversationId:id}:{}),...(entryKey?{telegramEntryKey:entryKey}:{})};
  }
  const validProjectDay=(day:string)=>{
    if(!day)return true;
    if(!/^\d{4}-\d{2}-\d{2}$/.test(day))return false;
    const d=new Date(day+"T00:00:00Z");
    return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===day;
  };
  if(path==="customer-project"){
    const id=params.get("grantId")??"";
    if([...params.keys()].length!==1||!validTeamId(id))return {kind:"not-found",path:source};
    return {kind:"customer-project",grantId:id};
  }
  if(path==="projects"){
    const allowed=["projectId","selectedProjectId","view","accountId","owner","search","day","status"];
    const projectId=params.get("projectId")??"",selectedProjectId=params.get("selectedProjectId")??"",accountId=params.get("accountId")??"";
    const view=([ "list","kanban","calendar","timeline"] as const).find(v=>v===(params.get("view")??"list"));
    const owner=params.get("owner")??"",search=params.get("search")??"",day=params.get("day")??"",status=params.get("status")??"";
    if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1)||
       !view||(projectId&&!validTeamId(projectId))||(selectedProjectId&&!validTeamId(selectedProjectId))||(accountId&&!validTeamId(accountId))||
       !validSalesOwner(owner)||!isDiscoveryQuery(search)||!validProjectDay(day)||
       !["","1","2","3","4","5"].includes(status))return {kind:"not-found",path:source};
    return {kind:"section",screen:"projects",partyId:"",accountId,projectSelection:{projectId,...(selectedProjectId?{selectedProjectId}:{}),view,accountId,owner,search,day,status}};
  }
  if(path==="field-service"){
    const allowed=["workOrderId","appointmentId","tab","accountId","day","mine"];
    const workOrderId=params.get("workOrderId")??"",appointmentId=params.get("appointmentId")??"",accountId=params.get("accountId")??"",day=params.get("day")??"";
    const tab=(["orders","schedule","resources"] as const).find(v=>v===(params.get("tab")??"orders"));
    const mine=params.get("mine");
    if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1)||!tab||
       [workOrderId,appointmentId,accountId].some(id=>id&&!validTeamId(id))||(workOrderId&&appointmentId)||
       (workOrderId&&tab!=="orders")||(appointmentId&&tab!=="schedule")||!validProjectDay(day)||
       (mine!==null&&mine!=="1"))return {kind:"not-found",path:source};
    return {kind:"section",screen:"field-service",partyId:"",accountId,fieldSelection:{workOrderId,appointmentId,tab,accountId,day,mine:mine==="1"}};
  }
  if(path==="service"){
    const allowed=["caseId","partyId","accountId","queueId","status","priority","teamId","assigneeIdentity","cursor"];
    const caseId=params.get("caseId")??"",partyId=params.get("partyId")??"",accountId=params.get("accountId")??"";
    const queueId=params.get("queueId")??"",teamId=params.get("teamId")??"",cursor=params.get("cursor")??"";
    const status=params.get("status")??"",priority=params.get("priority")??"",assigneeIdentity=params.get("assigneeIdentity")??"";
    if([...params.keys()].some(key=>!allowed.includes(key)||params.getAll(key).length!==1)||
       ["caseId","partyId","accountId","queueId","teamId","cursor"].some(key=>params.has(key)&&
         (!validTeamId(params.get(key)??"")||/\p{Cc}/u.test(params.get(key)??"")))||
       (status!==""&&!serviceCaseStatuses.some(value=>String(value)===status))||
       (priority!==""&&!serviceCasePriorities.some(value=>String(value)===priority))||
       assigneeIdentity.length>254||assigneeIdentity!==assigneeIdentity.trim()||/\p{Cc}/u.test(assigneeIdentity))
      return {kind:"not-found",path:source};
    return {kind:"section",screen:"service",partyId,accountId,...(caseId?{caseId}:{}),
      serviceFilters:{queueId,status,priority,teamId,assigneeIdentity,cursor}};
  }
  if(isSection(path)){
    const assignees=path==="tasks"?params.getAll("assigneeEmail"):[];
    const teamIds=path==="tasks"?params.getAll("teamId"):[];
    const teamId=teamIds[0]??"";
    const mineFlags=path==="tasks"?params.getAll("mine"):[];
    const ids=path==="tasks"?params.getAll("taskId"):[];
    const deals=path==="tasks"?params.getAll("dealId"):[];
    const searches=path==="sales"||path==="tasks"?params.getAll("search"):[];
    const overdueValues=path==="tasks"?params.getAll("overdue"):[];
    const viewIds=path==="sales"?params.getAll("viewId"):[];
    const owners=path==="sales"?params.getAll("owner"):[];
    const owner=owners[0]??"";
    const pipelineIds=path==="sales"?params.getAll("pipelineId"):[];
    const contacts=path==="contacts"?params.getAll("contactPointId"):[];
    const relations=path==="relationships"?params.getAll("relationshipId"):[];
    const taskId=ids[0]??"",dealId=deals[0]??"";
    const assigneeEmail=assignees[0]??"";
    const contactPointId=contacts[0]??"",relationshipId=relations[0]??"";
    const partyIds=params.getAll("partyId");
    const partyId=partyIds[0]??"";
    const accountIds=params.getAll("accountId");
    const accountId=accountIds[0]??"";
    const renewalIds=path==="customer-success"?params.getAll("renewalId"):[];
    const renewalId=renewalIds[0]??"";
    const customerSuccessQueryInvalid=path==="customer-success"&&
      ([...params.keys()].some(key=>key!=="accountId"&&key!=="renewalId")||renewalIds.length>1||
      (renewalIds.length>0&&(!validTeamId(renewalId)||!accountId)));
    const invalidCustomerSuccessAccount=path==="customer-success"&&
      accountIds.length>0&&!validTeamId(accountId);
    const focusedPartyRecord=contacts.length>0||relations.length>0;
    const partyScopedSection=path==="quality"||path==="consents"||path==="privacy"||path==="enrichment";
    const invalidQualityParams=partyScopedSection&&[...params.keys()].some(key=>key!=="partyId");
    const invalidQualityParty=partyScopedSection&&partyIds.length>0&&(!partyId||partyId.length>128||
      partyId.includes("/")||partyId.includes(String.fromCharCode(92))||partyId==="."||partyId===".."||partyId.includes("%"));
    if(accountIds.length>1||partyIds.length>1||invalidQualityParams||invalidQualityParty||
       customerSuccessQueryInvalid||invalidCustomerSuccessAccount||params.has("caseId")||
       ids.length>1||deals.length>1||searches.length>1||
       overdueValues.length>1||overdueValues.some(value=>value!=="1")||
       (taskId&&overdueValues.length>0)||assignees.length>1||mineFlags.length>1||
       teamIds.length>1||(teamIds.length>0&&(!validTeamId(teamId)||assignees.length>0||mineFlags.length>0||!!taskId))||
       mineFlags.some(value=>value!=="1")||(assigneeEmail&&mineFlags.length>0)||
       assigneeEmail.length>254||(assigneeEmail&&!assigneeEmail.includes("@"))||
       owners.length>1||!validSalesOwner(owner)||(!!owner&&viewIds.length>0)||viewIds.length>1||
       pipelineIds.length>1||(viewIds.length>0&&pipelineIds.length>0)||
       pipelineIds.some(id=>!id)||
       contacts.length>1||relations.length>1||
       (focusedPartyRecord&&(partyIds.length!==1||!partyId||!contactPointId&&!relationshipId))||
       searches.some(search=>[...search].length>200)||(taskId&&dealId)||
       [taskId,dealId,contactPointId,relationshipId,...viewIds,...pipelineIds,...(focusedPartyRecord?[partyId]:[])].some(id=>
         id.length>128||id.includes("/")||id.includes("\\")||id==="."||id===".."||id.includes("%")))
      return {kind:"not-found",path:source};
    return {kind:"section",screen:path,partyId,
      accountId,...(renewalId?{renewalId}:{}),...(taskId?{taskId}:{}),...(dealId?{dealId}:{}),
      ...(contactPointId?{contactPointId}:{}),...(relationshipId?{relationshipId}:{}),
      ...(searches[0]?{search:searches[0]}:{}),
      ...(overdueValues.length?{overdue:true}:{}),
      ...(assigneeEmail?{assigneeEmail}:{}),
      ...(teamId?{teamId}:{}),
      ...(mineFlags.length?{mine:true}:{}),
      ...(viewIds[0]?{viewId:viewIds[0]}:{}),
      ...(owner?{owner}:{}),
      ...(pipelineIds[0]?{pipelineId:pipelineIds[0]}:{})};
  }
  return {kind:"not-found",path:source};
}
export function intelligenceHref(opts:{start?:string;end?:string;pipelineId?:string;
  includeArchived?:boolean;compare?:boolean;owner?:string;historyZone?:string}={}):string {
  const p=new URLSearchParams();
  if(opts.start)p.set("start",opts.start);
  if(opts.end)p.set("end",opts.end);
  if(opts.pipelineId)p.set("pipelineId",opts.pipelineId);
  if(opts.owner)p.set("owner",opts.owner);
  if(opts.historyZone&&opts.historyZone!=="UTC")p.set("historyZone",opts.historyZone);
  if(opts.includeArchived)p.set("includeArchived","1");
  if(opts.compare&&opts.start&&opts.end)p.set("compare","1");
  return "#insights"+(p.size?"?"+p.toString():"");
}
/** A bounded original Interaction ID is only a URL selection, never a
 * browser-side rule or authorization decision. */
export function automationRunHref(run:AutomationRunSelection):string {
  return "#automation?"+new URLSearchParams({ruleId:run.ruleId,sourceId:run.sourceId,
    sourceType:String(run.sourceType),ruleVersion:run.ruleVersion.toString()}).toString();
}
export function automationRuleHref(ruleId:string):string {
  return "#automation?"+new URLSearchParams({ruleId}).toString();
}
export function quoteReviewHref(selection:QuoteReviewSelection):string {
  return "#automation?"+new URLSearchParams({accountId:selection.accountId,dealId:selection.dealId,
    quoteId:selection.quoteId,quoteRevision:selection.quoteRevision.toString(),quoteVersion:selection.quoteVersion.toString()}).toString();
}
export function automationHref(interactionId:string):string {
  return "#automation?"+new URLSearchParams({interactionId}).toString();
}
/** Preselect a destination in the original Activities scheduler; no new rule or authority is implied. */
export function scheduledTasksHref(accountId:string):string {
  return "#automation?"+new URLSearchParams({accountId}).toString();
}
export function workdayHref(day="",mine=false,teamId="",exceptions=false):string {
  const p=new URLSearchParams();
  if(day)p.set("date",day);
  if(mine)p.set("scope","mine");
  if(teamId)p.set("teamId",teamId);
  if(exceptions)p.set("view","exceptions");
  return "#workday"+(p.size?"?"+p.toString():"");
}
export function accountsHref(filters:AccountFilters={search:"",status:null,cursor:""}):string {
  const params=new URLSearchParams();
  if(filters.search)params.set("search",filters.search);
  if(filters.status!==null)params.set("status",String(filters.status));
  if(filters.cursor)params.set("cursor",filters.cursor);
  const query=params.toString();
  return "#accounts"+(query?"?"+query:"");
}
export function accountHref(accountId:string):string{return "#accounts/"+encodeURIComponent(accountId);}
export function interactionHref(accountId:string,interactionId:string):string{return accountHref(accountId)+"?"+new URLSearchParams({interactionId}).toString();}
export function accountCreateHref(partyId:string):string {
  return "#accounts/new?"+new URLSearchParams({partyId}).toString();
}
export function partyHref(partyId:string):string {
  return "#parties?"+new URLSearchParams({partyId}).toString();
}
/** Recheck Data Quality for this exact Party, including after a full reload. */
export function reviewHref(partyId:string):string {
  return "#review?"+new URLSearchParams({partyId}).toString();
}
/** A focused Data Quality view is a route selection, never an authorization input. */
export function qualityHref(partyId:string):string {
  return "#quality?"+new URLSearchParams({partyId}).toString();
}
export function serviceHref(opts:Partial<ServiceFilters>&{caseId?:string;partyId?:string;accountId?:string}={}):string {
  const params=new URLSearchParams();
  if(opts.caseId)params.set("caseId",opts.caseId);
  if(opts.partyId)params.set("partyId",opts.partyId);
  if(opts.accountId)params.set("accountId",opts.accountId);
  for(const field of ["queueId","status","priority","teamId","assigneeIdentity","cursor"] as const){
    const value=opts[field];if(value)params.set(field,value);
  }
  const query=params.toString();
  return "#service"+(query?"?"+query:"");
}
export function scopeHref(screen:"contacts"|"relationships"|"sales"|"tasks"|"consents"|"privacy"|"enrichment",id:string):string {
  const parameter=screen==="sales"||screen==="tasks"?"accountId":"partyId";
  return "#"+screen+"?"+new URLSearchParams({[parameter]:id}).toString();
}

/** One canonical deep-link per record, scoped to the original Party. */
export function contactHref(contactPointId:string,partyId:string):string {
  return "#contacts?"+new URLSearchParams({partyId,contactPointId}).toString();
}
export function relationshipHref(relationshipId:string,partyId:string):string {
  return "#relationships?"+new URLSearchParams({partyId,relationshipId}).toString();
}

/** Open the current original Automation rule; the impact preview itself is advisory. */
export function automationRuleHref(ruleId:string):string {
  return "#automation?"+new URLSearchParams({ruleId}).toString();
}

export function taskHref(taskId:string,accountId:string):string {
  return "#tasks?"+new URLSearchParams({accountId,taskId}).toString();
}

/** One URL-owned Task lookup, preserving an Account or concrete Deal scope. */
export function taskSearchHref(accountId:string,search:string,dealId="",overdue=false,
  assigneeEmail="",mine=false,teamId=""):string {
  const params=new URLSearchParams();
  if(accountId)params.set("accountId",accountId);
  if(dealId)params.set("dealId",dealId);
  if(search.trim())params.set("search",search.trim());
  if(overdue)params.set("overdue","1");
  if(assigneeEmail)params.set("assigneeEmail",assigneeEmail);
  if(mine)params.set("mine","1");
  if(teamId)params.set("teamId",teamId);
  const query=params.toString();
  return "#tasks"+(query?"?"+query:"");
}

export function taskAssigneeHref(email:string):string {
  return "#tasks?"+new URLSearchParams({assigneeEmail:email}).toString();
}
export function taskTeamHref(teamId:string):string {
  return "#tasks?"+new URLSearchParams({teamId}).toString();
}
export function taskMineHref():string {return "#tasks?mine=1";}
export function dealTasksHref(dealId:string,accountId:string):string {
  return "#tasks?"+new URLSearchParams({accountId,dealId}).toString();
}

export function salesSearchHref(initialAccountId:string,search:string,viewId="",pipelineId="",owner=""):string {
  const params=new URLSearchParams();
  if(initialAccountId)params.set("accountId",initialAccountId);
  if(search)params.set("search",search);
  if(viewId)params.set("viewId",viewId);
  if(pipelineId&&!viewId)params.set("pipelineId",pipelineId);
  if(owner&&!viewId)params.set("owner",owner);
  const query=params.toString();
  return "#sales"+(query?"?"+query:"");
}

/** Reuse the one typed Sales route for saved-view selection and Deal search. */
export function salesViewHref(initialAccountId:string,viewId:string,search=""):string {
  return salesSearchHref(initialAccountId,search,viewId);
}

/** A manually selected Kanban uses the same URL owner, never storage. */
export function salesPipelineHref(initialAccountId:string,pipelineId:string,search="",owner=""):string {
  return salesSearchHref(initialAccountId,search,"",pipelineId,owner);
}

export function salesScorecardHref(filters:ScorecardFilters):string {
  const p=new URLSearchParams({scoreAxis:String(filters.axis??""),currency:filters.currencyCode??"",
    first:filters.firstDate?inputDate({year:filters.firstDate.year??0,month:filters.firstDate.month??0,day:filters.firstDate.day??0}):"",zone:filters.timeZone??"",
    cadence:String(filters.cadence??""),count:String(filters.periodCount??"")});
  if(filters.pipelineId)p.set("pipeline",filters.pipelineId);
  return "#team?"+p.toString();
}

export function salesPerformanceReportHref(reportId:string):string {
  return "#team?"+new URLSearchParams({reportId}).toString();
}

export function dealHref(dealId:string,quoteId?:string):string {
  return "#sales/"+encodeURIComponent(dealId)+(quoteId?"?"+new URLSearchParams({quoteId}):"");
}

/** The one URL-owned query survives Back and reload; no browser-side result cache. */
export function searchHref(query:string,source:SearchSource="all",cursor="",typos=false):string {
  const params=new URLSearchParams();
  if(query.trim())params.set("query",query.trim());
  if(source!=="all")params.set("source",source);
  if(cursor)params.set("cursor",cursor);
  if(typos&&supportsTypoSearch(query,source))params.set("typos","1");
  return "#search"+(params.size?"?"+params.toString():"");
}

export function knowledgeRevisionHref({articleId,locale,revisionId}:KnowledgeSelection):string {
  return "#knowledge?"+new URLSearchParams({articleId,locale,revisionId}).toString();
}
export function documentRevisionHref({documentId,version}:DocumentSelection):string {
  return "#documents?"+new URLSearchParams({documentId,version:String(version)}).toString();
}

export function documentsHref(accountId:string,source?:{kind:CommercialSourceKind;id:string}):string {
  const params=new URLSearchParams();
  if(accountId)params.set("accountId",accountId);
  if(source){params.set("sourceKind",source.kind);params.set("sourceId",source.id);}
  return "#documents"+(params.size?"?"+params.toString():"");
}

export function telegramHref({conversationId,partyId,entryKey,inbox=false}:{conversationId?:string;partyId?:string;entryKey?:string;inbox?:boolean}):string {
  const params=new URLSearchParams();
  if(inbox)params.set("channel","inbox");
  if(!inbox&&conversationId)params.set("conversationId",conversationId);
  if(partyId)params.set("partyId",partyId);
  if(!inbox&&entryKey)params.set("entryKey",entryKey);
  return "#telegram"+(params.size?"?"+params.toString():"");
}

export function emailHref({accountId="",draftId="",manage=false,observationId=""}:Partial<EmailSelection>={}):string {
  const params=new URLSearchParams({channel:"email"});
  if(accountId)params.set("accountId",accountId);
  if(draftId)params.set("draftId",draftId);
  if(observationId)params.set("observationId",observationId);
  if(manage)params.set("manage","1");
  return "#telegram?"+params.toString();
}

/** Account-scoped owner registers and exact source drill-down. */
export function catalogVersionHref(itemId:string,versionId:string):string {
  return "#catalog?"+new URLSearchParams({itemId,versionId}).toString();
}
export function ordersHref(accountId:string,orderId=""):string {
  const params=new URLSearchParams();
  if(accountId)params.set("accountId",accountId);
  if(orderId)params.set("orderId",orderId);
  return "#orders"+(params.size?"?"+params.toString():"");
}
export function orderEconomicsHref(accountId:string,selection:EconomicsSelection):string{
  const p=new URLSearchParams({economics:"1",start:selection.start,end:selection.end});
  if(accountId)p.set("accountId",accountId);
  if(selection.compare)p.set("compare","1");
  return "#orders?"+p.toString();
}
export function serviceReportHref(partyId:string,accountId:string,selection:ServiceReportSelection):string{
  const p=new URLSearchParams({report:"1",from:selection.from,to:selection.to});
  if(partyId)p.set("partyId",partyId);
  if(accountId)p.set("accountId",accountId);
  for(const key of ["queue","status","priority","assignee"] as const)if(selection[key])p.set(key,selection[key]);
  if(selection.compare)p.set("compare","1");
  return "#service?"+p.toString();
}
export function contractsHref(accountId:string,contractId=""):string {
  const params=new URLSearchParams();
  if(accountId)params.set("accountId",accountId);
  if(contractId)params.set("contractId",contractId);
  return "#contracts"+(params.size?"?"+params.toString():"");
}
export function customerSuccessHref(accountId:string,renewalId=""):string {
  const params=new URLSearchParams();
  if(accountId)params.set("accountId",accountId);
  if(accountId&&renewalId)params.set("renewalId",renewalId);
  return "#customer-success"+(params.size?"?"+params.toString():"");
}

export function projectHref(selection:Partial<ProjectSelection>={}) {
  const params=new URLSearchParams();
  for(const [key,value] of Object.entries(selection))if(value)params.set(key,value);
  return "#projects"+(params.size?"?"+params.toString():"");
}
export function fieldWorkHref(selection:Partial<FieldSelection>={}) {
  const params=new URLSearchParams();
  for(const [key,value] of Object.entries(selection))if(value)params.set(key,key==="mine"?"1":String(value));
  return "#field-service"+(params.size?"?"+params.toString():"");
}
export function customerProjectHref(grantId:string) {
  return "#customer-project?"+new URLSearchParams({grantId}).toString();
}

export function externalCalendarHref(sourceId="",eventId=""):string {
  const params=new URLSearchParams();
  if(sourceId)params.set("source",sourceId);
  if(eventId)params.set("event",eventId);
  return "#external-calendar"+(params.size?"?"+params.toString():"");
}

export function webChatHref({sourceId="",threadId="",entryId="",manage=false}:Partial<WebChatSelection>={}):string {
  const params=new URLSearchParams({channel:"web-chat"});
  if(sourceId)params.set("source",sourceId);
  if(threadId)params.set("thread",threadId);
  if(entryId)params.set("entry",entryId);
  if(manage)params.set("manage","1");
  return "#telegram?"+params.toString();
}

export function phoneHref({sourceId="",threadId="",recordId="",manage=false}:Partial<PhoneSelection>={}):string {
  const params=new URLSearchParams({channel:"phone"});
  if(sourceId)params.set("source",sourceId);
  if(threadId)params.set("thread",threadId);
  if(recordId)params.set("record",recordId);
  if(manage)params.set("manage","1");
  return "#telegram?"+params.toString();
}
