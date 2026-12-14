import {CompositionChannel} from "@ultimate-crm/client/cloudflare";
import {CompositionTools} from "./CompositionTools";
import {useCallback,useEffect,useState} from "react";
import {Button,Card,FeedbackPanel} from "@ultimate-crm/ui";
import {EmailAccountMode,EmailDraftState,EmailGrantPermission,EmailObservationDirection,EmailThreadState,AttachmentAvailability,MemberRole,
  ContactPointKind,ContactPointStatus,type EmailAccount,type EmailDraft,type EmailObservation} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {allMembers,humanMember} from "./memberCatalog";
import {allOwners,ownerLabel,ownerWire} from "./ownerCatalog";
import {allQueues} from "./supportQueueCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {navigateTo} from "./navigation";
import {AccountPicker,PartyName,PartyPicker} from "./Pickers";
import {emailHref,serviceHref,type EmailSelection} from "./routes";
import styles from "./TelegramScreen.module.css";

type Refresh=()=>Promise<unknown>;

async function lookupEmailReceipt({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.emailInbox.getEmailMutationReceipt({receiptIdempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function AccountEditor({refresh}:{refresh:Refresh}){
  const members=useQuery(useCallback(allMembers,[]));
  const [id,setId]=useState(newId);
  const [owner,setOwner]=useState("");
  const [address,setAddress]=useState("");
  const [mode,setMode]=useState<EmailAccountMode>(EmailAccountMode.SHARED);
  const mutation=useMutation({storageKey:"crm.email.account.pending.v1",readOnlyRecovery:true,lookup:lookupEmailReceipt,refresh});
  const disabled=mutation.busy||mutation.pending;
  return <Card title="Добавить локальный Email-аккаунт">
    <p>Адрес не подтверждает владение почтовым ящиком. Подключение провайдера недоступно.</p>
    <QueryNotice query={members}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(!owner||!address.trim()||disabled)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.emailInbox.createEmailAccount>[0])=>api.emailInbox.createEmailAccount(input),{
        accountId:id,ownerIdentity:owner,address:address.trim(),mode,precondition:{idempotencyKey:mutation.key}
      },id),async()=>{setId(newId());setOwner("");setAddress("");await refresh();});
    }}>
      <label>Почтовый адрес<input aria-label="Почтовый адрес" type="email" required maxLength={254} value={address} disabled={disabled}
        onChange={event=>{setAddress(event.target.value);mutation.changed();}}/></label>
      <label>Владелец Email<select aria-label="Владелец Email" required value={owner} disabled={disabled||members.busy||!!members.error}
        onChange={event=>{setOwner(event.target.value);mutation.changed();}}>
        <option value="">Выберите сотрудника</option>
        {members.data?.filter(item=>item.active&&humanMember(item.email)).map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <label>Режим Email<select aria-label="Режим Email" value={mode} disabled={disabled} onChange={event=>{
        setMode(event.target.value===String(EmailAccountMode.PERSONAL)?EmailAccountMode.PERSONAL:EmailAccountMode.SHARED);mutation.changed();
      }}>
        <option value={EmailAccountMode.SHARED}>Общий</option>
        <option value={EmailAccountMode.PERSONAL}>Персональный</option>
      </select></label>
      <Button type="submit" disabled={disabled||!owner||!address.trim()}>Создать Email-аккаунт</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function IntakeSettings({account,refresh}:{account:EmailAccount;refresh:Refresh}){
  const members=useQuery(useCallback(allMembers,[]));
  const queues=useQuery(useCallback(allQueues,[]));
  const [edit,setEdit]=useState<{adapter:string;queue:string}>();
  const current={adapter:account.ingressAdapterIdentity??"",queue:account.autoCaseQueueId??""};
  const {adapter,queue}=edit??current;
  const mutation=useMutation({storageKey:"crm.email.intake.v1:"+account.accountId,readOnlyRecovery:true,lookup:lookupEmailReceipt,refresh});
  const busy=mutation.busy||mutation.pending;
  const admins=members.data?.filter(item=>item.active&&item.role===MemberRole.ADMIN&&humanMember(item.email))??[];
  const activeQueues=queues.data?.filter(item=>item.active)??[];
  const valid=(!adapter||(!members.busy&&!members.stale&&!members.error&&admins.some(item=>item.email===adapter)))&&
    (!queue||(!!adapter&&!queues.busy&&!queues.stale&&!queues.error&&activeQueues.some(item=>item.queueId===queue)));
  const changed=adapter!==current.adapter||queue!==current.queue;
  return <Card title="Входящие письма и обращения">
    <p>Разрешённый источник: {current.adapter||"не настроен"}. Автоматические обращения: {current.queue||"отключены"}.</p>
    <p>Настройка разрешает подписанный входящий контракт CRM, но не подключает почтового провайдера.</p>
    <QueryNotice query={members}/><QueryNotice query={queues}/>
    <form className={styles.settingsForm} onSubmit={event=>{
      event.preventDefault();if(busy||!valid||!changed)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.emailInbox.configureEmailIntake>[0])=>api.emailInbox.configureEmailIntake(input),{
        accountId:account.accountId,...(adapter?{ingressAdapterIdentity:adapter}:{}),...(queue?{autoCaseQueueId:queue}:{}),
        precondition:{idempotencyKey:mutation.key,expectedVersion:account.version}
      },account.accountId),async()=>{await refresh();setEdit(undefined);});
    }}>
      <label>Авторизованный источник Email<select value={adapter} disabled={busy}
        onChange={event=>{const next=event.target.value;setEdit({adapter:next,queue:next?queue:""});mutation.changed();}}>
        <option value="">Отключить приём</option>
        {current.adapter&&!admins.some(item=>item.email===current.adapter)&&<option value={current.adapter} disabled>{current.adapter}</option>}
        {admins.map(item=><option key={item.email} value={item.email}>{item.email}</option>)}
      </select></label>
      <label>Очередь автоматических обращений<select value={queue} disabled={busy||!adapter}
        onChange={event=>{setEdit({adapter,queue:event.target.value});mutation.changed();}}>
        <option value="">Не создавать автоматически</option>
        {current.queue&&!activeQueues.some(item=>item.queueId===current.queue)&&<option value={current.queue} disabled>{current.queue}</option>}
        {activeQueues.map(item=><option key={item.queueId} value={item.queueId}>{item.name}</option>)}
      </select></label>
      <Button type="submit" disabled={busy||!valid||!changed}>Сохранить настройки приёма Email</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function GrantCatalog({account,refresh}:{account:EmailAccount;refresh:Refresh}){
  const accountId=account.accountId;
  const [cursor,setCursor]=useState("");
  const [id,setId]=useState(newId);
  const [subject,setSubject]=useState("");
  const [permission,setPermission]=useState<EmailGrantPermission>(EmailGrantPermission.READ);
  const owners=useQuery(useCallback(allOwners,[]));
  const grants=useQuery(useCallback((signal:AbortSignal)=>api.emailInbox.listEmailGrants({
    accountId,page:{pageSize:50,pageToken:cursor}
  },{signal}),[accountId,cursor]));
  const reload=async()=>{await Promise.all([grants.reload(),refresh()]);};
  const mutation=useMutation({storageKey:"crm.email.grants.pending.v1:"+accountId,readOnlyRecovery:true,lookup:lookupEmailReceipt,refresh:reload});
  const disabled=mutation.busy||mutation.pending||grants.stale;
  return <div aria-label="Управление разрешениями Email"><Card title="Разрешения Email">
    {account.mode===EmailAccountMode.PERSONAL?<p>Персональный аккаунт доступен только владельцу.</p>:<>
      <QueryNotice query={owners}/>
      <form className={styles.settingsForm} onSubmit={event=>{
        event.preventDefault();const selected=ownerWire(subject);if(!selected||disabled)return;
        void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.emailInbox.createEmailGrant>[0])=>api.emailInbox.createEmailGrant(input),{
          accountId,grantId:id,subject:selected,permission,precondition:{idempotencyKey:mutation.key}
        },id),async()=>{setId(newId());setSubject("");await reload();});
      }}>
        <label>Получатель права Email<select aria-label="Получатель права Email" required value={subject} disabled={disabled}
          onChange={event=>{setSubject(event.target.value);mutation.changed();}}>
          <option value="">Выберите сотрудника или команду</option>
          {owners.data?.choices.filter(item=>item.eligible).map(item=><option key={item.value} value={item.value}>{item.label}</option>)}
        </select></label>
        <label>Право Email<select aria-label="Право Email" value={permission} disabled={disabled} onChange={event=>{
          setPermission(event.target.value===String(EmailGrantPermission.REPLY)?EmailGrantPermission.REPLY:EmailGrantPermission.READ);mutation.changed();
        }}>
          <option value={EmailGrantPermission.READ}>Читать</option>
          <option value={EmailGrantPermission.REPLY}>Читать и создавать черновики</option>
        </select></label>
        <Button type="submit" disabled={disabled||!subject}>Выдать право Email</Button>
      </form>
    </>}
    <QueryNotice query={grants}/>
    <ul className={styles.grants}>{grants.data?.grants.map(item=><li key={item.grantId}>
      <span>{ownerLabel(item.subject,owners.data?.choices??[])} · {item.permission===EmailGrantPermission.REPLY?
        "Читать и создавать черновики":"Читать"} · {item.revoked?"Отозвано":"Действует"}</span>
      {!item.revoked&&<Button variant="secondary" disabled={disabled} onClick={()=>void mutation.runIntent(
        ()=>prepareMutation((input:Parameters<typeof api.emailInbox.revokeEmailGrant>[0])=>api.emailInbox.revokeEmailGrant(input),{
          accountId,grantId:item.grantId,precondition:{idempotencyKey:mutation.key,expectedVersion:item.version}
        },item.grantId),reload)}>Отозвать право Email</Button>}
    </li>)}</ul>
    <Paging next={grants.data?.pageInfo?.nextPageToken??""} busy={grants.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(grants.data?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </Card></div>;
}

function DraftComposer({account,parent,observation,refresh,admin}:{account:EmailAccount;parent:EmailDraft|undefined;observation?:EmailObservation;refresh:Refresh;admin:boolean}){
  const accountId=account.accountId;
  const [id,setId]=useState(newId);
  const [recipient,setRecipient]=useState(parent?.recipient??observation?.sender??"");
  const [subject,setSubject]=useState(parent?.subject??observation?.subject??"");
  const [body,setBody]=useState("");
  const [link,setLink]=useState(false);
  const [partyId,setPartyId]=useState("");
  const [contactId,setContactId]=useState("");
  const [customerAccountId,setCustomerAccountId]=useState("");
  const [contactCursor,setContactCursor]=useState("");
  const contacts=useQuery(useCallback((signal:AbortSignal)=>admin&&link&&partyId?
    api.contactPoints.listContactPoints({partyId,kind:ContactPointKind.EMAIL,status:ContactPointStatus.ACTIVE,
      page:{pageSize:100,pageToken:contactCursor}},{signal}):Promise.resolve(undefined),
  [admin,link,partyId,contactCursor]));
  const mutation=useMutation({storageKey:"crm.email.draft.pending.v1:"+accountId,readOnlyRecovery:true,
    lookup:lookupEmailReceipt,refresh});
  const disabled=mutation.pending||mutation.busy||!account.canReply;
  const subjectBytes=new TextEncoder().encode(subject).length,bodyBytes=new TextEncoder().encode(body).length;
  const canonicalRecipient=recipient.trim().replace(/@([^@]+)$/,(_match,domain:string)=>"@"+domain.toLowerCase());
  const matches=contacts.data?.contactPoints.filter(point=>point.normalizedValue===canonicalRecipient)??[];
  const validLink=!link||(admin&&!!partyId&&!!contactId&&!contacts.stale&&!contacts.busy&&
    matches.some(point=>point.contactPointId===contactId));
  return <Card title={parent?"Продолжить локальную цепочку":observation?"Локальный ответ на письмо":"Новый черновик Email"}>
    <p>Сохранение не отправляет письмо. Внешний транспорт недоступен.</p>
    <form className={styles.composer+" "+styles.settingsForm} onSubmit={event=>{
      event.preventDefault();
      if(disabled||!validLink||!recipient.trim()||(!subject.trim()&&!body.trim())||subjectBytes>998||bodyBytes>65_536)return;
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.emailInbox.createEmailDraft>[0])=>api.emailInbox.createEmailDraft(input),{
        accountId,draftId:id,recipient:recipient.trim(),subject,body,
        ...(parent?{parentDraftId:parent.draftId}:{}),
        ...(observation?{parentObservationId:observation.observationId}:{}),
        ...(link?{partyLink:{partyId,contactPointId:contactId,...(customerAccountId?{customerAccountId}:{})}}:{}),
        precondition:{idempotencyKey:mutation.key}
      },id),async()=>{const savedId=id;setId(newId());setBody("");await refresh();navigateTo(emailHref({accountId,draftId:savedId}));});
    }}>
      <label>Кому<input aria-label="Кому" type="email" maxLength={254} required value={recipient} disabled={disabled||!!observation||!!parent?.parentObservationId}
        onChange={event=>{setRecipient(event.target.value);setContactId("");mutation.changed();}}/></label>
      <label>Тема<input aria-label="Тема" maxLength={998} value={subject} disabled={disabled}
        onChange={event=>{setSubject(event.target.value);mutation.changed();}}/></label>
      <label>Текст письма<textarea aria-label="Текст письма" rows={5} value={body} disabled={disabled}
        onChange={event=>{setBody(event.target.value);mutation.changed();}}/></label>
      <CompositionTools channel={CompositionChannel.EMAIL} disabled={disabled} onInsert={value=>{setBody(previous=>previous?previous+"\n"+value.body:value.body);if(value.subject!==undefined&&!subject)setSubject(value.subject);mutation.changed();}}/>
      {admin&&<label><input type="checkbox" checked={link} disabled={disabled}
        onChange={event=>{setLink(event.target.checked);mutation.changed();}}/> Привязать клиента после ручной проверки</label>}
      {admin&&link&&<>
        <PartyPicker label="Участник Email" value={partyId} onSelect={id=>{setPartyId(id);setContactId("");setCustomerAccountId("");setContactCursor("");mutation.changed();}}/>
        <QueryNotice query={contacts}/>
        <label>Контакт Email<select required value={contactId} disabled={disabled||contacts.busy||contacts.stale}
          onChange={event=>{setContactId(event.target.value);mutation.changed();}}>
          <option value="">Выберите совпадающий адрес</option>
          {matches.map(point=><option key={point.contactPointId} value={point.contactPointId}>{point.displayValue}</option>)}
        </select></label>
        {partyId&&(contactCursor||contacts.data?.pageInfo?.nextPageToken)&&<Paging busy={contacts.busy}
          next={contacts.data?.pageInfo?.nextPageToken??""} onFirst={()=>{setContactCursor("");setContactId("");}}
          onNext={()=>{setContactCursor(contacts.data?.pageInfo?.nextPageToken??"");setContactId("");}}/>}
        <AccountPicker label="Клиент Email (необязательно)" value={customerAccountId} required={false}
          onSelect={id=>{setCustomerAccountId(id);mutation.changed();}}/>
        <small>Адрес должен совпадать с действующим контактом участника. Выбранный клиент должен быть связан с этим участником.</small>
      </>}
      <small>{bodyBytes}/65536 байт · Только локальное хранение</small>
      <Button type="submit" disabled={disabled||!validLink||!recipient.trim()||(!subject.trim()&&!body.trim())||subjectBytes>998||bodyBytes>65_536}>Сохранить черновик</Button>
    </form>
    <MutationNotice state={mutation}/>
  </Card>;
}

function ObservedEmail({account,selected,admin}:{account:EmailAccount;selected:string;admin:boolean}){
  const [cursor,setCursor]=useState("");
  const [searchDraft,setSearchDraft]=useState("");
  const [search,setSearch]=useState("");
  const exactSearch=search.startsWith("<")&&search.endsWith(">");
  const exactMessageId=exactSearch?search:"";
  const contentQuery=exactSearch?"":search;
  const draft=searchDraft.trim();
  const validSearch=draft.startsWith("<")&&draft.endsWith(">")||Array.from(draft).length<=120;
  const accountId=account.accountId;
  const list=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(exactMessageId||contentQuery){
      const result=await api.emailInbox.listEmailObservations({
        accountId,exactMessageId,contentQuery,page:{pageSize:50,pageToken:cursor}
      },{signal});
      return {
        items:result.observations.map(item=>({
          threadId:item.observationId,
          state:item.threadState,
          messageCount:1n,
          latestObservation:item,
        })),
        pageInfo:result.pageInfo,
      };
    }
    const result=await api.emailInbox.listEmailThreads({accountId,page:{pageSize:50,pageToken:cursor}},{signal});
    return {
      items:result.threads.flatMap(thread=>thread.latestObservation?[{
        threadId:thread.threadId,
        state:thread.state,
        messageCount:thread.messageCount,
        latestObservation:thread.latestObservation,
      }]:[]),
      pageInfo:result.pageInfo,
    };
  },[accountId,cursor,exactMessageId,contentQuery]));
  const [threadPage,setThreadPage]=useState({observationId:"",token:""});
  const threadCursor=threadPage.observationId===selected?threadPage.token:"";
  useEffect(()=>{setThreadPage({observationId:selected,token:""});},[selected]);
  const detail=useQuery(useCallback((signal:AbortSignal)=>selected?
    api.emailInbox.getEmailObservation({accountId,observationId:selected,
      page:{pageSize:25,pageToken:threadCursor}},{signal}):Promise.resolve(undefined),
  [accountId,selected,threadCursor]));
  const refreshRead=async()=>{await Promise.all([list.reload(),detail.reload()]);};
  const markRead=useMutation({storageKey:"crm.email.read.pending.v1:"+accountId,readOnlyRecovery:true,
    lookup:lookupEmailReceipt,refresh:refreshRead});
  const threadLabel=(state:EmailThreadState,count:bigint)=>{
    if(state===EmailThreadState.ROOT||state===EmailThreadState.RESOLVED){
      const lastTwo=count%100n,last=count%10n;
      const noun=lastTwo>=11n&&lastTwo<=14n?"писем":
        last===1n?"письмо":last>=2n&&last<=4n?"письма":"писем";
      return "Цепочка · "+count.toString()+" "+noun;
    }
    if(state===EmailThreadState.PENDING_REFERENCE)return "Ожидает исходное письмо";
    if(state===EmailThreadState.AMBIGUOUS)return "Неоднозначная связь · отдельно";
    return "Отдельное письмо";
  };
  return <><Card title="Почтовые цепочки и наблюдения">
    <p>Только сохранённые наблюдения. Внешний транспорт не подключён; доставка не подтверждается.</p>
    <form className={styles.search} onSubmit={event=>{event.preventDefault();if(!draft||!validSearch)return;setSearch(draft);setCursor("");}}>
      <input aria-label="Поиск писем" placeholder="Тема, текст, участник или Message-ID" maxLength={998} value={searchDraft}
        onChange={event=>setSearchDraft(event.target.value)}/>
      <Button type="submit" disabled={!draft||!validSearch}>Найти</Button>
      <Button type="button" variant="secondary" onClick={()=>{setSearchDraft("");setSearch("");setCursor("");}}>Сбросить</Button>
    </form>
    {!validSearch&&<p>Для поиска по тексту введите до 120 символов.</p>}
    {contentQuery&&<p>Поиск в доступном почтовом аккаунте, по страницам сообщений. Даже на странице без совпадений могут быть следующие результаты.</p>}
    <Button variant="secondary" disabled={list.busy||detail.busy} onClick={()=>void Promise.all([list.reload(),detail.reload()]).catch(()=>{})}>Обновить наблюдения</Button>
    <QueryNotice query={list}/>
    <ul className={styles.dialogs}>{!list.busy&&!list.error&&list.data?.items.map(item=><li key={item.threadId}>
      <button type="button" aria-current={selected===item.latestObservation.observationId?"page":undefined}
        onClick={()=>navigateTo(emailHref({accountId,observationId:item.latestObservation.observationId}))}>
        <strong>{item.latestObservation.subject||"(без темы)"}</strong>
        <small>{item.latestObservation.sender} · {dateText(item.latestObservation.occurredAt)} · {
          exactMessageId?"Точное совпадение по Message-ID":contentQuery?"Совпадение по содержимому":threadLabel(item.state,item.messageCount)} · {item.latestObservation.readByMe?"Прочитано мной":"Не прочитано мной"}</small>
      </button>
    </li>)}</ul>
    {!list.busy&&!list.error&&list.data?.items.length===0&&<p>{exactMessageId?"Письмо с таким Message-ID не найдено.":contentQuery?
      (list.data?.pageInfo?.nextPageToken?"На этой странице совпадений нет. Продолжите поиск.":"На этой странице совпадений нет. Поиск завершён."):
      "Сохранённых цепочек нет."}</p>}
    <Paging next={list.data?.pageInfo?.nextPageToken??""} busy={list.busy} onFirst={()=>setCursor("")}
      onNext={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}/>
    {selected&&<><QueryNotice query={detail}/>{!detail.busy&&!detail.error&&detail.data?.observation&&<>
      <h3>{detail.data.observation.subject||"(без темы)"}</h3>
      <p>От: {detail.data.observation.sender}</p>
      <p>Message-ID: {detail.data.observation.messageId}</p>
      <p>{detail.data.rootMessageId?"Корень цепочки: "+detail.data.rootMessageId:
        detail.data.threadState===EmailThreadState.PENDING_REFERENCE?"Исходное письмо ещё не наблюдалось":
        detail.data.threadState===EmailThreadState.AMBIGUOUS?"Конфликтующие RFC-ссылки: сообщение показано отдельно":
        "Отдельное письмо"}</p>
      <ol className={styles.dialogs}>{detail.data.threadMessages.map(message=>{
        const observation=message.observation;
        if(!observation)return null;
        return <li key={observation.observationId}>
          <h4>{observation.subject||"(без темы)"}</h4>
          <p>От: {observation.sender} · {dateText(observation.occurredAt)}</p>
          <p>Кому: {observation.recipients.join(", ")}</p>
          <p>Message-ID: {observation.messageId}</p>
          {observation.autoCaseId&&<p><a href={serviceHref({caseId:observation.autoCaseId})}>Автоматически созданное обращение</a></p>}
          <p>{observation.readByMe?"Прочитано мной":"Не прочитано мной"}</p>
          {!observation.readByMe&&<Button variant="secondary" disabled={markRead.busy||markRead.pending||detail.stale}
            onClick={()=>void markRead.runIntent(()=>prepareMutation(
              (input:Parameters<typeof api.emailInbox.markEmailObservationRead>[0])=>api.emailInbox.markEmailObservationRead(input),
              {accountId,observationId:observation.observationId,precondition:{idempotencyKey:markRead.key}},
              observation.observationId),refreshRead)}>Отметить прочитанным</Button>}
          {message.inReplyTo.length>0&&<small>In-Reply-To: {message.inReplyTo.join(" ")}</small>}
          {message.references.length>0&&<small>References: {message.references.join(" ")}</small>}
          <div className={styles.bubble}><p>{message.body}</p></div>
          <h5>Вложения</h5>
          {!message.attachmentMetadataObserved?<p>Сведения о вложениях недоступны.</p>:
            message.attachments.length===0?<p>Вложения не наблюдались.</p>:
              <ul>{message.attachments.map(attachment=><li key={attachment.attachmentId}>
                {attachment.mediaType} · {attachment.sizeBytes===undefined?"Размер неизвестен":attachment.sizeBytes.toString()+" байт"} · {
                  attachment.availability===AttachmentAvailability.QUARANTINED?"Метаданные в карантине":"Только метаданные"}.
                Файл недоступен для загрузки; проверка содержимого не подтверждена.
              </li>)}</ul>}
        </li>;
      })}</ol>
      <MutationNotice state={markRead}/>
      <Paging next={detail.data.pageInfo?.nextPageToken??""} busy={detail.busy}
        onFirst={()=>setThreadPage({observationId:selected,token:""})}
        onNext={()=>setThreadPage({observationId:selected,token:detail.data?.pageInfo?.nextPageToken??""})}/>
    </>}</>}
  </Card>
    {account.canReply&&!detail.busy&&!detail.error&&detail.data?.observation?.direction===EmailObservationDirection.INBOUND&&
      <DraftComposer key={selected} account={account} parent={undefined} observation={detail.data.observation} refresh={detail.reload} admin={admin}/>}
  </>;
}

function EditDraftForm({draft,body:initialBody,disabled,save,cancel,changed}:{draft:EmailDraft;body:string;disabled:boolean;save:(recipient:string,subject:string,body:string)=>void;cancel:()=>void;changed:()=>void}){
  const [recipient,setRecipient]=useState(draft.recipient);
  const [subject,setSubject]=useState(draft.subject);
  const [body,setBody]=useState(initialBody);
  const valid=!!recipient.trim()&&(!!subject.trim()||!!body.trim())&&new TextEncoder().encode(subject).length<=998&&new TextEncoder().encode(body).length<=65536;
  const modified=recipient.trim()!==draft.recipient||subject!==draft.subject||body!==initialBody;
  return <form className={styles.settingsForm} onSubmit={event=>{
    event.preventDefault();if(!disabled&&valid&&modified)save(recipient.trim(),subject,body);
  }}>
    <label>Получатель черновика<input type="email" required maxLength={254} value={recipient} disabled={disabled||!!draft.partyLink||!!draft.parentObservationId}
      onChange={event=>{setRecipient(event.target.value);changed();}}/></label>
    <label>Тема черновика<input value={subject} maxLength={998} disabled={disabled} onChange={event=>{setSubject(event.target.value);changed();}}/></label>
    <label>Текст черновика<textarea rows={5} value={body} disabled={disabled} onChange={event=>{setBody(event.target.value);changed();}}/></label>
    <CompositionTools channel={CompositionChannel.EMAIL} disabled={disabled} onInsert={value=>{setBody(previous=>previous?previous+"\n"+value.body:value.body);if(value.subject!==undefined&&!subject)setSubject(value.subject);changed();}}/>
    {(draft.partyLink||draft.parentObservationId)&&<small>Адрес связан с исходным письмом или проверенным контактом. Для другого адресата создайте новый черновик.</small>}
    <Button type="submit" disabled={disabled||!valid||!modified}>Сохранить изменения черновика</Button>
    <Button type="button" variant="secondary" disabled={disabled} onClick={cancel}>Отменить редактирование</Button>
  </form>;
}
function DraftActions({account,draftId,draft,body,identity,refresh}:{account:EmailAccount;draftId:string;draft:EmailDraft|undefined;body:string|undefined;identity:string;refresh:Refresh}){
  const [editing,setEditing]=useState(false);
  const [confirmDiscard,setConfirmDiscard]=useState(false);
  const readback=async()=>{setEditing(false);setConfirmDiscard(false);await refresh();};
  const mutation=useMutation({storageKey:"crm.email.draft.change.v1:"+account.accountId+":"+draftId,readOnlyRecovery:true,lookup:lookupEmailReceipt,refresh:readback});
  const canEdit=account.canReply&&!!identity&&draft?.authorIdentity===identity;
  const disabled=mutation.busy||mutation.pending;
  const precondition=(version:bigint)=>({idempotencyKey:mutation.key,expectedVersion:version});
  return <section aria-label="Действия с черновиком">
    {draft&&canEdit&&<>
      {!editing&&!confirmDiscard&&<div className={styles.heading}>
        <Button type="button" variant="secondary" disabled={disabled} onClick={()=>setEditing(true)}>Редактировать черновик</Button>
        <Button type="button" variant="secondary" disabled={disabled} onClick={()=>setConfirmDiscard(true)}>Удалить черновик</Button>
      </div>}
      {editing&&body!==undefined&&<EditDraftForm key={draft.version.toString()} draft={draft} body={body} disabled={disabled}
        changed={mutation.changed} cancel={()=>setEditing(false)} save={(recipient,subject,text)=>{
          void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.emailInbox.updateEmailDraft>[0])=>api.emailInbox.updateEmailDraft(input),
            {accountId:account.accountId,draftId,recipient,subject,body:text,precondition:precondition(draft.version)},draftId),readback);
        }}/>}
      {confirmDiscard&&<>
        <p>Удалить локальный черновик из списка и поиска? Это не отправит письмо и не изменит остальные письма цепочки. История сохраняется по правилам хранения CRM.</p>
        <Button type="button" disabled={disabled} onClick={()=>{
          void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.emailInbox.discardEmailDraft>[0])=>api.emailInbox.discardEmailDraft(input),
            {accountId:account.accountId,draftId,precondition:precondition(draft.version)},draftId),readback);
        }}>Подтвердить удаление черновика</Button>
        <Button type="button" variant="secondary" disabled={disabled} onClick={()=>setConfirmDiscard(false)}>Оставить черновик</Button>
      </>}
    </>}
    {draft&&account.canReply&&!canEdit&&<p>Изменять или удалять этот черновик может его автор с действующим правом ответа.</p>}
    {!draft&&!disabled&&<Button type="button" variant="secondary" onClick={()=>navigateTo(emailHref({accountId:account.accountId}))}>Вернуться к черновикам</Button>}
    <MutationNotice state={mutation}/>
  </section>;
}
function DraftInbox({account,draftId,admin,identity,showComposer}:{account:EmailAccount;draftId:string;admin:boolean;identity:string;showComposer:boolean}){
  const accountId=account.accountId;
  const [cursor,setCursor]=useState("");
  const [thread,setThread]=useState("");
  const [parent,setParent]=useState<EmailDraft>();
  const drafts=useQuery(useCallback((signal:AbortSignal)=>api.emailInbox.listEmailDrafts({
    accountId,...(thread?{threadId:thread}:{}),page:{pageSize:50,pageToken:cursor}
  },{signal}),[accountId,thread,cursor]));
  const detail=useQuery(useCallback((signal:AbortSignal)=>draftId?
    api.emailInbox.getEmailDraft({accountId,draftId},{signal}):Promise.resolve(undefined),
  [accountId,draftId]));
  // Draft writes cannot change account metadata. Refresh the original record
  // projections without tearing down the composer during its own readback.
  const reload=async()=>{await Promise.all([drafts.reload(),detail.reload()]);};
  const selected=detail.error||detail.busy||detail.stale?undefined:detail.data?.draft;
  const refreshChanged=async()=>{await Promise.all([drafts.reload(),detail.reload().catch(()=>undefined)]);};
  return <>
    <Card title="Локальные черновики">
      <div className={styles.heading}>
        <Button variant="secondary" disabled={drafts.busy||detail.busy} onClick={()=>void reload().catch(()=>{})}>Обновить черновики</Button>
        {thread&&<Button variant="secondary" onClick={()=>{setThread("");setCursor("");}}>Все цепочки</Button>}
      </div>
      <QueryNotice query={drafts}/>
      <ul className={styles.dialogs}>{!drafts.error&&!drafts.busy&&drafts.data?.drafts.map(item=><li key={item.draftId}>
        <button type="button" aria-current={draftId===item.draftId?"page":undefined} onClick={()=>{
          setParent(undefined);navigateTo(emailHref({accountId,draftId:item.draftId}));
        }}>
          <strong>{item.subject||"(без темы)"}</strong>
          <small>{item.recipient} · {dateText(item.createdAt)} · Не отправлено</small>
        </button>
      </li>)}</ul>
      {!drafts.busy&&!drafts.error&&drafts.data?.drafts.length===0&&<p>Черновиков пока нет.</p>}
      <Paging next={drafts.data?.pageInfo?.nextPageToken??""} busy={drafts.busy}
        onFirst={()=>setCursor("")} onNext={()=>setCursor(drafts.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    {draftId&&<Card title="Содержимое черновика">
      <QueryNotice query={detail}/>
      {selected&&<>
        <p><strong>{selected.subject||"(без темы)"}</strong></p>
        <p>Кому: {selected.recipient}</p>
        {selected.parentObservationId&&<a href={emailHref({accountId,observationId:selected.parentObservationId})}>Исходное наблюдение Email</a>}
        {selected.partyLink&&<p>Участник: <PartyName partyId={selected.partyLink.partyId}/> · ручная привязка
          {selected.partyLink.customerAccountId&&<> · <a href={"#accounts/"+encodeURIComponent(selected.partyLink.customerAccountId)}>Карточка клиента</a></>}
        </p>}
        <p>Автор CRM: {selected.authorIdentity} · {dateText(selected.createdAt)}</p>
        <p role="status">{selected.state===EmailDraftState.LOCAL_ONLY?"Локальный черновик — не отправлено":"Неизвестный статус"}</p>
        <div className={styles.bubble}><p>{detail.data?.body}</p></div>
        <div className={styles.heading}>
          <Button variant="secondary" onClick={()=>{setThread(selected.threadId);setCursor("");}}>Показать цепочку</Button>
          {account.canReply&&<Button variant="secondary" onClick={()=>setParent(selected)}>Продолжить цепочку</Button>}
        </div>
      </>}
      <DraftActions key={accountId+":"+draftId} account={account} draftId={draftId} draft={selected}
        body={selected?detail.data?.body:undefined} identity={identity} refresh={refreshChanged}/>
    </Card>}
    {account.canReply&&showComposer&&<>{parent&&<Button variant="secondary" onClick={()=>setParent(undefined)}>Новый отдельный черновик</Button>}
      <DraftComposer key={parent?.draftId??"new"} account={account} parent={parent} refresh={reload} admin={admin}/>
    </>}
    {!account.canReply&&<p>Доступ только для чтения.</p>}
  </>;
}

export function EmailScreen({selection}:{selection:EmailSelection}){
  const {accountId,draftId,manage,observationId=""}=selection;
  const [cursor,setCursor]=useState("");
  const [searchDraft,setSearchDraft]=useState("");
  const [search,setSearch]=useState("");
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=me.data?.role===MemberRole.ADMIN&&me.data.active&&!me.stale&&!me.error;
  const allowed=!manage||admin;
  const accounts=useQuery(useCallback((signal:AbortSignal)=>allowed?
    api.emailInbox.listEmailAccounts({manage,search,page:{pageSize:50,pageToken:cursor}},{signal}):Promise.resolve(undefined),
  [allowed,manage,search,cursor]));
  const selected=useQuery(useCallback((signal:AbortSignal)=>allowed&&accountId?
    api.emailInbox.listEmailAccounts({manage,accountId,page:{pageSize:1}},{signal}):Promise.resolve(undefined),
  [allowed,manage,accountId]));
  const account=selected.error||selected.busy?undefined:selected.data?.accounts[0];
  const refresh=useCallback(async()=>{await Promise.all([accounts.reload(),selected.reload()]);},[accounts.reload,selected.reload]);
  useEffect(()=>{
    const refreshVisible=()=>{if(document.visibilityState==="visible")void refresh().catch(()=>{});};
    document.addEventListener("visibilitychange",refreshVisible);
    return ()=>document.removeEventListener("visibilitychange",refreshVisible);
  },[refresh]);
  return <>
    <FeedbackPanel tone="warning" title="Почтовый транспорт недоступен">
      CRM хранит локальные черновики и наблюдения от авторизованного источника. Подключение провайдера, внешняя отправка и доставка не подтверждены.
    </FeedbackPanel>
    <QueryNotice query={me}/>
    {admin&&<Button variant="secondary" onClick={()=>{setCursor("");navigateTo(emailHref({manage:!manage}));}}>
      {manage?"К черновикам":"Настройки Email"}
    </Button>}
    {manage&&!allowed&&!me.busy&&<FeedbackPanel tone="danger" title="Настройки доступны только администратору"/>}
    {manage&&allowed&&<AccountEditor refresh={refresh}/>}
    {allowed&&<div className={styles.layout}>
      <Card title={manage?"Настроенные Email-аккаунты":"Доступные Email-аккаунты"}>
        <form className={styles.search} onSubmit={event=>{event.preventDefault();setSearch(searchDraft.trim());setCursor("");}}>
          <input aria-label="Поиск Email-аккаунтов" maxLength={120} value={searchDraft} onChange={event=>setSearchDraft(event.target.value)}/>
          <Button type="submit" variant="secondary">Найти</Button>
        </form>
        <QueryNotice query={accounts}/>
        <ul className={styles.dialogs}>{!accounts.error&&accounts.data?.accounts.map(item=><li key={item.accountId}>
          <button type="button" aria-current={accountId===item.accountId?"page":undefined}
            onClick={()=>navigateTo(emailHref({accountId:item.accountId,manage}))}>
            <strong>{item.address}</strong>
            <small>{item.mode===EmailAccountMode.PERSONAL?"Персональный":"Общий"} · Транспорт недоступен</small>
          </button>
        </li>)}</ul>
        {!accounts.busy&&!accounts.error&&accounts.data?.accounts.length===0&&<p>Нет доступных аккаунтов.</p>}
        <Paging next={accounts.data?.pageInfo?.nextPageToken??""} busy={accounts.busy}
          onFirst={()=>setCursor("")} onNext={()=>setCursor(accounts.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
      <div>
        <QueryNotice query={selected}/>
        {!accountId&&<FeedbackPanel tone="warning" title="Выберите Email-аккаунт"/>}
        {accountId&&!selected.busy&&!account&&<FeedbackPanel tone="warning" title="Аккаунт недоступен по текущим правам"/>}
        {account&&manage&&<div key={account.accountId}>
          <IntakeSettings account={account} refresh={refresh}/>
          <GrantCatalog account={account} refresh={accounts.reload}/>
        </div>}
        {account&&!manage&&account.canRead&&<div key={account.accountId}>
          <ObservedEmail account={account} selected={observationId} admin={!!admin}/>
          <DraftInbox key={observationId} account={account} draftId={draftId} admin={!!admin} identity={me.data?.active&&!me.stale&&!me.error?me.data.email:""} showComposer={!observationId}/>
        </div>}
      </div>
    </div>}
  </>;
}
