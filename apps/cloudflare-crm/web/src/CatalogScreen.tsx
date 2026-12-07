import {useCallback,useEffect,useMemo,useState} from "react";
import type {FormEvent} from "react";
import {CatalogItemKind,CatalogLifecycle,exportCatalogItemProfile,parseCatalogItemProfile,catalogItemImportRequest,exportPriceBookProfile,parsePriceBookProfile,priceBookImportRequests,exportConfigurationProfile,parseConfigurationProfile,configurationImportRequest} from "@ultimate-crm/client/cloudflare";
import type {
  CatalogItem,PriceBook,ResolvedPrice,CatalogConfiguration,
  ConfigurationOptionGroup,ConfigurationBundle,ConfigurationRule,ConfigurationValidation
} from "@ultimate-crm/client/cloudflare";
import {Button,FeedbackPanel,PageHeader} from "@ultimate-crm/ui";
import {api,newId,timestamp,dateText} from "./api";
import styles from "./CatalogScreen.module.css";
import {ServiceTermsEditor,ServiceTermsSummary,serviceDraft,serviceInput,serviceReady} from "./ServiceTermsEditor";

function localDateTime() {
  const value=new Date();
  const pad=(part:number)=>String(part).padStart(2,"0");
  return value.getFullYear()+"-"+pad(value.getMonth()+1)+"-"+pad(value.getDate())+
    "T"+pad(value.getHours())+":"+pad(value.getMinutes());
}
function errorText(error:unknown) {
  return error instanceof Error?error.message:"Не удалось выполнить операцию каталога.";
}
function itemKindLabel(kind:CatalogItemKind) {
  return kind===CatalogItemKind.SERVICE?"Услуга":"Товар";
}
function lifecycleLabel(value:CatalogLifecycle) {
  switch(value) {
    case CatalogLifecycle.ACTIVE:return "Активен";
    case CatalogLifecycle.INACTIVE:return "Неактивен";
    case CatalogLifecycle.RETIRED:return "Снят с выбора";
    default:return "Не задан";
  }
}
function exactMoney(value:bigint|undefined,currency:string|undefined) {
  return value===undefined?"—":value.toString()+" "+(currency??"")+" minor units";
}

type CostTimestamp={seconds:bigint;nanos:number};
type CostRow={id:string;currency:string;amount:string;source:string;from:string;to:string;
  originalFrom?:CostTimestamp;originalTo?:CostTimestamp};
type CostSchedule=CatalogItem["costSchedule"];
function costDate(value:CostTimestamp|undefined){
  if(!value)return "";
  const d=new Date(Number(value.seconds)*1000+Math.floor(value.nanos/1000000));
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,23);
}
function costRows(value:CostSchedule):CostRow[]{
  return (value?.costs??[]).map(cost=>({
    id:newId(),currency:cost.unitAmount?.currencyCode??"",amount:cost.unitAmount?.minorUnits.toString()??"",
    source:cost.sourceReference,from:costDate(cost.effectiveFrom),to:costDate(cost.effectiveTo),
    ...(cost.effectiveFrom?{originalFrom:cost.effectiveFrom}:{}),
    ...(cost.effectiveTo?{originalTo:cost.effectiveTo}:{})
  }));
}
function costInput(rows:CostRow[]){
  const preserve=(value:string,original:CostTimestamp|undefined)=>
    original&&costDate(original)===value?original:timestamp(value);
  return {costs:rows.map(row=>{
    if(!/^(0|[1-9][0-9]*)$/.test(row.amount)||BigInt(row.amount)>9223372036854775807n)
      throw Error("Себестоимость должна быть неотрицательным целым числом minor units.");
    const from=preserve(row.from,row.originalFrom),to=preserve(row.to,row.originalTo);
    if(!from||!row.source.trim())throw Error("Укажите источник и начало действия себестоимости.");
    return {unitAmount:{minorUnits:BigInt(row.amount),currencyCode:row.currency.trim().toUpperCase()},
      sourceReference:row.source.trim(),effectiveFrom:from,...(to?{effectiveTo:to}:{})};
  })};
}
function CostEditor({rows,onChange,disabled}:{rows:CostRow[];onChange:(rows:CostRow[])=>void;disabled:boolean}){
  const patch=(id:string,value:Partial<CostRow>)=>onChange(rows.map(row=>row.id===id?{...row,...value}:row));
  return <section aria-label="Себестоимость версии">
    <h4>Себестоимость версии</h4>
    <p>В той же единице, что и позиция каталога. Пустой список — стоимость неизвестна; ноль вводится явно. Валюты не конвертируются.</p>
    {rows.map((row,index)=><fieldset key={row.id} disabled={disabled}>
      <legend>Интервал себестоимости {index+1}</legend>
      <label>Валюта себестоимости {index+1}<input required maxLength={3} value={row.currency} onChange={e=>patch(row.id,{currency:e.target.value})}/></label>
      <label>Себестоимость, minor units {index+1}<input required inputMode="numeric" value={row.amount} onChange={e=>patch(row.id,{amount:e.target.value})}/></label>
      <label>Источник себестоимости {index+1}<input required maxLength={240} value={row.source} onChange={e=>patch(row.id,{source:e.target.value})}/></label>
      <label>Себестоимость действует с {index+1}<input required type="datetime-local" step="0.001" value={row.from} onChange={e=>patch(row.id,{from:e.target.value})}/></label>
      <label>Себестоимость действует до {index+1}<input type="datetime-local" step="0.001" value={row.to} onChange={e=>patch(row.id,{to:e.target.value})}/></label>
      <Button type="button" variant="secondary" onClick={()=>onChange(rows.filter(value=>value.id!==row.id))}>Удалить интервал себестоимости {index+1}</Button>
    </fieldset>)}
    <Button type="button" variant="secondary" disabled={disabled||rows.length>=100}
      onClick={()=>onChange([...rows,{id:newId(),currency:"USD",amount:"",source:"",from:localDateTime(),to:""}])}>Добавить интервал себестоимости</Button>
  </section>;
}
function CostSummary({value,unit}:{value:CostSchedule;unit:string}){
  return <section aria-label="Сохранённая себестоимость">
    <h4>Сохранённая себестоимость</h4>
    {value?.costs.length?value.costs.map((cost,index)=><p key={index}>
      {exactMoney(cost.unitAmount?.minorUnits,cost.unitAmount?.currencyCode)} / {unit} · источник: {cost.sourceReference} · {dateText(cost.effectiveFrom)} — {cost.effectiveTo?dateText(cost.effectiveTo):"без окончания"}
    </p>):<p>Себестоимость неизвестна.</p>}
  </section>;
}
function marginRuleInput(value:string){
  if(!value.trim())return {};
  if(!/^(0|[1-9][0-9]*)$/.test(value)||Number(value)>10000)throw Error("Минимальная маржа должна быть от 0 до 10000 bps.");
  return {minimumMarginBps:Number(value)};
}

function sortConfigurationVersions(values:CatalogConfiguration[]) {
  return [...values].sort((a,b)=>a.configurationId.localeCompare(b.configurationId)
    ||(a.versionNumber===b.versionNumber?0:a.versionNumber>b.versionNumber?-1:1));
}

export function CatalogScreen() {
  const [items,setItems]=useState<CatalogItem[]>([]);
  const [books,setBooks]=useState<PriceBook[]>([]);
  const [canWrite,setCanWrite]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [search,setSearch]=useState("");
  const [kindFilter,setKindFilter]=useState("");
  const [lifecycleFilter,setLifecycleFilter]=useState("");
  const [bookSearch,setBookSearch]=useState("");
  const [migrationProfile,setMigrationProfile]=useState("");
  const [bookProfile,setBookProfile]=useState("");
  const [configurationProfile,setConfigurationProfile]=useState("");
  const [migrationBusy,setMigrationBusy]=useState(false);
  const [migrationResults,setMigrationResults]=useState<{message:string;outcome:"created"|"replayed"|"failed"}[]>([]);

  const [kind,setKind]=useState(CatalogItemKind.PRODUCT);
  const [createService,setCreateService]=useState(()=>serviceDraft());
  const [editService,setEditService]=useState(()=>serviceDraft());
  const [createCosts,setCreateCosts]=useState<CostRow[]>([]);
  const [editCosts,setEditCosts]=useState<CostRow[]>([]);
  const [sku,setSku]=useState("");
  const [name,setName]=useState("");
  const [description,setDescription]=useState("");
  const [category,setCategory]=useState("");
  const [family,setFamily]=useState("");
  const [unit,setUnit]=useState("each");
  const [lifecycle,setLifecycle]=useState(CatalogLifecycle.ACTIVE);

  const [selectedItemId,setSelectedItemId]=useState("");
  const [editSku,setEditSku]=useState("");
  const [editName,setEditName]=useState("");
  const [editDescription,setEditDescription]=useState("");
  const [editCategory,setEditCategory]=useState("");
  const [editFamily,setEditFamily]=useState("");
  const [editUnit,setEditUnit]=useState("");
  const [editLifecycle,setEditLifecycle]=useState(CatalogLifecycle.ACTIVE);

  const [bookName,setBookName]=useState("Основной прайс");
  const [nextBookName,setNextBookName]=useState("");
  const [bookMargin,setBookMargin]=useState("");
  const [nextBookMargin,setNextBookMargin]=useState("");
  const [selectedBookVersionId,setSelectedBookVersionId]=useState("");

  const [amount,setAmount]=useState("1250");
  const [currency,setCurrency]=useState("USD");
  const [quantityMin,setQuantityMin]=useState("1");
  const [quantityMax,setQuantityMax]=useState("");
  const [effectiveFrom,setEffectiveFrom]=useState(localDateTime);
  const [effectiveTo,setEffectiveTo]=useState("");
  const [promotionReference,setPromotionReference]=useState("");
  const [promotionVersion,setPromotionVersion]=useState("");
  const [customerAccountId,setCustomerAccountId]=useState("");
  const [segmentId,setSegmentId]=useState("");
  const [channelId,setChannelId]=useState("");
  const [resolveQuantity,setResolveQuantity]=useState("1");
  const [resolveAt,setResolveAt]=useState(localDateTime);
  const [resolveCustomerAccountId,setResolveCustomerAccountId]=useState("");
  const [resolveSegmentId,setResolveSegmentId]=useState("");
  const [resolveChannelId,setResolveChannelId]=useState("");
  const [resolved,setResolved]=useState<ResolvedPrice|null>(null);
  const [configurations,setConfigurations]=useState<CatalogConfiguration[]>([]);
  const [selectedConfigVersionId,setSelectedConfigVersionId]=useState("");
  const [configurationGroupsJson,setConfigurationGroupsJson]=useState(`[
  {
    "groupId":"group-core",
    "label":"Основной выбор",
    "minimumSelections":1,
    "maximumSelections":1,
    "options":[
      {"optionId":"option-standard","label":"Standard","requiredOptionIds":[],"incompatibleOptionIds":[]},
      {"optionId":"option-pro","label":"Pro","requiredOptionIds":[],"incompatibleOptionIds":[]}
    ]
  }
]`);
  const [configurationBundlesJson,setConfigurationBundlesJson]=useState("[]");
  const [configurationRulesJson,setConfigurationRulesJson]=useState("[]");
  const [selectedOptionIds,setSelectedOptionIds]=useState("");
  const [selectedBundleIds,setSelectedBundleIds]=useState("");
  const [configurationValidation,setConfigurationValidation]=useState<ConfigurationValidation|null>(null);

  const refresh=useCallback(async()=>{
    setBusy(true);setError("");setCanWrite(false);
    try {
      const [itemPage,bookPage]=await Promise.all([
        api.catalog.listCatalogItems({
          page:{pageSize:100,pageToken:""},search,
          ...(kindFilter?{kind:Number(kindFilter) as CatalogItemKind}:{}),
          ...(lifecycleFilter?{lifecycle:Number(lifecycleFilter) as CatalogLifecycle}:{})
        }),
        api.catalog.listPriceBooks({page:{pageSize:100,pageToken:""},search:bookSearch})
      ]);
      setCanWrite(itemPage.canWrite && bookPage.canWrite);
      setItems(itemPage.items);
      setBooks(bookPage.priceBooks);
      setSelectedItemId(current=>itemPage.items.some(item=>item.itemId===current)
        ?current:itemPage.items[0]?.itemId??"");
      setSelectedBookVersionId(current=>bookPage.priceBooks.some(book=>book.versionId===current)
        ?current:"");
    } catch(cause) {
      setError(errorText(cause));
    } finally {setBusy(false);}
  },[search,kindFilter,lifecycleFilter,bookSearch]);
  useEffect(()=>{void refresh();},[refresh]);
  useEffect(()=>{
    if(!selectedItemId){setConfigurations([]);setSelectedConfigVersionId("");return;}
    let active=true;
    void api.catalog.listCatalogConfigurations({
      itemId:selectedItemId,page:{pageSize:100,pageToken:""}
    }).then(page=>{
      if(!active)return;
      setConfigurations(sortConfigurationVersions(page.configurations));
      setSelectedConfigVersionId(current=>{
        const sorted=sortConfigurationVersions(page.configurations);
        return sorted.some(value=>value.versionId===current)?current:sorted[0]?.versionId??"";
      });
      setConfigurationValidation(null);
    }).catch(cause=>{if(active)setError(errorText(cause));});
    return ()=>{active=false;};
  },[selectedItemId]);

  const selectedItem=useMemo(()=>items.find(item=>item.itemId===selectedItemId),[items,selectedItemId]);
  const selectedConfiguration=useMemo(()=>configurations.find(value=>value.versionId===selectedConfigVersionId),
    [configurations,selectedConfigVersionId]);
  useEffect(()=>{
    if(!selectedConfiguration||selectedConfiguration.itemId!==selectedItemId)return;
    setConfigurationGroupsJson(JSON.stringify(selectedConfiguration.optionGroups.map(group=>({
      groupId:group.groupId,label:group.label,
      minimumSelections:group.minimumSelections,maximumSelections:group.maximumSelections,
      options:group.options.map(option=>({
        optionId:option.optionId,label:option.label,
        requiredOptionIds:[...option.requiredOptionIds],
        incompatibleOptionIds:[...option.incompatibleOptionIds],
        ...(option.compatibilityKey?{compatibilityKey:option.compatibilityKey}:{}),
        ...(option.compatibilityValue?{compatibilityValue:option.compatibilityValue}:{})
      }))
    })),null,2));
    setConfigurationBundlesJson(JSON.stringify(selectedConfiguration.bundles.map(bundle=>({
      bundleId:bundle.bundleId,label:bundle.label,optionIds:[...bundle.optionIds]
    })),null,2));
    setConfigurationRulesJson(JSON.stringify(selectedConfiguration.rules.map(rule=>({
      ruleId:rule.ruleId,kind:rule.kind,whenOptionId:rule.whenOptionId,
      targetOptionId:rule.targetOptionId,explanation:rule.explanation
    })),null,2));
    setSelectedOptionIds("");
    setSelectedBundleIds("");
    setConfigurationValidation(null);
  },[selectedConfiguration,selectedItemId]);
  const selectedBook=useMemo(()=>books.find(book=>book.versionId===selectedBookVersionId),[books,selectedBookVersionId]);
  useEffect(()=>setNextBookMargin(selectedBook?.minimumMarginBps?.toString()??""),[selectedBook?.versionId,selectedBook?.minimumMarginBps]);
  const selectedBookIsCurrent=useMemo(()=>selectedBook!==undefined&&books
    .filter(book=>book.priceBookId===selectedBook.priceBookId)
    .every(book=>book.versionNumber<=selectedBook.versionNumber),[books,selectedBook]);
  const publishedItems=useMemo(()=>items.filter(item=>
    item.publishedAt!==undefined&&item.lifecycle===CatalogLifecycle.ACTIVE
  ),[items]);

  useEffect(()=>{
    if(!selectedItem)return;
    setEditSku(selectedItem.sku);
    setEditName(selectedItem.name);
    setEditDescription(selectedItem.description);
    setEditCategory(selectedItem.category);
    setEditFamily(selectedItem.family);
    setEditUnit(selectedItem.unit);
    setEditLifecycle(selectedItem.lifecycle);setEditService(serviceDraft(selectedItem.serviceTerms));
    setEditCosts(costRows(selectedItem.costSchedule));
  },[selectedItem?.versionId]);

  function selectItem(item:CatalogItem) {
    setSelectedItemId(item.itemId);
    setEditSku(item.sku);
    setEditName(item.name);
    setEditDescription(item.description);
    setEditCategory(item.category);
    setEditFamily(item.family);
    setEditUnit(item.unit);
    setEditLifecycle(item.lifecycle);setEditService(serviceDraft(item.serviceTerms));
    setEditCosts(costRows(item.costSchedule));
    setResolved(null);
  }

  async function exportItemProfile() {
    if(!canWrite||!selectedItem||migrationBusy)return;
    const item=selectedItem;
    setMigrationBusy(true);setError("");setMigrationResults([]);
    try {
      const result=await api.catalog.getCatalogItem({itemId:item.itemId,versionId:item.versionId});
      if(result.item?.itemId!==item.itemId||result.item.versionId!==item.versionId)
        throw Error("Сервер не подтвердил точную выбранную версию.");
      setMigrationProfile(exportCatalogItemProfile([result.item]));
    } catch(cause) {setError(errorText(cause));}
    finally {setMigrationBusy(false);}
  }

  async function importItemProfile() {
    if(!canWrite||migrationBusy)return;
    setMigrationBusy(true);setError("");setNotice("");setMigrationResults([]);
    try {
      const entries=parseCatalogItemProfile(migrationProfile);
      const requests=await Promise.all(entries.map(catalogItemImportRequest));
      for(const request of requests){
        try {
          const result=await api.catalog.createCatalogItem(request);
          if(!result.item||!result.receipt)throw Error("Нет подтверждения записи. Повторите тот же профиль.");
          const message=request.sku+" · "+(result.receipt.replayed?"повтор квитанции":"создан черновик")
            +" · "+(result.receipt.originalRequestId??result.receipt.requestId);
          const outcome=result.receipt.replayed?"replayed":"created";
          setMigrationResults(previous=>[...previous,{message,outcome}]);
        } catch(cause) {
          setMigrationResults(previous=>[...previous,{message:request.sku+" · "+errorText(cause),outcome:"failed"}]);
        }
      }
      await refresh();
    } catch(cause) {setError(errorText(cause));}
    finally {setMigrationBusy(false);}
  }

  async function exportBookProfile() {
    if(!canWrite||!selectedBook?.publishedAt||migrationBusy)return;
    const book=selectedBook;
    setMigrationBusy(true);setError("");setMigrationResults([]);
    try {
      const entries: NonNullable<Awaited<ReturnType<typeof api.catalog.getPriceBook>>["priceEntries"]>=[];
      let cursor="";
      do {
        const result=await api.catalog.getPriceBook({
          priceBookId:book.priceBookId,versionId:book.versionId,
          page:{pageSize:100,pageToken:cursor}
        });
        if(result.priceBook?.versionId!==book.versionId||!result.priceBook.publishedAt||!result.pageInfo)
          throw Error("Нет подтверждения точной версии прайс-листа.");
        entries.push(...result.priceEntries);
        const next=result.pageInfo.nextPageToken;
        if(next&&next===cursor)throw Error("Курсор экспорта не продвинулся.");
        cursor=next;
      }while(cursor);
      setBookProfile(exportPriceBookProfile(book,entries));
    }catch(cause){setError(errorText(cause));}
    finally{setMigrationBusy(false);}
  }

  async function importBookProfile() {
    if(!canWrite||migrationBusy)return;
    setMigrationBusy(true);setError("");setNotice("");setMigrationResults([]);
    try{
      const requests=await priceBookImportRequests(parsePriceBookProfile(bookProfile));
      const saved=await api.catalog.createPriceBook(requests.book);
      if(!saved.priceBook||!saved.receipt)throw Error("Нет подтверждения записи прайс-листа.");
      setMigrationResults([{message:saved.priceBook.name+" · "+(saved.receipt.replayed?"повтор квитанции":"создан черновик")+" · "+(saved.receipt.originalRequestId??saved.receipt.requestId),outcome:saved.receipt.replayed?"replayed":"created"}]);
      for(const request of requests.entries){
        try{
          const result=await api.catalog.addPriceEntry(request);
          if(!result.priceEntry||!result.receipt)throw Error("Нет подтверждения записи цены.");
          const receipt=result.receipt;
          setMigrationResults(previous=>[...previous,{message:request.priceEntryId+" · "+(receipt.replayed?"повтор квитанции":"цена добавлена")+" · "+(receipt.originalRequestId??receipt.requestId),outcome:receipt.replayed?"replayed":"created"}]);
        }catch(cause){setMigrationResults(previous=>[...previous,{message:request.priceEntryId+" · "+errorText(cause),outcome:"failed"}]);}
      }
      await refresh();
    }catch(cause){setError(errorText(cause));}
    finally{setMigrationBusy(false);}
  }

  async function exportSelectedConfiguration() {
    if(!canWrite||!selectedConfiguration?.publishedAt||migrationBusy)return;
    const value=selectedConfiguration;
    setMigrationBusy(true);setError("");setMigrationResults([]);
    try{
      const response=await api.catalog.getCatalogConfiguration({configurationId:value.configurationId,versionId:value.versionId});
      if(!response.configuration?.publishedAt||response.configuration.versionId!==value.versionId)
        throw Error("Не подтверждена точная опубликованная конфигурация.");
      setConfigurationProfile(exportConfigurationProfile([response.configuration]));
    }catch(cause){setError(errorText(cause));}
    finally{setMigrationBusy(false);}
  }

  async function importConfigurations() {
    if(!canWrite||migrationBusy)return;
    setMigrationBusy(true);setError("");setNotice("");setMigrationResults([]);
    try{
      const values=parseConfigurationProfile(configurationProfile);
      const requests=await Promise.all(values.map(configurationImportRequest));
      for(const request of requests){
        try{
          const source=values.find(value=>value.versionId===request.versionId);
          const target=(await api.catalog.getCatalogItem({itemId:request.itemId,versionId:request.itemVersionId})).item;
          if(!source||!target?.publishedAt||target.family!==source.family||target.category!==source.category)
            throw Error("Требуется исходная опубликованная версия товара с той же категорией и семейством.");
          const result=await api.catalog.createCatalogConfiguration(request);
          if(!result.configuration||!result.receipt)throw Error("Нет подтверждения записи конфигурации.");
          const receipt=result.receipt;
          setMigrationResults(previous=>[...previous,{message:request.configurationId+" · "+(receipt.replayed?"повтор квитанции":"создан черновик")+" · "+(receipt.originalRequestId??receipt.requestId),outcome:receipt.replayed?"replayed":"created"}]);
        }catch(cause){setMigrationResults(previous=>[...previous,{message:request.configurationId+" · "+errorText(cause),outcome:"failed"}]);}
      }
      if(selectedItem){
        const result=await api.catalog.listCatalogConfigurations({itemId:selectedItem.itemId,page:{pageSize:100,pageToken:""}});
        setConfigurations(sortConfigurationVersions(result.configurations));
      }
    }catch(cause){setError(errorText(cause));}
    finally{setMigrationBusy(false);}
  }

  async function createItem(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();if(!canWrite)return;setError("");setNotice("");
    try {
      const created=await api.catalog.createCatalogItem({
        itemId:newId(),versionId:newId(),kind,sku:sku.trim(),name:name.trim(),
        description:description.trim(),category:category.trim(),family:family.trim(),
        unit:unit.trim(),lifecycle,serviceTerms:serviceInput(createService),costSchedule:costInput(createCosts),
        precondition:{idempotencyKey:newId()}
      });
      const item=created.item;
      if(!item)throw Error("Сервер не вернул созданную версию товара.");
      await api.catalog.publishCatalogItem({
        itemId:item.itemId,versionId:item.versionId,
        precondition:{idempotencyKey:newId(),expectedVersion:item.versionNumber}
      });
      setSku("");setName("");setDescription("");setCategory("");setFamily("");
      setUnit("each");setCreateService(serviceDraft());setCreateCosts([]);setKind(CatalogItemKind.PRODUCT);setLifecycle(CatalogLifecycle.ACTIVE);
      setNotice("Каталожная позиция создана и опубликована.");
      await refresh();
      selectItem(item);
    } catch(cause) {setError(errorText(cause));}
  }

  async function createItemVersion(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!canWrite||!selectedItem)return;
    setError("");setNotice("");setResolved(null);
    try {
      const updated=await api.catalog.updateCatalogItem({
        itemId:selectedItem.itemId,versionId:newId(),kind:selectedItem.kind,
        sku:editSku.trim(),name:editName.trim(),description:editDescription.trim(),
        category:editCategory.trim(),family:editFamily.trim(),unit:editUnit.trim(),
        lifecycle:editLifecycle,serviceTerms:serviceInput(editService),costSchedule:costInput(editCosts),
        precondition:{idempotencyKey:newId(),expectedVersion:selectedItem.versionNumber}
      });
      const item=updated.item;
      if(!item)throw Error("Сервер не вернул новую версию позиции.");
      await api.catalog.publishCatalogItem({
        itemId:item.itemId,versionId:item.versionId,
        precondition:{idempotencyKey:newId(),expectedVersion:item.versionNumber}
      });
      setNotice("Новая версия опубликована. Предыдущая версия сохранена.");
      await refresh();
      selectItem(item);
    } catch(cause) {
      const message=errorText(cause);
      await refresh();
      setError(message);
    }
  }

  async function publishItem() {
    if(!canWrite||!selectedItem)return;
    setError("");setNotice("");
    try {
      await api.catalog.publishCatalogItem({
        itemId:selectedItem.itemId,versionId:selectedItem.versionId,
        precondition:{idempotencyKey:newId(),expectedVersion:selectedItem.versionNumber}
      });
      setNotice("Текущая версия каталожной позиции опубликована.");
      await refresh();
    } catch(cause) {setError(errorText(cause));}
  }


  async function createConfiguration(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!canWrite||!selectedItem||!selectedItem.publishedAt)return;
    setError("");setNotice("");setConfigurationValidation(null);
    try {
      const optionGroups=JSON.parse(configurationGroupsJson) as ConfigurationOptionGroup[];
      const bundles=JSON.parse(configurationBundlesJson) as ConfigurationBundle[];
      const rules=JSON.parse(configurationRulesJson) as ConfigurationRule[];
      const created=await api.catalog.createCatalogConfiguration({
        configurationId:newId(),versionId:newId(),itemId:selectedItem.itemId,
        itemVersionId:selectedItem.versionId,optionGroups,bundles,rules,
        precondition:{idempotencyKey:newId()}
      });
      const value=created.configuration;
      if(!value)throw Error("Сервер не вернул конфигурацию.");
      setSelectedConfigVersionId(value.versionId);
      setNotice("Черновая версия конфигурации создана. Проверьте правила и опубликуйте её.");
      const page=await api.catalog.listCatalogConfigurations({
        itemId:selectedItem.itemId,page:{pageSize:100,pageToken:""}
      });
      setConfigurations(sortConfigurationVersions(page.configurations));
      setSelectedConfigVersionId(value.versionId);
    } catch(cause) {setError(errorText(cause));}
  }

  async function createConfigurationVersion() {
    if(!canWrite||!selectedItem||!selectedConfiguration)return;
    setError("");setNotice("");setConfigurationValidation(null);
    try {
      const optionGroups=JSON.parse(configurationGroupsJson) as ConfigurationOptionGroup[];
      const bundles=JSON.parse(configurationBundlesJson) as ConfigurationBundle[];
      const rules=JSON.parse(configurationRulesJson) as ConfigurationRule[];
      const created=await api.catalog.createCatalogConfiguration({
        configurationId:selectedConfiguration.configurationId,versionId:newId(),
        itemId:selectedItem.itemId,itemVersionId:selectedItem.versionId,
        optionGroups,bundles,rules,
        precondition:{idempotencyKey:newId(),expectedVersion:selectedConfiguration.versionNumber}
      });
      const value=created.configuration;
      if(!value)throw Error("Сервер не вернул новую версию конфигурации.");
      const page=await api.catalog.listCatalogConfigurations({
        itemId:selectedItem.itemId,page:{pageSize:100,pageToken:""}
      });
      setConfigurations(sortConfigurationVersions(page.configurations));
      setSelectedConfigVersionId(value.versionId);
      setNotice("Создана новая неизменяемая версия конфигурации.");
    } catch(cause) {setError(errorText(cause));}
  }

  async function publishConfiguration() {
    if(!canWrite||!selectedConfiguration)return;
    setError("");setNotice("");setConfigurationValidation(null);
    try {
      await api.catalog.publishCatalogConfiguration({
        configurationId:selectedConfiguration.configurationId,
        versionId:selectedConfiguration.versionId,
        precondition:{idempotencyKey:newId(),expectedVersion:selectedConfiguration.versionNumber}
      });
      const page=await api.catalog.listCatalogConfigurations({
        itemId:selectedConfiguration.itemId,page:{pageSize:100,pageToken:""}
      });
      setConfigurations(sortConfigurationVersions(page.configurations));
      setNotice("Точная версия конфигурации опубликована и доступна для Quote.");
    } catch(cause) {setError(errorText(cause));}
  }

  async function validateConfiguration(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!selectedConfiguration)return;
    setError("");setNotice("");setConfigurationValidation(null);
    try {
      const result=await api.catalog.validateCatalogConfiguration({
        configurationId:selectedConfiguration.configurationId,
        versionId:selectedConfiguration.versionId,
        selection:{
          optionIds:selectedOptionIds.split(",").map(value=>value.trim()).filter(Boolean),
          bundleIds:selectedBundleIds.split(",").map(value=>value.trim()).filter(Boolean)
        }
      });
      setConfigurationValidation(result.validation??null);
    } catch(cause) {setError(errorText(cause));}
  }

  async function createBook(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();if(!canWrite)return;setError("");setNotice("");
    try {
      const created=await api.catalog.createPriceBook({
        priceBookId:newId(),versionId:newId(),name:bookName.trim(),...marginRuleInput(bookMargin),
        precondition:{idempotencyKey:newId()}
      });
      const book=created.priceBook;
      if(!book)throw Error("Сервер не вернул Price Book.");
      setNotice("Прайс-лист создан. Добавьте цены в его черновую версию.");
      await refresh();
      setSelectedBookVersionId(book.versionId);
    } catch(cause) {setError(errorText(cause));}
  }

  async function createBookVersion(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!canWrite||!selectedBook)return;
    setError("");setNotice("");setResolved(null);
    try {
      const created=await api.catalog.createPriceBookVersion({
        priceBookId:selectedBook.priceBookId,versionId:newId(),
        name:nextBookName.trim()||selectedBook.name+" — новая версия",...marginRuleInput(nextBookMargin),
        precondition:{idempotencyKey:newId(),expectedVersion:selectedBook.versionNumber}
      });
      const book=created.priceBook;
      if(!book)throw Error("Сервер не вернул новую версию прайс-листа.");
      setNotice("Создана новая черновая версия. Добавьте цены и опубликуйте её.");
      setNextBookName("");
      await refresh();
      setSelectedBookVersionId(book.versionId);
    } catch(cause) {setError(errorText(cause));}
  }

  async function addPriceEntry(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!canWrite||!selectedItem||!selectedBook)return;
    setError("");setNotice("");setResolved(null);
    try {
      const from=timestamp(effectiveFrom),to=timestamp(effectiveTo);
      if(!from)throw Error("Укажите начало периода действия цены.");
      if(!/^(0|[1-9][0-9]*)$/.test(amount))throw Error("Цена должна быть целым числом minor units.");
      const promotion=promotionReference.trim()||promotionVersion.trim()
        ?{sourceReference:promotionReference.trim(),sourceVersion:BigInt(promotionVersion)}:undefined;
      if(promotion&&(!promotion.sourceReference||promotion.sourceVersion<1n||promotion.sourceVersion>9223372036854775807n||!to))
        throw Error("Промоцена требует основания, положительной версии и даты окончания.");
      await api.catalog.addPriceEntry({
        priceEntryId:newId(),priceBookId:selectedBook.priceBookId,
        priceBookVersionId:selectedBook.versionId,catalogItemId:selectedItem.itemId,
        catalogItemVersionId:selectedItem.versionId,
        unitAmount:{minorUnits:BigInt(amount),currencyCode:currency.trim().toUpperCase()},
        quantityMin:quantityMin.trim(),...(quantityMax.trim()?{quantityMax:quantityMax.trim()}:{}),
        effectiveFrom:from,...(to?{effectiveTo:to}:{}),...(promotion?{promotion}:{}),
        ...(customerAccountId.trim()?{customerAccountId:customerAccountId.trim()}:{}),
        ...(segmentId.trim()?{segmentId:segmentId.trim()}:{}),
        ...(channelId.trim()?{channelId:channelId.trim()}:{}),
        precondition:{idempotencyKey:newId(),expectedVersion:selectedBook.versionNumber}
      });
      setNotice("Цена добавлена в черновую версию прайс-листа.");
    } catch(cause) {setError(errorText(cause));}
  }

  async function publishBook() {
    if(!canWrite||!selectedBook)return;
    setError("");setNotice("");setResolved(null);
    try {
      await api.catalog.publishPriceBook({
        priceBookId:selectedBook.priceBookId,versionId:selectedBook.versionId,
        precondition:{idempotencyKey:newId(),expectedVersion:selectedBook.versionNumber}
      });
      setNotice("Версия прайс-листа опубликована.");
      await refresh();
    } catch(cause) {setError(errorText(cause));}
  }

  async function resolve(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!selectedItem||!selectedBook)return;
    setError("");setNotice("");setResolved(null);
    try {
      const effectiveAt=timestamp(resolveAt);
      if(!effectiveAt)throw Error("Укажите момент расчёта цены.");
      const result=await api.catalog.resolvePrice({
        priceBookId:selectedBook.priceBookId,priceBookVersionId:selectedBook.versionId,
        catalogItemVersionId:selectedItem.versionId,quantity:resolveQuantity.trim(),
        currencyCode:currency.trim().toUpperCase(),effectiveAt,
        ...(resolveCustomerAccountId.trim()?{customerAccountId:resolveCustomerAccountId.trim()}:{}),
        ...(resolveSegmentId.trim()?{segmentId:resolveSegmentId.trim()}:{}),
        ...(resolveChannelId.trim()?{channelId:resolveChannelId.trim()}: {})
      });
      setResolved(result.price??null);
      if(!result.price)throw Error("Сервер не вернул рассчитанную цену.");
    } catch(cause) {setError(errorText(cause));}
  }

  return <main className={styles.page}>
    <PageHeader title="Каталог и цены"
      description="Товары, услуги, неизменяемые версии прайс-листов и воспроизводимый расчёт цены."
      actions={<Button onClick={()=>void refresh()} disabled={busy}>Обновить</Button>}/>
    {error?<FeedbackPanel tone="danger" title="Операция не выполнена">{error}</FeedbackPanel>:null}
    {notice?<FeedbackPanel tone="success" title="Готово">{notice}</FeedbackPanel>:null}

    {canWrite&&<section className={styles.section}>
      <h2>Перенос позиций каталога</h2>
      <p>Порядок переноса: импортируйте и опубликуйте точные версии товаров и услуг; затем перенесите конфигурации и прайс-листы. Клиентские ссылки должны уже существовать в целевом рабочем пространстве. После проверки квитанций и правил опубликуйте нужные черновики вручную.</p>
      <p>Профиль версии 1: экспорт выбранной точной версии, импорт позиций как новых черновиков в текущем рабочем пространстве. История и внешние доказательства не переносятся. Прайс-листы и конфигурации переносятся отдельно. Повтор того же профиля возвращает исходные квитанции; существующие позиции не перезаписываются. Каждая позиция подтверждается отдельно.</p>
      <div className={styles.profileField}>
        <label htmlFor="catalog-item-profile">Профиль переноса каталога</label>
        <textarea id="catalog-item-profile" rows={8} value={migrationProfile}
          disabled={busy||migrationBusy} onChange={event=>setMigrationProfile(event.target.value)}/>
      </div>
      <div className={styles.actions}>
        <Button type="button" variant="secondary" disabled={busy||migrationBusy||!selectedItem}
          onClick={()=>void exportItemProfile()}>Экспорт выбранной версии</Button>
        <Button type="button" disabled={busy||migrationBusy||!migrationProfile.trim()}
          onClick={()=>void importItemProfile()}>Импорт черновиков</Button>
      </div>
      <h3>Перенос прайс-листа</h3>
      <p>Экспортируется точная опубликованная версия со всеми ценами. Импорт создаёт черновик с исходными идентификаторами; товары должны быть предварительно опубликованы, а указанные клиенты существовать в рабочем пространстве. История не восстанавливается. Каждая запись подтверждается отдельно.</p>
      <div className={styles.profileField}>
        <label htmlFor="catalog-price-book-profile">Профиль переноса прайс-листа</label>
        <textarea id="catalog-price-book-profile" rows={8} value={bookProfile}
          disabled={busy||migrationBusy} onChange={event=>setBookProfile(event.target.value)}/>
      </div>
      <div className={styles.actions}>
        <Button type="button" variant="secondary" disabled={busy||migrationBusy||!selectedBook?.publishedAt} onClick={()=>void exportBookProfile()}>Экспорт прайс-листа</Button>
        <Button type="button" disabled={busy||migrationBusy||!bookProfile.trim()} onClick={()=>void importBookProfile()}>Импорт прайс-листа в черновик</Button>
      </div>
      <h3>Перенос конфигураций</h3>
      <p>Точная опубликованная конфигурация: группы, варианты, комплекты и правила совместимости. Импорт создаёт черновики для уже опубликованных версий товаров, без перезаписи или автоматической публикации.</p>
      <div className={styles.profileField}>
        <label htmlFor="catalog-configuration-profile">Профиль переноса конфигураций</label>
        <textarea id="catalog-configuration-profile" rows={8} value={configurationProfile}
          disabled={busy||migrationBusy} onChange={event=>setConfigurationProfile(event.target.value)}/>
      </div>
      <div className={styles.actions}>
        <Button type="button" variant="secondary" disabled={busy||migrationBusy||!selectedConfiguration?.publishedAt} onClick={()=>void exportSelectedConfiguration()}>Экспорт конфигурации</Button>
        <Button type="button" disabled={busy||migrationBusy||!configurationProfile.trim()} onClick={()=>void importConfigurations()}>Импорт конфигураций в черновики</Button>
      </div>
      {migrationResults.length>0&&<div role="status">
        <p>{migrationBusy?"Обработка профиля":"Результат переноса"}: создано {migrationResults.filter(result=>result.outcome==="created").length}, повторено {migrationResults.filter(result=>result.outcome==="replayed").length}, ошибок {migrationResults.filter(result=>result.outcome==="failed").length}.</p>
        {migrationResults.map((result,index)=><p key={index}>{result.message}</p>)}
        {!migrationBusy&&migrationResults.some(result=>result.outcome==="failed")&&<p>Проверьте указанные ошибки. Уже подтверждённые записи сохранены; повторите тот же профиль после устранения причины.</p>}
      </div>}
    </section>}
    <section className={styles.section}>
      <h2>Товары и услуги</h2>
      <div className={styles.filters}>
        <label>Поиск по каталогу<input value={search} onChange={event=>setSearch(event.target.value)} placeholder="Название или артикул"/></label>
        <label>Тип
          <select value={kindFilter} onChange={event=>setKindFilter(event.target.value)}>
            <option value="">Все типы</option>
            <option value={CatalogItemKind.PRODUCT}>Товары</option>
            <option value={CatalogItemKind.SERVICE}>Услуги</option>
          </select>
        </label>
        <label>Состояние
          <select value={lifecycleFilter} onChange={event=>setLifecycleFilter(event.target.value)}>
            <option value="">Все состояния</option>
            <option value={CatalogLifecycle.ACTIVE}>Активные</option>
            <option value={CatalogLifecycle.INACTIVE}>Неактивные</option>
            <option value={CatalogLifecycle.RETIRED}>Снятые с выбора</option>
          </select>
        </label>
      </div>
      {canWrite&&<form className={styles.form} onSubmit={createItem}>
        <h3>Новая позиция</h3>
        <label>Тип
          <select value={kind} onChange={event=>setKind(Number(event.target.value) as CatalogItemKind)}>
            <option value={CatalogItemKind.PRODUCT}>Товар</option>
            <option value={CatalogItemKind.SERVICE}>Услуга</option>
          </select>
        </label>
        <label>Артикул / код<input required value={sku} onChange={event=>setSku(event.target.value)}/></label>
        <label>Название<input required value={name} onChange={event=>setName(event.target.value)}/></label>
        <label>Описание<input value={description} onChange={event=>setDescription(event.target.value)}/></label>
        <label>Категория<input value={category} onChange={event=>setCategory(event.target.value)}/></label>
        <label>Семейство<input value={family} onChange={event=>setFamily(event.target.value)}/></label>
        <label>Единица измерения<input required value={unit} onChange={event=>setUnit(event.target.value)}/></label>
        <label>Состояние
          <select value={lifecycle} onChange={event=>setLifecycle(Number(event.target.value) as CatalogLifecycle)}>
            <option value={CatalogLifecycle.ACTIVE}>Активен</option>
            <option value={CatalogLifecycle.INACTIVE}>Неактивен</option>
            <option value={CatalogLifecycle.RETIRED}>Снят с выбора</option>
          </select>
        </label>
        <h4>Стандартные условия обслуживания</h4>
        <ServiceTermsEditor value={createService} onChange={setCreateService} disabled={busy}/>
        <CostEditor rows={createCosts} onChange={setCreateCosts} disabled={busy}/>
        <Button type="submit" disabled={busy||!serviceReady(createService)||!sku.trim()||!name.trim()||!unit.trim()}>Создать и опубликовать</Button>
      </form>}
      <div className={styles.list}>
        {items.map(item=><button type="button" key={item.itemId}
          className={item.itemId===selectedItemId?styles.selected:styles.record}
          onClick={()=>selectItem(item)}>
          <strong>{item.name}</strong>
          <span>{item.sku} · {itemKindLabel(item.kind)} · v{item.versionNumber}</span>
          <small>{lifecycleLabel(item.lifecycle)} · {item.publishedAt?dateText(item.publishedAt):"Черновик"} · {item.unit}</small>
        </button>)}
        {!items.length?<p className={styles.muted}>Каталог пока пуст.</p>:null}
      </div>
      {selectedItem&&<section><h3>Условия обслуживания версии {selectedItem.versionId}</h3><ServiceTermsSummary value={selectedItem.serviceTerms}/><CostSummary value={selectedItem.costSchedule} unit={selectedItem.unit}/></section>}
      {canWrite&&selectedItem?<form className={styles.form} onSubmit={createItemVersion}>
        <h3>Новая версия: {selectedItem.sku} · v{selectedItem.versionNumber}</h3>
        <label>Артикул / код<input required value={editSku} onChange={event=>setEditSku(event.target.value)}/></label>
        <label>Название<input required value={editName} onChange={event=>setEditName(event.target.value)}/></label>
        <label>Описание<input value={editDescription} onChange={event=>setEditDescription(event.target.value)}/></label>
        <label>Категория<input value={editCategory} onChange={event=>setEditCategory(event.target.value)}/></label>
        <label>Семейство<input value={editFamily} onChange={event=>setEditFamily(event.target.value)}/></label>
        <label>Единица измерения<input required value={editUnit} onChange={event=>{setEditUnit(event.target.value);setEditCosts([]);}}/></label>
        <label>Состояние
          <select value={editLifecycle} onChange={event=>setEditLifecycle(Number(event.target.value) as CatalogLifecycle)}>
            <option value={CatalogLifecycle.ACTIVE}>Активен</option>
            <option value={CatalogLifecycle.INACTIVE}>Неактивен</option>
            <option value={CatalogLifecycle.RETIRED}>Снят с выбора</option>
          </select>
        </label>
        <h4>Стандартные условия новой версии</h4>
        <ServiceTermsEditor value={editService} onChange={setEditService} disabled={busy||!selectedItem.publishedAt}/>
        <p>Смена единицы измерения очищает список прежних стоимостей; введите стоимость новой единицы.</p>
        <CostEditor rows={editCosts} onChange={setEditCosts} disabled={busy||!selectedItem.publishedAt}/>
        <Button type="submit" disabled={busy||!serviceReady(editService)||!selectedItem.publishedAt||!editSku.trim()||!editName.trim()||!editUnit.trim()}>Создать и опубликовать версию</Button>
        {!selectedItem.publishedAt?<Button type="button" onClick={()=>void publishItem()} disabled={busy}>Опубликовать черновую версию</Button>:null}
      </form>:null}
    </section>


    <section className={styles.section}>
      <h2>Конфигурации продуктов</h2>
      <p className={styles.hint}>Каждая конфигурация привязана к точной опубликованной версии товара, его семейству и категории. Группы, bundles, зависимости и совместимость сохраняются как неизменяемые версии.</p>
      <label>Товар для конфигурации
        <select aria-label="Товар для конфигурации" value={selectedItem?.itemId??""} onChange={event=>{
          const item=items.find(value=>value.itemId===event.target.value);
          if(item)selectItem(item);
        }}>
          {publishedItems.map(item=><option key={item.versionId} value={item.itemId}>{item.name} · {item.family||"без семейства"} / {item.category||"без категории"} · {item.versionId}</option>)}
        </select>
      </label>
      <div className={styles.list}>
        {configurations.map(configuration=><button type="button" key={configuration.versionId}
          className={configuration.versionId===selectedConfigVersionId?styles.selected:styles.record}
          onClick={()=>{setSelectedConfigVersionId(configuration.versionId);setConfigurationValidation(null);}}>
          <strong>{configuration.configurationId} · v{configuration.versionNumber.toString()}</strong>
          <span>{configuration.family} / {configuration.category} · item {configuration.itemVersionId}</span>
          <small>{configuration.publishedAt?"Опубликована "+dateText(configuration.publishedAt):"Черновик"} · {configuration.versionId}</small>
        </button>)}
        {!configurations.length?<p className={styles.muted}>Для выбранной позиции конфигураций пока нет.</p>:null}
      </div>
      {canWrite&&selectedItem?.publishedAt&&<form className={styles.form} onSubmit={createConfiguration}>
        <h3>Новая конфигурация для {selectedItem.name}</h3>
        <label>Группы и опции (JSON)
          <textarea rows={9} value={configurationGroupsJson} onChange={event=>setConfigurationGroupsJson(event.target.value)}/>
        </label>
        <label>Bundles (JSON)
          <textarea rows={4} value={configurationBundlesJson} onChange={event=>setConfigurationBundlesJson(event.target.value)}/>
        </label>
        <label>Зависимости и ограничения совместимости (JSON)
          <textarea rows={5} value={configurationRulesJson} onChange={event=>setConfigurationRulesJson(event.target.value)}/>
        </label>
        <p className={styles.hint}>Для правила используйте kind 1 (requires) или 2 (excludes), whenOptionId, targetOptionId и объяснение. Варианты также поддерживают requiredOptionIds, incompatibleOptionIds и пару compatibilityKey / compatibilityValue.</p>
        <Button type="submit" disabled={busy}>Создать черновую версию</Button>
      </form>}
      {canWrite&&selectedConfiguration&&<div className={styles.form}>
        <h3>Версия {selectedConfiguration.versionNumber.toString()}</h3>
        <p>Позиция: {selectedConfiguration.itemId} / {selectedConfiguration.itemVersionId}</p>
        <p>{selectedConfiguration.publishedAt?"Опубликована":"Черновик"}</p>
        <Button type="button" variant="secondary" onClick={()=>void createConfigurationVersion()} disabled={busy}>Создать новую версию</Button>
        {!selectedConfiguration.publishedAt&&<Button type="button" onClick={()=>void publishConfiguration()} disabled={busy}>Опубликовать конфигурацию</Button>}
      </div>}
      {selectedConfiguration&&<form className={styles.form} onSubmit={validateConfiguration}>
        <h3>Проверка выбранной конфигурации</h3>
        <label>Option IDs (через запятую)
          <input value={selectedOptionIds} onChange={event=>setSelectedOptionIds(event.target.value)} placeholder="option-standard"/>
        </label>
        <label>Bundle IDs (через запятую)
          <input value={selectedBundleIds} onChange={event=>setSelectedBundleIds(event.target.value)} placeholder="bundle-standard"/>
        </label>
        <Button type="submit" variant="secondary" disabled={busy}>Проверить совместимость</Button>
        {configurationValidation&&<div className={styles.result}>
          <strong>{configurationValidation.valid?"Конфигурация допустима":"Найдены конфликты"}</strong>
          {configurationValidation.conflicts.map((conflict,index)=><p key={conflict.code+":"+index}>{conflict.code}: {conflict.explanation}</p>)}
          {configurationValidation.snapshot&&<p>Проверенная версия: {configurationValidation.snapshot.configurationVersionId} · товар: {configurationValidation.snapshot.itemVersionId}</p>}
        </div>}
      </form>}
    </section>

    <section className={styles.section}>
      <h2>Price Books</h2>
      {canWrite&&<form className={styles.form} onSubmit={createBook}>
        <label>Название прайс-листа<input required value={bookName} onChange={event=>setBookName(event.target.value)}/></label>
        <label>Минимальная маржа (bps)<input inputMode="numeric" value={bookMargin} onChange={e=>setBookMargin(e.target.value)}/></label>
        <p>0 — нулевой порог; пусто — правило не задано, требуется исключительное согласование.</p>
        <Button type="submit" disabled={busy||!bookName.trim()}>Создать прайс-лист</Button>
      </form>}
      <div className={styles.filters}>
        <label>Поиск прайс-листов<input value={bookSearch} onChange={event=>setBookSearch(event.target.value)} placeholder="Название или ID"/></label>
      </div>
      <div className={styles.list}>
        {books.map(book=><button type="button" key={book.versionId}
          className={book.versionId===selectedBookVersionId?styles.selected:styles.record}
          onClick={()=>{setSelectedBookVersionId(book.versionId);setResolved(null);}}>
          <strong>{book.name}</strong>
          <span>v{book.versionNumber} · {book.versionId}</span>
          <small>{book.publishedAt?dateText(book.publishedAt):"Черновик"} · {book.priceBookId}</small>
          <span>Минимальная маржа: {book.minimumMarginBps===undefined?"не задана":book.minimumMarginBps+" bps"}</span>
        </button>)}
        {!books.length?<p className={styles.muted}>Прайс-листов пока нет.</p>:null}
      </div>
      {canWrite&&selectedBook?<form className={styles.form} onSubmit={createBookVersion}>
        <h3>Новая версия: {selectedBook.name} · v{selectedBook.versionNumber}</h3>
        <label>Название новой версии<input value={nextBookName} onChange={event=>setNextBookName(event.target.value)} placeholder={selectedBook.name+" — новая версия"}/></label>
        <label>Минимальная маржа новой версии (bps)<input inputMode="numeric" value={nextBookMargin} onChange={e=>setNextBookMargin(e.target.value)}/></label>
        <p>Пустое поле сохраняет прежний порог.</p>
        <Button type="submit" variant="secondary" disabled={busy||!selectedBook.publishedAt||!selectedBookIsCurrent}>Создать новую версию</Button>
        <Button type="button" onClick={()=>void publishBook()} disabled={busy||Boolean(selectedBook.publishedAt)}>Опубликовать выбранную версию</Button>
      </form>:null}
    </section>

    {canWrite&&<section className={styles.section}>
      <h2>Добавить цену</h2>
      <form className={styles.form} onSubmit={addPriceEntry}>
        <label>Товар или услуга<select value={selectedItem?.itemId??""} onChange={event=>{
          const item=items.find(value=>value.itemId===event.target.value);
          if(item)selectItem(item);
        }}>
          {publishedItems.map(item=><option key={item.versionId} value={item.itemId}>{item.name} · {item.versionId}</option>)}
        </select></label>
        <label>Точная версия Price Book<select value={selectedBookVersionId} onChange={event=>setSelectedBookVersionId(event.target.value)}>
          <option value="">Выберите прайс-лист и версию</option>
          {books.map(book=><option key={book.versionId} value={book.versionId}>{book.name} · v{book.versionNumber} · {book.publishedAt?"опубликована":"черновик"}</option>)}
        </select></label>
        <label>Цена за единицу, minor units<input inputMode="numeric" pattern="[0-9]+" required value={amount} onChange={event=>setAmount(event.target.value)}/></label>
        <label>Валюта ISO 4217<input required maxLength={3} value={currency} onChange={event=>setCurrency(event.target.value.toUpperCase())}/></label>
        <label>Количество от<input required value={quantityMin} onChange={event=>setQuantityMin(event.target.value)} placeholder="1"/></label>
        <label>Количество до (не включая)<input value={quantityMax} onChange={event=>setQuantityMax(event.target.value)} placeholder="без верхней границы"/></label>
        <label>Действует с<input type="datetime-local" required value={effectiveFrom} onChange={event=>setEffectiveFrom(event.target.value)}/></label>
        <label>Действует до<input type="datetime-local" value={effectiveTo} onChange={event=>setEffectiveTo(event.target.value)}/></label>
        <label>Основание промоцены (необязательно)<input value={promotionReference} onChange={event=>setPromotionReference(event.target.value)} maxLength={240}/></label>
        <label>Версия основания промоцены<input inputMode="numeric" pattern="[0-9]+" value={promotionVersion} onChange={event=>setPromotionVersion(event.target.value)}/></label>
        <label>Account ID (необязательно)<input value={customerAccountId} onChange={event=>setCustomerAccountId(event.target.value)} placeholder="ID существующего активного клиента"/></label>
        <label>Segment ID (необязательно)<input value={segmentId} onChange={event=>setSegmentId(event.target.value)}/></label>
        <label>Channel ID (необязательно)<input value={channelId} onChange={event=>setChannelId(event.target.value)}/></label>
        <p className={styles.hint}>Пустые поля контекста означают точное отсутствие этого измерения, а не wildcard. Дата и время вводятся в часовом поясе браузера и сохраняются как UTC. Цена добавляется только в черновую версию прайс-листа.</p>
        <Button type="submit" disabled={busy||!publishedItems.some(item=>item.itemId===selectedItemId)||!selectedBook||Boolean(selectedBook.publishedAt)}>Добавить цену</Button>
      </form>
    </section>}

    <section className={styles.section}>
      <h2>Рассчитать цену</h2>
      <form className={styles.form} onSubmit={resolve}>
        <label>Товар или услуга<select value={selectedItem?.itemId??""} onChange={event=>{
          const item=items.find(value=>value.itemId===event.target.value);
          if(item)selectItem(item);
        }}>
          {publishedItems.map(item=><option key={item.versionId} value={item.itemId}>{item.name} · {item.versionId}</option>)}
        </select></label>
        <label>Точная версия Price Book<select value={selectedBookVersionId} onChange={event=>setSelectedBookVersionId(event.target.value)}>
          <option value="">Выберите прайс-лист и версию</option>
          {books.map(book=><option key={book.versionId} value={book.versionId}>{book.name} · v{book.versionNumber}</option>)}
        </select></label>
        <label>Количество<input required value={resolveQuantity} onChange={event=>setResolveQuantity(event.target.value)}/></label>
        <label>Валюта<input required maxLength={3} value={currency} onChange={event=>setCurrency(event.target.value.toUpperCase())}/></label>
        <label>Момент расчёта<input type="datetime-local" required value={resolveAt} onChange={event=>setResolveAt(event.target.value)}/></label>
        <label>Account ID (необязательно)<input value={resolveCustomerAccountId} onChange={event=>setResolveCustomerAccountId(event.target.value)} placeholder="ID существующего активного клиента"/></label>
        <label>Segment ID (необязательно)<input value={resolveSegmentId} onChange={event=>setResolveSegmentId(event.target.value)}/></label>
        <label>Channel ID (необязательно)<input value={resolveChannelId} onChange={event=>setResolveChannelId(event.target.value)}/></label>
        <p className={styles.hint}>Пустые поля означают точное отсутствие измерения, а не wildcard. Расчёт использует только явно выбранные версии Price Book и позиции, валюту, дату, количество и заданный контекст. Автоматического выбора или fallback нет.</p>
        <Button type="submit" disabled={busy||!selectedItem||!selectedBook||!selectedBook.publishedAt||selectedItem.lifecycle!==CatalogLifecycle.ACTIVE||!selectedItem.publishedAt}>Рассчитать</Button>
      </form>
      {resolved?<div className={styles.result}>
        <strong>Итог: {exactMoney(resolved.totalAmount?.minorUnits,resolved.totalAmount?.currencyCode)}</strong>
        <span>Цена за единицу: {exactMoney(resolved.unitAmount?.minorUnits,resolved.unitAmount?.currencyCode)} / {resolved.unit}</span>
        <span>Price Entry: {resolved.priceEntryId}</span>
        <span>Price Book: {resolved.priceBookId} · {resolved.priceBookVersionId}</span>
        <span>Позиция: {resolved.catalogItemId} · {resolved.catalogItemVersionId}</span>
        {resolved.promotion&&<span>Основание промоцены: {resolved.promotion.sourceReference} · v{resolved.promotion.sourceVersion.toString()}</span>}
        <p>{resolved.matchExplanation}</p>
      </div>:null}
    </section>
  </main>;
}
