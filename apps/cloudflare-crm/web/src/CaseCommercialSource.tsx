import {useCallback} from "react";
import {Card,PageHeader} from "@ultimate-crm/ui";
import type {Case} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {QueryNotice,useQuery} from "./hooks";
import {accountHref,catalogVersionHref,ordersHref} from "./routes";
import type {CatalogSelection} from "./routes";
import {ServiceTermsSummary} from "./ServiceTermsEditor";

// Consume original typed owner records only. Case stores the selected line,
// the immutable Contract source supplies the Order reference.
export function CaseCommercialSource({scope}:{scope:NonNullable<Case["commercialScope"]>}){
  const source=useQuery(useCallback(async(signal:AbortSignal)=>{
    const contract=(await api.contracts.getContract({contractId:scope.contractId},{signal})).contract;
    const line=scope.line;
    const original=line&&contract?.source?.lines[line.lineIndex];
    if(!contract||contract.contractId!==scope.contractId||contract.source?.accountId!==scope.accountId||
      !line||!original||original.catalogItemId!==line.catalogItemId||
      original.catalogItemVersionId!==line.catalogItemVersionId||original.priceBookVersionId!==line.priceBookVersionId)
      throw Error("Исходная договорная позиция не подтверждена");
    return {orderId:contract.source.orderId,orderVersion:contract.source.orderVersion,line};
  },[scope]));
  return <section aria-label="Исходные записи обслуживания">
    <QueryNotice query={source}/>
    {!source.busy&&!source.stale&&!source.error&&source.data&&<>
      <p><a href={accountHref(scope.accountId)}>Открыть клиента</a></p>
      <p><a href={ordersHref(scope.accountId,source.data.orderId)}>Открыть исходный заказ</a> · исходная версия {source.data.orderVersion.toString()}</p>
      <p><a href={catalogVersionHref(source.data.line.catalogItemId,source.data.line.catalogItemVersionId)}>Открыть версию продукта или услуги</a></p>
    </>}
  </section>;
}
export function CatalogSourceRecord({selection}:{selection:CatalogSelection}){
  const {itemId,versionId}=selection;
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    const item=(await api.catalog.getCatalogItem({itemId,versionId},{signal})).item;
    if(!item||item.itemId!==itemId||item.versionId!==versionId)throw Error("Версия каталога не найдена");
    return item;
  },[itemId,versionId]));
  const item=!query.busy&&!query.stale&&!query.error?query.data:undefined;
  return <>
    <PageHeader title="Версия продукта или услуги" description="Исходная версия из каталога, только чтение."/>
    <p><a href="#catalog">К каталогу</a></p>
    <QueryNotice query={query}/>
    {item&&<Card title={item.name}>
      <p>Версия: {item.versionId}</p><p>Код: {item.sku} · редакция {item.versionNumber.toString()}</p>
      <p>{item.description}</p><p>{item.family} · {item.category} · {item.unit}</p>
      <p>Опубликовано: {dateText(item.publishedAt)}</p>
      <ServiceTermsSummary value={item.serviceTerms}/>
    </Card>}
  </>;
}
