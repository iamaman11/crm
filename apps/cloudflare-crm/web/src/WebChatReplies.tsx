import {CompositionChannel} from "@ultimate-crm/client/cloudflare";
import {CompositionTools} from "./CompositionTools";
import {useCallback,useState} from "react";
import {Button,Card} from "@ultimate-crm/ui";
import {WebChatReplyState as S,type WebChatReply,type WebChatReplyGrant,type WebChatThread} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {PartyPicker,ContactPointPicker,PartyName} from "./Pickers";
import {PartyAccountLinks} from "./PartyAccountLinks";
import {contactHref,serviceHref} from "./routes";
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
    <PartyAccountLinks key={thread.partyId} partyId={thread.partyId}/>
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
export function WebChatReplyItem({item,canManage,refresh}:{item:WebChatReply;canManage:boolean;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.webchat.reply.transition.v1:"+item.replyId,readOnlyRecovery:true,lookup,refresh});
  const cancel=item.state===S.QUEUED,unknown=item.state===S.STARTED;
  return <div className={styles.bubble}>
    <strong>{item.employeeIdentity}</strong>
    {item.participantSourceId&&<p>Адресат: {item.participantSourceId}</p>}
    <p>{item.body}</p>
    <p role="status">{labels[item.state]??"Неизвестное состояние"}</p>
    <small>Поставлен в очередь: {new Date(Number(item.queuedAtUnixNanos/1000000n)).toLocaleString("ru")}</small>
    {item.state===S.UNKNOWN&&<p>Повторная отправка запрещена. Ожидается сверка исходного ответа.</p>}
    {canManage&&(cancel||unknown)&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.transitionWebChatReply>[0])=>api.webChat.transitionWebChatReply(input),{
        replyId:item.replyId,transition:cancel?{case:"cancel",value:{}}:{case:"markUnknown",value:{}},
        precondition:{idempotencyKey:mutation.key,expectedVersion:item.version},
      },item.replyId),refresh);
    }}>{cancel?"Отменить ответ":"Отметить неизвестный результат"}</Button>}
    <MutationNotice state={mutation}/>
  </div>;
}

export function WebChatReplyComposer({thread,refresh,participant}:{thread:Pick<WebChatThread,"threadId"|"version"|"canQueueReply">;refresh:Refresh;participant?:string}){
  const [body,setBody]=useState("");
  const [replyId,setReplyId]=useState(newId);
  const mutation=useMutation({storageKey:"crm.webchat.reply.queue.v1:"+thread.threadId+(participant?":"+encodeURIComponent(participant):""),readOnlyRecovery:true,lookup,refresh});
  const disabled=mutation.busy||mutation.pending||!thread.canQueueReply;
  return <section aria-label={participant?"Ответ участнику "+participant:"Ответ посетителю"}>
    {thread.canQueueReply?<form className={styles.settingsForm} onSubmit={e=>{
      e.preventDefault();if(disabled||!body.trim()||[...body].length>16000)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.queueWebChatReply>[0])=>api.webChat.queueWebChatReply(input),{
        replyId,threadId:thread.threadId,threadVersion:thread.version,...(participant?{participantSourceId:participant}:{}),body:body.trim(),precondition:{idempotencyKey:mutation.key},
      },replyId),async()=>{setBody("");setReplyId(newId());await refresh();});
    }}>
      <label>Ответ посетителю<textarea value={body} rows={4} maxLength={16000} disabled={disabled}
        onChange={e=>{setBody(e.target.value);mutation.changed();}}/></label>
      <CompositionTools channel={CompositionChannel.WEB_CHAT} disabled={disabled} onInsert={value=>{setBody(previous=>previous?previous+"\n"+value.body:value.body);mutation.changed();}}/>
      <p>Ответ будет поставлен в очередь. Факт отправки появится только после подтверждения источника.</p>
      {[...body].length>16000&&<p role="status">Ответ превышает 16000 символов. Сократите текст перед отправкой.</p>}
      <Button type="submit" disabled={disabled||!body.trim()||[...body].length>16000}>Поставить ответ в очередь</Button>
    </form>:<p>Ответ недоступен: проверьте назначение, разрешение сайта и коммуникационные ограничения.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}

export function WebChatCaseLink({thread,admin,refresh,participant}:{thread:Pick<WebChatThread,"threadId"|"partyId"|"caseId"|"version">;admin:boolean;refresh:Refresh;participant?:string}){
  const [open,setOpen]=useState(false);
  const [cursor,setCursor]=useState("");
  const [selected,setSelected]=useState("");
  const partyId=thread.partyId??"";
  const query=useQuery(useCallback((signal:AbortSignal)=>admin&&open&&partyId?
    api.support.listCases({partyId,page:{pageSize:50,pageToken:cursor}},{signal}):Promise.resolve(undefined),
  [admin,open,partyId,cursor]));
  const linked=useQuery(useCallback((signal:AbortSignal)=>thread.caseId?
    api.support.getCase({caseId:thread.caseId},{signal}):Promise.resolve(undefined),[thread.caseId]));
  const mutation=useMutation({storageKey:"crm.webchat.case.v1:"+thread.threadId+(participant?":"+encodeURIComponent(participant):""),readOnlyRecovery:true,lookup,refresh});
  const pending=mutation.busy||mutation.pending;
  const setLink=(caseId:string)=>{
    if(pending)return;
    void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.webChat.setWebChatCaseLink>[0])=>api.webChat.setWebChatCaseLink(input),{
      threadId:thread.threadId,...(participant?{participantSourceId:participant}:{}),target:caseId?{case:"caseId",value:caseId}:{case:"clear",value:{}},
      precondition:{idempotencyKey:mutation.key,expectedVersion:thread.version},
    },thread.threadId),async()=>{setSelected("");setOpen(false);await refresh();});
  };
  return <section aria-label="Обращение клиента">
    {thread.caseId?<><p>Обращение: <a href={serviceHref({caseId:thread.caseId})}>
      {!linked.busy&&!linked.error&&!linked.stale?linked.data?.case?.subject??"Открыть обращение":"Открыть обращение"}
    </a></p><QueryNotice query={linked}/></>:<p>Обращение не связано.</p>}
    {admin&&partyId&&<>
      <Button variant="secondary" disabled={pending} onClick={()=>{setOpen(v=>!v);setSelected("");setCursor("");}}>
        {open?"Закрыть выбор обращения":thread.caseId?"Изменить обращение":"Связать с обращением"}
      </Button>
      {thread.caseId&&<Button variant="secondary" disabled={pending} onClick={()=>setLink("")}>Убрать связь с обращением</Button>}
      {open&&<>
        <QueryNotice query={query}/>
        <label>Обращение клиента<select value={selected} disabled={pending||query.busy||query.stale||!!query.error}
          onChange={e=>{setSelected(e.target.value);mutation.changed();}}>
          <option value="">Выберите обращение</option>
          {!query.busy&&!query.error&&!query.stale&&query.data?.cases.filter(item=>item.caseId!==thread.caseId)
            .map(item=><option value={item.caseId} key={item.caseId}>{item.subject}</option>)}
        </select></label>
        <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>{setCursor("");setSelected("");}}
          onNext={()=>{setCursor(query.data?.pageInfo?.nextPageToken??"");setSelected("");}}/>
        <Button disabled={!selected||pending||query.busy||query.stale||!!query.error} onClick={()=>setLink(selected)}>Сохранить связь с обращением</Button>
        <p>Связывается только существующее обращение того же подтверждённого клиента. Его статус и история не изменяются.</p>
      </>}
    </>}
    {!partyId&&admin&&<p>Для связи с обращением сначала подтвердите участника CRM.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}
