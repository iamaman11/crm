import {useCallback,useState} from "react";
import {Button,Card} from "@ultimate-crm/ui";
import {WebChatReplyState as S,type WebChatReply,type WebChatReplyGrant,type WebChatThread} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {PartyPicker,ContactPointPicker,PartyName} from "./Pickers";
import {contactHref} from "./routes";
import styles from "./TelegramScreen.module.css";

type Refresh=()=>Promise<unknown>;
async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.webChat.getWebChatMutationReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function GrantControl({sourceId,item,refresh}:{sourceId:string;item:WebChatReplyGrant;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.webchat.grant.toggle.v1:"+sourceId+":"+encodeURIComponent(item.employeeIdentity),readOnlyRecovery:true,lookup,refresh});
  return <>
    <p>{item.employeeIdentity} · {item.enabled?"Может отвечать":"Право отозвано"}</p>
    <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.setWebChatReplyGrant>[0])=>api.webChat.setWebChatReplyGrant(input),{
        sourceId,employeeIdentity:item.employeeIdentity,enabled:!item.enabled,
        precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },sourceId),refresh);
    }}>{item.enabled?"Отозвать право ответа":"Разрешить ответы снова"}</Button>
    <MutationNotice state={mutation}/>
  </>;
}

export function WebChatGrants({sourceId}:{sourceId:string}){
  const [cursor,setCursor]=useState("");
  const [employee,setEmployee]=useState("");
  const grants=useQuery(useCallback((signal:AbortSignal)=>api.webChat.listWebChatReplyGrants({sourceId,page:{pageSize:50,pageToken:cursor}},{signal}),[sourceId,cursor]));
  const members=useQuery(useCallback(allMembers,[]));
  const mutation=useMutation({storageKey:"crm.webchat.grant.create.v1:"+sourceId,readOnlyRecovery:true,lookup,refresh:grants.reload});
  const disabled=mutation.busy||mutation.pending||members.busy||members.stale||!!members.error;
  const eligible=members.data?.filter(item=>item.active&&humanMember(item.email)&&!grants.data?.grants.some(grant=>grant.employeeIdentity===item.email))??[];
  return <Card title="Кто может отвечать">
    <p>История общего сайта доступна сотрудникам организации. Для ответа необходимо отдельное разрешение и назначение ответственным за диалог.</p>
    <QueryNotice query={grants}/>
    <ul className={styles.dialogs}>{!grants.busy&&!grants.error&&!grants.stale&&grants.data?.grants.map(item=><li key={item.employeeIdentity}>
      <GrantControl sourceId={sourceId} item={item} refresh={grants.reload}/>
    </li>)}</ul>
    {!grants.busy&&!grants.error&&grants.data?.grants.length===0&&<p>Пока никто не может отправлять ответы.</p>}
    <Paging next={grants.data?.pageInfo?.nextPageToken??""} busy={grants.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}/>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={e=>{
      e.preventDefault();if(disabled||!eligible.some(item=>item.email===employee))return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.setWebChatReplyGrant>[0])=>api.webChat.setWebChatReplyGrant(input),{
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

export function WebChatParticipantLink({thread,admin,refresh}:{thread:WebChatThread;admin:boolean;refresh:Refresh}){
  const [party,setParty]=useState("");
  const [contact,setContact]=useState("");
  const mutation=useMutation({storageKey:"crm.webchat.link.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh});
  if(thread.partyId&&thread.contactPointId)return <section aria-label="Связь с клиентом">
    <p>Связанный участник CRM: <PartyName partyId={thread.partyId}/> · <a href={contactHref(thread.contactPointId,thread.partyId)}>Контакт</a></p>
    <MutationNotice state={mutation}/>
  </section>;
  return <section aria-label="Связь с клиентом">
    <p>Посетитель не связан с клиентом CRM. Имя посетителя не подтверждает личность.</p>
    {admin&&<details><summary>Связать с подтверждённым контактом</summary>
      <p>Выберите подтверждённый контакт именно этого сайта и посетителя. Совпадения имени или обычного email недостаточно.</p>
      <PartyPicker label="Участник CRM" value={party} onSelect={value=>{setParty(value);setContact("");mutation.changed();}}/>
      <ContactPointPicker key={party} partyId={party} verifiedOnly required onSelect={value=>{setContact(value);mutation.changed();}}/>
      <Button disabled={!party||!contact||mutation.busy||mutation.pending} onClick={()=>{
        void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.linkWebChatParticipant>[0])=>api.webChat.linkWebChatParticipant(input),{
          threadId:thread.threadId,partyId:party,contactPointId:contact,
          precondition:{idempotencyKey:mutation.key,expectedVersion:thread.version},
        },thread.threadId),refresh);
      }}>Подтвердить связь</Button>
      <MutationNotice state={mutation}/>
    </details>}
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
const unresolved=(state:S)=>state===S.QUEUED||state===S.STARTED||state===S.UNKNOWN;

function ReplyItem({item,canManage,refresh}:{item:WebChatReply;canManage:boolean;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.webchat.reply.transition.v1:"+item.replyId,readOnlyRecovery:true,lookup,refresh});
  const cancel=item.state===S.QUEUED,unknown=item.state===S.STARTED;
  return <li className={styles.bubble}>
    <strong>{item.employeeIdentity}</strong>
    <p>{item.body}</p>
    <p role="status">{labels[item.state]??"Неизвестное состояние"}</p>
    <small>{new Date(Number(item.queuedAtUnixNanos/1000000n)).toLocaleString("ru")}</small>
    {item.state===S.UNKNOWN&&<p>Повторная отправка запрещена. Ожидается сверка исходного ответа.</p>}
    {canManage&&(cancel||unknown)&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.transitionWebChatReply>[0])=>api.webChat.transitionWebChatReply(input),{
        replyId:item.replyId,transition:cancel?{case:"cancel",value:{}}:{case:"markUnknown",value:{}},
        precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },item.replyId),refresh);
    }}>{cancel?"Отменить ответ":"Отметить неизвестный результат"}</Button>}
    <MutationNotice state={mutation}/>
  </li>;
}

export function WebChatReplies({thread,identity,admin,refresh}:{thread:WebChatThread;identity:string;admin:boolean;refresh:Refresh}){
  const [cursor,setCursor]=useState("");
  const [body,setBody]=useState("");
  const [replyId,setReplyId]=useState(newId);
  const query=useQuery(useCallback((signal:AbortSignal)=>api.webChat.listWebChatReplies({threadId:thread.threadId,page:{pageSize:25,pageToken:cursor}},{signal}),[thread.threadId,cursor]));
  const reload=useCallback(async()=>{await Promise.all([query.reload(),refresh()]);},[query.reload,refresh]);
  const mutation=useMutation({storageKey:"crm.webchat.reply.queue.v1:"+thread.threadId,readOnlyRecovery:true,lookup,refresh:reload});
  const pending=query.data?.replies.some(item=>unresolved(item.state))??false;
  const disabled=mutation.busy||mutation.pending||query.busy||query.stale||!!query.error||pending||!thread.canQueueReply;
  return <section aria-label="Ответы сотрудников">
    <h3>Ответы сотрудников</h3>
    <QueryNotice query={query}/>
    <ul className={styles.dialogs}>{!query.error&&!query.busy&&!query.stale&&query.data?.replies.map(item=><ReplyItem key={item.replyId} item={item}
      canManage={admin||identity===item.employeeIdentity} refresh={reload}/>)}</ul>
    {!query.error&&!query.busy&&query.data?.replies.length===0&&<p>Ответов сотрудников ещё нет.</p>}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <Button variant="secondary" onClick={()=>{void reload().catch(()=>{});}}>Сверить результаты ответов</Button>
    {thread.canQueueReply?<form className={styles.settingsForm} onSubmit={e=>{
      e.preventDefault();if(disabled||!body.trim())return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.queueWebChatReply>[0])=>api.webChat.queueWebChatReply(input),{
        replyId,threadId:thread.threadId,threadVersion:thread.version,body:body.trim(),precondition:{idempotencyKey:mutation.key},
      },replyId),async()=>{setBody("");setReplyId(newId());await reload();});
    }}>
      <label>Ответ посетителю<textarea value={body} rows={4} maxLength={16000} disabled={disabled}
        onChange={e=>{setBody(e.target.value);mutation.changed();}}/></label>
      <p>Ответ будет поставлен в очередь. Факт отправки появится только после подтверждения источника.</p>
      <Button type="submit" disabled={disabled||!body.trim()}>Поставить ответ в очередь</Button>
    </form>:<p>Ответ недоступен: проверьте назначение, разрешение сайта и коммуникационные ограничения.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}
