import {CompositionChannel} from "@ultimate-crm/client/cloudflare";
import {CompositionTools} from "./CompositionTools";
import {useCallback,useState,type ReactNode} from "react";
import {Button,Card} from "@ultimate-crm/ui";
import {ContactPointKind,SmsReplyState as S,type SmsReply,type SmsReplyGrant,type PhoneThread} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {PartyPicker,ContactPointPicker,PartyName} from "./Pickers";
import {PartyAccountLinks} from "./PartyAccountLinks";
import {contactHref,serviceHref} from "./routes";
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
    {thread.groupConversation?<p>Связи участников с клиентами и возможность адресного ответа указаны отдельно.</p>:thread.partyId&&thread.contactPointId?<p>Клиент: <PartyName partyId={thread.partyId}/> · <a href={contactHref(thread.contactPointId,thread.partyId)}>Подтверждённый контакт</a></p>:<>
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
    {thread.partyId&&thread.contactPointId&&<PartyAccountLinks key={thread.partyId} partyId={thread.partyId}/>}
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
export function SmsReplyItem({item,identity,admin,refresh,children}:{item:SmsReply;identity:string;admin:boolean;refresh:Refresh;children?:ReactNode}){
  const mutation=useMutation({storageKey:"crm.phone.reply.transition.v1:"+item.replyId,readOnlyRecovery:true,lookup,refresh});
  const cancel=item.state===S.QUEUED,unknown=item.state===S.STARTED;
  return <div className={styles.bubble}>
    <strong>{item.employeeIdentity}</strong>
    {item.participantSourceId&&<p>Адресат: {item.participantSourceId}</p>}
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
    {children}
    <MutationNotice state={mutation}/>
  </div>;
}
export function SmsReplyComposer({thread,refresh,participant}:{thread:Pick<PhoneThread,"threadId"|"version"|"canQueueSmsReply">;refresh:Refresh;participant?:string}){
  const [body,setBody]=useState("");
  const [replyId,setReplyId]=useState(newId);
  const mutation=useMutation({storageKey:"crm.phone.reply.queue.v1:"+thread.threadId+(participant?":"+encodeURIComponent(participant):""),readOnlyRecovery:true,lookup,refresh});
  const disabled=mutation.busy||mutation.pending||!thread.canQueueSmsReply;
  return <section aria-label={participant?"Ответ на SMS участнику "+participant:"Ответ на SMS"}>
    {thread.canQueueSmsReply?<form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(disabled||!body.trim()||[...body].length>1600)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.queueSmsReply>[0])=>api.phoneChannels.queueSmsReply(input),{
        replyId,threadId:thread.threadId,threadVersion:thread.version,...(participant?{participantSourceId:participant}:{}),body:body.trim(),precondition:{idempotencyKey:mutation.key},
      },replyId),async()=>{setBody("");setReplyId(newId());await refresh();});
    }}>
      <label>Ответ на SMS<textarea rows={4} maxLength={1600} value={body} disabled={disabled}
        onChange={event=>{setBody(event.target.value);mutation.changed();}}/></label>
      <CompositionTools channel={CompositionChannel.SMS} disabled={disabled} onInsert={value=>{setBody(previous=>previous?previous+"\n"+value.body:value.body);mutation.changed();}}/>
      <p>Постановка в очередь не подтверждает отправку.</p>
      {[...body].length>1600&&<p role="status">SMS превышает 1600 символов. Сократите текст перед отправкой.</p>}
      <Button type="submit" disabled={disabled||!body.trim()||[...body].length>1600}>Поставить SMS в очередь</Button>
    </form>:<p>Новый ответ недоступен: проверьте входящее обращение, подтверждённый контакт, назначение, разрешение и коммуникационные ограничения.</p>}
    <MutationNotice state={mutation}/>
  </section>;
}

export function PhoneCaseLink({thread,admin,refresh,participant}:{thread:Pick<PhoneThread,"threadId"|"partyId"|"caseId"|"version">;admin:boolean;refresh:Refresh;participant?:string}){
  const [open,setOpen]=useState(false);
  const [cursor,setCursor]=useState("");
  const [selected,setSelected]=useState("");
  const partyId=thread.partyId??"";
  const query=useQuery(useCallback((signal:AbortSignal)=>admin&&open&&partyId?
    api.support.listCases({partyId,page:{pageSize:50,pageToken:cursor}},{signal}):Promise.resolve(undefined),
  [admin,open,partyId,cursor]));
  const linked=useQuery(useCallback((signal:AbortSignal)=>thread.caseId?
    api.support.getCase({caseId:thread.caseId},{signal}):Promise.resolve(undefined),[thread.caseId]));
  const mutation=useMutation({storageKey:"crm.phone.case.v1:"+thread.threadId+(participant?":"+encodeURIComponent(participant):""),readOnlyRecovery:true,lookup,refresh});
  const pending=mutation.busy||mutation.pending;
  const setLink=(caseId:string)=>{
    if(pending)return;
    void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.setPhoneCaseLink>[0])=>api.phoneChannels.setPhoneCaseLink(input),{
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

export function PhoneReadMarker({thread,refresh}:{thread:PhoneThread;refresh:Refresh}){
  const mutation=useMutation({storageKey:"crm.phone.read.v1:"+thread.threadId,readOnlyRecovery:true,receiptVersionDelta:0,lookup,refresh});
  return <section aria-label="Моя отметка прочтения">
    <p>{thread.unread?"Есть новые входящие записи":"Нет новых входящих записей"}</p>
    {thread.unread&&<Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.phoneChannels.markPhoneThreadRead>[0])=>api.phoneChannels.markPhoneThreadRead(input),{
        threadId:thread.threadId,precondition:{idempotencyKey:mutation.key,expectedVersion:thread.version},
      },thread.threadId),refresh);
    }}>Отметить прочитанным</Button>}
    <MutationNotice state={mutation}/>
  </section>;
}
