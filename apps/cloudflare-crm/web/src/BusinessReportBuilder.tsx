import {useCallback,useState} from "react";
import {Button,ScrollTable,TextField} from "@ultimate-crm/ui";
import {BusinessReportField as Field,BusinessReportUnit as Unit,BusinessReportOwner as Owner,BusinessReportCoverage as Coverage,MemberRole,SalesAnalyticsExportKind} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {downloadCsv} from "./downloadCsv";
import {useReadAction,useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice} from "./hooks";
import {orderEconomicsHref,projectHref,serviceReportHref,customerSuccessHref} from "./routes";

const fields:ReadonlyArray<{id:Field;label:string}>=[
  {id:Field.ORDER_COUNT,label:"Число заказов"},
  {id:Field.ORDER_VALUE,label:"Стоимость действующих заказов"},
  {id:Field.ORDER_MARGIN,label:"Известная маржа заказов"},
  {id:Field.ORDER_REFUND_INTENT,label:"Намерения возврата денег"},
  {id:Field.ORDER_RECOGNIZED_REVENUE,label:"Подтверждённая выручка"},
  {id:Field.SERVICE_BACKLOG,label:"Текущий backlog обращений"},
  {id:Field.SERVICE_REOPENED,label:"Повторно открытые обращения"},
  {id:Field.SERVICE_SLA_BREACHED,label:"Нарушения SLA первого ответа"},
  {id:Field.PROJECT_ACTIVE,label:"Активные проекты"},
  {id:Field.PROJECT_OVERDUE,label:"Просроченные проекты"},
  {id:Field.PROJECT_OBSERVED_SECONDS,label:"Учтённое время проектов"},
  {id:Field.RETENTION_RENEWED,label:"Подтверждённые продления"},
  {id:Field.RETENTION_TERMINATED,label:"Подтверждённые прекращения"},
  {id:Field.RETENTION_UNKNOWN,label:"Неподтверждённые исходы"},
  {id:Field.RETENTION_KNOWN_PERCENT,label:"Доля продлений среди известных исходов"},
];
const ownerLabel=(owner:Owner)=>owner===Owner.ORDERS?"Заказы":owner===Owner.SUPPORT?"Обслуживание":owner===Owner.PROJECTS?"Проекты":owner===Owner.RETENTION?"Удержание":"Неизвестный источник";
const coverageLabel=(coverage:Coverage)=>coverage===Coverage.COMPLETE?"Полное":coverage===Coverage.INCOMPLETE?"Неполное — итог недоступен":coverage===Coverage.UNSUPPORTED_SCOPE?"Область не поддерживается":"Неизвестно";
const exact=(value:string|undefined,unit:Unit,currency:string|undefined)=>value===undefined?"Неизвестно / не применимо":unit===Unit.MINOR_UNITS?value+" минимальных единиц "+(currency??""):unit===Unit.SECONDS?value+" с":unit===Unit.PERCENT?value+"%":value;
type Result=Awaited<ReturnType<typeof api.deals.getBusinessReport>>;

export function BusinessReportBuilder({accountId,start,end,initialFields,definitionId,onSaved}:{accountId:string;start:string;end:string;initialFields?:Field[]|undefined;definitionId?:string|undefined;onSaved:()=>void}){
  const [selected,setSelected]=useState<Field[]>(initialFields??[Field.ORDER_VALUE,Field.SERVICE_BACKLOG,Field.PROJECT_ACTIVE]);
  const [name,setName]=useState("");
  const [adminOnly,setAdminOnly]=useState(false);
  const [draftId,setDraftId]=useState(newId);
  const member=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const isAdmin=!member.stale&&!member.error&&member.data?.active&&member.data.role===MemberRole.ADMIN&&!member.data.email.startsWith("service:");
  const mutation=useMutation({
    storageKey:"crm.sales.business.definition.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.deals.getBusinessReportDefinition({definitionId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async()=>{onSaved();}
  });
  const pending=mutation.busy||mutation.pending;
  const selection=()=>({...(accountId?{accountId}:{}),startUnixSeconds:BigInt(Date.parse(start+"T00:00:00Z")/1000),
    endExclusiveUnixSeconds:BigInt(Date.parse(end+"T00:00:00Z")/1000),fields:selected});
  const [revision,setRevision]=useState(0);
  const query=useReadAction<{revision:number;result:Result;csvHash?:string}>();
  const result=!query.busy&&!query.error&&query.data?.revision===revision?query.data.result:undefined;
  const href=(owner:Owner)=>owner===Owner.ORDERS?orderEconomicsHref(accountId,{start,end,compare:false}):
    owner===Owner.SUPPORT?serviceReportHref("",accountId,{from:start+"T00:00",to:end+"T00:00",queue:"",status:"",priority:"",assignee:"",compare:false}):
    owner===Owner.PROJECTS?projectHref({accountId}):customerSuccessHref(accountId);
  return <section aria-label="Конструктор межмодульного отчёта">
    <h3>Конструктор межмодульного отчёта</h3>
    <p>Выберите показатели в порядке отображения. Значения возвращаются исходными владельцами, валюты не складываются. Это запрос текущих данных, не сохранённый исторический снимок.</p>
    {definitionId&&<p>Открыта сохранённая конфигурация {definitionId}. Изменения не перезаписывают исходную версию.</p>}
    <form onSubmit={event=>{event.preventDefault();if(!selected.length)return;void query.run(async signal=>({revision,result:await api.deals.getBusinessReport(selection(),{signal})}));}}>
      <fieldset disabled={query.busy||pending}><legend>Показатели межмодульного отчёта</legend>
        {fields.map(field=><p key={field.id}><label><input type="checkbox" checked={selected.includes(field.id)} onChange={event=>{setSelected(old=>event.target.checked?[...old,field.id]:old.filter(id=>id!==field.id));setRevision(old=>old+1);mutation.changed();}}/> {field.label}</label></p>)}
        <p>Порядок: {selected.map(id=>fields.find(f=>f.id===id)?.label).join(" → ")||"Не выбрано"}</p>
      </fieldset>
      <Button type="submit" disabled={!selected.length||query.busy}>Сформировать выбранные показатели</Button>
    </form>
    {isAdmin&&<Button variant="secondary" disabled={!selected.length||query.busy||pending} onClick={()=>void query.run(async signal=>{
      const exported=await api.deals.exportSalesAnalytics({kind:SalesAnalyticsExportKind.BUSINESS_REPORT,scope:{case:"businessReport",value:selection()}},{signal});
      if(!exported.businessReport)throw Error("Сервер не вернул исходный срез выгрузки");
      downloadCsv(exported.csv,exported.filename,exported.mediaType);
      return {revision,result:exported.businessReport,csvHash:exported.csvSha256Hex};
    })}>Скачать межмодульный отчёт CSV</Button>}
    <QueryNotice query={query}/>
    {result&&query.data?.csvHash&&<p role="status">Таблица обновлена точным срезом CSV. SHA-256 <code style={{overflowWrap:"anywhere"}}>{query.data.csvHash}</code></p>}
    {isAdmin&&<form aria-label="Сохранение конфигурации межмодульного отчёта" onSubmit={event=>{
      event.preventDefault();if(!selected.length||!name.trim())return;
      void mutation.runIntent(()=>prepareMutation(api.deals.saveBusinessReportDefinition,{definitionId:draftId,name:name.trim(),selection:selection(),adminOnly,precondition:{idempotencyKey:mutation.key}},draftId),async()=>{setDraftId(newId());setName("");onSaved();});
    }}>
      <TextField label="Название межмодульного отчёта" value={name} required disabled={pending} onChange={event=>{setName(event.target.value);mutation.changed();}}/>
      <p><label><input type="checkbox" checked={adminOnly} disabled={pending} onChange={event=>{setAdminOnly(event.target.checked);mutation.changed();}}/> Конфигурация только для администраторов</label></p>
      <Button type="submit" disabled={pending||!selected.length||!name.trim()}>Сохранить конфигурацию отчёта</Button>
    </form>}
    <MutationNotice state={mutation}/>
    {result&&<>
      <ScrollTable label="Выбранные межмодульные показатели"><table><thead><tr><th scope="col">Показатель</th><th scope="col">Значение</th><th scope="col">Источник</th></tr></thead><tbody>
        {result.metrics.map(row=><tr key={row.field+":"+(row.currencyCode??"")}><th scope="row">{fields.find(f=>f.id===row.field)?.label??"Неизвестный показатель"}</th><td>{exact(row.exactValue,row.unit,row.currencyCode)}</td><td><a href={href(row.owner)}>{ownerLabel(row.owner)}</a></td></tr>)}
      </tbody></table>{result.metrics.length===0&&<p>Нет наблюдений в области.</p>}</ScrollTable>
      <ScrollTable label="Покрытие источников межмодульного отчёта"><table><thead><tr><th scope="col">Владелец</th><th scope="col">Покрытие</th><th scope="col">Время чтения</th><th scope="col">Формула / идентификатор</th></tr></thead><tbody>
        {result.sources.map(source=><tr key={source.owner}><th scope="row"><a href={href(source.owner)}>{ownerLabel(source.owner)}</a></th><td>{coverageLabel(source.coverage)}{source.currentState?" · текущее состояние":""}</td><td>{dateText(source.observedAt)}</td><td>{source.formulaVersion??"Не предоставлена"}{source.sourceFingerprint?" · "+source.sourceFingerprint:""}</td></tr>)}
      </tbody></table></ScrollTable>
    </>}
  </section>;
}
