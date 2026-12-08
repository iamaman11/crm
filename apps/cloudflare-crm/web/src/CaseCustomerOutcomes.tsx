import {useCallback,useState} from "react";
import {FeedbackEvidenceOutcome,FeedbackMeasurement,PortalKnowledgeOutcomeKind} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {Paging,QueryNotice,useQuery} from "./hooks";

const names:Readonly<Record<number,string>>={[FeedbackMeasurement.CSAT]:"CSAT (%)",[FeedbackMeasurement.NPS]:"NPS (п. п.)",[FeedbackMeasurement.CES]:"CES"};
export function CaseCustomerOutcomes({caseId}:{caseId:string}){
  const [feedbackCursor,setFeedbackCursor]=useState("");
  const [knowledgeCursor,setKnowledgeCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listCaseCustomerOutcomes({caseId,feedbackPage:{pageSize:25,pageToken:feedbackCursor},knowledgePage:{pageSize:25,pageToken:knowledgeCursor}},{signal}),[caseId,feedbackCursor,knowledgeCursor]));
  return <section aria-label="Прямые результаты клиента">
    <h3>Прямые результаты клиента</h3>
    <p>Подписанные ответы клиента из портала. Записи сотрудников и внешняя доставка учитываются отдельно.</p>
    <QueryNotice query={query}/>
    {query.data&&<><h4>Оценки поддержки</h4>
      {query.data.feedbackSummary.map(metric=><p key={metric.measurement}>{names[metric.measurement]}: {metric.metricMilli===undefined?"нет ответов":(Number(metric.metricMilli)/1000).toFixed(2)} · ответов {metric.responses} · явно отказались {metric.noResponse}</p>)}
      {!query.data.feedbackCompleteScope&&<p>Показатели только по текущей странице.</p>}
      {query.data.feedback.map(item=><p key={item.surveyId+":"+item.respondentIdentity}>{names[item.measurement]} · {item.outcome===FeedbackEvidenceOutcome.NO_RESPONSE?"Отказ от ответа":item.score} · {item.comment} · {dateText(item.occurredAt)} · опрос v{item.surveyVersion.toString()} · {item.respondentIdentity} · запрос {item.requestId}</p>)}
      {!query.data.feedback.length&&<p>Прямых ответов нет.</p>}
      <Paging next={query.data.feedbackPageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setFeedbackCursor("")} onNext={()=>setFeedbackCursor(query.data?.feedbackPageInfo?.nextPageToken??"")}/>
      <h4>Результаты базы знаний (текущая страница)</h4>
      <p>Решено без нового обращения: {query.data.solvedWithoutNewCase} · Создано обращений: {query.data.newCaseOpened}</p>
      {query.data.knowledge.map(item=><p key={item.revisionId+":"+item.respondentIdentity}>{item.articleTitle} · {item.locale} · <a href={"#knowledge?"+new URLSearchParams({articleId:item.articleId,locale:item.locale,revisionId:item.revisionId}).toString()}>Редакция {item.revisionVersion.toString()}</a> · {item.outcome===PortalKnowledgeOutcomeKind.SOLVED_WITHOUT_NEW_CASE?"Решено без нового обращения":"Создано обращение"} {item.openedCaseId&&<a href={"#service?caseId="+encodeURIComponent(item.openedCaseId)}>Открыть обращение</a>} · {dateText(item.occurredAt)} · запрос {item.requestId}</p>)}
      {!query.data.knowledge.length&&<p>Подтверждённых клиентом результатов нет.</p>}
      <Paging next={query.data.knowledgePageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setKnowledgeCursor("")} onNext={()=>setKnowledgeCursor(query.data?.knowledgePageInfo?.nextPageToken??"")}/>
    </>}
  </section>;
}
