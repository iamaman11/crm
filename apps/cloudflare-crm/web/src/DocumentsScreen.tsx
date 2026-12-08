import {documentStatusLabels as statusNames} from "./businessPresentation";
import {useCallback,useEffect,useRef,useState} from "react";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {DocumentKind as Kind,DocumentSourceKind as SourceKind,DocumentStatus as Status,MemberRole,OrderStatus,QuoteStatus,ContractState} from "@ultimate-crm/client/cloudflare";
import type {CommercialDocument,DocumentTemplate} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {moneyText} from "./money";
import {enumValue} from "./enumFields";
import {AccountPicker} from "./Pickers";
import {DocumentSourcePicker} from "./DocumentSourcePicker";
import {DocumentTemplatePreview} from "./DocumentTemplatePreview";
import {DocumentPdfExport} from "./DocumentPdfExport";
import {DocumentCirculationPanel} from "./DocumentCirculationPanel";
import {accountHref} from "./routes";
import type {CommercialSourceKind,DocumentSelection} from "./routes";
import {useMutation,useQuery,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";

const kinds=[Kind.PROPOSAL,Kind.ORDER,Kind.CONTRACT,Kind.PAYMENT_REQUEST,Kind.FULFILLMENT_ACT,Kind.CONTRACT_ADDENDUM] as const;
const statuses=[Status.DRAFT,Status.ISSUED,Status.VOID,Status.CANCELLED] as const;
const names:Partial<Record<Kind,string>>={
  [Kind.PROPOSAL]:"Коммерческое предложение",[Kind.ORDER]:"Заказ",
  [Kind.CONTRACT]:"Договор",[Kind.PAYMENT_REQUEST]:"Счёт на оплату",
  [Kind.FULFILLMENT_ACT]:"Акт исполнения заказа",[Kind.CONTRACT_ADDENDUM]:"Дополнительное соглашение"
};
const sourceLabel=(kind:CommercialSourceKind)=>kind==="quote"?"Коммерческое предложение":kind==="order"?"Заказ":"Договор";
const sourceFor=(kind:Kind):CommercialSourceKind=>kind===Kind.PROPOSAL?"quote":(kind===Kind.CONTRACT||kind===Kind.CONTRACT_ADDENDUM)?"contract":"order";
const sourceFrom=(kind:SourceKind):CommercialSourceKind=>kind===SourceKind.QUOTE?"quote":kind===SourceKind.CONTRACT?"contract":"order";
const sourceKey=(t:DocumentTemplate)=>t.templateId+"/"+t.revision.toString();
const money=(d:CommercialDocument,amount:bigint)=>moneyText({minorUnits:amount,currencyCode:d.currency},new Map([[d.currency,d.precision]]));
const emptyTemplate=()=>({id:newId(),previous:0n,kind:Kind.PAYMENT_REQUEST as Kind,title:"",name:"",address:"",registration:"",payment:"",intro:"",footer:"",archived:false,compactLayout:false,logoPngBase64:"",accentColor:""});
function templateDraft(t:DocumentTemplate){
  return {id:t.templateId,previous:t.revision,kind:t.kind,title:t.title,name:t.issuer?.name??"",
    address:t.issuer?.address??"",registration:t.issuer?.registration??"",payment:t.issuer?.paymentDetails??"",intro:t.introduction,footer:t.footer,archived:t.archived,compactLayout:t.compactLayout,logoPngBase64:t.logoPngBase64,accentColor:t.accentColor};
}

export function DocumentsScreen({initialAccountId="",initialSource,initialDocument}:{initialAccountId?:string;initialSource?:{kind:CommercialSourceKind;id:string}|undefined;initialDocument?:DocumentSelection|undefined}){
  const membership=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=membership.data?.active===true&&membership.data.role===MemberRole.ADMIN;
  const [account,setAccount]=useState(initialAccountId);
  const [filterKind,setFilterKind]=useState<Kind>(Kind.UNSPECIFIED);
  const [filterStatus,setFilterStatus]=useState<Status>(Status.UNSPECIFIED);
  const [filterSource,setFilterSource]=useState(initialSource?.id??"");
  const [cursor,setCursor]=useState("");
  const [numberQuery,setNumberQuery]=useState("");
  const [discoveryQuery,setDiscoveryQuery]=useState("");
  const [issuedFrom,setIssuedFrom]=useState("");
  const [issuedUntil,setIssuedUntil]=useState("");
  const [newestFirst,setNewestFirst]=useState(true);
  const [showTemplateHistory,setShowTemplateHistory]=useState(false);
  const [templateCursor,setTemplateCursor]=useState("");
  const [templateFilter,setTemplateFilter]=useState<Kind>(Kind.UNSPECIFIED);
  const templates=useQuery(useCallback((signal:AbortSignal)=>api.documents.listDocumentTemplates({
    kind:templateFilter,latestOnly:!showTemplateHistory,page:{pageSize:10,pageToken:templateCursor}},{signal}),[templateFilter,templateCursor,showTemplateHistory]));
  const list=useQuery(useCallback((signal:AbortSignal)=>api.documents.listDocuments({
    accountId:account,kind:filterKind,status:filterStatus,sourceId:filterSource,numberQuery:numberQuery.trim(),discoveryQuery:discoveryQuery.trim(),newestFirst,
    ...(issuedFrom?{issuedFromUnixMillis:BigInt(Date.parse(issuedFrom+"T00:00:00Z"))}:{}),
    ...(issuedUntil?{issuedUntilUnixMillis:BigInt(Date.parse(issuedUntil+"T00:00:00Z")+86400000)}:{}),
    page:{pageSize:10,pageToken:cursor}},{signal}),
    [account,filterKind,filterStatus,filterSource,numberQuery,discoveryQuery,issuedFrom,issuedUntil,newestFirst,cursor]));
  const [draftTemplate,setDraftTemplate]=useState<ReturnType<typeof templateDraft>>(emptyTemplate);
  const [showTemplate,setShowTemplate]=useState(false);
  const [logoLoading,setLogoLoading]=useState(false);
  const [logoError,setLogoError]=useState("");
  const logoRead=useRef(0);
  const [chosen,setChosen]=useState<DocumentTemplate>();
  const [id,setId]=useState(newId);
  const [sourceKind,setSourceKind]=useState<CommercialSourceKind>(initialSource?.kind??"order");
  const [sourceId,setSourceId]=useState(initialSource?.id??"");
  const [sourceLookup,setSourceLookup]=useState(initialSource?.id??"");
  const [lookupVersion,setLookupVersion]=useState(0);
  const [buyerAddress,setBuyerAddress]=useState("");
  const [buyerRegistration,setBuyerRegistration]=useState("");
  const [note,setNote]=useState("");
  const [replacement,setReplacement]=useState<string>();
  const [selected,setSelected]=useState<CommercialDocument>();
  const [historical,setHistorical]=useState<CommercialDocument>();
  const [historyCursor,setHistoryCursor]=useState("");
  const [replacementCursor,setReplacementCursor]=useState("");
  const [editNote,setEditNote]=useState("");
  const [editAddress,setEditAddress]=useState("");
  const [editRegistration,setEditRegistration]=useState("");
  const [editTemplate,setEditTemplate]=useState<DocumentTemplate>();
  const [editSourceVersion,setEditSourceVersion]=useState<bigint>();
  const [voidReason,setVoidReason]=useState("");
  const [cancelReason,setCancelReason]=useState("");
  const [exportTarget,setExportTarget]=useState<{id:string;version:bigint}>();
  const [fileLink,setFileLink]=useState<{url:string;name:string}>();
  const focusedDocumentId=initialDocument?.documentId??"",focusedVersion=initialDocument?.version;
  const focused=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!focusedDocumentId||focusedVersion===undefined)return undefined;
    const current=(await api.documents.getDocument({documentId:focusedDocumentId},{signal})).document;
    if(!current)return null;
    const historical=current.version===focusedVersion?undefined:
      (await api.documents.getDocument({documentId:focusedDocumentId,version:focusedVersion},{signal})).document;
    if(current.version!==focusedVersion&&!historical)return null;
    return {current,historical};
  },[focusedDocumentId,focusedVersion]));
  useEffect(()=>{
    if(!focused.data)return;
    const {current,historical}=focused.data;
    setSelected(current);setHistorical(historical);
    setEditNote(current.note);setEditAddress(current.buyer?.address??"");setEditRegistration(current.buyer?.registration??"");
    setEditTemplate(current.template);setEditSourceVersion(current.source?.sourceVersion);
  },[focused.data]);
  const source=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!sourceLookup)return undefined;
    if(sourceKind==="quote"){
      const q=(await api.quotes.getQuote({quoteId:sourceLookup},{signal})).quote;
      if(!q)throw Error("Предложение не найдено");
      return {kind:SourceKind.QUOTE,sourceId:q.quoteId,sourceVersion:q.version,
        accountId:q.calculation?.lines[0]?.customerAccountId??"",
        eligible:q.status===QuoteStatus.APPROVED||q.status===QuoteStatus.ACCEPTED};
    }
    if(sourceKind==="order"){
      const o=(await api.orders.getOrder({orderId:sourceLookup},{signal})).order;
      if(!o)throw Error("Заказ не найден");
      return {kind:SourceKind.ORDER,sourceId:o.orderId,sourceVersion:o.version,
        accountId:o.accountId,eligible:chosen?.kind===Kind.FULFILLMENT_ACT?o.status===OrderStatus.FULFILLED:o.status===OrderStatus.CONFIRMED||o.status===OrderStatus.FULFILLED};
    }
    const c=(await api.contracts.getContract({contractId:sourceLookup},{signal})).contract;
    if(!c)throw Error("Договор не найден");
    return {kind:SourceKind.CONTRACT,sourceId:c.contractId,sourceVersion:c.version,
      accountId:c.source?.accountId??"",eligible:c.effectiveState!==ContractState.TERMINATED&&!c.termination&&(chosen?.kind!==Kind.CONTRACT_ADDENDUM||(!!c.execution&&c.revisions.length>1&&c.revisions.at(-1)?.version===c.version))};
  },[sourceKind,sourceLookup,lookupVersion,chosen?.kind]));
  const history=useQuery(useCallback((signal:AbortSignal)=>selected?
    api.documents.listDocumentHistory({documentId:selected.documentId,page:{pageSize:10,pageToken:historyCursor}},{signal}):
    Promise.resolve(undefined),[selected,historyCursor]));
  const replacements=useQuery(useCallback((signal:AbortSignal)=>selected?.status===Status.VOID?
    api.documents.listDocuments({replacesDocumentId:selected.documentId,page:{pageSize:10,pageToken:replacementCursor}},{signal}):
    Promise.resolve(undefined),[selected,replacementCursor]));
  const activeReplacement=useQuery(useCallback((signal:AbortSignal)=>selected?.status===Status.VOID?
    api.documents.listDocuments({replacesDocumentId:selected.documentId,excludeCancelled:true,page:{pageSize:1}},{signal}):
    Promise.resolve(undefined),[selected]));
  const file=useQuery(useCallback((signal:AbortSignal)=>exportTarget?
    api.documents.downloadDocument({documentId:exportTarget.id,version:exportTarget.version},{signal}):
    Promise.resolve(undefined),[exportTarget]));
  useEffect(()=>{
    if(!file.data||!exportTarget){setFileLink(undefined);return;}
    const url=URL.createObjectURL(new Blob([Uint8Array.from(file.data.content)],{type:file.data.mediaType}));
    setFileLink({url,name:file.data.filename});
    return ()=>URL.revokeObjectURL(url);
  },[file.data,exportTarget]);
  const clearFile=()=>{setExportTarget(undefined);setFileLink(undefined);};
  const refreshDocument=async(documentId:string)=>{
    const d=(await api.documents.getDocument({documentId})).document;
    setSelected(d);setId(newId());setReplacement(undefined);setHistorical(undefined);setHistoryCursor("");setReplacementCursor("");setEditNote(d?.note??"");setEditAddress(d?.buyer?.address??"");setEditRegistration(d?.buyer?.registration??"");setEditTemplate(d?.template);setEditSourceVersion(d?.source?.sourceVersion);setVoidReason("");setCancelReason("");clearFile();
    await list.reload();
  };
  const refreshTemplate=async(templateId:string)=>{
    const t=(await api.documents.getDocumentTemplate({templateId})).template;
    setChosen(t?.archived?undefined:t);setShowTemplate(false);await templates.reload();
  };
  const documentMutation=useMutation({storageKey:"crm.documents.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.documents.getDocument({documentId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:({resourceId})=>refreshDocument(resourceId)});
  const templateMutation=useMutation({storageKey:"crm.documents.templates.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.documents.getDocumentTemplate({templateId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:({resourceId})=>refreshTemplate(resourceId)});
  const busy=documentMutation.busy||documentMutation.pending||templateMutation.busy||templateMutation.pending;
  const patchTemplate=(patch:Partial<ReturnType<typeof templateDraft>>)=>{
    setDraftTemplate(v=>({...v,...patch}));templateMutation.changed();
  };
  const resetLogoRead=()=>{logoRead.current++;setLogoLoading(false);setLogoError("");};
  const beginTemplate=(t?:DocumentTemplate)=>{resetLogoRead();setDraftTemplate(t?templateDraft(t):emptyTemplate());setShowTemplate(true);templateMutation.changed();};
  const chooseLogo=(file:File|undefined)=>{
    resetLogoRead();
    if(!file)return;
    if(file.type!=="image/png"||file.size>16384){setLogoError("Нужен PNG до 16 КиБ, не более 1024 × 512 пикселей.");return;}
    const current=logoRead.current;
    const reader=new FileReader();
    setLogoLoading(true);
    reader.onerror=()=>{if(current===logoRead.current){setLogoLoading(false);setLogoError("Не удалось прочитать логотип.");}};
    reader.onload=()=>{
      if(current!==logoRead.current)return;
      setLogoLoading(false);
      const result=reader.result;
      if(typeof result!=="string"||!result.startsWith("data:image/png;base64,")){setLogoError("Не удалось прочитать PNG.");return;}
      patchTemplate({logoPngBase64:result.slice("data:image/png;base64,".length)});
    };
    reader.readAsDataURL(file);
  };
  const open=async(documentId:string)=>{
    try{await refreshDocument(documentId);documentMutation.changed();}
    catch(error){await documentMutation.reportError(error);}
  };
  const pre=()=>({idempotencyKey:documentMutation.key,expectedVersion:selected?.version??0n});
  const read=source.data;
  const occupiedReplacement=activeReplacement.data?.documents[0];
  const checkingReplacement=activeReplacement.busy||!!activeReplacement.error;
  const canCreate=!!chosen&&!chosen.archived&&!!read&&read.eligible&&!!read.accountId&&sourceFor(chosen.kind)===sourceKind&&sourceLookup===sourceId.trim()&&read.sourceId===sourceLookup&&sourceFrom(read.kind)===sourceKind&&!source.error&&!source.busy;
  const display=historical??selected;
  const draftDirty=selected?.status===Status.DRAFT&&(editNote!==selected.note||editAddress!==(selected.buyer?.address??"")||editRegistration!==(selected.buyer?.registration??"")||editTemplate?.templateId!==selected.template?.templateId||editTemplate?.revision!==selected.template?.revision||editSourceVersion!==selected.source?.sourceVersion);
  const resetBuyer=()=>{setBuyerAddress("");setBuyerRegistration("");setNote("");setReplacement(undefined);};
  const chooseTemplate=(t:DocumentTemplate)=>{
    const k=sourceFor(t.kind);
    if(k!==sourceKind){setSourceKind(k);setSourceId("");setSourceLookup("");resetBuyer();}
    else if(replacement&&t.kind!==chosen?.kind)setReplacement(undefined);
    setChosen(t);documentMutation.changed();
  };
  const makeReplacement=(d:CommercialDocument)=>{
    if(!d.source||!d.template)return;
    const k=sourceFrom(d.source.kind);
    setSourceKind(k);setSourceId(d.source.sourceId);setSourceLookup(d.source.sourceId);setLookupVersion(v=>v+1);
    setChosen(d.template);setBuyerAddress(d.buyer?.address??"");setBuyerRegistration(d.buyer?.registration??"");
    setNote(d.note);setReplacement(d.documentId);setId(newId());documentMutation.changed();
  };
  return <>
    <PageHeader title="Документы" description="Коммерческие предложения, заказы, договоры, счета, акты и допсоглашения. Суммы берутся из утверждённых источников CRM."/>
    <MutationNotice state={templateMutation}/>
    <MutationNotice state={documentMutation}/>
    <Card title="Шаблоны документов">
      <SelectField label="Тип шаблона" value={String(templateFilter)} onChange={e=>{setTemplateFilter(enumValue(e.target.value,[Kind.UNSPECIFIED,...kinds],"Тип шаблона"));setTemplateCursor("");}}>
        <option value={Kind.UNSPECIFIED}>Все типы</option>
        {kinds.map(k=><option key={k} value={k}>{names[k]}</option>)}
      </SelectField>
      <Button variant="secondary" disabled={busy} onClick={()=>{setShowTemplateHistory(v=>!v);setTemplateCursor("");}}>{showTemplateHistory?"Только последние редакции":"История шаблонов"}</Button>{" "}
      {admin&&<Button disabled={busy} onClick={()=>beginTemplate()}>Новый шаблон</Button>}
      <QueryNotice query={templates}/>
      {templates.data?.templates.map(t=><Card key={sourceKey(t)} title={t.title}>
        <p>{names[t.kind]} · редакция {t.revision.toString()} · {t.issuer?.name} · {t.archived?"Архив":"Опубликован"}</p>
        <p>{t.introduction}</p>
        {admin&&!showTemplateHistory&&<>{!t.archived&&<Button variant="secondary" disabled={busy} onClick={()=>chooseTemplate(t)}>Использовать шаблон</Button>}{" "}
          <Button variant="secondary" disabled={busy} onClick={()=>beginTemplate(t)}>Новая редакция шаблона</Button></>}
      </Card>)}
      <Paging next={templates.data?.pageInfo?.nextPageToken??""} busy={templates.busy} onFirst={()=>setTemplateCursor("")} onNext={()=>setTemplateCursor(templates.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {admin&&showTemplate&&<Card title="Публикация шаблона">
      <form aria-label="Шаблон документа" onSubmit={e=>{e.preventDefault();if(logoLoading||logoError)return;void templateMutation.runIntent(()=>prepareMutation(api.documents.publishDocumentTemplate,{
        template:{templateId:draftTemplate.id,revision:draftTemplate.previous+1n,kind:draftTemplate.kind,title:draftTemplate.title,
          issuer:{name:draftTemplate.name,address:draftTemplate.address,registration:draftTemplate.registration,paymentDetails:draftTemplate.payment},
          introduction:draftTemplate.intro,footer:draftTemplate.footer,archived:draftTemplate.archived,compactLayout:draftTemplate.compactLayout,logoPngBase64:draftTemplate.logoPngBase64,accentColor:draftTemplate.accentColor},
        precondition:{idempotencyKey:templateMutation.key,...(draftTemplate.previous>0n?{expectedVersion:draftTemplate.previous}:{})}
      },draftTemplate.id),()=>refreshTemplate(draftTemplate.id));}}>
        <FormGrid>
          <SelectField label="Вид документа" value={String(draftTemplate.kind)} disabled={busy||draftTemplate.previous>0n} onChange={e=>patchTemplate({kind:enumValue(e.target.value,kinds,"Вид документа")})}>
            {kinds.map(k=><option key={k} value={k}>{names[k]}</option>)}
          </SelectField>
          <TextField label="Название шаблона" required value={draftTemplate.title} onChange={e=>patchTemplate({title:e.target.value})}/>
          <TextField label="Наименование поставщика" required value={draftTemplate.name} onChange={e=>patchTemplate({name:e.target.value})}/>
          <TextField label="Адрес поставщика" value={draftTemplate.address} onChange={e=>patchTemplate({address:e.target.value})}/>
          <TextField label="Регистрационные реквизиты поставщика" value={draftTemplate.registration} onChange={e=>patchTemplate({registration:e.target.value})}/>
          <TextField label="Платёжные реквизиты поставщика" required={draftTemplate.kind===Kind.PAYMENT_REQUEST} value={draftTemplate.payment} onChange={e=>patchTemplate({payment:e.target.value})}/>
          <div><label htmlFor="document-template-intro">Вводный текст</label><textarea id="document-template-intro" rows={4} maxLength={8000} value={draftTemplate.intro} onChange={e=>patchTemplate({intro:e.target.value})}/></div>
          <div><label htmlFor="document-template-footer">Заключительный текст</label><textarea id="document-template-footer" rows={4} maxLength={8000} value={draftTemplate.footer} onChange={e=>patchTemplate({footer:e.target.value})}/></div>
          <SelectField label="Оформление" value={draftTemplate.compactLayout?"compact":"standard"} onChange={e=>patchTemplate({compactLayout:e.target.value==="compact"})}><option value="standard">Стандартное</option><option value="compact">Компактное</option></SelectField>
          <label>Логотип поставщика (PNG до 16 КиБ, 1024 × 512)<input type="file" accept="image/png" disabled={busy||logoLoading} onChange={e=>{chooseLogo(e.currentTarget.files?.[0]);e.currentTarget.value="";}}/></label>
          {draftTemplate.logoPngBase64&&<img alt="Предпросмотр логотипа" src={"data:image/png;base64,"+draftTemplate.logoPngBase64} width={120}/>}
          {(draftTemplate.logoPngBase64||logoError)&&<Button type="button" variant="secondary" disabled={busy} onClick={()=>{resetLogoRead();patchTemplate({logoPngBase64:""});}}>Удалить логотип</Button>}
          {logoError&&<p role="alert">{logoError}</p>}
          <label>Акцентный цвет<input type="color" disabled={busy} value={"#"+(draftTemplate.accentColor||"222222")} onChange={e=>patchTemplate({accentColor:e.target.value.slice(1)})}/></label>
          <Button type="button" variant="secondary" disabled={busy} onClick={()=>patchTemplate({accentColor:""})}>Стандартный цвет</Button>
          {draftTemplate.previous>0n&&<SelectField label="Доступность шаблона" value={draftTemplate.archived?"archived":"active"} onChange={e=>patchTemplate({archived:e.target.value==="archived"})}><option value="active">Доступен</option><option value="archived">Архивировать</option></SelectField>}
        </FormGrid>
        <h3>Предпросмотр шаблона</h3>
        <DocumentTemplatePreview title={draftTemplate.title} kindTitle={names[draftTemplate.kind]??""} name={draftTemplate.name} address={draftTemplate.address} registration={draftTemplate.registration} payment={draftTemplate.payment} intro={draftTemplate.intro} footer={draftTemplate.footer} logo={draftTemplate.logoPngBase64} accent={draftTemplate.accentColor} compact={draftTemplate.compactLayout}/>
        <p>Публикация создаёт новую неизменяемую редакцию {String(draftTemplate.previous+1n)}. Архив запрещает новые документы и выпуск черновиков по этому шаблону; исторические оригиналы сохраняются.</p>
        <Button type="submit" disabled={busy||logoLoading||!!logoError}>Опубликовать шаблон</Button>{" "}
        <Button variant="secondary" disabled={busy} onClick={()=>{resetLogoRead();setShowTemplate(false);}}>Отмена</Button>
      </form>
    </Card>}
    {admin&&<Card title="Новый документ">
      <form aria-label="Новый документ" onSubmit={e=>{e.preventDefault();if(!canCreate||!chosen||!read)return;
        void documentMutation.runIntent(()=>prepareMutation(api.documents.createDocument,{
          documentId:id,templateId:chosen.templateId,templateRevision:chosen.revision,
          source:{kind:read.kind,sourceId:read.sourceId,sourceVersion:read.sourceVersion,accountId:read.accountId},
          buyerDetails:{address:buyerAddress,registration:buyerRegistration},note,
          ...(replacement?{replacesDocumentId:replacement}:{}),precondition:{idempotencyKey:documentMutation.key}
        },id),async()=>{await refreshDocument(id);setNote("");resetBuyer();});}}>
        <p>Шаблон: {chosen?chosen.title+" / редакция "+chosen.revision.toString():"Выберите опубликованный шаблон выше"}</p>
        {replacement&&<p>Исправляет аннулированный документ {replacement}</p>}
        <FormGrid>
          <SelectField label="Тип источника" value={sourceKind} disabled={busy} onChange={e=>{
            const v=e.target.value;if(v==="quote"||v==="order"||v==="contract"){setSourceKind(v);setSourceId("");setSourceLookup("");resetBuyer();documentMutation.changed();}
          }}>
            {(["quote","order","contract"] as const).map(k=><option key={k} value={k}>{sourceLabel(k)}</option>)}
          </SelectField>
          <DocumentSourcePicker key={sourceKind} kind={sourceKind} value={sourceId} disabled={busy} onSelect={value=>{
            if(value!==sourceId)resetBuyer();setSourceId(value);setSourceLookup(value);setLookupVersion(v=>v+1);documentMutation.changed();
          }}/>
          <TextField label="ID источника документа (прямой выбор)" required value={sourceId} onChange={e=>{if(e.target.value!==sourceId)resetBuyer();setSourceId(e.target.value);documentMutation.changed();}}/>
          <Button variant="secondary" disabled={busy||!sourceId.trim()||source.busy} onClick={()=>{setSourceLookup(sourceId.trim());setLookupVersion(v=>v+1);documentMutation.changed();}}>Получить источник</Button>
          <TextField label="Адрес покупателя" value={buyerAddress} onChange={e=>{setBuyerAddress(e.target.value);documentMutation.changed();}}/>
          <TextField label="Регистрационные реквизиты покупателя" value={buyerRegistration} onChange={e=>{setBuyerRegistration(e.target.value);documentMutation.changed();}}/>
          <div><label htmlFor="document-new-note">Внутреннее примечание (не включается в оригинал)</label><textarea id="document-new-note" rows={4} maxLength={8000} value={note} onChange={e=>{setNote(e.target.value);documentMutation.changed();}}/></div>
        </FormGrid>
        <QueryNotice query={source}/>
        {read&&<p>Клиент: {read.accountId?<a href={accountHref(read.accountId)}>{read.accountId}</a>:"не указан"} · Версия источника: {read.sourceVersion.toString()} · {read.eligible?"допустим":"недоступен для выпуска"}</p>}
        <Button type="submit" disabled={busy||!canCreate}>Создать черновик документа</Button>
      </form>
    </Card>}
    <Card title="Реестр документов">
      <FormGrid>
        <AccountPicker label="Фильтр по клиенту" value={account} required={false} onSelect={v=>{setAccount(v);setCursor("");}}/>
        <SelectField label="Тип документа" value={String(filterKind)} onChange={e=>{setFilterKind(enumValue(e.target.value,[Kind.UNSPECIFIED,...kinds],"Тип документа"));setCursor("");}}>
          <option value={Kind.UNSPECIFIED}>Все типы</option>
          {kinds.map(k=><option key={k} value={k}>{names[k]}</option>)}
        </SelectField>
        <SelectField label="Статус документа" value={String(filterStatus)} onChange={e=>{setFilterStatus(enumValue(e.target.value,[Status.UNSPECIFIED,...statuses],"Статус"));setCursor("");}}>
          <option value={Status.UNSPECIFIED}>Все статусы</option>
          {statuses.map(k=><option key={k} value={k}>{statusNames[k]}</option>)}
        </SelectField>
        <TextField label="Номер документа" value={numberQuery} onChange={e=>{setNumberQuery(e.target.value);setCursor("");}}/>
        <TextField label="Поиск по содержимому выпущенных документов" value={discoveryQuery} onChange={e=>{setDiscoveryQuery(e.target.value);setCursor("");}}/>
        <TextField label="Дата выпуска с (UTC)" type="date" value={issuedFrom} onChange={e=>{setIssuedFrom(e.target.value);setCursor("");}}/>
        <TextField label="Дата выпуска по (UTC)" type="date" value={issuedUntil} onChange={e=>{setIssuedUntil(e.target.value);setCursor("");}}/>
        <SelectField label="Сортировка" value={newestFirst?"newest":"id"} onChange={e=>{setNewestFirst(e.target.value==="newest");setCursor("");}}><option value="newest">Сначала новые выпущенные</option><option value="id">По идентификатору</option></SelectField>
        <TextField label="Фильтр по ID источника" value={filterSource} onChange={e=>{setFilterSource(e.target.value);setCursor("");}}/>
      </FormGrid>
      <QueryNotice query={list}/>
      {list.data?.documents.map(d=><Card key={d.documentId} title={d.number??(d.template?.title??d.documentId)}>
        <p>{statusNames[d.status]} · версия {d.version.toString()} · {d.buyer?.name} · {money(d,d.totalMinor)}</p>
        <p>Источник: {d.source?.sourceId} / v{d.source?.sourceVersion.toString()}{d.issuedAtUnixMillis!==undefined&&" · "+new Date(Number(d.issuedAtUnixMillis)).toISOString().slice(0,10)}</p>
        <Button variant="secondary" disabled={busy} onClick={()=>void open(d.documentId)}>Открыть документ {d.documentId}</Button>
      </Card>)}
      <Paging next={list.data?.pageInfo?.nextPageToken??""} busy={list.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {initialDocument&&<><QueryNotice query={focused}/>{focused.data===null&&!focused.busy&&!focused.error&&<p role="status">Версия документа недоступна.</p>}</>}
    {display&&<Card title={"Карточка документа "+(display.number??display.documentId)}>
      <p>{statusNames[display.status]} · версия {display.version.toString()} · {historical?"Историческая версия":"Текущая версия"}</p>
      {historical&&selected&&<p role="status">Текущий статус: {statusNames[selected.status]} · версия {String(selected.version)}</p>}
      <p>Шаблон: {display.template?.title} / редакция {display.template?.revision.toString()} · Клиент: <a href={accountHref(display.source?.accountId??"")}>{display.buyer?.name}</a></p>
      <p>Поставщик: {display.template?.issuer?.name} · {display.template?.issuer?.address} · {display.template?.issuer?.registration}</p>
      <p>Реквизиты поставщика: {display.template?.issuer?.paymentDetails}</p>
      <p>Реквизиты покупателя: {display.buyer?.address} · {display.buyer?.registration}</p>
      {display.voidReason&&<p>Аннулирован: {display.voidReason}</p>}
      {display.cancelReason&&<p>Отменён: {display.cancelReason}</p>}
      {display.replacesDocumentId&&<p>Заменяет <Button variant="secondary" disabled={busy} onClick={()=>void open(display.replacesDocumentId??"")}>{display.replacesDocumentId}</Button></p>}
      <p>{display.sourceTerms}</p>
      <p><strong>Внутреннее примечание (только для сотрудников):</strong> {display.note}</p>
      {display.lines.map((l,i)=><div key={i}><p>{l.name} · {l.quantity} × {money(display,l.unitMinor)} · скидка {money(display,l.discountMinor)} · начисления {money(display,l.chargesMinor)} · итог {money(display,l.totalMinor)}</p>{l.details&&<p style={{whiteSpace:"pre-wrap"}}>{l.details}</p>}</div>)}
      <p>Итого: {money(display,display.totalMinor)}</p>
      <Button variant="secondary" disabled={busy||display.status===Status.CANCELLED||(!historical&&draftDirty)||(!!exportTarget&&file.busy)} onClick={()=>{clearFile();setExportTarget({id:display.documentId,version:display.version});}}>Подготовить документ к скачиванию</Button>
      {exportTarget&&<QueryNotice query={file}/>}
      {fileLink&&file.data&&exportTarget&&(historical||!draftDirty)&&<>
        {file.data.currentStatus===Status.VOID&&<p role="status">Документ аннулирован. Файл содержит исторический оригинал.</p>}
        {file.data.currentStatus===Status.CANCELLED&&<p role="status">Черновик отменён. Файл содержит исторический черновик, не выпущенный документ.</p>}
        <p>SHA-256: {file.data.sha256}</p>
        <p><a href={fileLink.url} download={fileLink.name}>Скачать HTML</a>{" · "}<a href={fileLink.url} target="_blank" rel="noopener noreferrer">Открыть для печати / PDF</a></p>
        <DocumentPdfExport key={exportTarget.id+"/"+String(exportTarget.version)+"/"+file.data.sha256} content={file.data.content} filename={file.data.filename} sha256={file.data.sha256}/>
        <p>PDF формируется из этой версии оригинала HTML на вашем устройстве. Для печати также доступен штатный диалог браузера.</p>
      </>}
      {admin&&display.status===Status.ISSUED&&<DocumentCirculationPanel key={display.documentId+"/"+display.version} document={display} allowDelivery={!historical}/>}
      {historical&&<Button variant="secondary" onClick={()=>{setHistorical(undefined);clearFile();}}>Текущая версия</Button>}
      {admin&&!historical&&selected&&<>
        {selected.status===Status.DRAFT&&<>
          <div><label htmlFor="document-edit-note">Изменить внутреннее примечание</label><textarea id="document-edit-note" rows={4} maxLength={8000} value={editNote} onChange={e=>{setEditNote(e.target.value);documentMutation.changed();}}/></div>
          <TextField label="Изменить адрес покупателя" value={editAddress} onChange={e=>{setEditAddress(e.target.value);documentMutation.changed();}}/>
          <TextField label="Изменить регистрационные реквизиты покупателя" value={editRegistration} onChange={e=>{setEditRegistration(e.target.value);documentMutation.changed();}}/>
          <SelectField label="Редакция шаблона черновика" value={editTemplate?sourceKey(editTemplate):""} disabled={busy} onChange={e=>{
            const next=templates.data?.templates.find(t=>sourceKey(t)===e.target.value)??selected.template;
            setEditTemplate(next);documentMutation.changed();
          }}>
            {editTemplate&&!templates.data?.templates.some(t=>sourceKey(t)===sourceKey(editTemplate)&&!t.archived&&!showTemplateHistory)&&<option value={sourceKey(editTemplate)}>{editTemplate.title} / {String(editTemplate.revision)}</option>}
            {templates.data?.templates.filter(t=>t.kind===selected.template?.kind&&!t.archived&&!showTemplateHistory).map(t=><option key={sourceKey(t)} value={sourceKey(t)}>{t.title} / {String(t.revision)}</option>)}
          </SelectField>
          <p>Версия источника черновика: {String(editSourceVersion??0n)}</p>
          <Button variant="secondary" disabled={busy||!selected.source} onClick={async()=>{
            const original=selected.source;if(!original)return;
            try{
              const k=sourceFrom(original.kind);
              const version=k==="quote"?(await api.quotes.getQuote({quoteId:original.sourceId})).quote?.version:
                k==="order"?(await api.orders.getOrder({orderId:original.sourceId})).order?.version:
                (await api.contracts.getContract({contractId:original.sourceId})).contract?.version;
              if(version===undefined)throw Error("Источник не найден");
              setEditSourceVersion(version);documentMutation.changed();
            }catch(error){await documentMutation.reportError(error);}
          }}>Получить актуальную версию источника</Button>
          <p>Сохранение создаёт новую редакцию черновика. Перед выпуском проверьте обновлённые суммы и реквизиты.</p>
          <Button disabled={busy} onClick={()=>void documentMutation.runIntent(()=>prepareMutation(api.documents.editDocumentDraft,{
            documentId:selected.documentId,note:editNote,precondition:pre(),
            buyerDetails:{address:editAddress,registration:editRegistration,paymentDetails:selected.buyer?.paymentDetails??""},
            ...(editSourceVersion===undefined?{}:{sourceVersion:editSourceVersion}),
            ...(editTemplate?{templateId:editTemplate.templateId,templateRevision:editTemplate.revision}:{})
          },selected.documentId),()=>refreshDocument(selected.documentId))}>Сохранить черновик</Button>{" "}
          {draftDirty&&<p role="status">Сохраните изменения перед предпросмотром и выпуском.</p>}
          <Button disabled={busy||draftDirty} onClick={()=>void documentMutation.runIntent(()=>prepareMutation(api.documents.issueDocument,{
            documentId:selected.documentId,precondition:pre()
          },selected.documentId),()=>refreshDocument(selected.documentId))}>Выпустить документ</Button>
          <TextField label="Причина отмены черновика" value={cancelReason} onChange={e=>{setCancelReason(e.target.value);documentMutation.changed();}}/>
          <Button variant="secondary" disabled={busy||!cancelReason.trim()} onClick={()=>void documentMutation.runIntent(()=>prepareMutation(api.documents.cancelDocumentDraft,{
            documentId:selected.documentId,reason:cancelReason,precondition:pre()
          },selected.documentId),()=>refreshDocument(selected.documentId))}>Отменить черновик</Button>
        </>}
        {selected.status===Status.ISSUED&&<>
          <TextField label="Причина аннулирования" value={voidReason} onChange={e=>{setVoidReason(e.target.value);documentMutation.changed();}}/>
          <Button disabled={busy||!voidReason.trim()} onClick={()=>void documentMutation.runIntent(()=>prepareMutation(api.documents.voidDocument,{
            documentId:selected.documentId,reason:voidReason,precondition:pre()
          },selected.documentId),()=>refreshDocument(selected.documentId))}>Аннулировать документ</Button>
        </>}
        {selected.status===Status.VOID&&<Button disabled={busy||checkingReplacement||!!occupiedReplacement} onClick={()=>makeReplacement(selected)}>Создать исправление</Button>}
      </>}
      {!historical&&selected?.status===Status.VOID&&<>
        <h3>Исправления документа</h3>
        <QueryNotice query={replacements}/>
        <QueryNotice query={activeReplacement}/>
        {occupiedReplacement&&<p>У оригинала уже есть исправление. Продолжите работу с ним.</p>}
        {replacements.data?.documents.map(d=><p key={d.documentId}>{statusNames[d.status]} · {d.number??d.documentId}{" "}<Button variant="secondary" disabled={busy} onClick={()=>void open(d.documentId)}>Открыть исправление {d.documentId}</Button></p>)}
        <Paging next={replacements.data?.pageInfo?.nextPageToken??""} busy={replacements.busy} onFirst={()=>setReplacementCursor("")} onNext={()=>setReplacementCursor(replacements.data?.pageInfo?.nextPageToken??"")}/>
      </>}
      <h3>История документа</h3>
      <QueryNotice query={history}/>
      {history.data?.events.map(e=>e.document&&<p key={e.requestId}>
        v{e.document.version.toString()} · {e.action} · {e.actor} · {e.requestId}{" "}
        <Button variant="secondary" disabled={busy} onClick={()=>{setHistorical(e.document);clearFile();}}>Версия {e.document.version.toString()}</Button>
      </p>)}
      <Paging next={history.data?.pageInfo?.nextPageToken??""} busy={history.busy} onFirst={()=>setHistoryCursor("")} onNext={()=>setHistoryCursor(history.data?.pageInfo?.nextPageToken??"")}/>
    </Card>}
  </>;
}
