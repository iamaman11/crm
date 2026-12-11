import {useCallback} from "react";
import {PageHeader,SelectField} from "@ultimate-crm/ui";
import {DocumentSourceKind} from "@ultimate-crm/client/cloudflare";
import {documentStatusLabels} from "./businessPresentation";
import {api} from "./api";
import {useQuery,QueryNotice} from "./hooks";
import {SearchField} from "./SearchField";
import {navigateTo} from "./navigation";
import {accountHref,dealHref,partyHref,searchHref,taskHref,knowledgeRevisionHref,documentRevisionHref,isSearchSource,searchSources,supportsTypoSearch} from "./routes";
import type {SearchSource} from "./routes";

const sourceLabels:Record<SearchSource,string>={all:"Все разделы",parties:"Люди и организации",accounts:"Клиенты",sales:"Сделки",tasks:"Задачи",knowledge:"База знаний",documents:"Документы"};
const documentSources:Partial<Record<DocumentSourceKind,string>>={
  [DocumentSourceKind.QUOTE]:"Предложение",[DocumentSourceKind.ORDER]:"Заказ",[DocumentSourceKind.CONTRACT]:"Договор"
};

/** Bounded cross-domain discovery, not a second query engine or index.
 * Each original owner authorizes its own signed tenant and viewer reads. */
export function SearchScreen({query,source="all",cursor="",typos=false}:{query:string;source?:SearchSource;cursor?:string;typos?:boolean}) {
  const term=query.trim();
  const showParties=source==="all"||source==="parties";
  const showAccounts=source==="all"||source==="accounts";
  const showDeals=source==="all"||source==="sales";
  const showTasks=source==="all"||source==="tasks";
  const showKnowledge=source==="all"||source==="knowledge";
  const showDocuments=source==="all"||source==="documents";
  // A failed owner must not erase results from the other authorized owners.
  // Each request, retry and pagination cursor remains local to its source.
  const parties=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!term||!showParties)return undefined;
    return api.partyRecords.listParties({page:{pageSize:15,pageToken:source==="parties"?cursor:""},search:term,tolerateTypos:typos},{signal});
  },[term,showParties,source,cursor,typos]));
  const accounts=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!term||!showAccounts)return undefined;
    return api.accounts.listAccounts({page:{pageSize:15,pageToken:source==="accounts"?cursor:""},search:term,tolerateTypos:typos},{signal});
  },[term,showAccounts,source,cursor,typos]));
  const deals=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!term||!showDeals)return undefined;
    return api.deals.listDeals({page:{pageSize:15,pageToken:source==="sales"?cursor:""},search:term},{signal});
  },[term,showDeals,source,cursor]));
  const tasks=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!term||!showTasks)return undefined;
    return api.tasks.listTasks({page:{pageSize:15,pageToken:source==="tasks"?cursor:""},search:term},{signal});
  },[term,showTasks,source,cursor]));
  const knowledge=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!term||!showKnowledge)return undefined;
    return api.knowledge.searchArticles({query:term,page:{pageSize:15,pageToken:source==="knowledge"?cursor:""}},{signal});
  },[term,showKnowledge,source,cursor]));
  const documents=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!term||!showDocuments)return undefined;
    return api.documents.listDocuments({discoveryQuery:term,page:{pageSize:15,pageToken:source==="documents"?cursor:""}},{signal});
  },[term,showDocuments,source,cursor]));
  return <>
    <PageHeader title="Поиск по CRM"
      description="Найдите участника, клиента, сделку, задачу, публикацию или коммерческий документ."/>
    <SearchField label="Поиск по CRM" submitted={query} globalQuery
      onSearch={value=>navigateTo(searchHref(value,source,"",typos))} caseHint="Поиск зависит от правил исходного раздела."/>
    <SelectField label="Источник поиска" value={source} onChange={event=>{
      const value=event.target.value;if(isSearchSource(value))navigateTo(searchHref(query,value,"",typos));
    }}>{searchSources.map(value=><option key={value} value={value}>{sourceLabels[value]}</option>)}</SelectField>
    {supportsTypoSearch(term,source)&&<p>
      <a href={searchHref(term,source,"",!typos)}>{typos?"Вернуться к точному поиску":"Искать с учётом опечаток"}</a>
      {typos&&<small> · Одна опечатка в имени участника или названии клиента. Остальные разделы и ID — точный поиск.</small>}
    </p>}
    <p><small>Результаты читаются напрямую из исходных разделов CRM с текущими правами доступа.
      Участники, клиенты, сделки и задачи учитывают регистр; знания и документы используют правила своего раздела.
      Не более 15 результатов каждого раздела за страницу.</small></p>
    {!term?<p>Введите название, имя или ID для поиска.</p>:<>
        {showParties&&<section aria-label="Найденные участники">
          <h2>Люди и организации</h2>
          <QueryNotice query={{...parties,stale:false}}/>
          {!parties.busy&&!parties.error&&!parties.stale&&parties.data&&<>
          {parties.data.parties.length===0?<p>Участники не найдены.</p>:
            <ul>{parties.data.parties.map(party=>
              <li key={party.partyId}><a href={partyHref(party.partyId)}>{party.displayName}</a></li>
            )}</ul>}
          {cursor&&source==="parties"&&<p><a href={searchHref(term,"parties","",typos)}>В начало результатов</a></p>}
          {parties.data.pageInfo?.nextPageToken&&<p><a href={searchHref(term,"parties",parties.data.pageInfo.nextPageToken,typos)}>Следующая страница</a></p>}
          </>}
        </section>}
        {showAccounts&&<section aria-label="Найденные клиенты">
          <h2>Клиенты</h2>
          <QueryNotice query={{...accounts,stale:false}}/>
          {!accounts.busy&&!accounts.error&&!accounts.stale&&accounts.data&&<>
          {accounts.data.accounts.length===0?<p>Клиенты не найдены.</p>:
            <ul>{accounts.data.accounts.map(account=>
              <li key={account.accountId}><a href={accountHref(account.accountId)}>{account.name}</a></li>
            )}</ul>}
          {cursor&&source==="accounts"&&<p><a href={searchHref(term,"accounts","",typos)}>В начало результатов</a></p>}
          {accounts.data.pageInfo?.nextPageToken&&<p><a href={searchHref(term,"accounts",accounts.data.pageInfo.nextPageToken,typos)}>Следующая страница</a></p>}
          </>}
        </section>}
        {showDeals&&<section aria-label="Найденные сделки">
          <h2>Сделки</h2>
          <QueryNotice query={{...deals,stale:false}}/>
          {!deals.busy&&!deals.error&&!deals.stale&&deals.data&&<>
          {deals.data.deals.length===0?<p>Сделки не найдены.</p>:
            <ul>{deals.data.deals.map(deal=>
              <li key={deal.dealId}><a href={dealHref(deal.dealId)}>{deal.name}</a></li>
            )}</ul>}
          {cursor&&source==="sales"&&<p><a href={searchHref(term,"sales")}>В начало результатов</a></p>}
          {deals.data.pageInfo?.nextPageToken&&<p><a href={searchHref(term,"sales",deals.data.pageInfo.nextPageToken)}>Следующая страница</a></p>}
          </>}
        </section>}
        {showTasks&&<section aria-label="Найденные задачи">
          <h2>Задачи</h2>
          <QueryNotice query={{...tasks,stale:false}}/>
          {!tasks.busy&&!tasks.error&&!tasks.stale&&tasks.data&&<>
          {tasks.data.tasks.length===0?<p>Задачи не найдены.</p>:
            <ul>{tasks.data.tasks.map(task=>
              <li key={task.taskId}><a href={taskHref(task.taskId,task.accountId)}>{task.subject}</a></li>
            )}</ul>}
          {cursor&&source==="tasks"&&<p><a href={searchHref(term,"tasks")}>В начало результатов</a></p>}
          {tasks.data.pageInfo?.nextPageToken&&<p><a href={searchHref(term,"tasks",tasks.data.pageInfo.nextPageToken)}>Следующая страница</a></p>}
          </>}
        </section>}
      {showKnowledge&&<section aria-label="Найденные статьи">
        <h2>База знаний</h2>
        <QueryNotice query={{...knowledge,stale:false}}/>
        {!knowledge.busy&&!knowledge.error&&!knowledge.stale&&knowledge.data&&<>
          {knowledge.data.revisions.length===0?<p>Статьи не найдены.</p>:
            <ul>{knowledge.data.revisions.map(revision=>
              <li key={revision.revisionId}><a href={knowledgeRevisionHref(revision)}>{revision.content?.title??revision.articleId}</a>
                {" · "}{revision.locale} · редакция {String(revision.revisionNumber)} · Опубликована</li>
            )}</ul>}
          {cursor&&source==="knowledge"&&<p><a href={searchHref(term,"knowledge")}>В начало результатов статей</a></p>}
          {knowledge.data.pageInfo?.nextPageToken&&<p><a href={searchHref(term,"knowledge",knowledge.data.pageInfo.nextPageToken)}>Следующая страница статей</a></p>}
        </>}
      </section>}
      {showDocuments&&<section aria-label="Найденные документы">
        <h2>Документы</h2>
        <QueryNotice query={{...documents,stale:false}}/>
        {!documents.busy&&!documents.error&&!documents.stale&&documents.data&&<>
          {documents.data.documents.length===0?<p>Документы не найдены.</p>:
            <ul>{documents.data.documents.map(document=>
              <li key={document.documentId}><a href={documentRevisionHref(document)}>{document.template?.title??document.documentId}{document.number?" · "+document.number:""}</a>
                {" · "}{documentStatusLabels[document.status]} · версия {String(document.version)}
                {document.source&&<> · {documentSources[document.source.kind]} / v{String(document.source.sourceVersion)}</>}</li>
            )}</ul>}
          {cursor&&source==="documents"&&<p><a href={searchHref(term,"documents")}>В начало результатов документов</a></p>}
          {documents.data.pageInfo?.nextPageToken&&<p><a href={searchHref(term,"documents",documents.data.pageInfo.nextPageToken)}>Следующая страница документов</a></p>}
        </>}
      </section>}
    </>}
  </>;
}
