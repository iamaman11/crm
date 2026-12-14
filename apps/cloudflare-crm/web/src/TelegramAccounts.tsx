import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import qrcode from "qrcode-generator";
import {Button,Card,FeedbackPanel} from "@ultimate-crm/ui";
import {MemberRole,TelegramAccountMode,TelegramAccountStatus,TelegramConnectionPhase,
  TelegramAccountPermission,TelegramAccountGrantStatus,type TelegramAccount} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {allOwners,ownerWire,ownerLabel} from "./ownerCatalog";
import {allQueues} from "./supportQueueCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import styles from "./TelegramScreen.module.css";

const statusNames:Partial<Record<TelegramAccountStatus,string>>={
  [TelegramAccountStatus.PENDING_QR]:"Ожидает подключения",
  [TelegramAccountStatus.PENDING_IDENTITY_REVIEW]:"Требуется подтверждение",
  [TelegramAccountStatus.ACTIVE]:"Подключён",
  [TelegramAccountStatus.SYNC_GAP]:"Требуется восстановление",
  [TelegramAccountStatus.REAUTH_REQUIRED]:"Требуется авторизация",
  [TelegramAccountStatus.REVOCATION_PENDING]:"Доступ отозван, выход не подтверждён",
  [TelegramAccountStatus.REVOKED]:"Отключён",
  [TelegramAccountStatus.DISABLED]:"Неактивен",
};
const phaseNames:Partial<Record<TelegramConnectionPhase,string>>={
  [TelegramConnectionPhase.NEW]:"Не авторизован",
  [TelegramConnectionPhase.WAITING_FOR_QR]:"Ожидается подтверждение QR",
  [TelegramConnectionPhase.PASSWORD_REQUIRED]:"Требуется пароль 2FA",
  [TelegramConnectionPhase.VERIFIED]:"Личность подтверждена Telegram",
  [TelegramConnectionPhase.FAILED]:"Подключение не подтверждено",
  [TelegramConnectionPhase.REAUTH_REQUIRED]:"Необходима повторная авторизация",
  [TelegramConnectionPhase.REVOKED]:"Сессия отозвана",
};
function connectionFailure(code:string):string{
  switch(code){
    case "runner_unavailable":case "update_stream_closed":return "Telegram временно недоступен. Проверьте состояние подключения.";
    case "owner_password_rejected":return "Telegram отклонил пароль. Проверьте состояние и введите правильный пароль.";
    case "reauth_required":return "Telegram прекратил действие сессии. Требуется подтверждение владельцем.";
    case "revocation_unconfirmed":return "Выход не подтверждён Telegram. Проверьте устройства в официальном приложении.";
    case "flood_wait":return "Telegram временно ограничил операции. Повторите после снятия ограничения.";
    case "identity_mismatch":return "Подтверждён другой Telegram-аккаунт.";
    case "session_storage":case "journal_unconfirmed":return "Сохранение сессии не подтверждено. Проверьте состояние подключения.";
    default:return "Операция подключения не подтверждена. Проверьте состояние.";
  }
}
type Refresh=()=>Promise<unknown>;
function lookupReceipt({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  return api.telegramAccounts.getAccountMutationReceipt({accountId:resourceId,receiptIdempotencyKey:key},{signal})
    .then(value=>value.confirmedMutation);
}
function LoginQr({uri}:{uri:string}){
  const matrix=useMemo(()=>{
    if(!/^tg:\/\/login\?token=[A-Za-z0-9_=-]+$/.test(uri))return undefined;
    const qr=qrcode(0,"M");qr.addData(uri,"Byte");qr.make();
    const size=qr.getModuleCount(),paths:string[]=[];
    for(let row=0;row<size;row++)for(let col=0;col<size;col++)
      if(qr.isDark(row,col))paths.push("M"+(col+4)+" "+(row+4)+"h1v1h-1z");
    return {size:size+8,path:paths.join("")};
  },[uri]);
  return matrix?<><svg className={styles.loginQr} viewBox={"0 0 "+matrix.size+" "+matrix.size}
    role="img" aria-label="QR для авторизации Telegram" shapeRendering="crispEdges">
    <rect width={matrix.size} height={matrix.size} fill="white"/><path d={matrix.path} fill="black"/>
  </svg><a href={uri} rel="noreferrer">Подтвердить в приложении Telegram</a></>:<FeedbackPanel tone="danger" title="Некорректный QR Telegram"/>;
}
function CreateAccount({refresh}:{refresh:Refresh}){
  const members=useQuery(useCallback(allMembers,[]));
  const owners=useQuery(useCallback(allOwners,[]));
  const [owner,setOwner]=useState("");
  const [mode,setMode]=useState<TelegramAccountMode>(TelegramAccountMode.SHARED);
  const [assignment,setAssignment]=useState("");
  const [queue,setQueue]=useState("");
  const queues=useQuery(useCallback(allQueues,[]));
  const [id,setId]=useState(newId);
  const mutation=useMutation({storageKey:"crm.telegram.account.create.v1",readOnlyRecovery:true,lookup:lookupReceipt,refresh});
  const personal=mode===TelegramAccountMode.PERSONAL;
  return <Card title="Добавить рабочий аккаунт">
    <QueryNotice query={members}/><QueryNotice query={owners}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();const selected=ownerWire(assignment);if(!owner||(personal&&!selected)||
        (queue&&(queues.busy||queues.stale||queues.error||!queues.data?.some(item=>item.active&&item.queueId===queue))))return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramAccounts.createTelegramAccount>[0])=>api.telegramAccounts.createTelegramAccount(input),{
        accountId:id,ownerIdentity:owner,mode,...(personal&&selected?{personalAssignment:selected}:{}),...(queue?{autoCaseQueueId:queue}:{}),
        precondition:{idempotencyKey:mutation.key}
      },id),async()=>{setId(newId());setOwner("");setAssignment("");setQueue("");await refresh();});
    }}>
      <label>Владелец<select value={owner} required disabled={mutation.pending}
        onChange={event=>{setOwner(event.target.value);mutation.changed();}}>
        <option value="">Выберите сотрудника</option>
        {members.data?.filter(item=>item.active&&humanMember(item.email)).map(item=><option key={item.email}>{item.email}</option>)}
      </select></label>
      <label>Режим<select value={mode} disabled={mutation.pending}
        onChange={event=>{setMode(event.target.value===String(TelegramAccountMode.PERSONAL)?TelegramAccountMode.PERSONAL:TelegramAccountMode.SHARED);mutation.changed();}}>
        <option value={TelegramAccountMode.SHARED}>Общий</option><option value={TelegramAccountMode.PERSONAL}>Персональный</option>
      </select></label>
      {personal&&<label>Сотрудник или команда<select value={assignment} required disabled={mutation.pending}
        onChange={event=>{setAssignment(event.target.value);mutation.changed();}}>
        <option value="">Выберите назначение</option>
        {owners.data?.choices.filter(item=>item.eligible).map(item=><option key={item.value} value={item.value}>{item.label}</option>)}
      </select></label>}
      <QueryNotice query={queues}/>
      <label>Автоматическое создание обращений<select value={queue} disabled={mutation.pending||queues.busy||queues.stale||!!queues.error}
        onChange={event=>{setQueue(event.target.value);mutation.changed();}}>
        <option value="">Не создавать автоматически</option>
        {queues.data?.filter(item=>item.active).map(item=><option key={item.queueId} value={item.queueId}>{item.name}</option>)}
      </select></label>
      <p>Автоматическое создание обращений требует действующего доступа администратора к аккаунту и подтверждённого контакта клиента.</p>
      <Button type="submit" disabled={mutation.busy||mutation.pending||!owner||(personal&&!assignment)||!!queue&&(queues.busy||queues.stale||!!queues.error)}>Создать аккаунт</Button>
    </form><MutationNotice state={mutation}/>
  </Card>;
}
function ConfigureIntake({account,unavailable,refresh}:{account:TelegramAccount;unavailable:boolean;refresh:Refresh}){
  const [selection,setSelection]=useState<string>();
  const queues=useQuery(useCallback(allQueues,[]));
  const mutation=useMutation({storageKey:"crm.telegram.account.intake.v1:"+account.accountId,readOnlyRecovery:true,lookup:lookupReceipt,refresh});
  const current=account.autoCaseQueueId??"",queue=selection??current;
  const valid=!queue||(!queues.busy&&!queues.stale&&!queues.error&&queues.data?.some(item=>item.active&&item.queueId===queue));
  const blocked=unavailable||mutation.busy||mutation.pending;
  return <form className={styles.settingsForm} onSubmit={event=>{
    event.preventDefault();if(blocked||!valid||queue===current)return;
    void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramAccounts.configureAccountIntake>[0])=>api.telegramAccounts.configureAccountIntake(input),{
      accountId:account.accountId,...(queue?{autoCaseQueueId:queue}:{}),
      precondition:{idempotencyKey:mutation.key,expectedVersion:account.version}
    },account.accountId),async()=>{await refresh();setSelection(undefined);});
  }}>
    <QueryNotice query={queues}/>
    <label>Автоматическое создание обращений<select value={queue} disabled={blocked}
      onChange={event=>{setSelection(event.target.value);mutation.changed();}}>
      <option value="">Не создавать автоматически</option>
      {current&&!queues.data?.some(item=>item.active&&item.queueId===current)&&<option value={current} disabled>{current} (текущая очередь)</option>}
      {queues.data?.filter(item=>item.active).map(item=><option key={item.queueId} value={item.queueId}>{item.name}</option>)}
    </select></label>
    <p>Изменение применяется только к новым сообщениям и не перезапускает Telegram.</p>
    <Button type="submit" disabled={blocked||!valid||queue===current}>Сохранить настройки обращений</Button>
    <MutationNotice state={mutation}/>
  </form>;
}
type ControlProjection={connectionPhase:TelegramConnectionPhase;failureCode:string;loginUri?:string|undefined;loginUriExpiresAt?:{seconds:bigint;nanos:number}|undefined};
function AccountDetail({accountId,isAdmin,identity,refresh}:{accountId:string;isAdmin:boolean;identity:string;refresh:Refresh}){
  const [projection,setProjection]=useState<ControlProjection>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const running=useRef(false);
  const password=useRef<HTMLInputElement>(null);
  const status=useQuery(useCallback((signal:AbortSignal)=>api.telegramAccounts.getAccountConnectionStatus({accountId},{signal}),[accountId]));
  const account=status.data?.account;
  const mine=account?.ownerIdentity===identity;
  const connected=account?.status===TelegramAccountStatus.ACTIVE||account?.status===TelegramAccountStatus.SYNC_GAP;
  const retired=account?.status===TelegramAccountStatus.REVOKED||account?.status===TelegramAccountStatus.DISABLED;
  const connecting=account?.status===TelegramAccountStatus.PENDING_QR||account?.status===TelegramAccountStatus.PENDING_IDENTITY_REVIEW||account?.status===TelegramAccountStatus.REAUTH_REQUIRED;
  const reload=async()=>{await Promise.all([status.reload(),refresh()]);};
  const mutation=useMutation({storageKey:"crm.telegram.account.pending.v1:"+accountId,readOnlyRecovery:true,lookup:lookupReceipt,refresh:reload});
  const command=async(action:"start"|"poll"|"password")=>{
    if(running.current||!mine||!connecting||mutation.pending||status.error)return;
    const secret=action==="password"?new TextEncoder().encode(password.current?.value??""):undefined;
    if(action==="password"&&(!secret?.length||secret.length>4096)){secret?.fill(0);setError("Введите пароль 2FA.");return;}
    running.current=true;setBusy(true);setError("");
    if(action!=="poll")setProjection(undefined);
    if(password.current)password.current.value="";
    const input={accountId,precondition:{idempotencyKey:newId()}};
    try {
      const result=action==="start"?await api.telegramAccounts.startOwnerConnection(input):
        action==="poll"?await api.telegramAccounts.pollOwnerConnection(input):
        await api.telegramAccounts.completeAccountPassword({...input,password:secret!});
      if(!result.receipt?.requestId)throw Error("Нет квитанции операции");
      setProjection(result);
      if(action!=="poll"||result.connectionPhase!==TelegramConnectionPhase.WAITING_FOR_QR)await reload();
    }catch(cause){setError(api.describeError(cause)+" Проверьте текущее состояние. Пароль автоматически не повторяется.");}
    finally{secret?.fill(0);running.current=false;setBusy(false);}
  };
  // A local QR observation must never override a completed/retired account.
  const currentProjection=mine&&connecting&&!status.error?projection:undefined;
  const phase=currentProjection?.connectionPhase??status.data?.connectionPhase;
  const failure=currentProjection?.failureCode||status.data?.failureCode;
  // A single foreground status observation at a time; QR and 2FA are not
  // retried as writes. Keep the current QR visible while checking progress.
  const pollRef=useRef(command);
  useEffect(()=>{pollRef.current=command;},[command]);
  useEffect(()=>{
    if(!mine||!connecting||mutation.pending||status.error||phase!==TelegramConnectionPhase.WAITING_FOR_QR||!!error)return;
    const poll=()=>{
      if(document.visibilityState==="visible"&&!running.current)void pollRef.current("poll");
    };
    const timer=window.setInterval(poll,2_000);
    document.addEventListener("visibilitychange",poll);
    return ()=>{window.clearInterval(timer);document.removeEventListener("visibilitychange",poll);};
  },[mine,connecting,mutation.pending,status.error,phase,error]);
  const unavailable=busy||mutation.busy||mutation.pending||status.busy||status.stale||!!status.error;
  return <>
    <Card title="Подключение">
      <QueryNotice query={status}/>
      {account&&<><p>{account.ownerIdentity} · {statusNames[account.status]??"Неизвестный статус"}</p>
        <p>Автоматическое создание обращений: {account.autoCaseQueueId??"отключено"}</p>
        {account.telegramUserId!==undefined&&<p>Telegram ID: {account.telegramUserId.toString()}</p>}
        {phase!==undefined&&<p>{phaseNames[phase]??"Неизвестное состояние"}</p>}
        {failure&&<FeedbackPanel tone="warning" title={connectionFailure(failure)}/>}
        {failure&&<small>Код: {failure}</small>}
      </>}
      {mine&&connecting&&<div className={styles.settingsForm}>
        {phase!==TelegramConnectionPhase.PASSWORD_REQUIRED&&phase!==TelegramConnectionPhase.VERIFIED&&
          <Button disabled={unavailable} onClick={()=>void command("start")}>Получить QR</Button>}
        {currentProjection?.loginUri&&phase===TelegramConnectionPhase.WAITING_FOR_QR&&<>
          <LoginQr uri={currentProjection.loginUri}/>
          <p>Telegram → Настройки → Устройства → Подключить устройство. QR действует до {dateText(currentProjection.loginUriExpiresAt)}.</p>
          <p>На телефоне можно открыть подтверждение в Telegram. Если приложение не поддерживает ссылку, отсканируйте QR с другого доверенного экрана. Состояние обновляется автоматически.</p>
        </>}
        {phase===TelegramConnectionPhase.PASSWORD_REQUIRED&&<form className={styles.settingsForm} onSubmit={event=>{event.preventDefault();void command("password");}}>
          <label>Пароль Telegram 2FA<input ref={password} type="password" autoComplete="off" required disabled={unavailable}/></label>
          <Button type="submit" disabled={unavailable}>Подтвердить пароль</Button>
        </form>}
        <Button variant="secondary" disabled={unavailable} onClick={()=>void command("poll")}>Проверить авторизацию</Button>
        {phase===TelegramConnectionPhase.VERIFIED&&account&&<Button disabled={unavailable} onClick={()=>void mutation.runIntent(
          ()=>prepareMutation((input:Parameters<typeof api.telegramAccounts.confirmAccountConnection>[0])=>api.telegramAccounts.confirmAccountConnection(input),{
            accountId,precondition:{idempotencyKey:mutation.key,expectedVersion:account.version}
          },accountId),async()=>{setProjection(undefined);await reload();})}>Подтвердить подключение</Button>}
      </div>}
      {isAdmin&&account&&!retired&&account.status!==TelegramAccountStatus.REVOCATION_PENDING&&
        <ConfigureIntake key={accountId} account={account} unavailable={unavailable} refresh={reload}/>}
      {connected&&<p>Сессия действует до отзыва или прекращения действия со стороны Telegram.</p>}
      {!mine&&connecting&&<p>Подключение подтверждает владелец рабочего аккаунта.</p>}
      {isAdmin&&account&&!retired&&account.status!==TelegramAccountStatus.REVOCATION_PENDING&&<Button variant="secondary" disabled={unavailable}
        onClick={()=>{if(window.confirm("Отозвать доступ и отключить рабочий Telegram-аккаунт?"))void mutation.runIntent(
          ()=>prepareMutation((input:Parameters<typeof api.telegramAccounts.disconnectAccount>[0])=>api.telegramAccounts.disconnectAccount(input),{
            accountId,precondition:{idempotencyKey:mutation.key,expectedVersion:account.version}
          },accountId),reload);}}>Отключить</Button>}
      <Button variant="secondary" disabled={busy||mutation.busy||status.busy} onClick={()=>{setProjection(undefined);setError("");void reload().catch(()=>{});}}>Обновить состояние</Button>
      {error&&<FeedbackPanel tone="warning" title={error}/>}<MutationNotice state={mutation}/>
    </Card>
    {isAdmin&&account&&<GrantCatalog account={account}/>}
  </>;
}
function GrantCatalog({account}:{account:TelegramAccount}){
  const accountId=account.accountId;
  const [cursor,setCursor]=useState("");
  const [subject,setSubject]=useState("");
  const [permission,setPermission]=useState<TelegramAccountPermission>(TelegramAccountPermission.REPLY);
  const owners=useQuery(useCallback(allOwners,[]));
  const grants=useQuery(useCallback((signal:AbortSignal)=>api.telegramAccounts.listAccountGrants({accountId,page:{pageSize:50,pageToken:cursor}},{signal}),[accountId,cursor]));
  const mutation=useMutation({storageKey:"crm.telegram.grants.pending.v1:"+accountId,readOnlyRecovery:true,lookup:lookupReceipt,refresh:grants.reload});
  return <Card title="Доступ сотрудников и команд">
    <QueryNotice query={owners}/><QueryNotice query={grants}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();const selected=ownerWire(subject);if(!selected)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramAccounts.setAccountGrant>[0])=>api.telegramAccounts.setAccountGrant(input),{
        accountId,subject:selected,permission,precondition:{idempotencyKey:mutation.key}
      },accountId),grants.reload);
    }}>
      <label>Сотрудник или команда<select required value={subject} disabled={mutation.pending} onChange={event=>{setSubject(event.target.value);mutation.changed();}}>
        <option value="">Выберите</option>
        {owners.data?.choices.filter(item=>item.eligible).map(item=><option key={item.value} value={item.value}>{item.label}</option>)}
      </select></label>
      <label>Право<select value={permission} disabled={mutation.pending} onChange={event=>{
        setPermission(event.target.value===String(TelegramAccountPermission.READ)?TelegramAccountPermission.READ:TelegramAccountPermission.REPLY);mutation.changed();
      }}>
        <option value={TelegramAccountPermission.READ}>Читать</option><option value={TelegramAccountPermission.REPLY}>Читать и отвечать</option>
      </select></label>
      <Button type="submit" disabled={mutation.busy||mutation.pending||!subject}>Выдать право</Button>
    </form>
    <ul className={styles.grants}>{grants.data?.grants.map(item=><li key={item.grantId}>
      <span>{ownerLabel(item.subject,owners.data?.choices??[])} · {item.permission===TelegramAccountPermission.REPLY?"Читать и отвечать":"Читать"} · {item.status===TelegramAccountGrantStatus.ACTIVE?"Действует":"Отозвано"}</span>
      {item.status===TelegramAccountGrantStatus.ACTIVE&&<Button variant="secondary" disabled={mutation.busy||mutation.pending||grants.stale}
        onClick={()=>void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.telegramAccounts.revokeAccountGrant>[0])=>api.telegramAccounts.revokeAccountGrant(input),{
          grantId:item.grantId,precondition:{idempotencyKey:mutation.key,expectedVersion:item.version}
        },accountId),grants.reload)}>Отозвать</Button>}
    </li>)}</ul>
    <Paging next={grants.data?.pageInfo?.nextPageToken??""} busy={grants.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </Card>;
}
export function TelegramAccounts({onChanged}:{onChanged:Refresh}){
  const [cursor,setCursor]=useState("");
  const [selected,setSelected]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const accounts=useQuery(useCallback((signal:AbortSignal)=>api.telegramAccounts.listAccessibleAccounts({page:{pageSize:50,pageToken:cursor}},{signal}),[cursor]));
  const refresh=async()=>{await Promise.all([accounts.reload(),onChanged()]);};
  const admin=me.data?.role===MemberRole.ADMIN&&me.data.active&&!me.stale;
  return <>
    <QueryNotice query={me}/>{admin&&<CreateAccount refresh={refresh}/>}
    <Card title="Рабочие аккаунты">
      <QueryNotice query={accounts}/>
      <ul className={styles.dialogs}>{accounts.data?.accounts.map(item=><li key={item.accountId}>
        <button type="button" aria-current={selected===item.accountId?"page":undefined} onClick={()=>setSelected(item.accountId)}>
          <strong>{item.ownerIdentity}</strong><small>{statusNames[item.status]??"Неизвестный статус"} · {item.mode===TelegramAccountMode.PERSONAL?"Персональный":"Общий"}</small>
        </button>
      </li>)}</ul>
      <Paging next={accounts.data?.pageInfo?.nextPageToken??""} busy={accounts.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(accounts.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {selected&&me.data?.email&&<AccountDetail key={selected} accountId={selected} isAdmin={!!admin} identity={me.data.email} refresh={refresh}/>}
  </>;
}
