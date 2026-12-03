import {useCallback,useState} from "react";
import {Button,SelectField} from "@ultimate-crm/ui";
import {ContractState,OrderStatus,QuoteStatus} from "@ultimate-crm/client/cloudflare";
import {api} from "./api";
import {useQuery,QueryNotice,Paging} from "./hooks";
import {SearchField} from "./SearchField";
import type {CommercialSourceKind} from "./routes";

type SourceOption={id:string;label:string;eligible:boolean};

/** Reuse the original owners' paged reads. Quote lists are deal-scoped.
 * Orders/Contracts have no server-side text search, so filter the current page. */
export function DocumentSourcePicker({kind,value,disabled,onSelect}:{
  kind:CommercialSourceKind;value:string;disabled:boolean;onSelect:(id:string)=>void;
}){
  const [dealId,setDealId]=useState("");
  const [dealSearch,setDealSearch]=useState("");
  const [dealCursor,setDealCursor]=useState("");
  const [cursor,setCursor]=useState("");
  const [search,setSearch]=useState("");
  const deals=useQuery(useCallback((signal:AbortSignal)=>kind==="quote"?
    api.deals.listDeals({search:dealSearch,page:{pageSize:25,pageToken:dealCursor}},{signal}):
    Promise.resolve(undefined),[kind,dealSearch,dealCursor]));
  const query=useQuery(useCallback(async(signal:AbortSignal):Promise<{items:SourceOption[];next:string}|undefined>=>{
    const page={pageSize:25,pageToken:cursor};
    if(kind==="quote"){
      if(!dealId)return undefined;
      const r=await api.quotes.listQuotes({dealId,page},{signal});
      return {items:r.quotes.map(q=>({id:q.quoteId,label:q.quoteId+" · v"+q.version.toString(),eligible:q.status===QuoteStatus.APPROVED||q.status===QuoteStatus.ACCEPTED})),next:r.pageInfo?.nextPageToken??""};
    }
    if(kind==="order"){
      const r=await api.orders.listOrders({page},{signal});
      return {items:r.orders.map(o=>({id:o.orderId,label:(o.customerReference?o.customerReference+" · ":"")+o.orderId+" · v"+o.version.toString(),eligible:o.status===OrderStatus.CONFIRMED||o.status===OrderStatus.FULFILLED})),next:r.pageInfo?.nextPageToken??""};
    }
    const r=await api.contracts.listContracts({page},{signal});
    return {items:r.contracts.map(c=>({id:c.contractId,label:c.contractId+" · v"+c.version.toString(),eligible:c.effectiveState!==ContractState.TERMINATED&&!c.termination})),next:r.pageInfo?.nextPageToken??""};
  },[kind,dealId,cursor]));
  const items=query.data?.items.filter(o=>o.label.toLocaleLowerCase().includes(search.toLocaleLowerCase()))??[];
  const current=items.some(o=>o.id===value);
  return <div>
    {kind==="quote"&&<>
      <SearchField label="Найти сделку для предложения" submitted={dealSearch} onSearch={v=>{setDealSearch(v);setDealCursor("");setDealId("");setCursor("");}}/>
      <SelectField label="Сделка источника" value={dealId} disabled={disabled||deals.busy||!!deals.error} onChange={e=>{setDealId(e.target.value);setCursor("");}}>
        <option value="">Выберите сделку</option>
        {dealId&&!deals.data?.deals.some(d=>d.dealId===dealId)&&<option value={dealId}>{dealId}</option>}
        {deals.data?.deals.map(d=><option key={d.dealId} value={d.dealId}>{d.name}</option>)}
      </SelectField>
      <QueryNotice query={deals}/>
      <Paging next={deals.data?.pageInfo?.nextPageToken??""} busy={disabled||deals.busy} onFirst={()=>setDealCursor("")} onNext={()=>setDealCursor(deals.data?.pageInfo?.nextPageToken??"")}/>
    </>}
    <SearchField label="Найти источник на текущей странице" submitted={search} onSearch={setSearch}/>
    <SelectField label="Выбор источника документа" value={value} disabled={disabled||query.busy||!!query.error} onChange={e=>onSelect(e.target.value)}>
      <option value="">Выберите источник</option>
      {value&&!current&&<option value={value}>{value} (выбранный источник)</option>}
      {items.map(o=><option key={o.id} value={o.id} disabled={!o.eligible}>{o.label}{o.eligible?"":" · недоступен"}</option>)}
    </SelectField>
    <QueryNotice query={query}/>
    <Paging next={query.data?.next??""} busy={disabled||query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.next??"")}/>
    {cursor&&<Button variant="secondary" disabled={disabled||query.busy} onClick={()=>setCursor("")}>В начало источников</Button>}
  </div>;
}
