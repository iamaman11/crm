import {useCallback,useState} from "react";
import {Button,Card,FormGrid,SelectField} from "@ultimate-crm/ui";
import {CaseServiceExceptionKind} from "@ultimate-crm/client/cloudflare";
import type {Case} from "@ultimate-crm/client/cloudflare";
import {api,dateText} from "./api";
import {MutationNotice,Paging,QueryNotice,prepareMutation,useMutation,useQuery} from "./hooks";

const kinds = [
  [CaseServiceExceptionKind.CONTINUE_SERVICE,"Продолжить обслуживание"],
  [CaseServiceExceptionKind.REVIEW_ENTITLEMENT,"Проверить право на услугу"],
  [CaseServiceExceptionKind.REVIEW_WARRANTY,"Проверить гарантию"],
] as const;
export function CaseServiceExceptions({record,parentLocked}:{record:Case;parentLocked:boolean}){
  const [cursor,setCursor]=useState("");
  const [kind,setKind]=useState(String(CaseServiceExceptionKind.CONTINUE_SERVICE));
  const [reason,setReason]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>api.support.listCaseServiceExceptions({caseId:record.caseId,page:{pageSize:25,pageToken:cursor}},{signal}),[record.caseId,cursor]));
  const refresh=async()=>{setReason("");setCursor("");await query.reload();};
  const mutation=useMutation({storageKey:"crm.service.exception.pending.v1."+record.caseId,
    lookup:async({resourceId,key},signal)=>(await api.support.listCaseServiceExceptions({caseId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh,
  });
  const busy=parentLocked||mutation.busy||mutation.pending||query.busy||query.stale;
  const selected=kinds.find(([value])=>String(value)===kind);
  return <Card title="Ручные решения по обслуживанию">
    <p>Решение сохраняется в истории с версией обращения и действовавшей договорной привязкой. Оно не предоставляет платное право, не списывает использование, не меняет гарантию или SLA.</p>
    <QueryNotice query={query}/>
    {query.data?.exceptions.map(item=><p key={item.version.toString()} style={{overflowWrap:"anywhere"}}>
      {kinds.find(([value])=>value===item.kind)?.[1]??"Неизвестный вид"} · {item.reason} · {dateText(item.occurredAt)} · {item.actor} · обращение v{item.caseVersion.toString()}
      {item.contractId&&<> · <a href={"#contracts?accountId="+encodeURIComponent(record.accountId??"")+"&contractId="+encodeURIComponent(item.contractId)}>Договор v{item.contractVersion?.toString()}</a></>} · Запрос {item.requestId}
    </p>)}
    {!query.busy&&!query.error&&!query.data?.exceptions.length&&<p>Ручных решений нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    {query.data?.canWrite&&<form onSubmit={event=>{
      event.preventDefault();
      const version=query.data?.exceptionVersion;
      if(!selected||version===undefined)return;
      void mutation.runIntent(()=>prepareMutation(api.support.recordCaseServiceException,{
        caseId:record.caseId,expectedCaseVersion:record.version,kind:selected[0],reason,
        precondition:{idempotencyKey:mutation.key,...(version>0n?{expectedVersion:version}:{})},
      },record.caseId),refresh);
    }}>
      <FormGrid><SelectField label="Вид ручного решения" value={kind} onChange={event=>{mutation.changed();setKind(event.target.value);}}>{kinds.map(([value,label])=><option key={value} value={value}>{label}</option>)}</SelectField>
        <label>Причина ручного решения<textarea required maxLength={4000} value={reason} onChange={event=>{mutation.changed();setReason(event.target.value);}}/></label>
      </FormGrid>
      <Button type="submit" disabled={busy||!!query.error||!reason.trim()||!selected}>Записать ручное решение</Button>
    </form>}
    <MutationNotice state={mutation}/>
  </Card>;
}
