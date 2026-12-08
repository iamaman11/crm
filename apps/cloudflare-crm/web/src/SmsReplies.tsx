import {useCallback,useState} from "react";
import {Button,Card} from "@ultimate-crm/ui";
import {ContactPointKind,SmsReplyState as S,type SmsReply,type SmsReplyGrant,type PhoneThread} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {PartyPicker,ContactPointPicker,PartyName} from "./Pickers";
import {contactHref} from "./routes";
import styles from "./TelegramScreen.module.css";

type Refresh=()=>Promise<unknown>;
async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.phoneChannels.getPhoneMutationReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function GrantControl({sourceId,item,refresh}:{sourceId:string;item:SmsReplyGrant;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.phone.grant.toggle.v1:"+sourceId+":"+encodeURIComponent(item.employeeIdentity),readOnlyRecovery:true,lookup,refresh});
  return <>
    <p>{item.employeeIdentity} · {item.enabled?"Может отвечать":"Право отозвано"}</p>
    <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.setSmsReplyGrant>[0])=>api.phoneChannels.setSmsReplyGrant(input),{
        sourceId,employeeIdentity:item.employeeIdentity,enabled:!item.enabled,
        precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },sourceId),refresh);
    }}>{item.enabled?"Отозвать право ответа":"Разрешить ответы снова"}</Button>
    <MutationNotice state={mutation}/>
  </>;
}

export function SmsGrants({sourceId}:{sourceId:string}){
  const [cursor,setCursor]=useState("");
  const [employee,setEmployee]=useState("");
  const grants=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.listSmsReplyGrants({sourceId,page:{pageSize:50,pageToken:cursor}},{signal}),[sourceId,cursor]));
  const members=useQuery(useCallback(allMembers,[]));
  const mutation=useMutation({storageKey:"crm.phone.grant.create.v1:"+sourceId,readOnlyRecovery:true,lookup,refresh:grants.reload});
  const disabled=mutation.busy||mutation.pending||members.busy||members.stale||!!members.error;
  const eligible=members.data?.filter(item=>item.active&&humanMember(item.email)&&!grants.data?.grants.some(grant=>grant.employeeIdentity===item.email))??[];
  return <Card title="Кто может отвечать">
    <p>История общего источника доступна сотрудникам организации. Для ответа необходимо отдельное разрешение и назначение ответственным за диалог.</p>
    <QueryNotice query={grants}/>
    <ul className={styles.dialogs}>{!grants.busy&&!grants.error&&!grants.stale&&grants.data?.grants.map(item=><li key={item.employeeIdentity}>
      <GrantControl sourceId={sourceId} item={item} refresh={grants.reload}/>
    </li>)}</ul>
    {!grants.busy&&!grants.error&&grants.data?.grants.length===0&&<p>Пока никто не может отправлять ответы.</p>}
    <Paging next={grants.data?.pageInfo?.nextPageToken??""} busy={grants.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}/>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={e=>{
      e.preventDefault();if(disabled||!eligible.some(item=>item.email===employee))return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.setSmsReplyGrant>[0])=>api.phoneChannels.setSmsReplyGrant(input),{
        sourceId,employeeIdentity:employee,enabled:true,precondition:{idempotencyKey:mutation.key},
      },sourceId),async()=>{setEmployee("");await grants.reload();});
    }}>
      <label>Сотрудник для выдачи права<select value={employee} disabled={disabled}
        onChange={e=>{setEmployee(e.target.value);mutation.changed();}}>
        <option value="">Выберите сотрудника</option>
        {eligible.map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <Button type="submit" disabled={disabled||!employee}>Разрешить отвечать</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

export function PhoneThreadControls({thread,admin,refresh}:{thread:PhoneThread;admin:boolean;refresh:Refresh}){
  const [party,setParty]=useState("");
  const [contact,setContact]=useState("");
  const [employee,setEmployee]=useState("");
  const members=useQuery(useCallback((signal:AbortSignal)=>admin?allMembers(signal):Promise.resolve([]),[admin]));
  const link=useMutation({storageKey:"crm.phone.link.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh});
  const assign=useMutation({storageKey:"crm.phone.assign.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh});
  return <section aria-label="Клиент и ответственный">
    {thread.partyId&&thread.contactPointId?<p>Клиент: <PartyName partyId={thread.partyId}/> · <a href={contactHref(thread.contactPointId,thread.partyId)}>Подтверждённый контакт</a></p>:<>
      <p>Участник не связан с подтверждённым контактом CRM.</p>
      {admin&&<details><summary>Связать с клиентом</summary>
        <p>Нужен подтверждённый номер, точно совпадающий с номером участника авторизованного источника.</p>
        <PartyPicker label="Участник CRM" value={party} onSelect={value=>{setParty(value);setContact("");link.changed();}}/>
        <ContactPointPicker key={party} partyId={party} kind={ContactPointKind.PHONE} normalizedValue={thread.participantSourceId} verifiedOnly required onSelect={value=>{setContact(value);link.changed();}}/>
        <Button disabled={!party||!contact||link.busy||link.pending} onClick={()=>{
          void link.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.linkPhoneParticipant>[0])=>api.phoneChannels.linkPhoneParticipant(input),{
            threadId:thread.threadId,partyId:party,contactPointId:contact,precondition:{idempotencyKey:link.key,expectedVersion:thread.version},
          },thread.threadId),refresh);
        }}>Подтвердить связь</Button>
      </details>}
      <MutationNotice state={link}/>
    </>}
    <p>Ответственный: {thread.assignedIdentity??"не назначен"}</p>
    {admin&&<form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(!employee||assign.busy||assign.pending)return;
      void assign.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.assignPhoneThread>[0])=>api.phoneChannels.assignPhoneThread(input),{
        threadId:thread.threadId,employeeIdentity:employee,precondition:{idempotencyKey:assign.key,expectedVersion:thread.version},
      },thread.threadId),async()=>{setEmployee("");await refresh();});
    }}>
      <QueryNotice query={members}/>
      <label>Ответственный сотрудник<select value={employee} disabled={assign.busy||assign.pending||members.busy||members.stale||!!members.error}
        onChange={event=>{setEmployee(event.target.value);assign.changed();}}>
        <option value="">Выберите сотрудника</option>
        {members.data?.filter(item=>item.active&&humanMember(item.email)&&item.email!==thread.assignedIdentity)
          .map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <Button type="submit" disabled={!employee||assign.busy||assign.pending}>Назначить сотрудника</Button>
    </form>}
    <MutationNotice state={assign}/>
  </section>;
}
const labels:Partial<Record<S,string>>={
  [S.QUEUED]:"Ожидает отправки",
  [S.STARTED]:"Отправка начата источником",
  [S.UNKNOWN]:"Результат неизвестен — требуется сверка",
  [S.CONFIRMED]:"Отправка подтверждена источником",
  [S.REJECTED]:"Источник подтвердил отказ",
  [S.CANCELLED]:"Ответ отменён до отправки",
};
function ReplyItem({item,identity,admin,refresh}:{item:SmsReply;identity:string;admin:boolean;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.phone.reply.transition.v1:"+item.replyId,readOnlyRecovery:true,lookup,refresh});
  const cancel=item.state===S.QUEUED,unknown=item.state===S.STARTED;
  return <div className={styles.bubble}>
    <strong>{item.employeeIdentity}</strong>
    <p>{item.body??"Текст недоступен."}</p>
    <p role="status">{labels[item.state]??"Неизвестное состояние"}</p>
    <small>Поставлен в очередь: {new Date(Number(item.queuedAtUnixNanos/1000000n)).toLocaleString("ru")}</small>
    {item.state===S.UNKNOWN&&<p>Повторная отправка запрещена. Ожидается сверка исходного ответа.</p>}
    {(admin||identity===item.employeeIdentity)&&(cancel||unknown)&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.transitionSmsReply>[0])=>api.phoneChannels.transitionSmsReply(input),{
        replyId:item.replyId,transition:cancel?{case:"cancel",value:{}}:{case:"markUnknown",value:{}},
        precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },item.replyId),refresh);
    }}>{cancel?"Отменить ответ":"Отметить неизвестный результат"}</Button>}
    <MutationNotice state={mutation}/>
  </div>;
}
export function SmsReplies({thread,identity,admin,refresh}:{thread:PhoneThread;identity:string;admin:boolean;refresh:Refresh}){
  const [cursor,setCursor]=useState("");
  const [body,setBody]=useState("");
  const [replyId,setReplyId]=useState(newId);
  const query=useQuery(useCallback((signal:AbortSignal)=>api.phoneChannels.listSmsReplies({threadId:thread.threadId,page:{pageSize:25,pageToken:cursor}},{signal}),[thread.threadId,cursor]));
  const reload=useCallback(async()=>{await Promise.all([query.reload(),refresh()]);},[query.reload,refresh]);
  const mutation=useMutation({storageKey:"crm.phone.reply.queue.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh:reload});
  const disabled=mutation.busy||mutation.pending||query.busy||query.stale||!!query.error||!thread.canQueueSmsReply;
  return <section aria-label="Ответы сотрудников SMS">
    <h3>Ответы сотрудников SMS</h3>
    <p>Локальные намерения и результат отправки. Статусы доставки берутся из наблюдений источника выше.</p>
    <QueryNotice query={query}/>
    {!query.error&&!query.busy&&!query.stale&&query.data?.replies.map(item=><ReplyItem key={item.replyId} item={item} identity={identity} admin={admin} refresh={reload}/>)}
    {!query.error&&!query.busy&&query.data?.replies.length===0&&<p>Ответов сотрудников ещё нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <Button variant="secondary" onClick={()=>{void reload().catch(()=>{});}}>Сверить ответы SMS</Button>
    {thread.canQueueSmsReply?<form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(disabled||!body.trim())return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.queueSmsReply>[0])=>api.phoneChannels.queueSmsReply(input),{
        replyId,threadId:thread.threadId,threadVersion:thread.version,body:body.trim(),precondition:{idempotencyKey:mutation.key},
      },replyId),async()=>{setBody("");setReplyId(newId());await reload();});
    }}>
      <label>Ответ на SMS<textarea rows={4} maxLength={1600} value={body} disabled={disabled}
        onChange={event=>{setBody(event.target.value);mutation.changed();}}/></label>
      <p>Постановка в очередь не подтверждает отправку.</p>
      <Button type="submit" disabled={disabled||!body.trim()}>Поставить SMS в очередь</Button>
    </form>:<p>Новый ответ недоступен: проверьте входящее обращение, подтверждённый контакт, назначение, разрешение и коммуникационные ограничения.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}
