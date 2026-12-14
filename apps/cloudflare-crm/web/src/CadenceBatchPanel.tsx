import {useCallback,useEffect,useRef,useState} from "react";
import {Button,Card,SelectField,TextField} from "@ultimate-crm/ui";
import {CadenceEnrollmentCommand as C,CadenceEnrollmentStatus as S} from "@ultimate-crm/client/cloudflare";
import type {CadenceDefinitionVersion,CadenceParticipation} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {AccountName,PartyName,ContactPointPicker} from "./Pickers";
import {useQuery,QueryNotice,Paging} from "./hooks";
import {allMembers,humanMember} from "./memberCatalog";

type Edition={id:string;version:bigint};
export type BatchAudience=Edition&{accountIds:string[]};
type Marker={id:string;key:string;version:string};
type EnrollItem={enrollmentId:string;cadenceId:string;cadenceVersion:bigint;segmentId:string;segmentVersion:bigint;accountId:string;partyId:string;contactPointId:string;assigneeIdentity:string;timezone:string;campaignId?:string;campaignVersion?:bigint;precondition:{idempotencyKey:string}};
type CancelItem={enrollmentId:string;command:C;precondition:{idempotencyKey:string;expectedVersion:bigint}};
type Batch={enrollments:EnrollItem[];cancellations:CancelItem[]};
type ResultRow={id:string;text:string};
const LIMIT=10;
function readMarkers(key:string):Marker[]|null {
  try {
    const raw=sessionStorage.getItem(key);
    if(raw===null)return [];
    const value:unknown=JSON.parse(raw);
    if(!Array.isArray(value)||value.length>LIMIT)return null;
    const valid:Marker[]=[];
    for(const row of value as unknown[]){
      if(!row||typeof row!=="object"||!("id" in row)||!("key" in row)||!("version" in row)||typeof row.id!=="string"||typeof row.key!=="string"||typeof row.version!=="string"||!/^\d+$/.test(row.version)||valid.some(v=>v.id===row.id||v.key===row.key))return null;
      valid.push({id:row.id,key:row.key,version:row.version});
    }
    return valid;
  }catch{return null;}
}
function markers(input:Batch):Marker[]{
  return [...input.enrollments.map(v=>({id:v.enrollmentId,key:v.precondition.idempotencyKey,version:"1"})),...input.cancellations.map(v=>({id:v.enrollmentId,key:v.precondition.idempotencyKey,version:String(v.precondition.expectedVersion+1n)}))];
}
function remaining(input:Batch,unknown:Marker[]):Batch {
  const ids=new Set(unknown.map(v=>v.id));
  return {enrollments:input.enrollments.filter(v=>ids.has(v.enrollmentId)),cancellations:input.cancellations.filter(v=>ids.has(v.enrollmentId))};
}
export function CadenceBatchPanel({definition,campaign,audience,enrollments,disabled,refresh,onBlocked}:{
  definition:CadenceDefinitionVersion;campaign?:Edition|undefined;audience?:BatchAudience|undefined;enrollments:CadenceParticipation[];disabled:boolean;refresh:()=>Promise<unknown>;onBlocked:(value:boolean)=>void;
}){
  const storageKey="crm.cadence.batch.pending."+(campaign?"campaign."+campaign.id:"cadence."+definition.cadenceId);
  const [pending,setPending]=useState<Marker[]|null>(()=>readMarkers(storageKey));
  const [live,setLive]=useState<Batch>();
  const [busy,setBusy]=useState(false);
  const inFlight=useRef(false);
  const [results,setResults]=useState<ResultRow[]>([]);
  const [notice,setNotice]=useState("");
  const [open,setOpen]=useState(false);
  const [segmentCursor,setSegmentCursor]=useState("");
  const [chosen,setChosen]=useState<Edition>();
  const [page,setPage]=useState(0);
  const [contacts,setContacts]=useState<Record<string,string>>({});
  const [pickerEpoch,setPickerEpoch]=useState(0);
  const [owner,setOwner]=useState("");
  const [timezone,setTimezone]=useState(Intl.DateTimeFormat().resolvedOptions().timeZone||"UTC");
  const [cancelIds,setCancelIds]=useState<string[]>([]);
  const segmentId=audience?.id??chosen?.id??"",segmentVersion=audience?.version??chosen?.version;
  const segments=useQuery(useCallback((signal:AbortSignal)=>open&&!campaign?api.marketingSegments.listMarketingSegments({page:{pageSize:20,pageToken:segmentCursor}},{signal}):Promise.resolve(undefined),[open,!!campaign,segmentCursor]));
  const source=useQuery(useCallback((signal:AbortSignal)=>open&&segmentId&&segmentVersion!==undefined?api.marketingSegments.getMarketingSegment({segmentId,version:segmentVersion},{signal}):Promise.resolve(undefined),[open,segmentId,segmentVersion]));
  const members=useQuery(useCallback((signal:AbortSignal)=>open?allMembers(signal):Promise.resolve(undefined),[open]));
  const accounts=(source.data?.segment?.members??[]).filter(v=>!audience||audience.accountIds.includes(v.accountId));
  const visible=accounts.slice(page*LIMIT,(page+1)*LIMIT);
  const selected=visible.filter(v=>!!contacts[v.accountId]);
  const cancellable=enrollments.filter(v=>v.status===S.ACTIVE||v.status===S.PAUSED||v.status===S.CLAIMED||v.status===S.UNKNOWN);
  const cancellation=cancellable.filter(v=>cancelIds.includes(v.enrollmentId));
  const unresolved=busy||pending===null||pending.length>0;
  const blocked=disabled||unresolved;
  useEffect(()=>{onBlocked(unresolved);return ()=>onBlocked(false);},[onBlocked,unresolved]);
  const persist=(next:Marker[])=>{
    if(next.length)sessionStorage.setItem(storageKey,JSON.stringify(next));else sessionStorage.removeItem(storageKey);
    setPending(next);
  };
  const publish=async(input:Batch,retrying=false)=>{
    if(inFlight.current)return;
    const expected=markers(input);
    if(!expected.length||expected.length>LIMIT||new Set(expected.map(v=>v.id)).size!==expected.length||new Set(expected.map(v=>v.key)).size!==expected.length)return;
    // Keep only receipt identifiers, never contact data or a replay payload.
    try{persist(expected);}catch{setNotice("Не удалось сохранить отметки восстановления. Запись не отправлена.");return;}
    inFlight.current=true;setBusy(true);setLive(input);setNotice("");
    try {
      // Every write uses the existing generated mutation/receipt contract.
      // No fictitious aggregate receipt; one request at a time, persisted
      // receipt markers for all not-yet-confirmed individual operations.
      let unknown=[...expected];
      for(const m of expected){
        const enrollment=input.enrollments.find(v=>v.enrollmentId===m.id);
        const cancellation=input.cancellations.find(v=>v.enrollmentId===m.id);
        let text="Результат не подтверждён",settled=false;
        try {
          const result=enrollment?await api.cadenceEnrollments.enrollCadence(enrollment):
            cancellation?await api.cadenceEnrollments.changeCadenceEnrollment(cancellation):undefined;
          const receipt=result?.receipt;
          if(receipt?.originalRequestId&&receipt.resourceVersion===BigInt(m.version)){
            settled=true;text="Подтверждено · "+receipt.originalRequestId;
          }
        }catch(error){
          const failure=api.decodeError(error);
          // A retry rejection cannot prove that the earlier request did not commit.
          settled=!retrying&&failure.outcome!=="unconfirmed";
          text=(settled?"Отклонено · ":"Результат не подтверждён · ")+failure.text;
        }
        setResults(old=>[...old.filter(v=>v.id!==m.id),{id:m.id,text}]);
        if(settled){unknown=unknown.filter(v=>v.id!==m.id);persist(unknown);}
        setLive(unknown.length?remaining(input,unknown):undefined);
      }
      setContacts({});setPickerEpoch(v=>v+1);setCancelIds([]);
      setNotice(unknown.length?"Есть неподтверждённые операции. Проверьте исходные подтверждения.":"Все результаты получены. Отклонённые участники не считаются зачисленными.");
    }catch(error){setNotice("Результат группы не подтверждён. "+api.describeError(error));}
    finally{try{await refresh();}catch{setNotice(old=>old+" Список не обновлён.");}inFlight.current=false;setBusy(false);}
  };
  const recover=async()=>{
    if(!pending||!pending.length||inFlight.current)return;
    inFlight.current=true;setBusy(true);
    const unknown:Marker[]=[],confirmed:ResultRow[]=[];
    try {
      for(const m of pending){
        try{
          const read=await api.cadenceEnrollments.getCadenceEnrollment({enrollmentId:m.id,receiptIdempotencyKey:m.key});
          const receipt=read.confirmedMutation;
          if(receipt?.originalRequestId&&receipt.resourceVersion===BigInt(m.version)){confirmed.push({id:m.id,text:"Подтверждено при чтении · "+receipt.originalRequestId});continue;}
        }catch{/* Missing or unavailable is not proof of rollback. */}
        unknown.push(m);
      }
      setResults(old=>[...old.filter(v=>!confirmed.some(x=>x.id===v.id)),...confirmed]);
      persist(unknown);if(live)setLive(unknown.length?remaining(live,unknown):undefined);
      setNotice(unknown.length?"Для части операций подтверждение пока отсутствует.":"Исходные подтверждения найдены.");
      await refresh();
    }catch(error){setNotice("Не удалось завершить восстановление. "+api.describeError(error));}
    finally{inFlight.current=false;setBusy(false);}
  };
  const changePage=(next:number)=>{setContacts({});setPickerEpoch(v=>v+1);setPage(next);};
  return <section aria-label="Групповые операции сценария">
    <Button type="button" variant="secondary" disabled={busy} onClick={()=>setOpen(v=>!v)}>{open?"Скрыть групповые операции":"Групповые операции"}</Button>
    {(open||pending===null||pending.length>0||notice||results.length>0)&&<Card title="Групповое участие">
      <p>До {LIMIT} участников за одну операцию. Каждый получает собственное подтверждение и проверку согласия. Частичный результат не означает успех всей группы.</p>
      {pending===null&&<p role="alert">Отметки восстановления недоступны. Новые записи заблокированы.</p>}
      {pending!==null&&pending.length>0&&<p role="alert">Не подтверждено: {pending.length}. Сначала сверить исходные записи.</p>}
      {pending!==null&&pending.length>0&&<Button type="button" disabled={busy} onClick={()=>void recover()}>Проверить подтверждения</Button>}
      {pending!==null&&pending.length>0&&live&&<Button type="button" disabled={busy||disabled} onClick={()=>void publish(live,true)}>Повторить неподтверждённые с исходными ключами</Button>}
      {(pending===null||pending.length>0)&&<Button type="button" variant="secondary" disabled={busy} onClick={()=>{
        if(!window.confirm("Исходные записи остаются неподтверждёнными. Вы сверили участников и хотите прекратить восстановление?"))return;
        try{persist([]);setLive(undefined);setNotice("Восстановление прекращено. Результат исходных операций неизвестен.");}catch{setNotice("Не удалось очистить отметки восстановления.");}
      }}>Прекратить восстановление</Button>}
      {notice&&<p role="status">{notice}</p>}
      {!!results.length&&<ul>{results.map(v=><li key={v.id}>{v.id} · {v.text}</li>)}</ul>}
      {open&&(!campaign||audience)&&<>
        <h4>Зачислить из снимка сегмента</h4>
        {!campaign&&<>
          <QueryNotice query={segments}/>
          <SelectField label="Снимок сегмента" value={chosen?.id??""} disabled={blocked||segments.busy} onChange={event=>{
            const v=segments.data?.segments.find(x=>x.segmentId===event.target.value);
            setChosen(v?{id:v.segmentId,version:v.version}:undefined);changePage(0);
          }}>
            <option value="">Выберите сегмент</option>{segments.data?.segments.map(v=><option key={v.segmentId} value={v.segmentId}>{v.name} · v{String(v.version)}</option>)}
          </SelectField>
          <Paging next={segments.data?.pageInfo?.nextPageToken??""} busy={blocked||segments.busy} onFirst={()=>{setSegmentCursor("");setChosen(undefined);changePage(0);}} onNext={()=>{setSegmentCursor(segments.data?.pageInfo?.nextPageToken??"");setChosen(undefined);changePage(0);}}/>
        </>}
        <QueryNotice query={source}/><QueryNotice query={members}/>
        {source.data?.segment&&<>
          <p>Снимок {source.data.segment.name} · v{String(source.data.segment.version)} · доступно {accounts.length} клиентов. Выберите подтверждённый контакт для каждого нужного клиента.</p>
          <SelectField label="Ответственный группы" value={owner} disabled={blocked} onChange={event=>setOwner(event.target.value)}><option value="">Выберите сотрудника</option>{members.data?.filter(v=>v.active&&humanMember(v.email)).map(v=><option key={v.email} value={v.email}>{v.email}</option>)}</SelectField>
          <TextField label="Часовой пояс (IANA)" value={timezone} disabled={blocked} onChange={event=>setTimezone(event.target.value)}/>
          <fieldset disabled={blocked}>{visible.map(v=><section key={v.accountId}><p><AccountName accountId={v.accountId}/> · <PartyName partyId={v.partyId}/></p>
            <ContactPointPicker key={v.accountId+":"+String(pickerEpoch)} partyId={v.partyId} name={"batch-"+v.accountId} label="Email для зачисления" emailOnly verifiedOnly onSelect={id=>setContacts(old=>({...old,[v.accountId]:id}))}/>
          </section>)}</fieldset>
          <p>Выбрано на странице: {selected.length}. При переходе между страницами несохранённый выбор сбрасывается.</p>
          <Button type="button" disabled={blocked||!owner||!timezone||!selected.length||source.busy||!!source.error} onClick={()=>{
            if(segmentVersion===undefined)return;
            setResults([]);
            void publish({enrollments:selected.map(v=>({enrollmentId:newId(),cadenceId:definition.cadenceId,cadenceVersion:definition.version,segmentId,segmentVersion,accountId:v.accountId,partyId:v.partyId,contactPointId:contacts[v.accountId]!,assigneeIdentity:owner,timezone,...(campaign?{campaignId:campaign.id,campaignVersion:campaign.version}:{}),precondition:{idempotencyKey:newId()}})),cancellations:[]});
          }}>Зачислить выбранных ({selected.length})</Button>
          <p><Button type="button" variant="secondary" disabled={blocked||page===0} onClick={()=>changePage(page-1)}>Предыдущие</Button>{" "}
          <Button type="button" variant="secondary" disabled={blocked||(page+1)*LIMIT>=accounts.length} onClick={()=>changePage(page+1)}>Следующие</Button></p>
        </>}
      </>}
      {open&&<>
        <h4>Остановить выбранных участников</h4>
        <p>Показаны незавершённые участники текущей страницы. Каждая остановка проверяет прочитанную версию; уже созданное действие сначала должно быть подтверждено.</p>
        {cancellable.map(v=><label key={v.enrollmentId}><input type="checkbox" checked={cancelIds.includes(v.enrollmentId)} disabled={blocked||(!cancelIds.includes(v.enrollmentId)&&cancellation.length>=LIMIT)} onChange={e=>setCancelIds(old=>e.target.checked?[...old,v.enrollmentId]:old.filter(id=>id!==v.enrollmentId))}/><PartyName partyId={v.partyId}/> · <AccountName accountId={v.accountId}/>{" "}</label>)}
        <Button type="button" disabled={blocked||!cancellation.length} onClick={()=>{setResults([]);void publish({enrollments:[],cancellations:cancellation.map(v=>({enrollmentId:v.enrollmentId,command:C.CANCEL,precondition:{idempotencyKey:newId(),expectedVersion:v.version}}))});}}>Остановить выбранных ({cancellation.length})</Button>
      </>}
    </Card>}
  </section>;
}
