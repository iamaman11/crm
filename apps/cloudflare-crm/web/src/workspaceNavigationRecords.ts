import {api} from "./api";
import {accountHref,dealHref,partyHref,taskHref,knowledgeRevisionHref,documentRevisionHref} from "./routes";
import type {Route} from "./routes";

/** Browser navigation preferences contain coordinates only, never owner payload,
 * search terms, access grants, identity tokens, or cached display names. */
export type NavigationRef=
  | {kind:"parties"|"accounts"|"sales"|"tasks";id:string}
  | {kind:"knowledge";id:string;locale:string;revisionId:string}
  | {kind:"documents";id:string;version:string};
export type NavigationRecord={ref:NavigationRef;title:string;href:string};
export type PopularRecord={ref:NavigationRef;count:number};
export type NavigationPreferences={recent:NavigationRef[];favorites:NavigationRef[];popular:PopularRecord[]};
export type NavigationResults={records:NavigationRecord[];unconfirmed:number};
export const NAVIGATION_LIMIT=8;
export const navigationLabels:Record<NavigationRef["kind"],string>={
  parties:"Участники",accounts:"Клиенты",sales:"Сделки",tasks:"Задачи",knowledge:"База знаний",documents:"Документы"
};
export const recordKey=(ref:NavigationRef)=>JSON.stringify([ref.kind,ref.id,ref.kind==="knowledge"?ref.locale:""]);
export const exactRecordKey=(ref:NavigationRef)=>JSON.stringify(ref);
const refEqual=(a:NavigationRef,b:NavigationRef)=>exactRecordKey(a)===exactRecordKey(b);
export function rememberRecord(list:NavigationRef[],ref:NavigationRef):NavigationRef[]{
  if(list[0]&&refEqual(list[0],ref))return list;
  return [ref,...list.filter(item=>recordKey(item)!==recordKey(ref))].slice(0,NAVIGATION_LIMIT);
}
// Rank only explicitly selected search results, never raw search terms.
export function rememberSearchChoice(list:PopularRecord[],ref:NavigationRef):PopularRecord[]{
  const key=recordKey(ref);
  const count=Math.min(100,(list.find(item=>recordKey(item.ref)===key)?.count??0)+1);
  return [{ref,count},...list.filter(item=>recordKey(item.ref)!==key)]
    .sort((a,b)=>b.count-a.count).slice(0,NAVIGATION_LIMIT);
}
const safeId=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=180&&
  value===value.trim()&&value!=="."&&value!==".."&&!/[/%\\\p{Cc}]/u.test(value);
function decodeRef(value:unknown):NavigationRef|undefined{
  if(typeof value!=="object"||value===null||!("kind" in value)||!("id" in value)||!safeId(value.id))return undefined;
  const {kind,id}=value;
  if(kind==="parties"||kind==="accounts"||kind==="sales"||kind==="tasks")return {kind,id};
  if(kind==="knowledge"&&"locale" in value&&typeof value.locale==="string"&&value.locale.length<=35&&
    /^([a-z]{2,8})(-[a-z0-9]{1,8})*$/.test(value.locale)&&"revisionId" in value&&safeId(value.revisionId))
    return {kind,id,locale:value.locale,revisionId:value.revisionId};
  if(kind==="documents"&&"version" in value&&typeof value.version==="string"&&/^[1-9][0-9]{0,18}$/.test(value.version)&&
    BigInt(value.version)<=9223372036854775807n)return {kind,id,version:value.version};
  return undefined;
}
function decodeList(value:unknown):NavigationRef[]{
  if(!Array.isArray(value))return [];
  const result:NavigationRef[]=[];
  for(const entry of value.slice(0,NAVIGATION_LIMIT)){
    const ref=decodeRef(entry);
    if(ref&&!result.some(item=>recordKey(item)===recordKey(ref)))result.push(ref);
  }
  return result;
}
function decodePopular(value:unknown):PopularRecord[]{
  if(!Array.isArray(value))return [];
  const result:PopularRecord[]=[];
  for(const entry of value.slice(0,NAVIGATION_LIMIT)){
    if(typeof entry!=="object"||entry===null||!("ref" in entry)||!("count" in entry))continue;
    const count:unknown=entry.count;
    const ref=decodeRef(entry.ref);
    if(ref&&typeof count==="number"&&Number.isInteger(count)&&count>=1&&count<=100&&
      !result.some(item=>recordKey(item.ref)===recordKey(ref)))result.push({ref,count});
  }
  return result.sort((a,b)=>b.count-a.count);
}
export function decodePreferences(raw:string|null):NavigationPreferences{
  if(!raw)return {recent:[],favorites:[],popular:[]};
  const value:unknown=JSON.parse(raw);
  if(typeof value!=="object"||value===null||!("recent" in value)||!("favorites" in value))
    throw Error("Неверный формат навигационных настроек.");
  return {recent:decodeList(value.recent),favorites:decodeList(value.favorites),
    popular:decodePopular("popular" in value?value.popular:undefined)};
}
export function routeReference(route:Route):NavigationRef|undefined{
  if(route.kind==="account")return decodeRef({kind:"accounts",id:route.accountId});
  if(route.kind==="deal")return decodeRef({kind:"sales",id:route.dealId});
  if(route.kind!=="section")return undefined;
  if(route.screen==="parties")return decodeRef({kind:"parties",id:route.partyId});
  if(route.screen==="tasks")return decodeRef({kind:"tasks",id:route.taskId});
  if(route.screen==="knowledge"&&route.knowledgeSelection){
    const {articleId,locale,revisionId}=route.knowledgeSelection;
    return decodeRef({kind:"knowledge",id:articleId,locale,revisionId});
  }
  if(route.screen==="documents"&&route.documentSelection)
    return decodeRef({kind:"documents",id:route.documentSelection.documentId,version:String(route.documentSelection.version)});
  return undefined;
}
const record=(ref:NavigationRef,title:string,href:string):NavigationRecord=>({ref,title,href});

/** All suggestions are re-read by their original owner. Historical IDs are not
 * authorization, and stale titles are never presented from browser storage. */
async function readRecord(ref:NavigationRef,signal:AbortSignal):Promise<NavigationRecord|undefined>{
  switch(ref.kind){
    case "parties":{
      const row=(await api.partyRecords.getParty({partyId:ref.id},{signal})).party;
      return row?.partyId===ref.id?record(ref,row.displayName,partyHref(row.partyId)):undefined;
    }
    case "accounts":{
      const row=(await api.accounts.getAccount({accountId:ref.id},{signal})).account;
      return row?.accountId===ref.id?record(ref,row.name,accountHref(row.accountId)):undefined;
    }
    case "sales":{
      const row=(await api.deals.getDeal({dealId:ref.id},{signal})).deal;
      return row?.dealId===ref.id?record(ref,row.name,dealHref(row.dealId)):undefined;
    }
    case "tasks":{
      const row=(await api.tasks.getTask({taskId:ref.id},{signal})).task;
      return row?.taskId===ref.id?record(ref,row.subject,taskHref(row.taskId,row.accountId)):undefined;
    }
    case "knowledge":{
      const row=(await api.knowledge.getArticleRevision({articleId:ref.id,locale:ref.locale},{signal})).revision;
      return row?.articleId===ref.id&&row.locale===ref.locale&&row.revisionId===ref.revisionId?
        record(ref,row.content?.title??"Статья",knowledgeRevisionHref(row)):undefined;
    }
    case "documents":{
      // Check the current document before an explicitly saved historical revision,
      // just as the original Documents screen does.
      const current=(await api.documents.getDocument({documentId:ref.id},{signal})).document;
      const version=BigInt(ref.version);
      if(current?.documentId!==ref.id)return undefined;
      const row=current.version===version?current:
        (await api.documents.getDocument({documentId:ref.id,version},{signal})).document;
      return row?.documentId===ref.id&&row.version===version?
        record(ref,row.template?.title??"Документ",documentRevisionHref(row)):undefined;
    }
  }
}
export async function resolveReferences(refs:NavigationRef[],signal:AbortSignal):Promise<NavigationResults>{
  const unique=new Map(refs.map(ref=>[exactRecordKey(ref),ref]));
  const results=await Promise.allSettled([...unique.values()].map(ref=>readRecord(ref,signal)));
  signal.throwIfAborted();
  const records=results.flatMap(result=>result.status==="fulfilled"&&result.value?[result.value]:[]);
  return {records,unconfirmed:unique.size-records.length};
}
/** A compact projection of the same original-owner reads as SearchScreen.
 * No global index or alternate lookup policy. Errors of one owner do not hide
 * successful results of another; full pagination stays on SearchScreen. */
export async function searchNavigation(term:string,signal:AbortSignal):Promise<NavigationResults>{
  const page={pageSize:5,pageToken:""};
  const results=await Promise.allSettled([
    api.partyRecords.listParties({page,search:term},{signal}).then(result=>result.parties.map(row=>
      record({kind:"parties",id:row.partyId},row.displayName,partyHref(row.partyId)))),
    api.accounts.listAccounts({page,search:term},{signal}).then(result=>result.accounts.map(row=>
      record({kind:"accounts",id:row.accountId},row.name,accountHref(row.accountId)))),
    api.deals.listDeals({page,search:term},{signal}).then(result=>result.deals.map(row=>
      record({kind:"sales",id:row.dealId},row.name,dealHref(row.dealId)))),
    api.tasks.listTasks({page,search:term},{signal}).then(result=>result.tasks.map(row=>
      record({kind:"tasks",id:row.taskId},row.subject,taskHref(row.taskId,row.accountId)))),
    api.knowledge.searchArticles({query:term,page},{signal}).then(result=>result.revisions.map(row=>
      record({kind:"knowledge",id:row.articleId,locale:row.locale,revisionId:row.revisionId},
        row.content?.title??"Статья",knowledgeRevisionHref(row)))),
    api.documents.listDocuments({discoveryQuery:term,page},{signal}).then(result=>result.documents.map(row=>
      record({kind:"documents",id:row.documentId,version:String(row.version)},
        row.template?.title??"Документ",documentRevisionHref(row))))
  ]);
  signal.throwIfAborted();
  return {records:results.flatMap(result=>result.status==="fulfilled"?result.value:[]),
    unconfirmed:results.filter(result=>result.status==="rejected").length};
}
