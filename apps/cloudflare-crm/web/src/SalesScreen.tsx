import {QuoteGrantPanel} from "./QuoteGrantPanel";
import {CadencePanel} from "./CadencePanel";
import {MarketingSegmentPanel} from "./MarketingSegmentPanel";
import {MarketingCampaignPanel} from "./MarketingCampaignPanel";
import {useSalesBulk,SalesBulkPanel} from "./SalesBulkMove";
import {MAX_BULK_SELECTION} from "./ownerBulk";
import {Fragment,useCallback,useEffect,useRef,useState} from "react";
import type {ReactNode} from "react";
import {Button,Card,RecordPanel,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import type {Deal,DealCapabilities,SalesPipeline,SalesDealView,PreviewSalesRoutingResponse,Quote,CatalogItem,PriceBook,CatalogConfiguration,ConfigurationValidation,QuoteChargeInput} from "@ultimate-crm/client/cloudflare";
import {DealStatus,DealCloseClassification,ProbabilitySource,ForecastCategory,QuoteStatus,CatalogLifecycle,QuoteChargeKind,QuoteChargeSourceKind,MarginAssessment,MemberRole,PipelineStageForwardMode,PipelineStageBackwardMode} from "@ultimate-crm/client/cloudflare";
import {api,field,newId,timestamp,dateText} from "./api";
import {enumValue} from "./enumFields";
import {useQuery,useReadAction,useMutation,prepareMutation,MutationNotice,ConnectionStatus,QueryNotice} from "./hooks";
import {AccountPicker,AccountPageName} from "./Pickers";
import {SearchField} from "./SearchField";
import {DealActions,DealContactPicker,DealDetails,dealStatusText,forecastCategoryText,probabilitySourceText} from "./DealRecord";
import {inputDate,parseDate} from "./calendarInput";
import {dealHref,salesViewHref,salesPipelineHref,documentsHref,automationRuleHref,quoteReviewHref} from "./routes";
import {navigateTo} from "./navigation";
import {minorUnits,decimalUnits,decimalDisplay,moneyText,basisPoints,percent,percentText,weightedMoneyText} from "./money";
import {allPipelines} from "./salesPipelineCatalog";
import styles from "./App.module.css";
import {allOwners,ownerValue,ownerWire,ownerLabel,type ownerChoices} from "./ownerCatalog";
import {allTerritories} from "./SalesCoverage";
import {RoutingExplanation} from "./SalesRouting";
import {boardFieldOptions,useBoardFields} from "./boardCardFields";
import {calendarDateText} from "./localeText";

const BOARD_REFRESH_MS=30_000;
type BoardGrouping="none"|"status"|"owner";
type DealPageOrder="original"|"nameAsc"|"nameDesc";
function orderDealPage(deals:readonly Deal[],order:DealPageOrder):readonly Deal[]{
  if(order==="original")return deals;
  const direction=order==="nameAsc"?1:-1;
  return [...deals].sort((a,b)=>direction*a.name.localeCompare(b.name,"ru")||
    (a.dealId<b.dealId?-1:a.dealId>b.dealId?1:0));
}
function groupBoardPage(deals:readonly Deal[],grouping:BoardGrouping,choices:ReadonlyArray<{value:string;label:string}>) {
  if(grouping==="none")return [{key:"all",label:"",deals}];
  const groups=new Map<string,{key:string;label:string;deals:Deal[]}>();
  for(const deal of deals){
    const key=grouping==="status"?String(deal.status):ownerValue(deal.owner);
    let group=groups.get(key);
    if(!group){
      group={key,label:grouping==="status"?"Статус: "+dealStatusText(deal.status):
        "Ответственный: "+ownerLabel(deal.owner,choices),deals:[]};
      groups.set(key,group);
    }
    group.deals.push(deal);
  }
  return [...groups.values()];
}
type EditorMode="create"|"edit"|"advance"|"close"|"reopen"|null;
type StageCriteriaDraft={requireAmount:boolean;requirePrimaryContact:boolean;requireExpectedCloseDate:boolean;adminOnly:boolean};
type StageDraft={stageId:string;name:string;probability:string;archived:boolean;entry:StageCriteriaDraft;exit:StageCriteriaDraft;allowSkip:boolean;allowRegression:boolean;requireSkipReason:boolean;targetSeconds:string;slaSeconds:string;exitChecklist:{itemId:string;label:string}[]};
const emptyStageCriteria=():StageCriteriaDraft=>({requireAmount:false,requirePrimaryContact:false,requireExpectedCloseDate:false,adminOnly:false});
const stageRuleFields:ReadonlyArray<{key:keyof StageCriteriaDraft;label:string}>=[
  {key:"requireAmount",label:"Сумма сделки"},
  {key:"requirePrimaryContact",label:"Основной контакт"},
  {key:"requireExpectedCloseDate",label:"Плановая дата завершения"},
  {key:"adminOnly",label:"Только администратор"}
];
const newStageDraft=(name:string,probability:string):StageDraft=>({
  stageId:newId(),name,probability,archived:false,entry:emptyStageCriteria(),exit:emptyStageCriteria(),allowSkip:true,allowRegression:false,requireSkipReason:false,targetSeconds:"",slaSeconds:"",exitChecklist:[]
});
function readStageCriteria(value:StageCriteriaDraft|undefined):StageCriteriaDraft{
  return value?{
    requireAmount:value.requireAmount,requirePrimaryContact:value.requirePrimaryContact,
    requireExpectedCloseDate:value.requireExpectedCloseDate,adminOnly:value.adminOnly
  }:emptyStageCriteria();
}
function optionalDuration(value:string):number|undefined{
  if(!value.trim())return undefined;
  const seconds=Number(value);
  if(!Number.isInteger(seconds)||seconds<=0||seconds>4294967295)throw Error("Укажите положительное целое число секунд");
  return seconds;
}
function stageRulesWire(stage:StageDraft){
  const target=optionalDuration(stage.targetSeconds),sla=optionalDuration(stage.slaSeconds);
  if(target!==undefined&&sla!==undefined&&target>sla)throw Error("Целевое время не может превышать SLA");
  const entry=Object.values(stage.entry).some(Boolean)?stage.entry:undefined;
  const exit=Object.values(stage.exit).some(Boolean)?stage.exit:undefined;
  return entry||exit||!stage.allowSkip||stage.allowRegression||stage.requireSkipReason||target!==undefined||sla!==undefined||stage.exitChecklist.length>0?{
    ...(entry?{entry}:{}),...(exit?{exit}:{}),...(!stage.allowSkip?{forwardMode:PipelineStageForwardMode.NEXT_ACTIVE}:{}),
    ...(stage.allowRegression?{backwardMode:PipelineStageBackwardMode.WITH_REASON}:{}),
    ...(stage.requireSkipReason?{requireSkipReason:true}:{}),
    ...(target!==undefined?{targetDurationSeconds:target}:{}),...(sla!==undefined?{slaDurationSeconds:sla}:{}),
    ...(stage.exitChecklist.length?{exitChecklist:stage.exitChecklist.map(item=>({itemId:item.itemId,label:item.label.trim()}))}:{})
  }:undefined;
}
// A no-op cursor reset must retain referential identity so useQuery does not
// abort and reissue every stage read on route/catalog reconciliation.
const EMPTY_STAGE_CURSORS:Readonly<Record<string,string>>=Object.freeze({});
function stageDrafts(pipeline?:SalesPipeline):StageDraft[] {
  return pipeline?.stages.map(stage=>({
    stageId:stage.stageId,name:stage.name,probability:percent(stage.probabilityBasisPoints),
    archived:stage.archived,
    entry:readStageCriteria(stage.rules?.entry),
    exit:readStageCriteria(stage.rules?.exit),
    allowSkip:stage.rules?.forwardMode!==PipelineStageForwardMode.NEXT_ACTIVE,
    allowRegression:stage.rules?.backwardMode===PipelineStageBackwardMode.WITH_REASON,
    requireSkipReason:stage.rules?.requireSkipReason??false,
    targetSeconds:stage.rules?.targetDurationSeconds?.toString()??"",
    slaSeconds:stage.rules?.slaDurationSeconds?.toString()??"",
    exitChecklist:stage.rules?.exitChecklist.map(item=>({itemId:item.itemId,label:item.label}))??[]
  }))??[
    newStageDraft("Первичный контакт","10"),
    newStageDraft("Квалификация","40")
  ];
}
async function allSalesViews(signal:AbortSignal):Promise<SalesDealView[]> {
  const all:SalesDealView[]=[];
  let cursor="";
  const seen=new Set<string>();
  do {
    const page=await api.deals.listSalesViews({page:{pageSize:100,pageToken:cursor}},{signal});
    all.push(...page.views);
    cursor=page.pageInfo?.nextPageToken??"";
    if(cursor&&seen.has(cursor))throw Error("Повторный курсор представлений");
    if(cursor)seen.add(cursor);
  } while(cursor);
  return all;
}
export function SalesScreen({initialAccountId="",initialSearch="",initialViewId="",initialPipelineId="",focusedDealId="",focusedQuoteId="",initialOwner=""}:{
  initialAccountId?:string;initialSearch?:string;initialViewId?:string;
  initialPipelineId?:string;focusedDealId?:string;focusedQuoteId?:string;initialOwner?:string;
}) {
  const [stageCursors,setStageCursors]=useState<Readonly<Record<string,string>>>(EMPTY_STAGE_CURSORS);
  const [boardGrouping,setBoardGrouping]=useState<BoardGrouping>("none");
  const [dealPageOrder,setDealPageOrder]=useState<DealPageOrder>("original");
  // Native DnD is presentation only: the existing confirmed advance form
  // remains the ONE mutation path (no optimistic Deal update).
  const [draggingDeal,setDraggingDeal]=useState<{
    dealId:string;pipelineId:string;stageId:string
  }|null>(null);
  const [droppedStageId,setDroppedStageId]=useState("");
  const [transferPipelineId,setTransferPipelineId]=useState("");
  const [allDealsCursor,setAllDealsCursor]=useState("");
  const [status,setStatus]=useState("");
  const [owner,setOwner]=useState(initialOwner);
  const owners=useQuery(useCallback(allOwners,[]));
  const ownerChoices=owners.data?.choices??[];
  useEffect(()=>{if(!focusedDealId&&!initialViewId){setOwner(initialOwner);setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");}},[focusedDealId,initialOwner,initialViewId]);
  // Deal lookup is independent of saved views, Kanban metrics and stage totals.
  const [dealSearch,setDealSearch]=useState(initialSearch);
  // Hash navigation/Back may change search without leaving SalesScreen.
  // Preserve the selected Kanban, its filters, metrics and mutation state.
  useEffect(()=>{if(!focusedDealId)setDealSearch(initialSearch);},[focusedDealId,initialSearch]);
  const [accountId,setAccountId]=useState(initialAccountId);
  useEffect(()=>{if(!focusedDealId)setAccountId(initialAccountId);},[focusedDealId,initialAccountId]);
  const [pipelineId,setPipelineId]=useState(initialPipelineId);
  const [analysisStart,setAnalysisStart]=useState("");
  const [analysisEnd,setAnalysisEnd]=useState("");
  const [analysisPeriod,setAnalysisPeriod]=useState<{
    startDate:NonNullable<ReturnType<typeof parseDate>>;
    endDate:NonNullable<ReturnType<typeof parseDate>>;
  }>();
  const [analysisError,setAnalysisError]=useState("");
  const [selectedViewId,setSelectedViewId]=useState(initialViewId);
  const [viewName,setViewName]=useState("");
  const [viewDraftId,setViewDraftId]=useState(newId);
  const [createViewOpen,setCreateViewOpen]=useState(false);
  const [selected,setSelected]=useState<Deal>();
  const [editCapabilities,setEditCapabilities]=useState<DealCapabilities>();
  const [advance,setAdvance]=useState<Deal>();
  const [editorMode,setEditorMode]=useState<EditorMode>(null);
  const [draftId,setDraftId]=useState(newId);
  const [formAccountId,setFormAccountId]=useState("");
  const dealForm=useRef<HTMLFormElement>(null);
  const [autoRouting,setAutoRouting]=useState(false);
  const [previewVisible,setPreviewVisible]=useState(false);
  const routingPreview=useReadAction<{key:string;response:PreviewSalesRoutingResponse}>();
  const territories=useQuery(useCallback(allTerritories,[]));
  const [creditTeam,setCreditTeam]=useState("");
  const [creditTerritory,setCreditTerritory]=useState("");
  const creditKey=JSON.stringify([advance?.dealId,advance?.version.toString(),creditTeam,creditTerritory]);
  const creditPreview=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(editorMode!=="close"||!advance)return undefined;
    const selection={
      ...(creditTeam.startsWith("team:")?{teamId:creditTeam.slice(5)}:{}),
      leaveTeamUnallocated:creditTeam==="unallocated",
      ...(creditTerritory?{territoryId:creditTerritory}:{})
    };
    const response=await api.deals.previewDealCloseCredit({
      dealId:advance.dealId,expectedVersion:advance.version,selection
    },{signal});
    return {key:creditKey,response,selection};
  },[editorMode,advance,creditTeam,creditTerritory,creditKey]));
  const closeCredit=creditPreview.data?.key===creditKey?creditPreview.data:undefined;
  const creditReady=!!closeCredit?.response.expectedDecision&&!creditPreview.busy&&!creditPreview.error;
  const [probabilityChoice,setProbabilityChoice]=useState(String(ProbabilitySource.STAGE_DEFAULT));
  const [expandedDeal,setExpandedDeal]=useState("");
  const [detailRevision,setDetailRevision]=useState(0);
  const [pipelineEditor,setPipelineEditor]=useState<SalesPipeline|"new"|null>(null);
  const [stageMigration,setStageMigration]=useState<Record<string,{targetStageId:string;reasonCode:string}>>({});
  const [pipelineCloneSource,setPipelineCloneSource]=useState<SalesPipeline|undefined>();
  const [pipelineDraftId,setPipelineDraftId]=useState<string>(newId);
  const [pipelineName,setPipelineName]=useState("");
  const [pipelineArchived,setPipelineArchived]=useState(false);
  const [pipelineDirty,setPipelineDirty]=useState(false);
  const [stageEdits,setStageEdits]=useState<StageDraft[]>([]);
  const mutation=useMutation({
    storageKey:"crm.deal.pending.v1",
    allowLiveReceiptReview:true,
    lookup:async({resourceId,key},signal)=>(await api.deals.getDeal({dealId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{setDetailRevision(v=>v+1);await refreshSales();}
  });
  const editorRead=useReadAction<Deal>();
  const pipelineMutation=useMutation({
    storageKey:"crm.sales.pipeline.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.deals.getPipeline({
      pipelineId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async marker=>{
      await pipelinesQuery.reload();
      setPipelineId(marker.resourceId);
      setPipelineEditor(null);setPipelineDirty(false);setStageCursors(EMPTY_STAGE_CURSORS);
      if(!selectedViewId)navigateTo(salesPipelineHref(initialAccountId,marker.resourceId,dealSearch,owner));
    }
  });
  const viewMutation=useMutation({
    storageKey:"crm.sales.view.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.deals.getSalesView({
      viewId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async marker=>{
      const current=(await api.deals.getSalesView({viewId:marker.resourceId})).view;
      await savedViewsQuery.reload();
      setCreateViewOpen(false);setViewDraftId(newId());
      setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");
      if(!current||current.archived){
        setSelectedViewId("");setViewName("");
        setPipelineId("");setStatus("");setAccountId("");setOwner("");
      }else{
        setSelectedViewId(current.viewId);setViewName(current.name);
        setPipelineId(current.pipelineId??"");
        setStatus(current.status===undefined?"":String(current.status));
        setAccountId(current.accountId??"");setOwner(ownerValue(current.ownerFilter));
      }
      // Address only a confirmed view, never a pending draft mutation.
      navigateTo(salesViewHref(initialAccountId,current&&!current.archived?current.viewId:"",dealSearch));
    }
  });
  const savedViewsQuery=useQuery(useCallback(allSalesViews,[]));
  const viewMember=useQuery(useCallback(async(signal:AbortSignal)=>
    focusedDealId?undefined:(await api.members.getMyMembership({},{signal})).member,[focusedDealId]));
  const boardFields=useBoardFields(!viewMember.busy&&!viewMember.error&&!viewMember.stale&&viewMember.data?.active?viewMember.data.email:undefined);
  const canEditViews=!viewMember.busy&&!viewMember.error&&!viewMember.stale&&
    viewMember.data?.active===true&&viewMember.data.role===MemberRole.ADMIN;
  const viewsReady=!savedViewsQuery.busy&&!savedViewsQuery.error&&!savedViewsQuery.stale;
  const savedViews=savedViewsQuery.data??[];
  // The URL is the sole route snapshot. The original owner controls which
  // tenant-scoped views are available; reapply only a returned active view.
  useEffect(()=>{
    if(focusedDealId||!viewsReady||!savedViewsQuery.data)return;
    const view=savedViewsQuery.data.find(entry=>entry.viewId===initialViewId);
    if(!view){
      setSelectedViewId("");setViewName("");
      if(initialViewId){
        setStatus("");setPipelineId("");setAccountId(initialAccountId);setOwner(initialOwner);
        setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");
      }
      return;
    }
    setSelectedViewId(view.viewId);setViewName(view.name);
    setPipelineId(view.pipelineId??"");
    setStatus(view.status===undefined?"":String(view.status));
    setAccountId(view.accountId??"");setOwner(ownerValue(view.ownerFilter));
    setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");
  },[focusedDealId,initialViewId,savedViewsQuery.data,viewsReady,initialAccountId,initialOwner]);
  const selectedView=savedViews.find(view=>view.viewId===selectedViewId);
  const viewStatus=()=>status?enumValue(status,
    [DealStatus.OPEN,DealStatus.WON,DealStatus.LOST],"Статус сделки"):undefined;
  const currentViewFilters=()=>{
    const selectedStatus=viewStatus();
    return {
      ...(pipelineId?{pipelineId}:{}),
      ...(selectedStatus!==undefined?{status:selectedStatus}:{}),
      ...(accountId?{accountId}:{}),
      ...(owner?{ownerFilter:ownerWire(owner)}:{})
    };
  };
  const applySavedView=(id:string)=>{
    if(!viewsReady)return;
    const route=id?salesViewHref(initialAccountId,id,dealSearch):
      salesPipelineHref(initialAccountId,pipelineId,dealSearch,owner);
    if(!navigateTo(route))return;
    const view=savedViews.find(entry=>entry.viewId===id);
    if(!view){setSelectedViewId("");return;}
    setSelectedViewId(view.viewId);
    setViewName(view.name);
    setPipelineId(view.pipelineId??"");
    setStatus(view.status===undefined?"":String(view.status));
    setAccountId(view.accountId??"");setOwner(ownerValue(view.ownerFilter));
    setStageCursors(EMPTY_STAGE_CURSORS);
    setAllDealsCursor("");
    viewMutation.changed();
    setCreateViewOpen(false);
  };
  const selectPipeline=(id:string)=>{
    // Manual selection is URL-backed. Draft changes to an existing saved
    // view remain unsaved until its explicit UpdateSalesView confirmation.
    if(!selectedViewId&&!navigateTo(salesPipelineHref(initialAccountId,id,dealSearch,owner)))return;
    setPipelineId(id);setStageCursors(EMPTY_STAGE_CURSORS);viewMutation.changed();
  };
  const saveView=(archive=false,asNew=false)=>{
    if(!canEditViews||!viewsReady)return;
    const old=selectedView;
    void viewMutation.runIntent(()=>{
      if(asNew)return prepareMutation(
        api.deals.createSalesView,{
          viewId:viewDraftId,name:viewName,...currentViewFilters(),
          precondition:{idempotencyKey:viewMutation.key}
        },viewDraftId
      );
      if(!old)throw Error("Представление не выбрано");
      return prepareMutation(
        api.deals.updateSalesView,{
          viewId:old.viewId,name:viewName,...currentViewFilters(),archived:archive,
          precondition:{idempotencyKey:viewMutation.key,expectedVersion:old.version}
        },old.viewId
      );
    },async()=>{
      await savedViewsQuery.reload();
      if(asNew){
        setSelectedViewId(viewDraftId);setViewDraftId(newId());setCreateViewOpen(false);
        // Normal confirmed writes and lost-ack receipt recovery converge to the
        // same native URL. No second source of selection state.
        navigateTo(salesViewHref(initialAccountId,viewDraftId,dealSearch));
      }
      if(archive){
        setSelectedViewId("");setViewName("");setCreateViewOpen(false);
        setPipelineId("");setStatus("");setAccountId("");setOwner("");
        setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");
        navigateTo(salesViewHref(initialAccountId,"",dealSearch));
      }
    });
  };
  // A different explicit pipeline route may refer to a catalogue entry created
  // by another session while this screen stayed mounted. Re-read the same owner.
  // useQuery keys reads by loader identity. A stable imported function would
  // keep the same identity even when useCallback dependencies change.
  const pipelinesQuery=useQuery(useCallback((signal:AbortSignal)=>allPipelines(signal),[initialPipelineId]));
  const pipelines=pipelinesQuery.data?.pipelines??[];
  useEffect(()=>{
    if(focusedDealId||initialViewId||!pipelinesQuery.data||pipelinesQuery.stale)return;
    // ListPipelines is tenant-scoped; a fabricated URL is not an authority.
    const id=initialPipelineId;
    setPipelineId(id&&pipelinesQuery.data.pipelines.some(p=>p.pipelineId===id)?id:"");
    setStageCursors(EMPTY_STAGE_CURSORS);
  },[focusedDealId,initialPipelineId,initialViewId,pipelinesQuery.data,pipelinesQuery.stale]);
  const missingPipeline=!!initialPipelineId&&!initialViewId&&!!pipelinesQuery.data&&!pipelinesQuery.stale&&
    !pipelines.some(p=>p.pipelineId===initialPipelineId);
  const activePipeline=pipelines.find(p=>p.pipelineId===pipelineId);
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!activePipeline)return [];
    const selectedStatus=status?enumValue(status,[DealStatus.OPEN,DealStatus.WON,DealStatus.LOST],"Статус сделки"):undefined;
    return Promise.all(activePipeline.stages.map(async stage=>{
      const result=await api.deals.listStageDeals({
        pipelineId:activePipeline.pipelineId,stageId:stage.stageId,
        page:{pageSize:25,pageToken:stageCursors[stage.stageId]??""},
        ...(selectedStatus!==undefined?{status:selectedStatus}:{}),
        ...(accountId?{accountId}:{}),
        ...(owner?{ownerFilter:ownerWire(owner)}:{})
      },{signal});
      return {stageId:stage.stageId,...result};
    }));
  },[activePipeline,stageCursors,status,accountId,owner]));
  const metricsQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!activePipeline)return undefined;
    const selectedStatus=status?enumValue(status,[DealStatus.OPEN,DealStatus.WON,DealStatus.LOST],"Статус сделки"):undefined;
    return api.deals.getPipelineMetrics({
      pipelineId:activePipeline.pipelineId,
      ...(accountId?{accountId}:{}),
      ...(selectedStatus!==undefined?{status:selectedStatus}:{}),
      ...(analysisPeriod?{analysisPeriod}:{}),
      ...(owner?{ownerFilter:ownerWire(owner)}:{})
    },{signal});
  },[activePipeline,accountId,status,analysisPeriod,owner]));
  // The canonical ListDeals RPC already supports a tenant-wide cursor and
  // optional Account/status filters. It is the default all-pipelines overview;
  // the independent ListStageDeals query is only for a selected Kanban board.
  const showAllDeals=!focusedDealId&&(!pipelineId||!!accountId||!!dealSearch);
  const allDealsQuery=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!showAllDeals)return undefined;
    const selectedStatus=status?enumValue(status,[DealStatus.OPEN,DealStatus.WON,DealStatus.LOST],"Статус сделки"):undefined;
    return api.deals.listDeals({
      page:{pageSize:25,pageToken:allDealsCursor},search:dealSearch,
      ...(accountId?{accountId}:{}),
      ...(selectedStatus!==undefined?{status:selectedStatus}:{}),
      ...(owner?{ownerFilter:ownerWire(owner)}:{})
    },{signal});
  },[showAllDeals,accountId,allDealsCursor,status,dealSearch,owner]));
  // A failed owner read is not a confirmed empty page. Keep the previous
  // snapshot only during an ordinary in-flight refresh, never after failure.
  const visibleBoard=query.error?undefined:query.data;
  const visibleDeals=allDealsQuery.error?undefined:allDealsQuery.data;
  const refreshSales=async()=>{
    await Promise.all([query.reload(),allDealsQuery.reload(),metricsQuery.reload()]);
  };
  const bulkBlocked=pipelinesQuery.busy||!!pipelinesQuery.error||mutation.busy||mutation.pending||pipelineMutation.busy||pipelineMutation.pending||viewMutation.busy||viewMutation.pending||editorMode!==null||pipelineEditor!==null||createViewOpen;
  const bulk=useSalesBulk(activePipeline,bulkBlocked,async()=>{
    setDetailRevision(value=>value+1);setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");await refreshSales();
  });
  // Refresh only a visible, idle board. Do not interrupt a draft, an
  // expanded record editor, a drag or a versioned bulk selection.
  const automaticRefresh=!!activePipeline&&!focusedDealId&&!bulkBlocked&&!bulk.busy&&!bulk.locked&&
    bulk.selected.length===0&&!expandedDeal&&!draggingDeal&&!editorRead.busy&&
    !query.busy&&!metricsQuery.busy&&!allDealsQuery.busy;
  useEffect(()=>{
    if(!automaticRefresh)return;
    const refresh=()=>{
      if(document.visibilityState!=="visible"||document.querySelector("dialog[open]"))return;
      void Promise.all([query.reload(),metricsQuery.reload(),allDealsQuery.reload()]).catch(()=>{});
    };
    const timer=window.setInterval(refresh,BOARD_REFRESH_MS);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange",refresh);
    };
  },[automaticRefresh,query.reload,metricsQuery.reload,allDealsQuery.reload]);
  const open=async(dealId:string,mode:"edit"|"advance"|"close"|"reopen",droppedOn="")=>{
    if(mutation.busy||mutation.pending||bulk.busy)return;
    const value=await editorRead.run(async signal=>{
      const response=await api.deals.getDeal({dealId},{signal});
      if(!response.deal||!response.capabilities)throw Error("Сделка или полномочия недоступны");
      if(!response.capabilities[mode])throw Error("Нет полномочий для этой операции со сделкой");
      if(!signal.aborted)setEditCapabilities(response.capabilities);
      return response.deal;
    });
    if(!value)return;
    setSelected(mode==="edit"?value:undefined);
    if(mode==="edit")setProbabilityChoice(value.probabilitySource===ProbabilitySource.STAGE_DEFAULT?"keep":String(ProbabilitySource.MANUAL));
    setAdvance(mode==="edit"?undefined:value);
    setCreditTeam("");setCreditTerritory("");
    setDroppedStageId(mode==="advance"?droppedOn:"");
    setTransferPipelineId("");
    setEditorMode(mode);mutation.changed();
  };
  const editPipeline=async(pipeline?:SalesPipeline,clone=false)=>{
    if(pipelineMutation.busy||pipelineMutation.pending)return;
    try {
      // A catalog mutation may have committed before the React list re-renders.
      // Always open an existing editor with the current CAS version from Rust,
      // never with a stale render's SalesPipeline snapshot.
      const current=pipeline?(await api.deals.getPipeline({pipelineId:pipeline.pipelineId})).pipeline:undefined;
      if(pipeline&&!current)throw Error("Воронка не найдена");
      const source=clone?current:undefined;
      setPipelineCloneSource(source);
      setStageMigration({});
      setPipelineEditor(source?"new":current??"new");
      setPipelineDraftId(source?newId():current?.pipelineId??newId());
      setPipelineName(source?source.name+" — копия":current?.name??"");
      setPipelineArchived(source?false:current?.archived??false);
      setStageEdits(stageDrafts(current));
      setPipelineDirty(false);
      pipelineMutation.changed();
    } catch(error) {await pipelineMutation.reportError(error);}
  };
  const changeStage=(index:number,change:Partial<StageDraft>)=>{
    setStageEdits(before=>before.map((s,i)=>i===index?{...s,...change}:s));
    pipelineMutation.changed();setPipelineDirty(true);
  };
  const shiftStage=(index:number,offset:number)=>{
    setStageEdits(before=>{
      const target=index+offset;
      if(target<0||target>=before.length)return before;
      const next=[...before];
      const first=next[index],second=next[target];
      if(!first||!second)return before;
      next[index]=second;next[target]=first;
      return next;
    });pipelineMutation.changed();setPipelineDirty(true);
  };
  const columns=activePipeline?.stages??[];
  const advancePipeline=pipelines.find(p=>p.pipelineId===advance?.stage?.pipelineId);
  const sourceStage=advancePipeline?.stages.find(s=>s.stageId===advance?.stage?.stageId);
  const forwardStages=advancePipeline?.stages.filter(s=>!s.archived&&s.ordinal>(sourceStage?.ordinal??0))??[];
  const transferPipelines=pipelines.filter(p=>!p.archived&&p.pipelineId!==advancePipeline?.pipelineId&&p.stages.some(s=>!s.archived));
  const transferPipeline=transferPipelines.find(p=>p.pipelineId===transferPipelineId);
  const nextStages=transferPipeline?transferPipeline.stages.filter(s=>!s.archived):!advancePipeline?.archived&&sourceStage?[
    ...(sourceStage.rules?.forwardMode===PipelineStageForwardMode.NEXT_ACTIVE?forwardStages.slice(0,1):forwardStages),
    ...(sourceStage.rules?.backwardMode===PipelineStageBackwardMode.WITH_REASON?advancePipeline?.stages.filter(s=>!s.archived&&s.ordinal<sourceStage.ordinal)??[]:[])
  ]:[];
  const readyStage=!activePipeline?.archived?activePipeline?.stages.find(s=>!s.archived):undefined;
  // Do not interpret monetary values until the authoritative catalog arrives.
  if(!pipelinesQuery.data)return <>
    <PageHeader title="Сделки"/><QueryNotice query={pipelinesQuery}/>
    <Button variant="secondary" disabled={pipelinesQuery.busy}
      onClick={()=>void pipelinesQuery.reload().catch(()=>{})}>Повторить загрузку</Button>
    <MutationNotice state={pipelineMutation}/>
    <MutationNotice state={viewMutation}/>
    <MutationNotice state={mutation}/>
  </>;
  const currencyDefinitions=pipelinesQuery.data.currencies;
  const routingInput=(data:FormData)=>{
    const stage=activePipeline?.stages.find(s=>s.stageId===field(data,"stageId"));
    if(!activePipeline||!stage||stage.archived)throw Error("Выберите активный этап");
    const accountId=field(data,"accountId");if(!accountId)throw Error("Выберите клиента");
    const territoryId=field(data,"routingTerritory"),currencyCode=field(data,"currency"),text=field(data,"amount");
    const amount=text?{currencyCode,minorUnits:minorUnits(text,currencyCode,currencyDefinitions)}:undefined;
    const request={accountId,stage:{pipelineId:activePipeline.pipelineId,stageId:stage.stageId,ordinal:stage.ordinal},...(territoryId?{territoryId}:{}),...(amount?{amount}:{})};
    const key=JSON.stringify([accountId,request.stage.pipelineId,request.stage.stageId,territoryId,amount?.currencyCode,amount?.minorUnits.toString()]);
    return {key,request};
  };
  return <>
    <QueryNotice query={editorRead}/>
    {focusedDealId?<section>
      <PageHeader title="Карточка сделки" actions={<a href="#sales">К списку сделок</a>}/>
      <DealDetails currencies={currencyDefinitions} pipelines={pipelines} choices={ownerChoices}
        key={focusedDealId+":"+detailRevision} dealId={focusedDealId}
        onEdit={()=>void open(focusedDealId,"edit")}
        onAdvance={()=>void open(focusedDealId,"advance")}
        onClose={()=>void open(focusedDealId,"close")}
        onReopen={()=>void open(focusedDealId,"reopen")}/>
      <QuotePanel key={focusedDealId+":"+focusedQuoteId} dealId={focusedDealId} initialQuoteId={focusedQuoteId} choices={ownerChoices}/>
    </section>:<>
    <PageHeader title="Сделки" description="Сначала все сделки из всех воронок. Выберите воронку для Kanban: количество по этапам вычисляется на сервере, колонки имеют независимую пагинацию." actions={<>
      <Button variant="secondary" disabled={bulk.busy||pipelineMutation.busy||pipelineMutation.pending}
        onClick={()=>void editPipeline()}>Создать воронку</Button>{" "}
      {activePipeline&&<Button variant="secondary" disabled={bulk.busy||pipelineMutation.busy||pipelineMutation.pending}
        onClick={()=>void editPipeline(activePipeline)}>Настроить воронку</Button>}{" "}
       {activePipeline&&<Button variant="secondary" disabled={bulk.busy||pipelineMutation.busy||pipelineMutation.pending}
         onClick={()=>void editPipeline(activePipeline,true)}>Копировать воронку</Button>}{" "}
      <Button disabled={bulk.busy||mutation.busy||mutation.pending||editorRead.busy||!activePipeline||!readyStage} onClick={()=>{
        setSelected(undefined);setAdvance(undefined);setFormAccountId(accountId);
        setProbabilityChoice(String(ProbabilitySource.STAGE_DEFAULT));
        setAutoRouting(false);setPreviewVisible(false);
        setEditorMode("create");mutation.changed();
      }}>Новая сделка</Button>
    </>}/>
    <QueryNotice query={pipelinesQuery}/>
    <p><a href="#insights">Портфельная аналитика всех воронок, прогноз и операционные риски</a>
      {" · "}<a href="#workday">Рабочий день</a></p>
    <QuoteWorkQueue/>
    <CadencePanel/>
    <MarketingSegmentPanel/>
    <MarketingCampaignPanel/>
    <section aria-label="Сохранённые представления">
      <h2>Сохранённые представления</h2>
      <p>Именованные фильтры доступны в этом рабочем пространстве. Применение
        использует существующие запросы сделок и аналитики, без копирования данных.</p>
      <QueryNotice query={savedViewsQuery}/>
      <QueryNotice query={viewMember}/>
      {!viewMember.busy&&!viewMember.error&&viewMember.data?.role===MemberRole.VIEWER&&
        <p>Общие представления доступны для чтения. Сохранение и архивирование — только администратору.</p>}
      <SelectField label="Сохранённое представление" value={selectedViewId} disabled={!viewsReady||viewMutation.busy||viewMutation.pending}
        onChange={e=>applySavedView(e.target.value)}>
        <option value="">Ручные фильтры</option>
        {savedViews.map(view=><option value={view.viewId} key={view.viewId}>{view.name}</option>)}
      </SelectField>
      {initialViewId&&viewsReady&&savedViewsQuery.data&&!savedViews.some(view=>view.viewId===initialViewId)&&
        <p role="status">Сохранённое представление недоступно. Выберите другое или ручные фильтры.</p>}
      {" "}
      {canEditViews&&<><Button variant="secondary" disabled={!viewsReady||bulk.busy||viewMutation.busy||viewMutation.pending} onClick={()=>{
        if(!selectedView)setViewName("");
        viewMutation.changed();setCreateViewOpen(true);
      }}>Сохранить как новое</Button>
      {selectedView&&<>
        {" "}
        <Button variant="secondary" disabled={!viewsReady||bulk.busy||viewMutation.busy||viewMutation.pending}
          onClick={()=>saveView()}>Обновить представление</Button>
        {" "}
        <Button variant="secondary" disabled={!viewsReady||bulk.busy||viewMutation.busy||viewMutation.pending}
          onClick={()=>saveView(true)}>Архивировать представление</Button>
      </>}
      {(selectedView||createViewOpen)&&<TextField label="Название представления"
        value={viewName} onChange={e=>{setViewName(e.target.value);viewMutation.changed();}}
        required/>}
      {createViewOpen&&<p>
        <Button disabled={!viewsReady||viewMutation.busy||viewMutation.pending||!viewName.trim()}
          onClick={()=>saveView(false,true)}>Сохранить новое представление</Button>{" "}
        <Button variant="secondary" onClick={()=>setCreateViewOpen(false)}>Отмена</Button>
      </p>}
      <MutationNotice state={viewMutation}/></>}
    </section>
    {!pipelinesQuery.busy&&pipelines.length===0&&
      <p>Сначала создайте воронку с этапами. Сделки нельзя создавать с произвольными кодами этапов.</p>}
    {missingPipeline&&<p role="status">Воронка по ссылке недоступна. Выберите существующую воронку.</p>}
    <SelectField label="Воронка продаж" value={pipelineId} onChange={e=>{
      selectPipeline(e.target.value);
    }}>
      <option value="">Все воронки — обзор</option>
      {pipelines.map(p=><option value={p.pipelineId} key={p.pipelineId}>
        {p.name}{p.archived?" (архив)":""}
      </option>)}
    </SelectField>
    <AccountPicker label="Фильтр по клиенту" value={accountId} required={false}
      onSelect={id=>{setAccountId(id);setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");viewMutation.changed();}}/>
    <QueryNotice query={owners}/>
    <SelectField label="Ответственный за сделки: фильтр" value={owner} onChange={e=>{
      const next=e.target.value;
      if(!selectedViewId&&!navigateTo(salesPipelineHref(initialAccountId,pipelineId,dealSearch,next)))return;
      setOwner(next);setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");viewMutation.changed();
    }}><option value="">Все ответственные</option>{ownerChoices.map(c=><option key={c.value} value={c.value}>{c.label}</option>)}</SelectField>
    {owner&&<p>Показатели по текущему ответственному, не историческая атрибуция выручки.</p>}
    <SelectField label="Статус сделки" value={status} onChange={e=>{setStatus(e.target.value);setStageCursors(EMPTY_STAGE_CURSORS);setAllDealsCursor("");viewMutation.changed();}}>
      <option value="">Все</option><option value={DealStatus.OPEN}>Открытые</option>
      <option value={DealStatus.WON}>Выигранные</option><option value={DealStatus.LOST}>Проигранные</option>
    </SelectField>
    <SearchField label="Найти сделку" submitted={dealSearch}
      searchLabel="Найти сделку по названию" resetLabel="Сбросить поиск сделок"
      onSearch={value=>{
        const search=value.trim();
        // Existing native hash route owns search state across full Deal/Back
        // and document reload, not sessionStorage or a parallel router.
        const route=selectedViewId?salesViewHref(initialAccountId,selectedViewId,search):
          salesPipelineHref(initialAccountId,pipelineId,search,owner);
        if(navigateTo(route)){
          setDealSearch(search);setAllDealsCursor("");
        }
      }}/>
    {dealSearch&&<p>Поиск только в общем списке сделок по названию или ID. Фильтры клиента и статуса
      сохраняются; Kanban, его итоги и прогноз не меняются.</p>}
    <SelectField label="Порядок сделок на странице" value={dealPageOrder} onChange={event=>{
      const next=event.target.value;
      if(next==="original"||next==="nameAsc"||next==="nameDesc")setDealPageOrder(next);
    }}>
      <option value="original">Исходный порядок</option>
      <option value="nameAsc">Название: А–Я</option>
      <option value="nameDesc">Название: Я–А</option>
    </SelectField>
    {dealPageOrder!=="original"&&<p>Сортировка только загруженных карточек текущей страницы каждого этапа или общего списка. Серверный порядок страниц и итоги не меняются.</p>}
    <QueryNotice query={{...query,stale:query.stale&&!query.error}}/>
    {activePipeline&&<section aria-label="Аналитика воронки">
      <h2>Показатели всей воронки · {activePipeline.name}</h2>
      <p>Весь выбранный фильтр, включая сделки вне текущих страниц Kanban.
        Валюты и статусы не смешиваются. Взвешенная сумма = сумма × вероятность сделки;
        это расчёт, а не статистический прогноз. Просроченные даты, открытые связанные
        задачи и длительность текущего этапа учитываются только для открытых сделок.
        Время этапа начинается с реального события создания или перемещения.</p>
      <QueryNotice query={{...metricsQuery,stale:metricsQuery.stale&&!metricsQuery.error}}/>
      {metricsQuery.data&&!metricsQuery.error&&<>
        <p>
          <span>Всего сделок: {metricsQuery.data.totalDealCount.toString()}</span>
          <span>{" · срез по UTC: "}
            {new Date(Number(metricsQuery.data.asOfUnixSeconds)*1000).toISOString().slice(0,16)}
          </span>
        </p>
        {activePipeline.stages.map(stage=>{
          const groups=metricsQuery.data?.statuses.filter(m=>m.stageId===stage.stageId)??[];
          return <div key={stage.stageId}>
            <h3>{stage.name}{stage.archived?" (архив)":""}</h3>
            {groups.length===0?<p>Сделок нет</p>:groups.map(group=>{
              const title=group.status===DealStatus.OPEN?"Открытые":
                group.status===DealStatus.WON?"Выигранные":"Проигранные";
              const currencies=metricsQuery.data?.currencies.filter(m=>
                m.stageId===stage.stageId&&m.status===group.status)??[];
              const operational=metricsQuery.data?.operational.find(m=>
                m.stageId===stage.stageId&&m.status===group.status);
              return <div key={String(group.status)} role="group"
                aria-label={stage.name+" · "+title}>
                <p>{title}: {group.dealCount.toString()} сделок</p>
                {operational&&<div role="group" aria-label="Операционные показатели">
                  <p>Ожидаемое закрытие: просрочено {operational.overdueExpectedCloseCount.toString()}
                    {" · в ближайшие 30 дней "}{operational.dueNext30DaysCount.toString()}
                    {" · позднее "}{operational.dueLaterCount.toString()}
                    {" · дата не указана "}{operational.noExpectedCloseCount.toString()}
                  </p>
                  <p>Просроченная открытая связанная задача:
                    {" "}{operational.overdueLinkedTaskCount.toString()} сделок
                  </p>
                  <p>Среднее время на текущем этапе:
                    {" "}{operational.knownStageAgeCount>0n
                      ?(BigInt(operational.totalStageAgeSeconds)/
                          operational.knownStageAgeCount/86400n).toString()+" полных дней"
                      :"нет проверенной истории"}
                    {" · подтверждённая история у "}{operational.knownStageAgeCount.toString()}
                    {" из "}{group.dealCount.toString()} сделок
                  </p>
                </div>}
                {currencies.length===0?<p>Суммы не указаны</p>:currencies.map(total=>
                  <p key={total.currencyCode}>
                    {decimalDisplay(BigInt(total.totalMinorUnits),total.currencyCode,currencyDefinitions)} {total.currencyCode}
                    {" · взвешено: "}{weightedMoneyText(total.weightedMinorUnitsTimesBasisPoints,total.currencyCode,currencyDefinitions)}
                    {" · сделок с суммой: "}{total.amountDealCount.toString()}
                  </p>)}
              </div>;
            })}
          </div>;
        })}
      </>}
    </section>}
    {activePipeline&&<section aria-label="Период аналитики">
      <h2>Период аналитики</h2>
      <form onSubmit={event=>{
        event.preventDefault();
        try {
          const startDate=parseDate(analysisStart),endDate=parseDate(analysisEnd);
          if(!startDate||!endDate||analysisStart>analysisEnd)
            throw Error("Укажите начало и конец периода в правильном порядке");
          setAnalysisPeriod({startDate,endDate});setAnalysisError("");
        } catch(error) {
          setAnalysisError(error instanceof Error?error.message:"Неверный период");
        }
      }}>
        <TextField label="Начало периода" type="date" value={analysisStart}
          onChange={event=>setAnalysisStart(event.target.value)} required/>
        <TextField label="Конец периода" type="date" value={analysisEnd}
          onChange={event=>setAnalysisEnd(event.target.value)} required/>
        <Button type="submit">Применить период</Button>{" "}
        <Button type="button" variant="secondary" onClick={()=>{
          setAnalysisPeriod(undefined);setAnalysisStart("");setAnalysisEnd("");setAnalysisError("");
        }}>Без ограничения по сроку</Button>
      </form>
      {analysisError&&<p role="alert">{analysisError}</p>}
      <p>Период ограничивает только прогноз и конверсию, не список и Kanban.
        Фильтры клиента, воронки и статуса остаются общими.</p>
    </section>}
    {activePipeline&&metricsQuery.data&&!metricsQuery.busy&&!metricsQuery.error&&<section aria-label="Прогноз продаж">
      <h2>Прогноз продаж · {activePipeline.name}</h2>
      <p>Только открытые сделки выбранного фильтра, {metricsQuery.data.analysisPeriod
        ?inputDate(metricsQuery.data.analysisPeriod.startDate)+" — "+inputDate(metricsQuery.data.analysisPeriod.endDate)+" (включительно)"
        :"без ограничения по сроку"}.
        Категории не пересекаются; исключённые показаны отдельно.
        Взвешивание — арифметическая оценка, а не статистический прогноз.</p>
      {[
        {key:"forecast",title:"По категориям",
          groups:metricsQuery.data.forecastCategories,currencies:metricsQuery.data.forecastCurrencies},
        {key:"undated",title:metricsQuery.data.analysisPeriod
          ?"Без даты закрытия (вне периода)":"Без даты закрытия (часть общего прогноза)",
          groups:metricsQuery.data.undatedForecastCategories,
          currencies:metricsQuery.data.undatedForecastCurrencies}
      ].map(bucket=><div key={bucket.key} role="region" aria-label={bucket.title}>
        {bucket.key==="undated"&&<h3>{bucket.title}</h3>}
        {[ForecastCategory.PIPELINE,ForecastCategory.BEST_CASE,ForecastCategory.COMMIT,ForecastCategory.OMITTED]
          .map(category=>{
            const group=bucket.groups.find(m=>m.category===category);
            const totals=bucket.currencies.filter(m=>m.category===category);
            return <div key={category} role="group"
              aria-label={bucket.key==="forecast"?forecastCategoryText(category):
                bucket.title+" · "+forecastCategoryText(category)}>
              <h3>{forecastCategoryText(category)}</h3>
              <p>Сделок: {(group?.dealCount??0n).toString()}
                {" · по этапу: "}{(group?.stageDefaultCount??0n).toString()}
                {" · вручную: "}{(group?.manualCount??0n).toString()}</p>
              {totals.length===0?<p>Суммы не указаны</p>:totals.map(total=><p key={total.currencyCode}>
                {decimalDisplay(BigInt(total.totalMinorUnits),total.currencyCode,currencyDefinitions)} {total.currencyCode}
                {" · взвешено: "}{weightedMoneyText(total.weightedMinorUnitsTimesBasisPoints,total.currencyCode,currencyDefinitions)}
                {" · сделок с суммой: "}{total.amountDealCount.toString()}
              </p>)}
            </div>;
          })}
      </div>)}
    </section>}
    {activePipeline&&metricsQuery.data&&!metricsQuery.busy&&!metricsQuery.error&&<section aria-label="Фактическая конверсия">
      <h2>Фактическая конверсия · {activePipeline.name}</h2>
      <p>Доля выигранных среди сделок, которые сейчас закрыты и имеют фактическую дату
        закрытия в выбранном периоде (UTC). Повторно открытые сделки исключены.</p>
      {metricsQuery.data.closedOutcomes?<>
        <p>Период: {metricsQuery.data.analysisPeriod
          ?inputDate(metricsQuery.data.analysisPeriod.startDate)+" — "+
            inputDate(metricsQuery.data.analysisPeriod.endDate)
          :"все даты"}</p>
        <p>Выиграно: {metricsQuery.data.closedOutcomes.wonCount.toString()}
          {" · проиграно: "}{metricsQuery.data.closedOutcomes.lostCount.toString()}
          {" · знаменатель: "}{metricsQuery.data.closedOutcomes.denominator.toString()}</p>
        <p>Конверсия: {metricsQuery.data.closedOutcomes.winRateBasisPoints===undefined
          ?"Нет закрытых сделок с подтверждённой датой"
          :percentText(metricsQuery.data.closedOutcomes.winRateBasisPoints)+"%"}</p>
        <p>Закрытые без подтверждённой даты (вне знаменателя):
          {" "}{metricsQuery.data.closedOutcomes.unknownCloseCount.toString()}</p>
      </>:<p>Для расчёта конверсии выберите все статусы сделок.</p>}
    </section>}
    {showAllDeals&&<section aria-label={dealSearch?"Результаты поиска сделок":accountId?"Сделки клиента во всех воронках":"Сделки во всех воронках"}>
      <h2>{dealSearch?"Результаты поиска сделок":accountId?"Все сделки клиента во всех воронках":"Все сделки во всех воронках"}</h2>
      <p>{visibleDeals?"Показано "+visibleDeals.deals.length+" сделок на текущей странице.":"Количество сделок ещё не подтверждено."}
        {dealSearch?" Совпадения ищутся во всех воронках; действуют выбранные фильтры клиента и статуса.":" Это общий список, независимо от выбранной доски; полный итог не подменяется размером страницы."}</p>
      <QueryNotice query={{...allDealsQuery,stale:allDealsQuery.stale&&!allDealsQuery.error}}/>
      {visibleDeals&&orderDealPage(visibleDeals.deals,dealPageOrder).map(deal=>{
        const pipeline=pipelines.find(p=>p.pipelineId===deal.stage?.pipelineId);
        const stage=pipeline?.stages.find(s=>s.stageId===deal.stage?.stageId);
        return <Card key={deal.dealId} title={deal.name}>
          <Button variant="secondary" onClick={()=>setExpandedDeal(old=>old===deal.dealId?"":deal.dealId)}>
            {expandedDeal===deal.dealId?"Свернуть":"Раскрыть карточку"}
          </Button>{" "}
          <a href={dealHref(deal.dealId)}>Полная страница</a>
          <p>Воронка: {pipeline?.name??deal.stage?.pipelineId??"неизвестна"} · Этап: {stage?.name??deal.stage?.stageId??"неизвестен"}</p>
          {pipeline&&<Button variant="secondary" onClick={()=>selectPipeline(pipeline.pipelineId)}>Открыть воронку</Button>}
          <p>Ответственный: {ownerLabel(deal.owner,ownerChoices)}</p>
          <p>Клиент: <AccountPageName accountId={deal.accountId} name={visibleDeals.accountNames[deal.accountId]}/></p>
          <p>{moneyText(deal.amount,currencyDefinitions)} · {percentText(deal.probabilityBasisPoints)}%</p>
          {deal.status===DealStatus.OPEN&&<p>{probabilitySourceText(deal.probabilitySource)} · {forecastCategoryText(deal.forecastCategory)}</p>}
          <p>{dealStatusText(deal.status)} · версия {deal.version.toString()}</p>
          {expandedDeal!==deal.dealId&&<DealActions variant="list"
            capabilities={visibleDeals.dealCapabilities.find(p=>p.dealId===deal.dealId)?.capabilities}
            onEdit={()=>void open(deal.dealId,"edit")} onClose={()=>void open(deal.dealId,"close")}
            onReopen={()=>void open(deal.dealId,"reopen")}/>}
          {expandedDeal===deal.dealId&&<DealDetails currencies={currencyDefinitions} pipelines={pipelines} choices={ownerChoices}
            key={deal.dealId+":"+detailRevision}
            dealId={deal.dealId} onEdit={()=>void open(deal.dealId,"edit")}
            onAdvance={()=>void open(deal.dealId,"advance")}
            onClose={()=>void open(deal.dealId,"close")}
             onReopen={()=>void open(deal.dealId,"reopen")}/>}
        </Card>;
      })}
      {!allDealsQuery.busy&&visibleDeals?.deals.length===0&&
        <p>{dealSearch?"Сделки по запросу не найдены.":accountId?"У клиента нет сделок для выбранного статуса.":"Сделок для выбранного статуса пока нет."}</p>}
      {visibleDeals?.pageInfo?.nextPageToken&&
        <Button variant="secondary" disabled={allDealsQuery.busy}
          onClick={()=>setAllDealsCursor(visibleDeals.pageInfo?.nextPageToken??"")}>
          Следующие сделки
        </Button>}
      {allDealsCursor&&<Button variant="secondary" disabled={allDealsQuery.busy}
        onClick={()=>setAllDealsCursor("")}>К началу списка</Button>}
    </section>}
    <SalesBulkPanel batch={bulk} pipeline={activePipeline} blocked={bulkBlocked}/>
    {!activePipeline&&pipelines.length>0&&<p>Для работы с Kanban выберите конкретную воронку. Общий обзор показывает все сделки без выбора этапа.</p>}
    {activePipeline&&<>
      <p>Перетащите открытую сделку в следующий этап. Для клавиатуры или сенсорного экрана используйте «Изменить этап» и подтвердите переход в единой форме. Суммы по валютам рассчитаны сервером по всем подходящим сделкам этапа, независимо от страницы карточек.</p>
      <Button variant="secondary" disabled={query.busy||bulkBlocked}
        onClick={()=>{setDetailRevision(value=>value+1);void refreshSales().catch(()=>{});}}>Обновить доску</Button>
      <p>Сроки рассчитаны сервером на момент подтверждённого чтения. Открытая доска обновляется каждые 30 секунд без активного редактирования или выбора сделок. Можно обновить вручную.</p>
      <SelectField label="Группировка карточек" value={boardGrouping} onChange={event=>{
        const next=event.target.value;
        if(next==="none"||next==="status"||next==="owner")setBoardGrouping(next);
      }}>
        <option value="none">Без группировки</option>
        <option value="status">По статусу</option>
        <option value="owner">По ответственному</option>
      </SelectField>
      {boardGrouping!=="none"&&<p>Группы и их количество относятся только к текущей странице этапа. Общие итоги этапа не меняются.</p>}
      <fieldset disabled={!boardFields.ready}>
        <legend>Поля карточек Kanban</legend>
        {boardFieldOptions.map(option=><label key={option.key}>
          <input type="checkbox" checked={boardFields.fields[option.key]}
            onChange={event=>boardFields.change(option.key,event.target.checked)}/> {option.label}{" "}
        </label>)}
        <Button variant="secondary" onClick={boardFields.reset}>Стандартные поля</Button>
        <p>Личные настройки на этом устройстве. Статус, версия и доступные действия остаются видимыми.</p>
      </fieldset>
      {boardFields.error&&<p role="alert">{boardFields.error}{" "}
        <Button variant="secondary" onClick={boardFields.retry}>Повторить чтение настроек</Button></p>}
      <div className={styles.board} role="region"
        aria-label="Kanban — этапы и сделки" tabIndex={0}>
      {columns.map(stage=>{
        const boardPage=visibleBoard?.find(entry=>entry.stageId===stage.stageId);
        const source=columns.find(s=>s.stageId===draggingDeal?.stageId);
        const acceptsDrop=!query.busy&&!query.error&&!bulk.busy&&!!draggingDeal&&draggingDeal.pipelineId===activePipeline.pipelineId&&
          !activePipeline.archived&&!stage.archived&&!!source&&
          (stage.ordinal>source.ordinal&&(source.rules?.forwardMode!==PipelineStageForwardMode.NEXT_ACTIVE||
            columns.find(s=>!s.archived&&s.ordinal>source.ordinal)?.stageId===stage.stageId)||
            stage.ordinal<source.ordinal&&source.rules?.backwardMode===PipelineStageBackwardMode.WITH_REASON);
        return <section key={stage.stageId} aria-label={"Этап "+stage.name}
          className={styles.boardColumn+(acceptsDrop?" "+styles.boardDropReady:"")}
          onDragOver={event=>{
            if(acceptsDrop){event.preventDefault();event.dataTransfer.dropEffect="move";}
          }}
          onDrop={event=>{
            const moving=draggingDeal;
            const dragId=event.dataTransfer.getData("application/x-crm-deal");
            setDraggingDeal(null);
            if(!acceptsDrop||!moving||dragId!==moving.dealId)return;
            event.preventDefault();
            void open(moving.dealId,"advance",stage.stageId);
          }}>
          <h2>{stage.name}{stage.archived?" (архив)":""} · {boardPage?.totalCount.toString()??"—"}</h2>
          {!stage.archived&&<div className={styles.boardStageDropTarget}
            role="group" aria-label={"Зона переноса в этап "+stage.name}>
            {acceptsDrop?"Отпустите сделку здесь":"Зона переноса"}
          </div>}
          {boardPage&&<div role="group" aria-label={"Итоги этапа "+stage.name}>
            {boardPage.currencyTotals.map(total=><p key={total.currencyCode}>
              {decimalDisplay(BigInt(total.totalMinorUnits),total.currencyCode,currencyDefinitions)} {total.currencyCode}
              {" · сделок с суммой: "}{total.amountDealCount.toString()}
            </p>)}
            {boardPage.currencyTotals.length===0&&<p>Суммы не указаны</p>}
          </div>}
          {boardPage&&groupBoardPage(orderDealPage(boardPage.deals,dealPageOrder),boardGrouping,ownerChoices).map(group=>{
            const cards=group.deals.map(d=>{
              const timing=!query.busy&&!query.stale&&!query.error?
                boardPage.stageTimings.find(entry=>entry.dealId===d.dealId)?.timing:undefined;
              return <Card key={d.dealId} title={d.name}>
            {boardPage.dealCapabilities.find(p=>p.dealId===d.dealId)?.capabilities?.advance&&d.status===DealStatus.OPEN&&!activePipeline.archived&&
              <label><input type="checkbox" aria-label={"Выбрать сделку "+d.name} checked={bulk.selected.some(deal=>deal.dealId===d.dealId)}
                disabled={bulk.locked||bulkBlocked||query.busy||!!query.error||(!bulk.selected.some(deal=>deal.dealId===d.dealId)&&bulk.selected.length>=MAX_BULK_SELECTION)}
                onChange={event=>bulk.change(d,event.target.checked)}/> Выбрать для перемещения</label>}
            <Button variant="secondary" onClick={()=>setExpandedDeal(old=>old===d.dealId?"":d.dealId)}>
              {expandedDeal===d.dealId?"Свернуть":"Раскрыть карточку"}
            </Button>{" "}
            <a href={dealHref(d.dealId)}>Полная страница</a>
            {boardPage.dealCapabilities.find(p=>p.dealId===d.dealId)?.capabilities?.advance&&!activePipeline.archived&&
              <span className={styles.dealDragHandle} draggable
                aria-label={"Перетащить сделку "+d.name}
                title="Перетащить к следующему этапу; затем подтвердить изменение"
                onDragStart={event=>{
                  event.dataTransfer.effectAllowed="move";
                  event.dataTransfer.setData("application/x-crm-deal",d.dealId);
                  setDraggingDeal({dealId:d.dealId,
                    pipelineId:activePipeline.pipelineId,stageId:stage.stageId});
                }}
                onDragEnd={()=>setDraggingDeal(null)}>
                Перетащить
              </span>}
            {boardFields.fields.owner&&<p>Ответственный: {ownerLabel(d.owner,ownerChoices)}</p>}
            {boardFields.fields.amount&&<p>{moneyText(d.amount,currencyDefinitions)} · {percentText(d.probabilityBasisPoints)}%</p>}
            {boardFields.fields.forecast&&d.status===DealStatus.OPEN&&<p>{probabilitySourceText(d.probabilitySource)} · {forecastCategoryText(d.forecastCategory)}</p>}
            {boardFields.fields.account&&<p>Клиент: <AccountPageName accountId={d.accountId} name={boardPage.accountNames[d.accountId]}/></p>}
            {boardFields.fields.closeDate&&<p>Ожидаемое закрытие: {d.expectedCloseDate?calendarDateText(d.expectedCloseDate):"Не назначено"}</p>}
            <p>{dealStatusText(d.status)} · версия {d.version.toString()}</p>
            {timing&&<div role="group" aria-label={"Сроки этапа: "+d.name}>
              {!timing.enteredAt?<p>История входа в этап не подтверждена</p>:<>
                <p>Время на этапе: {timing.elapsedSeconds?.toString()??"—"} сек.</p>
                {timing.targetDurationSeconds!==undefined&&<p>Целевой срок: {timing.targetExceeded?"превышен":"не превышен"} · {dateText(timing.targetDueAt)}</p>}
                {timing.slaDurationSeconds!==undefined&&<p>SLA: {timing.slaBreached?"нарушен":"не нарушен"} · {dateText(timing.slaDueAt)}</p>}
              </>}
              <p>Проверено: {dateText(timing.evaluatedAt)}</p>
            </div>}
            {d.status===DealStatus.OPEN&&query.stale&&<p>Сроки не подтверждены после обновления.</p>}
            {expandedDeal!==d.dealId&&<DealActions variant="board"
              capabilities={boardPage.dealCapabilities.find(p=>p.dealId===d.dealId)?.capabilities}
              onEdit={()=>void open(d.dealId,"edit")} onAdvance={()=>void open(d.dealId,"advance")}
              onClose={()=>void open(d.dealId,"close")} onReopen={()=>void open(d.dealId,"reopen")}/>}
            {expandedDeal===d.dealId&&<DealDetails currencies={currencyDefinitions} pipelines={pipelines} choices={ownerChoices}
              key={d.dealId+":"+detailRevision}
              dealId={d.dealId} onEdit={()=>void open(d.dealId,"edit")}
              onAdvance={()=>void open(d.dealId,"advance")}
              onClose={()=>void open(d.dealId,"close")}
               onReopen={()=>void open(d.dealId,"reopen")}/>}
          </Card>;
            });
            return group.label?<div key={group.key} role="group" aria-label={group.label}>
              <h3>{group.label} · {group.deals.length} на странице</h3>{cards}
            </div>:<Fragment key={group.key}>{cards}</Fragment>;
          })}
          {boardPage?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={query.busy}
            onClick={()=>setStageCursors(old=>({...old,[stage.stageId]:boardPage.pageInfo?.nextPageToken??""}))}>
            Следующие сделки этапа</Button>}
          {stageCursors[stage.stageId]&&<Button variant="secondary" disabled={query.busy}
            onClick={()=>setStageCursors(old=>({...old,[stage.stageId]:""}))}>
            К началу этапа</Button>}
        </section>;
      })}
      </div>
    </>}
    {activePipeline&&!query.busy&&visibleBoard?.every(entry=>entry.totalCount===0n)&&<p>В выбранной воронке сделок пока нет.</p>}

    <RecordPanel open={pipelineEditor!==null} dirty={pipelineDirty}
      title={pipelineCloneSource?"Копирование воронки":pipelineEditor==="new"?"Новая воронка":"Настройка воронки"}
      onClose={()=>{
        if(pipelineMutation.busy||pipelineMutation.pending)return;
        if(!pipelineDirty||window.confirm("Несохранённые изменения воронки будут потеряны. Закрыть?"))
          setPipelineEditor(null);
      }}>
      <form onChange={()=>{pipelineMutation.changed();setPipelineDirty(true);}} onSubmit={e=>{
        e.preventDefault();
        void pipelineMutation.runIntent(()=>{
          const stages=stageEdits.map(stage=>{
            const rules=stageRulesWire(stage);
            return {
              stageId:stage.stageId,name:stage.name,
              probabilityBasisPoints:basisPoints(stage.probability),archived:stage.archived,
              ...(rules?{rules}:{})
            };
          });
          if(pipelineEditor==="new")return prepareMutation(
            api.deals.createPipeline,{
              pipelineId:pipelineDraftId,name:pipelineName,
              ...(pipelineCloneSource?{cloneFrom:{pipelineId:pipelineCloneSource.pipelineId,version:pipelineCloneSource.version}}:{stages}),
              precondition:{idempotencyKey:pipelineMutation.key}
            },pipelineDraftId
          );
          if(pipelineEditor)return prepareMutation(
            api.deals.updatePipeline,{
              pipelineId:pipelineEditor.pipelineId,name:pipelineName,stages,
              archived:pipelineArchived,
              migration:pipelineEditor.stages.flatMap(source=>{
                const mapping=stageMigration[source.stageId];
                return !source.archived&&!stages.some(stage=>stage.stageId===source.stageId&&!stage.archived)&&mapping?.targetStageId?
                  [{sourceStageId:source.stageId,targetStageId:mapping.targetStageId,reasonCode:mapping.reasonCode}]:[];
              }),
              precondition:{idempotencyKey:pipelineMutation.key,
                expectedVersion:pipelineEditor.version}
            },pipelineEditor.pipelineId
          );
          throw Error("Воронка не выбрана");
        },async()=>{
          const destination=pipelineEditor==="new"?pipelineDraftId:pipelineEditor?.pipelineId;
          setPipelineDirty(false);setPipelineEditor(null);
          await pipelinesQuery.reload();
          if(destination){
            setPipelineId(destination);
            if(!selectedViewId)navigateTo(salesPipelineHref(initialAccountId,destination,dealSearch,owner));
          }
          setStageCursors(EMPTY_STAGE_CURSORS);await refreshSales();
        });
      }}>
        <TextField label="Название воронки" value={pipelineName} onChange={e=>setPipelineName(e.target.value)} required/>
        {pipelineEditor!=="new"&&<label>
          <input type="checkbox" checked={pipelineArchived} onChange={e=>setPipelineArchived(e.target.checked)}/>
          Архивировать воронку
        </label>}
        {pipelineEditor&&pipelineEditor!=="new"&&!pipelineArchived&&pipelineEditor.stages.filter(source=>!source.archived&&!stageEdits.some(stage=>stage.stageId===source.stageId&&!stage.archived)).map(source=><fieldset key={source.stageId}>
          <legend>Миграция активных сделок: {source.name}</legend>
          <p>Если стадия занята, выберите согласованный этап назначения. Сделки и новая конфигурация сохраняются одной операцией; исторические закрытые сделки не перемещаются.</p>
          <SelectField label={"Новый этап для "+source.name} value={stageMigration[source.stageId]?.targetStageId??""}
            onChange={event=>{setStageMigration(previous=>({...previous,[source.stageId]:{targetStageId:event.target.value,reasonCode:previous[source.stageId]?.reasonCode??""}}));pipelineMutation.changed();}}>
            <option value="">Не перемещать сделки</option>
            {stageEdits.filter(stage=>!stage.archived).map(stage=><option key={stage.stageId} value={stage.stageId}>{stage.name}</option>)}
          </SelectField>
          {stageMigration[source.stageId]?.targetStageId&&<TextField label={"Причина миграции "+source.name}
            value={stageMigration[source.stageId]?.reasonCode??""} required
            onChange={event=>{setStageMigration(previous=>({...previous,[source.stageId]:{targetStageId:previous[source.stageId]?.targetStageId??"",reasonCode:event.target.value}}));pipelineMutation.changed();}}/>}
        </fieldset>)}
        {pipelineCloneSource?<p>Источник: {pipelineCloneSource.name}, версия {pipelineCloneSource.version.toString()}. Копируются этапы и правила, без сделок, назначений и прав. Настройте копию после сохранения.</p>:<>
        <h3>Этапы</h3>
        {stageEdits.map((stage,index)=><Card key={stage.stageId} title={"Этап "+(index+1)}>
          <TextField label={"Название этапа "+(index+1)} value={stage.name}
            onChange={e=>changeStage(index,{name:e.target.value})} required/>
          <TextField label={"Вероятность этапа "+(index+1)+", %"} inputMode="decimal"
            value={stage.probability} onChange={e=>changeStage(index,{probability:e.target.value})} required/>
          <label><input type="checkbox" checked={stage.archived}
            onChange={e=>changeStage(index,{archived:e.target.checked})}/> Архивировать этап</label>
          {(["entry","exit"] as const).map(direction=><fieldset key={direction}>
            <legend>{direction==="entry"?"Условия входа":"Условия выхода"}</legend>
            {stageRuleFields.map(({key,label})=><label key={key}>
              <input type="checkbox" checked={stage[direction][key]}
                onChange={e=>changeStage(index,{[direction]:{...stage[direction],[key]:e.target.checked}})}/> {label}
            </label>)}
          </fieldset>)}
          <label><input type="checkbox" checked={stage.allowSkip}
            onChange={e=>changeStage(index,{allowSkip:e.target.checked})}/> Разрешать пропуск последующих этапов</label>
          <label><input type="checkbox" checked={stage.allowRegression}
            onChange={e=>changeStage(index,{allowRegression:e.target.checked})}/> Разрешать возврат к предыдущему этапу</label>
          <label><input type="checkbox" checked={stage.requireSkipReason}
            onChange={e=>changeStage(index,{requireSkipReason:e.target.checked})}/> Требовать причину при пропуске этапа</label>
          <TextField label={"Целевое время этапа "+(index+1)+" (сек.)"} type="number" value={stage.targetSeconds}
            onChange={event=>changeStage(index,{targetSeconds:event.target.value})}/>
          <TextField label={"SLA этапа "+(index+1)+" (сек.)"} type="number" value={stage.slaSeconds}
            onChange={event=>changeStage(index,{slaSeconds:event.target.value})}/>
          <p>Пустое поле — срок не установлен. 3600 секунд = час, 86400 = сутки.</p>
          <fieldset>
            <legend>Обязательный чек-лист выхода из этапа {index+1}</legend>
            {stage.exitChecklist.map((item,itemIndex)=><div key={item.itemId}>
              <TextField label={"Пункт "+(itemIndex+1)+" этапа "+(index+1)} value={item.label} required
                onChange={event=>changeStage(index,{exitChecklist:stage.exitChecklist.map(value=>value.itemId===item.itemId?{...value,label:event.target.value}:value)})}/>
              <Button type="button" variant="secondary" onClick={()=>changeStage(index,{exitChecklist:stage.exitChecklist.filter(value=>value.itemId!==item.itemId)})}>Удалить пункт {itemIndex+1}</Button>
            </div>)}
            <Button type="button" variant="secondary" onClick={()=>changeStage(index,{exitChecklist:[...stage.exitChecklist,{itemId:newId(),label:""}]})}>Добавить пункт этапа {index+1}</Button>
          </fieldset>
          <Button type="button" variant="secondary" disabled={index===0}
            onClick={()=>shiftStage(index,-1)}>Выше</Button>{" "}
          <Button type="button" variant="secondary" disabled={index===stageEdits.length-1}
            onClick={()=>shiftStage(index,1)}>Ниже</Button>{" "}
          <Button type="button" variant="secondary" disabled={stageEdits.length===1}
            onClick={()=>{setStageEdits(before=>before.filter((_,i)=>i!==index));pipelineMutation.changed();setPipelineDirty(true);}}>
            Удалить этап</Button>
        </Card>)}
        <Button type="button" variant="secondary" disabled={stageEdits.length>=24} onClick={()=>{
          setStageEdits(before=>[...before,newStageDraft("","10")]);
          pipelineMutation.changed();setPipelineDirty(true);
        }}>Добавить этап</Button>{" "}
        </>}
        {pipelineEditor&&pipelineEditor!=="new"&&pipelineEditor.clonedFrom&&<p>Копия исходной воронки, версия {pipelineEditor.clonedFrom.version.toString()}.</p>}
        <Button type="submit" disabled={bulk.busy||pipelineMutation.busy||pipelineMutation.pending}>Сохранить воронку</Button>{" "}
        <Button type="button" variant="secondary" disabled={bulk.busy||pipelineMutation.busy||pipelineMutation.pending} onClick={()=>{
          if(!pipelineDirty||window.confirm("Несохранённые изменения воронки будут потеряны. Закрыть?"))
            setPipelineEditor(null);
        }}>Отмена</Button>
      </form>
      <MutationNotice state={pipelineMutation}/>
    </RecordPanel>
    {pipelineEditor===null&&<MutationNotice state={pipelineMutation}/>}
    </>}

    <RecordPanel open={editorMode!==null}
      title={advance?(editorMode==="close"?"Завершить сделку: ":
         editorMode==="reopen"?"Повторно открыть сделку: ":"Этап сделки: ")+advance.name:
        selected?"Изменить сделку":"Новая сделка"}
      onClose={()=>{if(mutation.busy||mutation.pending)return;setEditorMode(null);setSelected(undefined);setAdvance(undefined);}}>
      {editorMode!==null&&<ConnectionStatus guidance="При конфликте перейдите к сверке исходной квитанции, затем обновите сделку. После перезагрузки доступна только проверка квитанции, не повтор несохранённого изменения."/>}
      {advance?<form key={advance.dealId+advance.version+droppedStageId} onChange={mutation.changed} onSubmit={e=>{
        e.preventDefault();const data=new FormData(e.currentTarget);
        void mutation.runIntent(()=>{
          const precondition={idempotencyKey:mutation.key,expectedVersion:advance.version};
          if(editorMode==="reopen"){
            const owner=ownerWire(field(data,"reopenOwner"));
            return prepareMutation(api.deals.reopenDeal,{
              dealId:advance.dealId,reasonCode:field(data,"reason"),...(owner?{owner}:{}),precondition
            },advance.dealId);
          }
          const items=sourceStage?.rules?.exitChecklist??[];
          const checked=items.filter(item=>data.get("stageChecklist:"+item.itemId)==="on");
          if(items.length&&(!advancePipeline||checked.length!==items.length))throw Error("Подтвердите все обязательные пункты этапа");
          const checklist=items.length&&advancePipeline?{exitChecklist:{
            catalogVersion:advancePipeline.version,completedItemIds:checked.map(item=>item.itemId)
          }}:{};
          if(editorMode==="close"){
            if(!creditReady||!closeCredit)throw Error("Обновите коммерческую атрибуцию");
            return prepareMutation(api.deals.closeDeal,{
              dealId:advance.dealId,
              outcome:field(data,"targetStatus")==="cancelled"?DealStatus.LOST:enumValue(field(data,"targetStatus"),
                [DealStatus.WON,DealStatus.LOST],"Результат сделки"),
              ...(field(data,"targetStatus")==="cancelled"?{closeClassification:DealCloseClassification.CANCELLED}:{}),
              reasonCode:field(data,"reason"),precondition,
              creditSelection:closeCredit.selection,
              expectedCreditDecision:closeCredit.response.expectedDecision,...checklist
            },advance.dealId);
          }
          const currentStage=advance.stage;
          if(!currentStage)throw Error("У сделки отсутствует текущий этап");
          const next=nextStages.find(s=>s.stageId===field(data,"nextStage"));
          if(!next)throw Error("Выберите доступный следующий этап");
          const transitionReason=field(data,"transitionReason").trim();
          const skipped=forwardStages.some(s=>s.ordinal<next.ordinal);
          if(!transitionReason&&(transferPipeline||next.ordinal<currentStage.ordinal||(skipped&&sourceStage?.rules?.requireSkipReason)))
            throw Error("Укажите причину переноса, возврата или пропуска этапа");
          if(transferPipeline&&!advancePipeline)throw Error("Исходная воронка недоступна");
          return prepareMutation(api.deals.advanceStage,{
            dealId:advance.dealId,
            targetStage:{
              pipelineId:transferPipeline?.pipelineId??currentStage.pipelineId,stageId:next.stageId,
              ordinal:next.ordinal
            },
            targetStatus:DealStatus.OPEN,precondition,...checklist,
            ...(transitionReason?{transitionReasonCode:transitionReason}:{}),
            ...(transferPipeline&&advancePipeline?{transfer:{
              sourceCatalogVersion:advancePipeline.version,targetCatalogVersion:transferPipeline.version
            }}:{})
          },advance.dealId);
        },async()=>{setEditorMode(null);setAdvance(undefined);setDetailRevision(v=>v+1);await refreshSales();});
      }}><fieldset className={styles.intentFields} disabled={mutation.busy||mutation.pending}><FormGrid>
      {(editorMode==="close"||editorMode==="reopen")&&<p>Код причины без пробелов: латинские буквы, цифры, точка, подчёркивание, дефис или двоеточие (до 180 байт). Например, customer.accepted.</p>}
      {editorMode==="close"?<>
        <p>Текущий этап сохраняется: {advancePipeline?.stages.find(s=>s.stageId===advance.stage?.stageId)?.name??advance.stage?.stageId??"неизвестен"}.</p>
        <SelectField label="Результат сделки" name="targetStatus" defaultValue={DealStatus.WON}>
          <option value={DealStatus.WON}>Выиграна</option>
          <option value={DealStatus.LOST}>Проиграна</option>
          <option value="cancelled">Отменена</option>
        </SelectField>
        <TextField label="Причина закрытия" name="reason" required/>
        <section aria-label="Предварительная коммерческая атрибуция">
          <h3>Коммерческая атрибуция</h3>
          <p>Здесь определяется коммерческий результат, а не исполнитель запроса. Сделка не закрывается при предварительном просмотре.</p>
          <QueryNotice query={creditPreview}/>
          {editCapabilities?.manageCloseCredit?<>
            {advance.owner?.owner.case!=="teamId"&&<SelectField label="Коммерческая команда" value={creditTeam}
              onChange={e=>setCreditTeam(e.target.value)}>
              <option value="">Автоматически по членству</option>
              <option value="unallocated">Не распределять по командам</option>
              {(creditPreview.data?.response.eligibleTeams??[]).map(t=><option key={t.id} value={"team:"+t.id}>{t.name}</option>)}
            </SelectField>}
            <SelectField label="Коммерческая территория" value={creditTerritory}
              disabled={!!closeCredit?.response.territoryAssigned||territories.busy}
              onChange={e=>setCreditTerritory(e.target.value)}>
              <option value="">По назначению клиента или не распределять</option>
              {(territories.data??[]).filter(t=>!t.configuration?.archived).map(t=><option key={t.territoryId} value={t.territoryId}>{t.configuration?.name}</option>)}
            </SelectField>
          </>:<p>Коммерческая атрибуция рассчитывается автоматически по текущему ответственному и действующим назначениям. Ручная корректировка доступна администратору.</p>}
          {closeCredit&&<><p>Сотрудник: {closeCredit.response.creditedActor??"Не распределён"}</p>
            <p>Команда: {closeCredit.response.creditedTeam?.name??"Не распределена"} · территория: {closeCredit.response.creditedTerritory?.name??"Не распределена"}</p></>}
          <Button type="button" variant="secondary" disabled={creditPreview.busy}
            onClick={()=>void creditPreview.reload().catch(()=>{})}>Обновить атрибуцию</Button>
        </section>
      </>:editorMode==="reopen"?<>
        <p>Вернуть сделку в текущий активный этап воронки.</p>
        <TextField label="Причина повторного открытия" name="reason" required/>
        <p>Текущий ответственный: {ownerLabel(advance.owner,ownerChoices)}. Если он больше не может получать работу, выберите нового.</p>
        <SelectField label="Ответственный при повторном открытии" name="reopenOwner" defaultValue="">
          <option value="">Сохранить действующего ответственного</option>
          {ownerChoices.filter(c=>c.eligible).map(c=><option value={c.value} key={c.value}>{c.label}</option>)}
        </SelectField>
      </>:<>
        {editCapabilities?.manageOpportunityTeam&&transferPipelines.length>0&&<SelectField label="Целевая воронка" value={transferPipelineId}
          onChange={event=>{setTransferPipelineId(event.target.value);mutation.changed();}}>
          <option value="">Текущая воронка</option>
          {transferPipelines.map(p=><option key={p.pipelineId} value={p.pipelineId}>{p.name}</option>)}
        </SelectField>}
        <SelectField key={transferPipelineId} label="Следующий этап" name="nextStage"
          defaultValue={nextStages.some(s=>s.stageId===droppedStageId)?droppedStageId:nextStages[0]?.stageId??""} required>
          {nextStages.map(stage=><option value={stage.stageId} key={stage.stageId}>
            {stage.name}</option>)}
        </SelectField>
        <TextField label="Причина перехода" name="transitionReason"/>
        <p>Причина обязательна при переносе в другую воронку, возврате к предыдущему этапу и при настроенном требовании для пропуска. Используйте код без пробелов, например customer.reconsidered.</p>
        {nextStages.length===0&&<p>Доступных переходов нет. Сделку можно завершить на текущем этапе.</p>}
      </>}
      {editorMode!=="reopen"&&!!sourceStage?.rules?.exitChecklist.length&&<fieldset>
        <legend>Обязательные пункты выхода из этапа</legend>
        {sourceStage.rules.exitChecklist.map(item=><label key={item.itemId}>
          <input type="checkbox" name={"stageChecklist:"+item.itemId} required/> {item.label}
        </label>)}
      </fieldset>}
      </FormGrid></fieldset>
        <Button type="submit" disabled={mutation.busy||mutation.pending||editorMode==="advance"&&nextStages.length===0||editorMode==="close"&&!creditReady}>
          {editorMode==="close"?"Завершить сделку":
             editorMode==="reopen"?"Открыть повторно":"Сохранить этап"}
        </Button>{" "}
        <Button variant="secondary" type="button" disabled={mutation.busy||mutation.pending} onClick={()=>{setEditorMode(null);setAdvance(undefined);mutation.changed();}}>Отмена</Button>
      </form>:<form ref={dealForm} key={selected?selected.dealId+selected.version:draftId} onChange={()=>{mutation.changed();setPreviewVisible(false);}} onSubmit={e=>{
        e.preventDefault();const data=new FormData(e.currentTarget);
        void mutation.runIntent(()=>{
          const currencyCode=field(data,"currency"),amountText=field(data,"amount");
          const commercial=!selected||editCapabilities?.editCommercial===true;
          const mode=selected?(commercial?field(data,"amountMode"):"keep"):"set";
          const amount=mode==="set"&&amountText?{
            minorUnits:minorUnits(amountText,currencyCode,currencyDefinitions),currencyCode
          }:undefined;
          const sourceValue=field(data,"probabilitySource");
          const source=!commercial||selected&&sourceValue==="keep"?undefined:enumValue(sourceValue,
            [ProbabilitySource.MANUAL,ProbabilitySource.STAGE_DEFAULT],"Источник вероятности");
          const forecastCategory=commercial?enumValue(field(data,"forecastCategory"),
            [ForecastCategory.PIPELINE,ForecastCategory.BEST_CASE,ForecastCategory.COMMIT,ForecastCategory.OMITTED],
            "Категория прогноза"):undefined;
          const owner=!selected||editCapabilities?.assignOwner?ownerWire(field(data,"dealOwner")):undefined;
          const common={...(owner?{owner}:{}),...(forecastCategory===undefined?{}:{forecastCategory}),...(source===ProbabilitySource.MANUAL?
            {probabilityBasisPoints:basisPoints(field(data,"probability"))}:{})};
          // A disabled native <select> is excluded from FormData while
          // Account/ContactPoint choices are loading. Keep the original
          // association on edit, rather than treating a pending read as Clear.
          // Rust crm-sales remains the authoritative contact/account validator.
          const contactField=data.get("primaryContactId");
          const contactId=typeof contactField==="string"?
            contactField:(selected?.primaryContactId??"");
          const expectedCloseDate=parseDate(field(data,"expectedCloseDate"));
          if(selected) {
            const dateBefore=inputDate(selected.expectedCloseDate);
            const dateNow=inputDate(expectedCloseDate);
            const contactPatch=contactId===selected.primaryContactId?{}:{
              primaryContactId:{operation:contactId?
                {case:"set" as const,value:contactId}:{case:"clear" as const,value:true}}
            };
            const datePatch=dateBefore===dateNow?{}:{
              expectedCloseDate:{operation:expectedCloseDate?
                {case:"set" as const,value:expectedCloseDate}:{case:"clear" as const,value:true}}
            };
            return prepareMutation(api.deals.updateDeal,{
              dealId:selected.dealId,
              name:{operation:{case:"set",value:field(data,"name")}},...common,
              ...(source===ProbabilitySource.STAGE_DEFAULT?{useStageProbability:true}:{}),
              ...contactPatch,...datePatch,
              ...(mode==="clear"?{amount:{operation:{case:"clear" as const,value:true}}}:
                mode==="set"?(amount?{amount:{operation:{case:"set" as const,value:amount}}}:
                  (()=>{throw Error("Введите сумму");})()):{}),
              precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
            },selected.dealId);
          }
          const stage=activePipeline?.stages.find(s=>s.stageId===field(data,"stageId"));
          if(!activePipeline||!stage||stage.archived)throw Error("Выберите существующий активный этап");
          const route=autoRouting?routingInput(data):undefined;
          const preview=routingPreview.data;
          if(route&&(!previewVisible||preview?.key!==route.key||!preview.response.expectedDecision))throw Error("Сначала проверьте автоматическое назначение");
          return prepareMutation(api.deals.createDeal,{
            dealId:draftId,name:field(data,"name"),accountId:field(data,"accountId"),
            stage:{pipelineId:activePipeline.pipelineId,stageId:stage.stageId,ordinal:stage.ordinal},
            ...(amount?{amount}:{}),...common,
            ...(route&&preview?{automaticRouting:{...(route.request.territoryId?{territoryId:route.request.territoryId}:{}),expectedDecision:preview.response.expectedDecision}}:{}),
            ...(contactId?{primaryContactId:contactId}:{}),
            ...(expectedCloseDate?{expectedCloseDate}:{}),
            precondition:{idempotencyKey:mutation.key}
          },draftId);
        },async()=>{setEditorMode(null);setSelected(undefined);setDraftId(newId());setDetailRevision(v=>v+1);await refreshSales();});
      }}><fieldset className={styles.intentFields} disabled={mutation.busy||mutation.pending}><FormGrid>
        <TextField label="Название сделки" name="name" defaultValue={selected?.name??""} required/>
        {!selected&&<>
          <AccountPicker value={formAccountId} onSelect={id=>{setFormAccountId(id);setPreviewVisible(false);}}/>
          <SelectField label="Этап" name="stageId" defaultValue={readyStage?.stageId??""} required>
            {activePipeline?.stages.filter(stage=>!stage.archived).map(stage=>
              <option value={stage.stageId} key={stage.stageId}>{stage.name}</option>)}
          </SelectField>
        </>}
        {(!selected||editCapabilities?.assignOwner)&&<SelectField label="Ответственный за сделку" name="dealOwner" defaultValue="" onChange={e=>{setAutoRouting(!selected&&e.target.value==="automatic");setPreviewVisible(false);}}>
          <option value="">{selected?"Оставить текущего ответственного":"Создатель — подписанный актор"}</option>
          {!selected&&<option value="automatic">Автоматическое распределение</option>}
          {ownerChoices.filter(c=>c.eligible).map(c=><option key={c.value} value={c.value}>{c.label}</option>)}
        </SelectField>}
        {!selected&&autoRouting&&<>
          <QueryNotice query={territories}/>
          <SelectField label="Территория маршрутизации" name="routingTerritory" disabled={territories.busy||!!territories.error}>
            <option value="">По портфелю клиента</option>
            {territories.data?.filter(t=>!t.configuration?.archived).map(t=><option key={t.territoryId} value={t.territoryId}>{t.configuration?.name}</option>)}
          </SelectField>
          <Button type="button" variant="secondary" disabled={routingPreview.busy||territories.busy||!!territories.error} onClick={()=>{
            const form=dealForm.current;if(!form)return;
            const data=new FormData(form);setPreviewVisible(false);
            void routingPreview.run(async signal=>{const {key,request}=routingInput(data);return {key,response:await api.deals.previewSalesRouting(request,{signal})};}).then(value=>setPreviewVisible(!!value));
          }}>Проверить распределение</Button>
          {routingPreview.error&&<p role="alert">{routingPreview.error}</p>}
          {previewVisible&&routingPreview.data?.response.decision&&<RoutingExplanation decision={routingPreview.data.response.decision} choices={ownerChoices}/>}
        </>}
        <DealContactPicker key={selected?.dealId??formAccountId}
          accountId={selected?.accountId??formAccountId}
          initialContactId={selected?.primaryContactId??""}/>
        <TextField label="Ожидаемая дата закрытия" name="expectedCloseDate" type="date"
          defaultValue={inputDate(selected?.expectedCloseDate)}/>
        {(!selected||editCapabilities?.editCommercial)&&<>
        {selected&&<SelectField label="Изменение суммы" name="amountMode" defaultValue="keep">
          <option value="keep">Сохранить прежнюю</option><option value="set">Установить</option>
          <option value="clear">Убрать</option>
        </SelectField>}
        <TextField label="Сумма" name="amount" inputMode="decimal"
          defaultValue={selected?.amount?decimalUnits(selected.amount.minorUnits,selected.amount.currencyCode,currencyDefinitions):""}/>
        <SelectField label="Валюта" name="currency" defaultValue={selected?.amount?.currencyCode??"USD"}>
          {Array.from(currencyDefinitions.keys()).map(c=><option key={c} value={c}>{c}</option>)}
        </SelectField>
        <SelectField label="Источник вероятности" name="probabilitySource"
          value={probabilityChoice} onChange={e=>setProbabilityChoice(e.target.value)}>
          {selected&&<option value="keep">Сохранить текущую оценку</option>}
          <option value={ProbabilitySource.STAGE_DEFAULT}>По этапу (применить значение каталога)</option>
          <option value={ProbabilitySource.MANUAL}>Вручную</option>
        </SelectField>
        <TextField label="Вероятность, %" name="probability" inputMode="decimal"
          disabled={probabilityChoice!==String(ProbabilitySource.MANUAL)}
          defaultValue={selected?percent(selected.probabilityBasisPoints):"0"}
          required={probabilityChoice===String(ProbabilitySource.MANUAL)}/>
        <p>Значение этапа фиксируется при выборе и обновляется при переходе на новый этап.
          Изменение каталога не пересчитывает прежние оценки. Индивидуальная вероятность сохраняется при переходе.</p>
        <SelectField label="Категория прогноза" name="forecastCategory"
          defaultValue={selected?.forecastCategory??ForecastCategory.PIPELINE}>
          {[ForecastCategory.PIPELINE,ForecastCategory.BEST_CASE,ForecastCategory.COMMIT,ForecastCategory.OMITTED].map(category=>
            <option key={category} value={category}>{forecastCategoryText(category)}</option>)}
        </SelectField>
        </>}
      </FormGrid></fieldset>
        <Button type="submit" disabled={mutation.busy||mutation.pending}>Сохранить сделку</Button>{" "}
        {selected&&<Button variant="secondary" type="button" disabled={mutation.busy||mutation.pending} onClick={()=>{
          setEditorMode(null);setSelected(undefined);mutation.changed();
        }}>Отмена</Button>}
      </form>}
      {(mutation.pending||mutation.notice?.tone==="danger")&&<MutationNotice state={mutation}/>}
    </RecordPanel>
    {editorMode===null&&<MutationNotice state={mutation}/>}
  </>;
}

function exactMoney(minorUnits:bigint,currencyCode:string):NonNullable<QuoteChargeInput["amount"]> {
  return {$typeName:"crm.core.v2.ExactMoney",minorUnits,currencyCode};
}

type QuoteLineDraft={
  rowId:string;itemVersion:string;quantity:string;discount:string;
  configurationVersionId:string;selectedOptionIds:string;selectedBundleIds:string;
  taxMinor:string;feeMinor:string;taxChargeId:string;feeChargeId:string;
  taxLabel:string;feeLabel:string;
  taxSourceKind:QuoteChargeSourceKind;feeSourceKind:QuoteChargeSourceKind;
  taxSourceReference:string;feeSourceReference:string;
  taxSourceVersion:string;feeSourceVersion:string;
  taxEvidenceRef:string;feeEvidenceRef:string;
};
const emptyQuoteLine=():QuoteLineDraft=>({
  rowId:newId(),itemVersion:"",quantity:"1",discount:"0",
  configurationVersionId:"",selectedOptionIds:"",selectedBundleIds:"",
  taxMinor:"",feeMinor:"",taxChargeId:"",feeChargeId:"",taxLabel:"Налог",feeLabel:"Сбор",
  taxSourceKind:QuoteChargeSourceKind.GOVERNED_INPUT,feeSourceKind:QuoteChargeSourceKind.GOVERNED_INPUT,
  taxSourceReference:"governed-input",feeSourceReference:"governed-input",
  taxSourceVersion:"1",feeSourceVersion:"1",taxEvidenceRef:"",feeEvidenceRef:""
});

function quoteStatusLabel(status:QuoteStatus) {
  switch(status){
    case QuoteStatus.DRAFT:return "Черновик";
    case QuoteStatus.SUBMITTED:return "На согласовании";
    case QuoteStatus.APPROVED:return "Внутренне согласовано";
    case QuoteStatus.REJECTED:return "Отклонено";
    case QuoteStatus.ACCEPTED:return "Принято клиентом";
    case QuoteStatus.EXPIRED:return "Истекло";
    default:return "Не определено";
  }
}
const quoteStatuses=[QuoteStatus.DRAFT,QuoteStatus.SUBMITTED,QuoteStatus.APPROVED,QuoteStatus.REJECTED,QuoteStatus.ACCEPTED,QuoteStatus.EXPIRED] as const;

function QuoteQueueRows({quotes,board,render}:{quotes:Quote[];board:boolean;render:(quote:Quote)=>ReactNode}) {
  if(!board)return <div aria-label="Список предложений">{quotes.map(quote=><p key={quote.quoteId}>{render(quote)}</p>)}</div>;
  return <div className={styles.board} role="region" aria-label="Доска предложений" tabIndex={0}>
    {quoteStatuses.map(status=><section key={status} className={styles.boardColumn} aria-label={quoteStatusLabel(status)}>
      <h4>{quoteStatusLabel(status)}</h4>
      {quotes.filter(quote=>quote.effectiveStatus===status).map(quote=><p key={quote.quoteId}>{render(quote)}</p>)}
    </section>)}
  </div>;
}

function QuoteWorkQueue(){
  const membership=useQuery(useCallback(async signal=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=membership.data?.active===true&&membership.data.role===MemberRole.ADMIN;
  const [open,setOpen]=useState(false);
  const [status,setStatus]=useState<QuoteStatus|undefined>(QuoteStatus.SUBMITTED);
  const [cursor,setCursor]=useState("");
  const [board,setBoard]=useState(false);
  const [reviewableOnly,setReviewableOnly]=useState(false);
  const query=useQuery(useCallback(signal=>admin&&open?api.quotes.listQuotes({
    allDeals:true,reviewableOnly,...(status===undefined?{}:{status}),page:{pageSize:25,pageToken:cursor}
  },{signal}):Promise.resolve(undefined),[admin,open,status,cursor,reviewableOnly]));
  if(!admin)return null;
  return <section aria-label="Рабочая очередь предложений">
    <h2>Рабочая очередь предложений</h2>
    <Button variant="secondary" onClick={()=>setOpen(value=>!value)}>{open?"Скрыть очередь":"Открыть очередь"}</Button>
    {open&&<>
      <SelectField label="Состояние предложений в очереди" value={status??""} onChange={event=>{
        setStatus(quoteStatuses.find(value=>String(value)===event.target.value));setReviewableOnly(false);setCursor("");
      }}>
        <option value="">Все состояния</option>
        {quoteStatuses.map(value=><option key={value} value={value}>{quoteStatusLabel(value)}</option>)}
      </SelectField>
      <label><input type="checkbox" checked={reviewableOnly} onChange={event=>{setReviewableOnly(event.target.checked);if(event.target.checked)setStatus(QuoteStatus.SUBMITTED);setCursor("");}}/> Только доступные мне на согласование</label>
      <Button variant="secondary" onClick={()=>setBoard(value=>!value)}>{board?"Список очереди":"Доска очереди"}</Button>
      <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload().catch(()=>{})}>Обновить очередь</Button>
      <QueryNotice query={query}/>
      <p>Оба представления используют одну страницу и фактический статус предложений. Истечение срока не изменяет историю записи.</p>
      <QuoteQueueRows quotes={query.data?.quotes??[]} board={board} render={quote=><>
        <a href={dealHref(quote.dealId,quote.quoteId)}>{quote.quoteId}</a> · {quoteStatusLabel(quote.effectiveStatus)} · редакция {quote.revision.toString()} · {dateText(quote.expiresAt)}
      </>}/>
      {query.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}>Следующая страница очереди</Button>}
      {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница очереди</Button>}
    </>}
  </section>;
}
function marginAssessmentText(value:MarginAssessment){
  switch(value){
    case MarginAssessment.COMPLIANT:return "Маржа соответствует установленному порогу.";
    case MarginAssessment.BELOW_THRESHOLD:return "Маржа ниже порога — требуется согласование исключения.";
    case MarginAssessment.UNKNOWN_COST:return "Неполная экономика: себестоимость неизвестна — требуется согласование исключения.";
    case MarginAssessment.ZERO_REVENUE:return "Маржа в процентах не определена при нулевой выручке — требуется согласование исключения.";
    case MarginAssessment.NO_RULE:return "Порог маржи не установлен — требуется согласование исключения.";
    default:return "Оценка маржи не получена.";
  }
}
function QuoteSnapshot({quote}:{quote:Quote}) {
  const c=quote.calculation;
  if(!c)return <p>Расчёт не получен.</p>;
  // Formatting only. Exact totals, rounding and discount amounts are supplied by Rust.
  const currencies=new Map([[c.currencyCode,c.currencyPrecision]]);
  return <div>
    <p>Редакция {quote.revision.toString()}, версия {quote.version.toString()} · {quoteStatusLabel(quote.status)}
      {quote.effectiveStatus!==quote.status&&" · Фактически: "+quoteStatusLabel(quote.effectiveStatus)}</p>
    <p><a href={documentsHref(c.lines[0]?.customerAccountId??"",{kind:"quote",id:quote.quoteId})}>Документы предложения</a></p>
    <p>Автор: {quote.author} · Действует до: {dateText(quote.expiresAt)}</p>
    <p>До скидки: {moneyText(c.grossAmount,currencies)} · Скидка: {moneyText(c.discountAmount,currencies)} · Начисления: {moneyText(c.chargesAmount,currencies)} · Итого: <strong>{moneyText(c.netAmount,currencies)}</strong></p>
    <p>Налог: {moneyText(c.taxAmount,currencies)} · Сборы: {moneyText(c.feeAmount,currencies)}</p>
    <p>Точность: {c.currencyPrecision}. Округление: {c.rounding}. Политика {c.approvalPolicyVersion.toString()}; порог {c.reviewAboveBps} bps, предел {c.maximumDiscountBps} bps.</p>
    <p>{c.reviewRequired?"Требуется согласование исключения.":"Нет исключений по проверенным порогам."} {c.discountReviewRequired?"Скидка превышает допустимый порог без исключения.":""} {c.taxesIncluded?"Налоги включены в итог как явные суммы.":"Налоговые начисления не заданы."} Независимое внутреннее согласование обязательно.</p>
    <section aria-label="Экономика предложения">
      <h4>Экономика предложения</h4>
      {c.economics?<>
        <p>Расчётная валовая маржа, не фактическая прибыль. Выручка строк после скидки, без отдельных налогов и сборов.</p>
        <p>Выручка для маржи: {moneyText(c.economics.revenueAmount,currencies)}</p>
        <p>Себестоимость: {c.economics.costAmount?moneyText(c.economics.costAmount,currencies):"неполная"}</p>
        <p>Валовая маржа: {moneyText(c.economics.grossMarginAmount,currencies)} · {c.economics.marginPercent===undefined?"процент не определён":c.economics.marginPercent+" %"}</p>
        <p>Правило прайс-листа v{c.economics.priceBookVersionNumber.toString()} ({c.economics.priceBookVersionId}); минимальная маржа: {c.economics.minimumMarginBps===undefined?"не задана":c.economics.minimumMarginBps+" bps"}</p>
        <p>{marginAssessmentText(c.economics.assessment)}</p>
      </>:<p>Историческая редакция: себестоимость и маржа не были зафиксированы.</p>}
    </section>
    {c.lines.map((line,index)=><details key={line.catalogItemVersionId+":"+index}>
      <summary>{line.itemName} · {line.quantity} {line.unit} · {moneyText(line.netAmount,currencies)}</summary>
      <p>Цена: {moneyText(line.unitAmount,currencies)}; до скидки: {moneyText(line.grossAmount,currencies)}; скидка: {line.discountBps} bps ({moneyText(line.discountAmount,currencies)}); начисления: {moneyText(line.chargeAmount,currencies)}; итого по строке: {moneyText(line.totalAmount,currencies)}</p>
      <p>Catalog: {line.catalogItemId} / {line.catalogItemVersionId}; Price Book: {line.priceBookId} / {line.priceBookVersionId}; Price Entry: {line.priceEntryId}</p>
      {line.configuration&&<p>Конфигурация: {line.configuration.configurationId} · {line.configuration.configurationVersionId} · товар {line.configuration.catalogItemVersionId}; опции: {line.configuration.selectedOptions.map(option=>option.optionLabel).join(", ")||"нет"}; bundles: {line.configuration.selectedBundleIds.join(", ")||"нет"}</p>}
      {line.charges.map(charge=><p key={charge.chargeId}>Начисление {charge.kind===QuoteChargeKind.TAX?"налог":"сбор"} «{charge.label}»: {moneyText(charge.amount,currencies)} · источник {charge.sourceReference} v{charge.sourceVersion.toString()} · доказательство {charge.evidenceRef} · {charge.roundingPolicy}</p>)}
      {c.economics?.lines[index]?.cost?<p>Себестоимость строки: {moneyText(c.economics.lines[index]?.costAmount,currencies)} · маржа: {moneyText(c.economics.lines[index]?.grossMarginAmount,currencies)} · единица: {moneyText(c.economics.lines[index]?.cost?.unitAmount,currencies)} / {line.unit} · источник: {c.economics.lines[index]?.cost?.sourceReference} · версия: {c.economics.lines[index]?.cost?.catalogItemVersionId} · {dateText(c.economics.lines[index]?.cost?.effectiveFrom)} — {c.economics.lines[index]?.cost?.effectiveTo?dateText(c.economics.lines[index]?.cost?.effectiveTo):"без окончания"}</p>:<p>Себестоимость строки неизвестна.</p>}
      {line.promotion&&<p>Промоцена: {line.promotion.sourceReference} · v{line.promotion.sourceVersion.toString()}</p>}
      <p>{line.matchExplanation}</p>
    </details>)}
    {quote.rejectionReason&&<p>Причина отклонения: {quote.rejectionReason}</p>}
    {quote.buyerDeclined&&<p>Покупатель отклонил эту редакцию.</p>}
    {quote.acceptance&&<p>Доказательство принятия: {quote.acceptance.source} · {quote.acceptance.evidenceRef} · {dateText(quote.acceptance.occurredAt)} · Записал: {quote.acceptance.recordedBy}</p>}
    {quote.sourceQuoteId&&<p>Источник копии: {quote.sourceQuoteId}, редакция {quote.sourceRevision?.toString()}</p>}
  </div>;
}

function QuotePanel({dealId,initialQuoteId,choices}:{dealId:string;initialQuoteId:string;choices:ReturnType<typeof ownerChoices>}) {
  const [quoteBoard,setQuoteBoard]=useState(false);
  const [cursor,setCursor]=useState("");
  const [historyCursor,setHistoryCursor]=useState("");
  const [selectedId,setSelectedId]=useState(initialQuoteId);
  const [mode,setMode]=useState<"create"|"revise"|null>(null);
  const [bookVersion,setBookVersion]=useState("");
  const [itemSearch,setItemSearch]=useState("");
  const [bookSearch,setBookSearch]=useState("");
  const [itemCursor,setItemCursor]=useState("");
  const [bookCursor,setBookCursor]=useState("");
  const [chosenItems,setChosenItems]=useState<CatalogItem[]>([]);
  const [chosenBook,setChosenBook]=useState<PriceBook>();
  const [configurationCursors,setConfigurationCursors]=useState<Record<string,string>>({});
  const [currency,setCurrency]=useState("USD");
  const [expiry,setExpiry]=useState("");
  const [lines,setLines]=useState<QuoteLineDraft[]>([emptyQuoteLine()]);
  const [configurationsByItem,setConfigurationsByItem]=useState<Record<string,CatalogConfiguration[]>>({});
  const [configurationValidations,setConfigurationValidations]=useState<Record<string,ConfigurationValidation>>({});
  const [segment,setSegment]=useState("");
  const [channel,setChannel]=useState("");
  const [reason,setReason]=useState("");
  const [source,setSource]=useState("");
  const [evidence,setEvidence]=useState("");
  const [acceptedAt,setAcceptedAt]=useState("");
  const [cloneExpiry,setCloneExpiry]=useState("");
  const [cloneRevision,setCloneRevision]=useState("");
  const [before,setBefore]=useState("");
  const [after,setAfter]=useState("");
  const quotes=useQuery(useCallback(signal=>api.quotes.listQuotes({dealId,page:{pageSize:25,pageToken:cursor}},{signal}),[dealId,cursor]));
  const detail=useQuery(useCallback(async signal=>{
    if(!selectedId)return undefined;
    const value=await api.quotes.getQuote({quoteId:selectedId},{signal});
    if(value.quote?.dealId!==dealId)throw Error("Предложение не относится к этой сделке");
    return value;
  },[selectedId,dealId]));
  const selectedQuote=detail.data?.quote;
  const q=selectedQuote&&selectedQuote.quoteId===selectedId&&selectedQuote.dealId===dealId?selectedQuote:undefined;
  const currentQuote=!!q;
  const history=useQuery(useCallback(async signal=>currentQuote?api.quotes.listQuoteHistory({quoteId:selectedId,page:{pageSize:50,pageToken:historyCursor}},{signal}):undefined,[currentQuote,selectedId,historyCursor]));
  const itemPage=useQuery(useCallback(signal=>api.catalog.listCatalogItems({
    page:{pageSize:100,pageToken:itemCursor},lifecycle:CatalogLifecycle.ACTIVE,search:itemSearch
  },{signal}),[itemCursor,itemSearch]));
  const bookPage=useQuery(useCallback(signal=>api.catalog.listPriceBooks({
    page:{pageSize:100,pageToken:bookCursor},search:bookSearch
  },{signal}),[bookCursor,bookSearch]));
  const comparison=useReadAction<Awaited<ReturnType<typeof api.quotes.compareQuoteRevisions>>>();
  const revisionCalculation=mode==="revise"?q?.calculation:undefined;
  const revisionCatalog=useQuery(useCallback(async signal=>{
    if(!revisionCalculation)return undefined;
    const refs=new Map(revisionCalculation.lines.map(line=>[line.catalogItemVersionId,line]));
    const items=await Promise.all([...refs.values()].map(async line=>
      (await api.catalog.getCatalogItem({itemId:line.catalogItemId,versionId:line.catalogItemVersionId},{signal})).item));
    const first=revisionCalculation.lines[0];
    const book=first?(await api.catalog.getPriceBook({
      priceBookId:first.priceBookId,versionId:first.priceBookVersionId
    },{signal})).priceBook:undefined;
    return {items:items.filter((item):item is CatalogItem=>!!item),book};
  },[revisionCalculation]));
  const refresh=async()=>{
    await quotes.reload();
    if(selectedId){await detail.reload();await history.reload();}
  };
  const mutation=useMutation({
    storageKey:"crm.quote.pending."+dealId,
    lookup:async(marker,signal)=>(await api.quotes.getQuote({quoteId:marker.resourceId,receiptIdempotencyKey:marker.key},{signal})).confirmedMutation,
    refresh:async marker=>{setSelectedId(marker.resourceId);await refresh();}
  });
  const blocked=mutation.busy||mutation.pending;
  const canWrite=!!quotes.data?.canMutate&&!quotes.stale;
  const availableItems=[...new Map([
    ...(revisionCatalog.data?.items??[]),...chosenItems.filter(item=>lines.some(line=>line.itemVersion===item.versionId)),...(itemPage.data?.items??[])
  ].filter(item=>item.publishedAt&&item.lifecycle===CatalogLifecycle.ACTIVE).map(item=>[item.versionId,item])).values()];
  const availableBooks=[...new Map([
    ...(revisionCatalog.data?.book?[revisionCatalog.data.book]:[]),...(chosenBook?[chosenBook]:[]),...(bookPage.data?.priceBooks??[])
  ].filter(book=>book.publishedAt).map(book=>[book.versionId,book])).values()];
  const loadConfigurations=useCallback(async(itemId:string,cursor="")=>{
    const page=await api.catalog.listCatalogConfigurations({itemId,page:{pageSize:100,pageToken:cursor}});
    setConfigurationsByItem(old=>({...old,[itemId]:[...new Map([
      ...(cursor?old[itemId]??[]:[]),...page.configurations
    ].map(value=>[value.versionId,value])).values()]}));
    setConfigurationCursors(old=>({...old,[itemId]:page.pageInfo?.nextPageToken??""}));
  },[]);
  function selectQuote(id:string){
    setSelectedId(id);setHistoryCursor("");setBefore("");setAfter("");setCloneRevision("");setMode(null);
    setConfigurationValidations({});
    mutation.changed();
  }
  function edit(next:"create"|"revise"){
    setChosenItems([]);setChosenBook(undefined);
    setItemSearch("");setBookSearch("");setItemCursor("");setBookCursor("");
    if(next==="revise"&&q?.calculation){
      const c=q.calculation;
      setBookVersion(c.lines[0]?.priceBookVersionId??"");setCurrency(c.currencyCode);
      setLines(c.lines.map(l=>{
        const tax=l.charges.find(charge=>charge.kind===QuoteChargeKind.TAX);
        const fee=l.charges.find(charge=>charge.kind===QuoteChargeKind.FEE);
        return {
          rowId:newId(),itemVersion:l.catalogItemVersionId,quantity:l.quantity,discount:String(l.discountBps),
          configurationVersionId:l.configuration?.configurationVersionId??"",
          selectedOptionIds:l.configuration?.selectedOptionIds.join(",")??"",
          selectedBundleIds:l.configuration?.selectedBundleIds.join(",")??"",
          taxMinor:tax?.amount?.minorUnits.toString()??"",feeMinor:fee?.amount?.minorUnits.toString()??"",
          taxChargeId:tax?.chargeId??"",feeChargeId:fee?.chargeId??"",
          taxLabel:tax?.label??"Налог",feeLabel:fee?.label??"Сбор",
          taxSourceKind:tax?.sourceKind??QuoteChargeSourceKind.GOVERNED_INPUT,
          feeSourceKind:fee?.sourceKind??QuoteChargeSourceKind.GOVERNED_INPUT,
          taxSourceReference:tax?.sourceReference??"governed-input",
          feeSourceReference:fee?.sourceReference??"governed-input",
          taxSourceVersion:tax?.sourceVersion.toString()??"1",
          feeSourceVersion:fee?.sourceVersion.toString()??"1",
          taxEvidenceRef:tax?.evidenceRef??"",feeEvidenceRef:fee?.evidenceRef??""
        };
      }));
      for(const itemId of new Set(c.lines.map(line=>line.catalogItemId))){
        void loadConfigurations(itemId).catch(mutation.reportError);
      }
      setSegment(c.lines[0]?.segmentId??"");setChannel(c.lines[0]?.channelId??"");
    }else{
      setBookVersion("");setCurrency("USD");setLines([emptyQuoteLine()]);setSegment("");setChannel("");
    }
    setConfigurationValidations({});
    setExpiry("");setMode(next);mutation.changed();
  }
  function patchLine(index:number,patch:Partial<QuoteLineDraft>){
    const current=lines[index];
    const itemVersionChanged=!!current&&patch.itemVersion!==undefined&&patch.itemVersion!==current.itemVersion;
    const appliedPatch=itemVersionChanged
      ?{...patch,configurationVersionId:"",selectedOptionIds:"",selectedBundleIds:""}
      :patch;
    setLines(old=>old.map((line,i)=>i===index?{...line,...appliedPatch}:line));mutation.changed();
    if(current&&(appliedPatch.itemVersion!==undefined||appliedPatch.configurationVersionId!==undefined
      ||appliedPatch.selectedOptionIds!==undefined||appliedPatch.selectedBundleIds!==undefined)){
      setConfigurationValidations(old=>{const next={...old};delete next[current.rowId];return next;});
    }
    if(patch.itemVersion){
      const item=availableItems.find(value=>value.versionId===patch.itemVersion);
      if(item){
        setChosenItems(old=>[...old.filter(value=>value.versionId!==item.versionId),item]);
        void loadConfigurations(item.itemId).catch(mutation.reportError);
      }
    }
  }
  async function validateLineConfiguration(index:number){
    const line=lines[index];
    if(!line)return;
    const item=availableItems.find(value=>value.versionId===line.itemVersion);
    const configuration=(configurationsByItem[item?.itemId??""]??[])
      .find(value=>value.versionId===line.configurationVersionId&&!!value.publishedAt
        &&value.itemVersionId===item?.versionId);
    if(!configuration){mutation.reportError(Error("Выберите опубликованную конфигурацию для точной версии позиции."));return;}
    try{
      const result=await api.catalog.validateCatalogConfiguration({
        configurationId:configuration.configurationId,versionId:configuration.versionId,
        selection:{
          optionIds:line.selectedOptionIds.split(",").map(value=>value.trim()).filter(Boolean),
          bundleIds:line.selectedBundleIds.split(",").map(value=>value.trim()).filter(Boolean)
        }
      });
      if(!result.validation)throw Error("Сервис не вернул результат проверки конфигурации.");
      setConfigurationValidations(old=>({...old,[line.rowId]:result.validation!}));
      mutation.changed();
    }catch(error){mutation.reportError(error);}
  }
  async function saveDraft(){
    if(!mode||!canWrite||blocked)return;
    if(itemPage.busy||bookPage.busy||itemPage.error||bookPage.error||(mode==="revise"&&(revisionCatalog.busy||revisionCatalog.error))){
      mutation.reportError(Error("Дождитесь подтверждённой загрузки каталога."));
      return;
    }
    const book=availableBooks.find(b=>b.versionId===bookVersion);
    if(!book){mutation.reportError(Error("Выберите опубликованную версию прайс-листа."));return;}
    try{
      const expiresAt=timestamp(expiry);
      if(!expiresAt)throw Error("Укажите срок действия.");
      const draft={priceBookId:book.priceBookId,priceBookVersionId:book.versionId,currencyCode:currency,
        expiresAt,segmentId:segment||undefined,channelId:channel||undefined,
        lines:lines.map(l=>{
          const item=availableItems.find(i=>i.versionId===l.itemVersion);
          if(!item)throw Error("Выберите опубликованную версию товара или услуги.");
          if(!/^\d{1,5}$/.test(l.discount))throw Error("Скидка должна быть целым числом bps.");
          const configuration=l.configurationVersionId
             ?(configurationsByItem[item.itemId]??[]).find(value=>value.versionId===l.configurationVersionId
               &&value.itemVersionId===item.versionId&&!!value.publishedAt)
             :undefined;
           if(l.configurationVersionId&&!configuration)
             throw Error("Выберите опубликованную конфигурацию, привязанную к точной версии позиции.");
           if(configuration&&!configurationValidations[l.rowId]?.valid)
             throw Error("Сначала проверьте конфигурацию и устраните все конфликты.");
           const optionIds=l.selectedOptionIds.split(",").map(value=>value.trim()).filter(Boolean);
           const bundleIds=l.selectedBundleIds.split(",").map(value=>value.trim()).filter(Boolean);
           if(!configuration&&(optionIds.length||bundleIds.length))
             throw Error("Выберите опубликованную конфигурацию перед указанием опций.");
           const charges:QuoteChargeInput[]=[];
           const addCharge=(amount:string,kind:QuoteChargeKind,label:string,chargeId:string,
             sourceKind:QuoteChargeSourceKind,sourceReference:string,sourceVersion:string,evidenceRef:string)=>{
             if(!amount.trim())return;
             if(!/^(0|[1-9][0-9]*)$/.test(amount))throw Error("Начисление должно быть целым числом minor units.");
             if(!sourceReference.trim()||!evidenceRef.trim()||!/^\d+$/.test(sourceVersion)||BigInt(sourceVersion)<1n)
               throw Error("Для каждого начисления обязательны источник, версия и доказательство.");
             charges.push({
               $typeName:"crm.sales.v2.QuoteChargeInput",
               chargeId:chargeId||newId(),label:label.trim()||(kind===QuoteChargeKind.TAX?"Налог":"Сбор"),
               kind,amount:exactMoney(BigInt(amount),currency.trim().toUpperCase()),
               sourceKind,sourceReference:sourceReference.trim(),
               sourceVersion:BigInt(sourceVersion),evidenceRef:evidenceRef.trim(),
               roundingPolicy:"EXACT_MINOR_UNITS_V1"
             });
           };
           addCharge(l.taxMinor,QuoteChargeKind.TAX,l.taxLabel,l.taxChargeId,
             l.taxSourceKind,l.taxSourceReference,l.taxSourceVersion,l.taxEvidenceRef);
           addCharge(l.feeMinor,QuoteChargeKind.FEE,l.feeLabel,l.feeChargeId,
             l.feeSourceKind,l.feeSourceReference,l.feeSourceVersion,l.feeEvidenceRef);
           return {
             catalogItemId:item.itemId,catalogItemVersionId:item.versionId,quantity:l.quantity,
             discountBps:Number(l.discount),...(configuration?{
               configurationId:configuration.configurationId,configurationVersionId:configuration.versionId,
               selectedOptionIds:optionIds,selectedBundleIds:bundleIds
             }:{}),charges
           };
        })};
      if(mode==="create"){
        const quoteId=newId();
        await mutation.runIntent(()=>prepareMutation(api.quotes.createQuote,{quoteId,dealId,draft,precondition:{idempotencyKey:mutation.key}},quoteId),async()=>{setSelectedId(quoteId);setMode(null);await quotes.reload();});
      }else if(q){
        const quoteId=q.quoteId;
        await mutation.runIntent(()=>prepareMutation(api.quotes.reviseQuote,{quoteId,draft,precondition:{idempotencyKey:mutation.key,expectedVersion:q.version}},quoteId),async()=>{setMode(null);await refresh();});
      }
    }catch(error){mutation.reportError(error);}
  }
  async function cloneQuote(){
    if(!q)return;
    const expiresAt=timestamp(cloneExpiry);
    if(!expiresAt){mutation.reportError(Error("Укажите срок действия копии."));return;}
    try{
      const quoteId=newId();
      await mutation.runIntent(()=>prepareMutation(api.quotes.cloneQuote,{
        quoteId,sourceQuoteId:q.quoteId,sourceRevision:cloneRevision?BigInt(cloneRevision):q.revision,expiresAt,
        precondition:{idempotencyKey:mutation.key}
      },quoteId),async()=>{setSelectedId(quoteId);setCloneRevision("");await quotes.reload();});
    }catch(error){mutation.reportError(error);}
  }
  async function transition(action:"submit"|"approve"|"reject"|"accept"|"expire"){
    if(!q||blocked)return;
    const quoteId=q.quoteId,precondition={idempotencyKey:mutation.key,expectedVersion:q.version};
    try{
      switch(action){
        case "submit":await mutation.runIntent(()=>prepareMutation(api.quotes.submitQuote,{quoteId,precondition},quoteId),refresh);break;
        case "approve":await mutation.runIntent(()=>prepareMutation(api.quotes.approveQuote,{quoteId,precondition},quoteId),refresh);break;
        case "reject":await mutation.runIntent(()=>prepareMutation(api.quotes.rejectQuote,{quoteId,reason,precondition},quoteId),refresh);break;
        case "accept":{
          const occurredAt=timestamp(acceptedAt);
          if(!occurredAt)throw Error("Укажите время принятия клиентом.");
          await mutation.runIntent(()=>prepareMutation(api.quotes.recordCustomerAcceptance,{quoteId,source,evidenceRef:evidence,occurredAt,precondition},quoteId),refresh);break;
        }
        case "expire":await mutation.runIntent(()=>prepareMutation(api.quotes.expireQuote,{quoteId,precondition},quoteId),refresh);break;
      }
    }catch(error){mutation.reportError(error);}
  }
  const actions=detail.stale?undefined:q?.actions;
  const quoteAccount=q?.calculation?.lines[0]?.customerAccountId;
  return <section aria-label="Коммерческие предложения">
    <h2>Коммерческие предложения</h2>
    <QueryNotice query={quotes}/>
    <Button variant="secondary" disabled={blocked} onClick={()=>void quotes.reload().catch(()=>{})}>Обновить предложения</Button>{" "}
    {canWrite&&<Button disabled={blocked} onClick={()=>edit("create")}>Создать предложение</Button>}
    <Button variant="secondary" disabled={blocked} onClick={()=>setQuoteBoard(value=>!value)}>{quoteBoard?"Список предложений":"Доска предложений"}</Button>
    <QuoteQueueRows quotes={quotes.data?.quotes??[]} board={quoteBoard} render={quote=>
      <Button variant="secondary" disabled={blocked} onClick={()=>selectQuote(quote.quoteId)}>
        {quote.quoteId} · {quoteStatusLabel(quote.effectiveStatus)} · редакция {quote.revision.toString()}
      </Button>}/>
    {quotes.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={blocked} onClick={()=>setCursor(quotes.data?.pageInfo?.nextPageToken??"")}>Следующие предложения</Button>}
    {cursor&&<Button variant="secondary" disabled={blocked} onClick={()=>setCursor("")}>Первая страница</Button>}
    {mode&&canWrite&&<form onSubmit={event=>{event.preventDefault();void saveDraft();}}>
      <h3>{mode==="create"?"Новое предложение":"Новая редакция предложения"}</h3>
      <QueryNotice query={itemPage}/><QueryNotice query={bookPage}/>
      {mode==="revise"&&<QueryNotice query={revisionCatalog}/>}
      <fieldset disabled={blocked}><FormGrid>
        <SearchField label="Поиск прайс-листа предложения" submitted={bookSearch} onSearch={value=>{setBookSearch(value);setBookCursor("");}}/>
        {bookCursor&&<Button type="button" variant="secondary" disabled={bookPage.busy} onClick={()=>setBookCursor("")}>Первая страница прайс-листов</Button>}
        {bookPage.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" disabled={bookPage.busy} onClick={()=>setBookCursor(bookPage.data?.pageInfo?.nextPageToken??"")}>Следующая страница прайс-листов</Button>}
        <SelectField label="Версия прайс-листа" value={bookVersion} onChange={e=>{
          setBookVersion(e.target.value);setChosenBook(availableBooks.find(book=>book.versionId===e.target.value));mutation.changed();
        }} disabled={bookPage.busy||!!bookPage.error} required>
          <option value="">Выберите версию</option>
          {availableBooks.map(b=><option key={b.versionId} value={b.versionId}>{b.name} · {b.versionNumber.toString()} · {b.versionId}</option>)}
        </SelectField>
        <p>Минимальная маржа выбранной версии: {availableBooks.find(b=>b.versionId===bookVersion)?.minimumMarginBps??"не задана"} bps. Экономику рассчитывает сервер при сохранении.</p>
        <TextField label="Валюта предложения" value={currency} onChange={e=>{setCurrency(e.target.value);mutation.changed();}} required/>
        <TextField label="Срок действия предложения" type="datetime-local" value={expiry} onChange={e=>{setExpiry(e.target.value);mutation.changed();}} required/>
        <TextField label="Сегмент (необязательно)" value={segment} onChange={e=>{setSegment(e.target.value);mutation.changed();}}/>
        <TextField label="Канал (необязательно)" value={channel} onChange={e=>{setChannel(e.target.value);mutation.changed();}}/>
        <SearchField label="Поиск позиции предложения" submitted={itemSearch} onSearch={value=>{setItemSearch(value);setItemCursor("");}}/>
        {itemCursor&&<Button type="button" variant="secondary" disabled={itemPage.busy} onClick={()=>setItemCursor("")}>Первая страница позиций</Button>}
        {itemPage.data?.pageInfo?.nextPageToken&&<Button type="button" variant="secondary" disabled={itemPage.busy} onClick={()=>setItemCursor(itemPage.data?.pageInfo?.nextPageToken??"")}>Следующая страница позиций</Button>}
        {lines.map((line,index)=>{
          const item=availableItems.find(value=>value.versionId===line.itemVersion);
          const selectedConfiguration=(configurationsByItem[item?.itemId??""]??[])
            .find(value=>value.versionId===line.configurationVersionId&&!!value.publishedAt
              &&value.itemVersionId===item?.versionId);
          const selectedOptionIds=line.selectedOptionIds.split(",").map(value=>value.trim()).filter(Boolean);
          const selectedBundleIds=line.selectedBundleIds.split(",").map(value=>value.trim()).filter(Boolean);
          const validation=configurationValidations[line.rowId];
          return <div key={line.rowId}>
          <SelectField label={"Позиция каталога "+(index+1)} value={line.itemVersion} onChange={e=>patchLine(index,{itemVersion:e.target.value})} disabled={itemPage.busy||!!itemPage.error} required>
            <option value="">Выберите товар или услугу</option>
            {availableItems.map(item=><option key={item.versionId} value={item.versionId}>{item.name} · {item.versionNumber.toString()} · {item.versionId}</option>)}
          </SelectField>
          <TextField label={"Количество "+(index+1)} value={line.quantity} onChange={e=>patchLine(index,{quantity:e.target.value})} required/>
          <TextField label={"Скидка bps "+(index+1)} value={line.discount} onChange={e=>patchLine(index,{discount:e.target.value})} required/>
          <SelectField label={"Конфигурация "+(index+1)} value={line.configurationVersionId}
            onChange={e=>patchLine(index,{configurationVersionId:e.target.value})}>
            <option value="">Без конфигурации</option>
            {(configurationsByItem[availableItems.find(item=>item.versionId===line.itemVersion)?.itemId??""]??[])
              .filter(configuration=>configuration.publishedAt&&configuration.itemVersionId===line.itemVersion)
              .map(configuration=><option key={configuration.versionId} value={configuration.versionId}>
                {configuration.configurationId} · v{configuration.versionNumber.toString()} · {configuration.publishedAt?"опубликована":"черновик"}
              </option>)}
          </SelectField>
          {item&&configurationCursors[item.itemId]&&<Button type="button" variant="secondary" onClick={()=>void loadConfigurations(item.itemId,configurationCursors[item.itemId]).catch(mutation.reportError)}>Другие конфигурации позиции {index+1}</Button>}
          {selectedConfiguration?.optionGroups.map(group=>{
             const groupOptionIds=new Set(group.options.map(option=>option.optionId));
             const selectedInGroup=selectedOptionIds.filter(optionId=>groupOptionIds.has(optionId));
             const updateGroup=(optionId:string,checked:boolean)=>{
               const other=selectedOptionIds.filter(value=>!groupOptionIds.has(value));
               const next=group.maximumSelections===1
                 ?(optionId?[...other,optionId]:other)
                 :(checked?[...selectedOptionIds,optionId]:selectedOptionIds.filter(value=>value!==optionId));
               patchLine(index,{selectedOptionIds:[...new Set(next)].join(",")});
             };
             return <div key={group.groupId}>
               <p>{group.label} · выберите от {group.minimumSelections} до {group.maximumSelections}</p>
               {group.maximumSelections===1
                 ?<label>{group.label}
                   <select aria-label={"Опции "+group.label+" "+(index+1)} value={selectedInGroup[0]??""}
                     onChange={event=>updateGroup(event.target.value,true)}>
                     <option value="">Не выбрано</option>
                     {group.options.map(option=><option key={option.optionId} value={option.optionId}>{option.label}</option>)}
                   </select>
                 </label>
                 :<div>{group.options.map(option=><label key={option.optionId}>
                   <input type="checkbox" aria-label={"Опция "+option.label+" "+(index+1)}
                     checked={selectedOptionIds.includes(option.optionId)}
                     onChange={event=>updateGroup(option.optionId,event.target.checked)}/>
                   {option.label}
                 </label>)}</div>}
               {group.options.filter(option=>selectedOptionIds.includes(option.optionId)).map(option=>
                 <small key={option.optionId}>
                   {option.requiredOptionIds.length>0&&"Требует: "+option.requiredOptionIds.join(", ")+". "}
                   {option.incompatibleOptionIds.length>0&&"Несовместимо: "+option.incompatibleOptionIds.join(", ")}
                 </small>
               )}
             </div>;
           })}
           {selectedConfiguration&&<div>
             <p>Пакеты</p>
             {selectedConfiguration.bundles.map(bundle=><label key={bundle.bundleId}>
               <input type="checkbox" aria-label={"Bundle "+bundle.label+" "+(index+1)}
                 checked={selectedBundleIds.includes(bundle.bundleId)}
                 onChange={event=>{
                   const next=event.target.checked?[...selectedBundleIds,bundle.bundleId]
                     :selectedBundleIds.filter(value=>value!==bundle.bundleId);
                   patchLine(index,{selectedBundleIds:[...new Set(next)].join(",")});
                 }}/>
               {bundle.label}
             </label>)}
           </div>}
           <Button type="button" variant="secondary" disabled={!selectedConfiguration||blocked}
             onClick={()=>void validateLineConfiguration(index)}>Проверить конфигурацию {index+1}</Button>
           {validation&&<div>
             <p>{validation.valid?"Конфигурация допустима":"Найдены конфликты"} · версия {validation.snapshot?.configurationVersionId??line.configurationVersionId}</p>
             {!validation.valid&&validation.conflicts.map((conflict,conflictIndex)=>
               <p key={conflict.code+":"+conflictIndex}>{conflict.code}: {conflict.explanation}</p>)}
           </div>}
           <TextField label={"Выбранные option IDs "+(index+1)} value={line.selectedOptionIds}
            onChange={e=>patchLine(index,{selectedOptionIds:e.target.value})}/>
          <TextField label={"Выбранные bundle IDs "+(index+1)} value={line.selectedBundleIds}
            onChange={e=>patchLine(index,{selectedBundleIds:e.target.value})}/>
          <TextField label={"Налог, minor units "+(index+1)} value={line.taxMinor}
            onChange={e=>patchLine(index,{taxMinor:e.target.value})}/>
          {line.taxMinor.trim()&&<>
            <TextField label={"Название налога "+(index+1)} value={line.taxLabel}
              onChange={e=>patchLine(index,{taxLabel:e.target.value})}/>
            <SelectField label={"Источник налога "+(index+1)} value={line.taxSourceKind}
              onChange={e=>patchLine(index,{taxSourceKind:Number(e.target.value) as QuoteChargeSourceKind})}>
              <option value={QuoteChargeSourceKind.GOVERNED_INPUT}>Управляемый ввод</option>
              <option value={QuoteChargeSourceKind.SOURCE_BACKED_RESULT}>Результат с источником</option>
            </SelectField>
            <TextField label={"Ссылка источника налога "+(index+1)} value={line.taxSourceReference}
              onChange={e=>patchLine(index,{taxSourceReference:e.target.value})}/>
            <TextField label={"Версия источника налога "+(index+1)} value={line.taxSourceVersion}
              onChange={e=>patchLine(index,{taxSourceVersion:e.target.value})}/>
            <TextField label={"Evidence налога "+(index+1)} value={line.taxEvidenceRef}
              onChange={e=>patchLine(index,{taxEvidenceRef:e.target.value})}/>
          </>}
          <TextField label={"Сбор, minor units "+(index+1)} value={line.feeMinor}
            onChange={e=>patchLine(index,{feeMinor:e.target.value})}/>
          {line.feeMinor.trim()&&<>
            <TextField label={"Название сбора "+(index+1)} value={line.feeLabel}
              onChange={e=>patchLine(index,{feeLabel:e.target.value})}/>
            <SelectField label={"Источник сбора "+(index+1)} value={line.feeSourceKind}
              onChange={e=>patchLine(index,{feeSourceKind:Number(e.target.value) as QuoteChargeSourceKind})}>
              <option value={QuoteChargeSourceKind.GOVERNED_INPUT}>Управляемый ввод</option>
              <option value={QuoteChargeSourceKind.SOURCE_BACKED_RESULT}>Результат с источником</option>
            </SelectField>
            <TextField label={"Ссылка источника сбора "+(index+1)} value={line.feeSourceReference}
              onChange={e=>patchLine(index,{feeSourceReference:e.target.value})}/>
            <TextField label={"Версия источника сбора "+(index+1)} value={line.feeSourceVersion}
              onChange={e=>patchLine(index,{feeSourceVersion:e.target.value})}/>
            <TextField label={"Evidence сбора "+(index+1)} value={line.feeEvidenceRef}
              onChange={e=>patchLine(index,{feeEvidenceRef:e.target.value})}/>
          </>}
          {lines.length>1&&<Button type="button" variant="secondary" onClick={()=>{setLines(old=>old.filter((_,i)=>i!==index));mutation.changed();}}>Удалить строку</Button>}
          </div>;
        })}
      </FormGrid>
      <Button type="button" variant="secondary" onClick={()=>{setLines(old=>[...old,emptyQuoteLine()]);mutation.changed();}}>Добавить строку</Button>{" "}
      <Button type="submit">Сохранить предложение</Button>{" "}
      <Button type="button" variant="secondary" onClick={()=>setMode(null)}>Отмена</Button>
      </fieldset>
    </form>}
    {selectedId&&<QueryNotice query={detail}/>}
    {q&&<div>
      <h3>Предложение {q.quoteId}</h3>
      <QuoteSnapshot quote={q}/>
      {q.automationReviewRuleId?<p>Согласование через автоматизацию: <a href={automationRuleHref(q.automationReviewRuleId)}>Открыть правило согласования</a></p>:
        canWrite&&!detail.stale&&q.effectiveStatus===QuoteStatus.SUBMITTED&&quoteAccount&&<p>
          <a href={quoteReviewHref({accountId:quoteAccount,dealId:q.dealId,quoteId:q.quoteId,quoteRevision:q.revision,quoteVersion:q.version})}>Настроить процесс согласования предложения</a>
        </p>}
      {canWrite&&<QuoteGrantPanel key={q.quoteId} quote={q} choices={choices}/>}
      {actions?.revise&&<Button disabled={blocked} onClick={()=>edit("revise")}>Создать редакцию</Button>}{" "}
      {actions?.submit&&<Button disabled={blocked} onClick={()=>void transition("submit")}>Отправить на согласование</Button>}{" "}
      {actions?.approve&&<Button disabled={blocked} onClick={()=>void transition("approve")}>Согласовать</Button>}{" "}
      {actions?.reject&&<form onSubmit={e=>{e.preventDefault();void transition("reject");}}>
        <TextField label="Причина отклонения" value={reason} onChange={e=>{setReason(e.target.value);mutation.changed();}} required/>
        <Button type="submit" disabled={blocked}>Отклонить предложение</Button>
      </form>}
      {actions?.accept&&<form onSubmit={e=>{e.preventDefault();void transition("accept");}}>
        <h4>Принятие предложения клиентом</h4>
        <TextField label="Источник доказательства" value={source} onChange={e=>{setSource(e.target.value);mutation.changed();}} required/>
        <TextField label="Неизменяемая ссылка на доказательство" value={evidence} onChange={e=>{setEvidence(e.target.value);mutation.changed();}} required/>
        <TextField label="Время принятия клиентом" type="datetime-local" step="0.001" value={acceptedAt} onChange={e=>{setAcceptedAt(e.target.value);mutation.changed();}} required/>
        <Button type="submit" disabled={blocked}>Зафиксировать принятие клиентом</Button>
      </form>}
      {actions?.expire&&<Button disabled={blocked} onClick={()=>void transition("expire")}>Зафиксировать истечение</Button>}
      {actions?.clone&&<form onSubmit={e=>{e.preventDefault();void cloneQuote();}}>
        <TextField label="Редакция для копии (пусто — текущая)" value={cloneRevision} onChange={e=>{setCloneRevision(e.target.value);mutation.changed();}}/>
        <TextField label="Срок действия копии" type="datetime-local" value={cloneExpiry} onChange={e=>{setCloneExpiry(e.target.value);mutation.changed();}} required/>
        <Button type="submit" disabled={blocked}>Копировать предложение</Button>
      </form>}
      <h4>История предложения</h4>
      <QueryNotice query={history}/>
      {history.data?.events.map(event=><details key={event.requestId+":"+event.quote?.version.toString()}>
        <summary>{event.action} · {event.actor} · {dateText(event.occurredAt)}</summary>
        {event.quote&&<QuoteSnapshot quote={event.quote}/>}
      </details>)}
      {history.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}>Следующая страница истории</Button>}
      {historyCursor&&<Button variant="secondary" onClick={()=>setHistoryCursor("")}>Начало истории</Button>}
      <form onSubmit={e=>{
        e.preventDefault();
        void comparison.run(signal=>api.quotes.compareQuoteRevisions({quoteId:q.quoteId,beforeRevision:BigInt(before),afterRevision:BigInt(after)},{signal}));
      }}>
        <h4>Сравнение редакций</h4>
        <TextField label="Редакция до" type="number" min="1" value={before} onChange={e=>setBefore(e.target.value)} required/>
        <TextField label="Редакция после" type="number" min="1" value={after} onChange={e=>setAfter(e.target.value)} required/>
        <Button type="submit" disabled={comparison.busy}>Сравнить редакции</Button>
      </form>
      {comparison.error&&<p role="alert">{comparison.error}</p>}
      {comparison.data?.before?.quoteId===q.quoteId&&comparison.data.after&&<div>
        <p>{comparison.data.currencyChanged?"Валюта изменилась; денежная разница несопоставима.":"Разница итогов: "+(comparison.data.netDelta?.minorUnits.toString()??"—")+" "+(comparison.data.netDelta?.currencyCode??"")+" (minor units)"}</p>
        {comparison.data.economicsChanged&&<p>Экономика изменилась. Разница себестоимости: {comparison.data.costDelta?.minorUnits.toString()??"не определена"} {comparison.data.costDelta?.currencyCode??""} · разница валовой маржи: {comparison.data.grossMarginDelta?.minorUnits.toString()??"не определена"} {comparison.data.grossMarginDelta?.currencyCode??""} (minor units).</p>}
        {comparison.data.lineChanges.map(change=><div key={change.lineIndex+":"+change.catalogItemId}>
          <p>Строка {change.lineIndex+1} · {change.catalogItemId}{change.economicsChanged?" · экономика изменилась":""}</p>
          {change.configurationChanged&&<>
            <p>Конфигурация: {change.beforeConfiguration?.configurationVersionId??"нет"} → {change.afterConfiguration?.configurationVersionId??"нет"}</p>
            <p>Опции до: {change.beforeConfiguration?.selectedOptions.map(option=>option.optionLabel).join(", ")||"нет"}</p>
            <p>Опции после: {change.afterConfiguration?.selectedOptions.map(option=>option.optionLabel).join(", ")||"нет"}</p>
            <p>Пакеты до: {change.beforeConfiguration?.selectedBundleIds.join(", ")||"нет"}</p>
            <p>Пакеты после: {change.afterConfiguration?.selectedBundleIds.join(", ")||"нет"}</p>
          </>}
          <p>Начисления до: {change.beforeCharges.map(charge=>charge.label+" "+(charge.amount?.minorUnits.toString()??"—")+" "+(charge.amount?.currencyCode??"")).join("; ")||"нет"}</p>
          <p>Начисления после: {change.afterCharges.map(charge=>charge.label+" "+(charge.amount?.minorUnits.toString()??"—")+" "+(charge.amount?.currencyCode??"")).join("; ")||"нет"}</p>
          <p>Разница начислений: {change.chargeDelta?.minorUnits.toString()??"—"} {change.chargeDelta?.currencyCode??""} minor units</p>
        </div>)}
        <h5>До</h5><QuoteSnapshot quote={comparison.data.before}/>
        <h5>После</h5><QuoteSnapshot quote={comparison.data.after}/>
      </div>}
    </div>}
    <MutationNotice state={mutation}/>
  </section>;
}
