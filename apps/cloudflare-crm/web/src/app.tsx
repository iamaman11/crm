import {Component,useCallback,useLayoutEffect,useMemo,useState,useSyncExternalStore} from "react";
import type {ReactNode} from "react";
import {createRoot} from "react-dom/client";
import {AppShell,Button,FeedbackPanel,PageHeader,ThemePicker} from "@ultimate-crm/ui";
import {PartyScreen} from "./PartyScreen";
import {QualityScreen} from "./QualityScreen";
import {api,setWorkspaceFormatLocale,setWorkspaceDisplayTimezone} from "./api";
import {useQuery} from "./hooks";
import {AdminStudioScreen} from "./AdminStudioScreen";
import {AccountScreen,AccountPage,AccountCreatePage,accountFilterStatuses} from "./AccountScreen";
import {ContactScreen} from "./ContactScreen";
import {RelationshipScreen} from "./RelationshipScreen";
import {TaskScreen} from "./TaskScreen";
import {AutomationScreen} from "./AutomationScreen";
import {MemberScreen} from "./MemberScreen";
import {WorkdayScreen} from "./WorkdayScreen";
import {IntelligenceScreen} from "./IntelligenceScreen";
import {LeadScreen} from "./LeadScreen";
import {SalesScreen} from "./SalesScreen";
import {CatalogScreen} from "./CatalogScreen";
import {OrdersScreen} from "./OrdersScreen";
import {ContractsScreen} from "./ContractsScreen";
import {DocumentsScreen} from "./DocumentsScreen";
import {ConsentScreen} from "./ConsentScreen";
import {TelegramScreen} from "./TelegramScreen";
import {ExternalCalendarScreen} from "./ExternalCalendarScreen";
import {ReviewScreen} from "./ReviewScreen";
import {PrivacyScreen} from "./PrivacyScreen";
import {EnrichmentScreen} from "./EnrichmentScreen";
import {KnowledgeScreen} from "./KnowledgeScreen";
import {ProjectsScreen,CustomerProjectScreen} from "./ProjectsScreen";
import {FieldWorkScreen} from "./FieldWorkScreen";
import {DataScreen} from "./DataScreen";
import {ServiceScreen} from "./ServiceScreen";
import {ServicePortalScreen} from "./ServicePortalScreen";
import {CustomerSuccessScreen} from "./CustomerSuccessScreen";
import {SearchScreen} from "./SearchScreen";
import {BuyerQuoteScreen} from "./BuyerQuoteScreen";
import {BuyerDocumentScreen} from "./BuyerDocumentScreen";
import {PartnerPortalScreen} from "./PartnerPortalScreen";
import {InteractionThread} from "./InteractionTimeline";
import {SupervisorScreen} from "./SupervisorScreen";
import {CatalogSourceRecord} from "./CaseCommercialSource";
import {WorkspaceNavigation} from "./WorkspaceNavigation";
import {parseRoute,sectionLabels} from "./routes";
import {currentRouteHash,subscribeNavigation,registerNavigationBlocker} from "./navigation";

const screens=[
  {id:"workday",label:"Рабочий день"},
  {id:"insights",label:"Аналитика бизнеса"},
  {id:"search",label:"Поиск"},
  {id:"accounts",label:"Клиенты"},
  ...Object.entries(sectionLabels).map(([id,label])=>({id,label})),
] as const;
const navigationProfiles:Record<string,readonly string[]>={
  sales:["workday","sales","leads","accounts","catalog","orders","contracts","documents","tasks"],
  service:["workday","service","tasks","knowledge","field-service","projects","customer-success","accounts"],
  operations:["workday","tasks","projects","field-service","automation","quality","data","team","accounts"],
};
const startSections=["accounts","workday","sales","tasks","service","projects","customer-success","insights"];
function navigationOrder(profile:string){
  const priority=navigationProfiles[profile]??[];
  const rank=(id:string)=>{const index=priority.indexOf(id);return index<0?priority.length:index;};
  return [...screens].sort((a,b)=>rank(a.id)-rank(b.id));
}
function unreachable(screen:never):never {throw Error("Unknown CRM screen "+screen);}
function App() {
  const hash=useSyncExternalStore(subscribeNavigation,currentRouteHash);
  const urlRoute=useMemo(()=>parseRoute(hash,accountFilterStatuses),[hash]);
  const external=["buyer-document","buyer-quote","partner-portal","service-portal","customer-project"].includes(urlRoute.kind);
  const workspace=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(external)return undefined;
    return (await api.members.getWorkspaceSettings({}, {signal})).settings;
  },[external]));
  const values=workspace.data?.values;
  const locale=values?.formatLocale??"ru-RU";
  const displayTimezone=values?.displayTimezone??"";
  const workspaceVersion=workspace.data?.version??0n;
  const [appliedDateSettings,setAppliedDateSettings]=useState({locale:"ru-RU",timezone:"",version:0n});
  useLayoutEffect(()=>{
    setWorkspaceFormatLocale(locale,workspaceVersion>0n);
    setWorkspaceDisplayTimezone(displayTimezone);
    // Version zero and a published ru-RU default have the same locale label
    // but different formatting policy. Re-render on the actual applied version.
    setAppliedDateSettings({locale,timezone:displayTimezone,version:workspaceVersion});
  },[locale,displayTimezone,workspaceVersion]);
  const home=values?.homeSection??"accounts";
  const route=!hash&&startSections.includes(home)?parseRoute("#"+home,accountFilterStatuses):urlRoute;
  const orderedScreens=navigationOrder(values?.navigationProfile??"standard");
  if(route.kind==="buyer-document")return <BuyerDocumentScreen key={route.deliveryId+"/"+route.documentVersion} deliveryId={route.deliveryId} documentVersion={route.documentVersion}/>;
  if(route.kind==="buyer-quote")return <BuyerQuoteScreen key={route.grantId+"/"+route.grantVersion} grantId={route.grantId} grantVersion={route.grantVersion}/>;
  if(route.kind==="partner-portal")return <PartnerPortalScreen key={route.grantId+"/"+route.grantVersion} grantId={route.grantId} grantVersion={route.grantVersion}/>;
  if(route.kind==="service-portal")return <ServicePortalScreen key={route.grantId+"/"+route.caseId} scope={{grantId:route.grantId,caseId:route.caseId}}/>;
  if(route.kind==="customer-project")return <CustomerProjectScreen key={route.grantId} grantId={route.grantId}/>;
  const current=route.kind==="workday"?"workday":route.kind==="insights"?"insights":route.kind==="accounts"||route.kind==="account"||route.kind==="account-create"?"accounts":route.kind==="deal"?"sales":route.kind==="search"?"search":route.kind==="section"?route.screen:"";
  const content=route.kind==="insights"?<IntelligenceScreen {...(route.historyZone?{historyZone:route.historyZone}:{})}
      key={[route.start,route.end,route.pipelineId,route.includeArchived,route.compare,route.owner??"",route.historyZone??"UTC"].join("/")}
      start={route.start} end={route.end} pipelineId={route.pipelineId}
      includeArchived={route.includeArchived} compare={route.compare} owner={route.owner??""}/>:
    route.kind==="workday"?(route.exceptions?<SupervisorScreen key={route.teamId??""} teamId={route.teamId??""}/>:<WorkdayScreen key={route.day+"/"+route.mine+"/"+(route.teamId??"")} day={route.day} mine={route.mine} teamId={route.teamId??""}/>):
    route.kind==="accounts"?<AccountScreen workspace={workspace.data} registerBlocker={registerNavigationBlocker} filters={{search:route.search,status:route.status,cursor:route.cursor}}/>:
    route.kind==="account"?(route.interactionId?<InteractionThread key={route.accountId+"/"+route.interactionId} accountId={route.accountId} interactionId={route.interactionId}/>:<AccountPage workspace={workspace.data} registerBlocker={registerNavigationBlocker} accountId={route.accountId}/>):
    route.kind==="account-create"?<AccountCreatePage workspace={workspace.data} key={route.partyId} registerBlocker={registerNavigationBlocker} partyId={route.partyId}/>:
    route.kind==="deal"?<SalesScreen focusedDealId={route.dealId} focusedQuoteId={route.quoteId??""}/>:
    route.kind==="search"?<SearchScreen query={route.query} source={route.source??"all"} cursor={route.cursor??""} typos={route.typos??false}/>:
    route.kind==="not-found"?<><PageHeader title="Страница не найдена"/><a href="#accounts">К списку клиентов</a></>:
    route.screen==="parties"?<PartyScreen key={route.partyId} initialPartyId={route.partyId}/>:
    route.screen==="contacts"?<ContactScreen key={route.partyId+"/"+(route.contactPointId??"")}
      initialPartyId={route.partyId} focusedContactPointId={route.contactPointId??""}/>:
    route.screen==="relationships"?<RelationshipScreen key={route.partyId+"/"+(route.relationshipId??"")}
      initialPartyId={route.partyId} focusedRelationshipId={route.relationshipId??""}/>:
    route.screen==="automation"?<AutomationScreen key={hash+"/"+(values?.automationHistoryView??"")} initialRuleId={route.automationRuleId??""} initialInteractionId={route.interactionId??""} initialScheduleAccountId={route.accountId} locale={locale} initialHistoryView={values?.automationHistoryView??""} workspace={workspace.data} {...(route.automationSelection?{initialRun:route.automationSelection}:{})} {...(route.quoteReviewSelection?{initialQuoteReview:route.quoteReviewSelection}:{})}/>:
    route.screen==="tasks"?<TaskScreen key={route.accountId+"/"+(route.taskId??"")+"/"+(route.dealId??"")+"/"+(route.overdue?"overdue":"all")+"/"+(route.assigneeEmail??"")+"/"+(route.mine?"mine":"team")+"/"+(route.teamId??"")}
      initialAccountId={route.accountId} focusedTaskId={route.taskId??""}
      initialDealId={route.dealId??""} initialSearch={route.search??""}
      initialOverdue={route.overdue??false}
      initialAssigneeEmail={route.assigneeEmail??""} initialMine={route.mine??false} initialTeamId={route.teamId??""}/>:
    route.screen==="admin-studio"?<AdminStudioScreen current={workspace.data} reload={workspace.reload}/>: 
    route.screen==="team"?<MemberScreen key={route.reportId??""} reportId={route.reportId??""} scorecard={route.scorecard}/>:
    route.screen==="quality"?<QualityScreen initialPartyId={route.partyId} dataQuality={api.dataQualityGovernance}/>:
    route.screen==="catalog"?(route.catalogSelection?<CatalogSourceRecord key={hash} selection={route.catalogSelection}/>:<CatalogScreen/>):
    route.screen==="orders"?<OrdersScreen key={route.economicsSelection?hash:route.accountId+"/"+(route.orderId??"")} initialAccountId={route.accountId} initialOrderId={route.orderId??""} {...(route.economicsSelection?{initialEconomics:route.economicsSelection}:{})}/>:
    route.screen==="contracts"?<ContractsScreen key={route.accountId+"/"+(route.contractId??"")} initialAccountId={route.accountId} initialContractId={route.contractId??""}/>:
    route.screen==="documents"?<DocumentsScreen key={route.accountId+"/"+(route.documentSource?.kind??"")+"/"+(route.documentSource?.id??"")+"/"+(route.documentSelection?.documentId??"")+"/"+String(route.documentSelection?.version??"")} initialAccountId={route.accountId} initialSource={route.documentSource} initialDocument={route.documentSelection}/>:
    route.screen==="leads"?<LeadScreen/>:
    route.screen==="sales"?<SalesScreen
      initialAccountId={route.accountId} initialSearch={route.search??""}
      initialViewId={route.viewId??""} initialPipelineId={route.pipelineId??""} initialOwner={route.owner??""}/>:
    route.screen==="telegram"?<TelegramScreen key={route.partyId} initialConversationId={route.conversationId??""} initialEntryKey={route.telegramEntryKey??""} partyId={route.partyId} showInbox={route.telegramInbox===true} emailSelection={route.emailSelection} webChatSelection={route.webChatSelection} phoneSelection={route.phoneSelection}/>:
    route.screen==="external-calendar"?<ExternalCalendarScreen selection={route.calendarSelection??{sourceId:"",eventId:""}}/>:
    route.screen==="consents"?<ConsentScreen key={route.partyId} initialPartyId={route.partyId}/>:
    route.screen==="review"?<ReviewScreen key={route.partyId} initialPartyId={route.partyId}/>:
    route.screen==="privacy"?<PrivacyScreen key={route.partyId} initialPartyId={route.partyId}/>:
    route.screen==="enrichment"?<EnrichmentScreen key={route.partyId} initialPartyId={route.partyId}/>:route.screen==="data"?<DataScreen/>:
    route.screen==="service"?<ServiceScreen key={route.serviceReportSelection?hash:route.caseId??route.partyId+"/"+route.accountId}
      initialPartyId={route.partyId} initialAccountId={route.accountId} focusedCaseId={route.caseId??""} {...(route.serviceReportSelection?{initialReport:route.serviceReportSelection}:{})} {...(route.serviceFilters?{filters:route.serviceFilters}:{})}/>:
    route.screen==="projects"?<ProjectsScreen key={hash} {...(route.projectSelection?{selection:route.projectSelection}:{})}/>:
    route.screen==="field-service"?<FieldWorkScreen key={hash} {...(route.fieldSelection?{selection:route.fieldSelection}:{})}/>:
    route.screen==="knowledge"?<KnowledgeScreen key={route.knowledgeSelection?JSON.stringify(route.knowledgeSelection):""} initialRevision={route.knowledgeSelection}/>:
    route.screen==="customer-success"?<CustomerSuccessScreen key={route.accountId+"/"+(route.renewalId??"")} initialAccountId={route.accountId} initialRenewalId={route.renewalId??""}/>:unreachable(route.screen);
  return <AppShell productName={values?.workspaceName??"CRM"} accountSlot={<><WorkspaceNavigation route={route}/><ThemePicker/></>}
    navigation={orderedScreens.map(s=>({id:s.id,label:s.label,href:"#"+s.id,current:s.id===current}))}>
    <div data-workspace-locale={appliedDateSettings.locale} data-workspace-timezone={appliedDateSettings.timezone} data-workspace-date-version={appliedDateSettings.version.toString()} data-crm-route-kind={route.kind} data-crm-account-status={route.kind==="accounts"?(route.status??""):undefined}>
      {content}
    </div>
  </AppShell>;
}
// A render exception is not evidence of a rollback. Keep the pending
// marker and let the original recovery path verify it after reload.
class AppErrorBoundary extends Component<{children:ReactNode},{failed:boolean}> {
  override state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  override render(){
    return this.state.failed?<FeedbackPanel tone="danger" title="Не удалось отобразить CRM."
      action={<Button onClick={()=>window.location.reload()}>Перезагрузить приложение</Button>}>
      Результат незавершённой записи необходимо проверить после перезагрузки.
    </FeedbackPanel>:this.props.children;
  }
}
const root=document.getElementById("root");
if(!root)throw Error("CRM root missing");
createRoot(root).render(<AppErrorBoundary><App/></AppErrorBoundary>);
