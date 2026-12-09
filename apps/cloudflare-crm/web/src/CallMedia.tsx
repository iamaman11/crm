import {useCallback,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {CallMediaKind as K,CallMediaState as S,type CallMediaReference} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import styles from "./TelegramScreen.module.css";

type Refresh=()=>Promise<unknown>;
const kinds:Partial<Record<K,string>>={[K.RECORDING]:"Запись звонка",[K.TRANSCRIPT]:"Транскрипция"};
const states:Partial<Record<S,string>>={
  [S.AWAITING_SOURCE]:"Ожидает сведений источника",[S.OBSERVED]:"Ссылка зарегистрирована источником",
  [S.REVOKED]:"Разрешение отозвано",[S.EXPIRED]:"Срок доступа истёк",[S.RESTRICTED]:"Доступ ограничен",
};
const time=(n:bigint)=>new Date(Number(n/1000000n)).toLocaleString("ru");
async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.phoneChannels.getPhoneMutationReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}
function Reference({item,admin,refresh}:{item:CallMediaReference;admin:boolean;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.call.media.revoke.v1:"+item.authorizationId,readOnlyRecovery:true,lookup,refresh});
  return <li>
    <strong>{kinds[item.kind]??"Неизвестный материал"}</strong>
    <p>{states[item.state]??"Неизвестное состояние"}</p>
    <p>Доступ сотруднику: {item.readerIdentity} · до {time(item.accessUntilUnixNanos)}</p>
    {item.providerArtifactId&&<p>Идентификатор материала: {item.providerArtifactId} · {item.mediaType}{item.sizeBytes!==undefined?" · "+item.sizeBytes.toString()+" байт":""}</p>}
    {item.state===S.OBSERVED&&!item.providerArtifactId&&<p>Сведения доступны только указанному сотруднику.</p>}
    {admin&&item.state!==S.REVOKED&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.revokeCallMedia>[0])=>api.phoneChannels.revokeCallMedia(input),{
        authorizationId:item.authorizationId,precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },item.authorizationId),refresh);
    }}>Отозвать доступ</Button>}
    <MutationNotice state={mutation}/>
  </li>;
}
function Authorize({threadId,recordId,refresh}:{threadId:string;recordId:string;refresh:Refresh}){
  const [authorizationId,setId]=useState(newId);
  const [reader,setReader]=useState("");
  const [kind,setKind]=useState<K>(K.RECORDING);
  const [authority,setAuthority]=useState("");
  const [until,setUntil]=useState("");
  const members=useQuery(useCallback(allMembers,[]));
  const mutation=useMutation({storageKey:"crm.call.media.authorize.v1:"+recordId,readOnlyRecovery:true,lookup,refresh});
  const eligible=members.data?.filter(item=>item.active&&humanMember(item.email))??[];
  const validUntil=Number.isFinite(Date.parse(until))&&Date.parse(until)>Date.now();
  const validAuthority=/^[A-Za-z0-9._-]{1,128}$/.test(authority);
  const disabled=mutation.busy||mutation.pending||members.busy||members.stale||!!members.error;
  return <details>
    <summary>Разрешить доступ к материалу</summary>
    <p>Требуется подтверждённый контакт клиента и документально установленное право на обработку материала. Это не разрешение начать запись звонка.</p>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();
      if(disabled||!validAuthority||!validUntil||!eligible.some(item=>item.email===reader))return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.authorizeCallMedia>[0])=>api.phoneChannels.authorizeCallMedia(input),{
        authorizationId,threadId,recordId,kind,readerIdentity:reader,authorityReference:authority,
        accessUntilUnixNanos:BigInt(Date.parse(until))*1000000n,precondition:{idempotencyKey:mutation.key},
      },authorizationId),async()=>{setId(newId());setReader("");setAuthority("");setUntil("");await refresh();});
    }}>
      <label>Материал<select value={kind} disabled={disabled} onChange={event=>{setKind(event.target.value===String(K.TRANSCRIPT)?K.TRANSCRIPT:K.RECORDING);mutation.changed();}}>
        <option value={K.RECORDING}>Запись звонка</option><option value={K.TRANSCRIPT}>Транскрипция</option>
      </select></label>
      <label>Сотрудник<select required value={reader} disabled={disabled} onChange={event=>{setReader(event.target.value);mutation.changed();}}>
        <option value="">Выберите сотрудника</option>{eligible.map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <label>Реквизит основания доступа<input required maxLength={128} value={authority} disabled={disabled} placeholder="Номер документа или решения"
        onChange={event=>{setAuthority(event.target.value);mutation.changed();}}/></label>
      <label>Доступ до (местное время)<input required type="datetime-local" value={until} disabled={disabled}
        onChange={event=>{setUntil(event.target.value);mutation.changed();}}/></label>
      <Button type="submit" disabled={disabled||!validUntil||!validAuthority||!reader}>Разрешить доступ</Button>
    </form>
    <MutationNotice state={mutation}/>
  </details>;
}
export function CallMedia({threadId,recordId,admin}:{threadId:string;recordId:string;admin:boolean}){
  const [open,setOpen]=useState(false);
  const [cursor,setCursor]=useState("");
  const query=useQuery(useCallback((signal:AbortSignal)=>open?
    api.phoneChannels.listCallMedia({threadId,recordId,page:{pageSize:25,pageToken:cursor}},{signal}):Promise.resolve(undefined),
  [open,threadId,recordId,cursor]));
  return <section aria-label="Материалы звонка">
    <Button variant="secondary" onClick={()=>setOpen(value=>!value)}>{open?"Скрыть материалы звонка":"Материалы звонка"}</Button>
    {open&&<>
      <p>Только разрешённые сведения об источнике. Прослушивание, чтение файла и проверка его содержимого недоступны без подключённого файлового владельца.</p>
      <QueryNotice query={query}/>
      {!query.busy&&!query.error&&!query.stale&&query.data?.references.length===0&&<p>Нет доступных материалов звонка.</p>}
      <ul className={styles.dialogs}>{!query.busy&&!query.error&&!query.stale&&query.data?.references.map(item=><Reference key={item.authorizationId} item={item} admin={admin} refresh={query.reload}/>)}</ul>
      <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
      <Button variant="secondary" onClick={()=>{void query.reload().catch(()=>{});}}>Обновить материалы</Button>
      {admin&&<Authorize threadId={threadId} recordId={recordId} refresh={query.reload}/>}
    </>}
  </section>;
}
