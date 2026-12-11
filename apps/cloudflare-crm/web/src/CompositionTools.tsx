import {useCallback,useState} from "react";
import {Button} from "@ultimate-crm/ui";
import {CompositionChannel as C,MemberRole,type MessageTemplate,type EmployeeSignature} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {humanMember} from "./memberCatalog";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import styles from "./TelegramScreen.module.css";
import {PartyPicker} from "./Pickers";

type Insert={body:string;subject?:string};
type Refresh=()=>Promise<unknown>;
const validLocale=(value:string)=>/^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|[0-9]{3}))?$/.test(value);
const limits:Partial<Record<C,number>>={[C.TELEGRAM]:4096,[C.EMAIL]:65536,[C.WEB_CHAT]:16000,[C.SMS]:1600};
const bytes=(value:string)=>new TextEncoder().encode(value).length;
async function lookup({resourceId,key}:{resourceId:string;key:string},signal:AbortSignal){
  const result=await api.messageComposition.getCompositionReceipt({idempotencyKey:key},{signal});
  return result.resourceId===resourceId?result.confirmedMutation:undefined;
}

function TemplateEditor({channel,locale,existing,refresh,disabled}:{channel:C;locale:string;existing?:MessageTemplate;refresh:Refresh;disabled:boolean}){
  const [id,setId]=useState(()=>existing?.templateId??newId());
  const [title,setTitle]=useState(existing?.title??"");
  const [subject,setSubject]=useState(existing?.subject??"");
  const [body,setBody]=useState(existing?.body??"");
  const [enabled,setEnabled]=useState(existing?.enabled??true);
  const mutation=useMutation({storageKey:"crm.composition.template.v1:"+channel+":"+locale+":"+(existing?.templateId??"new"),readOnlyRecovery:true,lookup,refresh});
  const locked=disabled||mutation.busy||mutation.pending;
  const valid=!!title.trim()&&[...title.trim()].length<=120&&!!body.trim()&&[...body].length<=(limits[channel]??0)&&bytes(body)<=65536&&bytes(subject)<=998;
  const save=()=>{
    if(locked||!valid)return;
    void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.messageComposition.saveMessageTemplate>[0])=>api.messageComposition.saveMessageTemplate(input),{
      templateId:id,channel,locale,title:title.trim(),...(channel===C.EMAIL&&subject?{subject}:{}),body,enabled,
      precondition:{idempotencyKey:mutation.key,...(existing?{expectedVersion:existing.version}:{})},
    },id),async()=>{if(!existing){setId(newId());setTitle("");setSubject("");setBody("");setEnabled(true);}await refresh();});
  };
  return <section className={styles.settingsForm} aria-label={existing?"Редактирование шаблона":"Новый шаблон"}>
    <label>Название шаблона<input value={title} maxLength={120} disabled={locked} onChange={event=>{setTitle(event.target.value);mutation.changed();}}/></label>
    {channel===C.EMAIL&&<label>Тема шаблона<input value={subject} maxLength={998} disabled={locked} onChange={event=>{setSubject(event.target.value);mutation.changed();}}/></label>}
    <label>Текст шаблона<textarea value={body} rows={3} disabled={locked} onChange={event=>{setBody(event.target.value);mutation.changed();}}/></label>
    <small>Подстановка имени: {"{{recipient_name|коллега}}"} — если имя недоступно, вставляется текст после вертикальной черты. Работает в теме и тексте.</small>
    <label><input type="checkbox" checked={enabled} disabled={locked} onChange={event=>{setEnabled(event.target.checked);mutation.changed();}}/> Доступен для вставки</label>
    <Button type="button" disabled={locked||!valid} onClick={save}>{existing?"Сохранить изменения шаблона":"Создать шаблон"}</Button>
    <MutationNotice state={mutation}/>
  </section>;
}
function SignatureEditor({channel,locale,existing,id,refresh,disabled}:{channel:C;locale:string;existing?:EmployeeSignature;id:string;refresh:Refresh;disabled:boolean}){
  const [body,setBody]=useState(existing?.body??"");
  const [enabled,setEnabled]=useState(existing?.enabled??true);
  const mutation=useMutation({storageKey:"crm.composition.signature.v1:"+id,readOnlyRecovery:true,lookup,refresh});
  const locked=disabled||mutation.busy||mutation.pending;
  return <section className={styles.settingsForm} aria-label="Редактирование моей подписи">
    <label>Моя подпись<textarea value={body} maxLength={1000} rows={3} disabled={locked} onChange={event=>{setBody(event.target.value);mutation.changed();}}/></label>
    <label><input type="checkbox" checked={enabled} disabled={locked} onChange={event=>{setEnabled(event.target.checked);mutation.changed();}}/> Доступна для вставки</label>
    <Button type="button" disabled={locked||(enabled&&!body.trim())||!id} onClick={()=>{
      void mutation.runIntent(()=>prepareMutation((input:Parameters<typeof api.messageComposition.setMySignature>[0])=>api.messageComposition.setMySignature(input),{
        channel,locale,body,enabled,precondition:{idempotencyKey:mutation.key,...(existing?{expectedVersion:existing.version}:{})},
      },id),refresh);
    }}>Сохранить мою подпись</Button>
    <MutationNotice state={mutation}/>
  </section>;
}
function PreviewInsert({item,partyId,disabled,onInsert}:{item:MessageTemplate;partyId:string;disabled:boolean;onInsert:(value:Insert)=>void}){
  const preview=useQuery(useCallback((signal:AbortSignal)=>api.messageComposition.getMessageTemplateVersion({
    templateId:item.templateId,channel:item.channel,version:item.version,previewPartyId:partyId,
  },{signal}),[item.templateId,item.channel,item.version,partyId]));
  const current=!preview.busy&&!preview.error&&!preview.stale&&preview.data?.template?.templateId===item.templateId&&
    preview.data.template.version===item.version&&preview.data.template.enabled?preview.data.preview:undefined;
  return <>
    <QueryNotice query={preview}/>
    {current&&<>
      <p>{current.recipientNameUsed?"Имя подставлено":"Использован резервный текст"}</p>
      {current.subject!==undefined&&<p>Тема: {current.subject}</p>}
      <p>{current.body}</p>
      <Button type="button" variant="secondary" disabled={disabled} onClick={()=>onInsert({body:current.body,...(current.subject===undefined?{}:{subject:current.subject})})}>Вставить персонализированный шаблон</Button>
    </>}
  </>;
}
function PersonalizedInsert({item,disabled,onInsert}:{item:MessageTemplate;disabled:boolean;onInsert:(value:Insert)=>void}){
  const [open,setOpen]=useState(false);
  const [partyId,setPartyId]=useState("");
  return <section aria-label="Персонализация шаблона">
    <Button type="button" variant="secondary" disabled={disabled} onClick={()=>{setOpen(!open);setPartyId("");}}>{open?"Закрыть персонализацию":"Персонализировать"}</Button>
    {open&&<>
      <p>Выберите участника для подстановки имени либо оставьте поле пустым. Проверьте получателя перед отправкой; это только текст черновика.</p>
      <PartyPicker label="Участник для подстановки" required={false} value={partyId} onSelect={setPartyId}/>
      <PreviewInsert key={item.templateId+":"+item.version.toString()+":"+partyId} item={item} partyId={partyId} disabled={disabled} onInsert={onInsert}/>
    </>}
  </section>;
}
function Catalog({channel,locale,disabled,onInsert}:{channel:C;locale:string;disabled:boolean;onInsert?:(value:Insert)=>void}){
  const [cursor,setCursor]=useState("");
  const [manage,setManage]=useState(false);
  const [editId,setEditId]=useState("");
  const [editSignature,setEditSignature]=useState(false);
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const admin=!!me.data?.active&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email)&&!me.stale&&!me.error;
  const all=manage&&admin;
  const templates=useQuery(useCallback((signal:AbortSignal)=>api.messageComposition.listMessageTemplates({
    channel,locale,includeDisabled:all,page:{pageSize:25,pageToken:cursor},
  },{signal}),[channel,locale,all,cursor]));
  const signature=useQuery(useCallback((signal:AbortSignal)=>api.messageComposition.getMySignature({channel,locale},{signal}),[channel,locale]));
  const ready=!templates.busy&&!templates.error&&!templates.stale;
  const signatureReady=!signature.busy&&!signature.error&&!signature.stale;
  const current=signatureReady?signature.data?.signature:undefined;
  const selected=ready?templates.data?.templates.find(item=>item.templateId===editId):undefined;
  const refresh=useCallback(async()=>{await templates.reload();},[templates.reload]);
  const reloadSignature=useCallback(async()=>{await signature.reload();},[signature.reload]);
  return <section aria-label="Каталог шаблонов и подпись">
    <QueryNotice query={templates}/>
    {admin&&<Button type="button" variant="secondary" disabled={disabled} onClick={()=>{setManage(!manage);setEditId("");setCursor("");}}>
      {all?"Закрыть управление шаблонами":"Управлять шаблонами"}</Button>}
    {ready&&templates.data?.templates.length===0&&<p>Для этого канала и языка нет шаблонов.</p>}
    <ul className={styles.dialogs}>{ready&&templates.data?.templates.map(item=><li key={item.templateId}>
      <strong>{item.title}{item.enabled?"":" · отключён"}</strong>
      {item.subject&&<p>Тема: {item.subject}</p>}
      <p>{item.body}</p>
      {item.enabled&&onInsert&&(item.body.includes("{{recipient_name|")||item.subject?.includes("{{recipient_name|")
        ?<PersonalizedInsert key={item.version.toString()} item={item} disabled={disabled} onInsert={onInsert}/>
        :<Button type="button" variant="secondary" disabled={disabled} onClick={()=>onInsert({body:item.body,...(item.subject===undefined?{}:{subject:item.subject})})}>Вставить шаблон</Button>)}
      {all&&<Button type="button" variant="secondary" disabled={disabled} onClick={()=>setEditId(item.templateId)}>Изменить шаблон</Button>}
    </li>)}</ul>
    <Paging next={templates.data?.pageInfo?.nextPageToken??""} busy={templates.busy} onFirst={()=>{setCursor("");setEditId("");}}
      onNext={()=>{setCursor(templates.data?.pageInfo?.nextPageToken??"");setEditId("");}}/>
    {all&&ready&&<TemplateEditor key={selected?selected.templateId+":"+selected.version.toString():"new"} channel={channel} locale={locale}
      {...(selected?{existing:selected}:{})} refresh={refresh} disabled={disabled}/>}
    {all&&selected&&<Button type="button" variant="secondary" onClick={()=>setEditId("")}>Новый шаблон</Button>}
    <QueryNotice query={signature}/>
    {current?.enabled&&<><p>{current.body}</p>{onInsert&&<Button type="button" variant="secondary" disabled={disabled} onClick={()=>onInsert({body:current.body})}>Вставить мою подпись</Button>}</>}
    {signatureReady&&!current&&<p>Подпись для этого языка не задана.</p>}
    {signatureReady&&signature.data?.signatureId&&<Button type="button" variant="secondary" disabled={disabled} onClick={()=>setEditSignature(!editSignature)}>
      {editSignature?"Закрыть редактор подписи":"Настроить мою подпись"}</Button>}
    {editSignature&&signatureReady&&signature.data?.signatureId&&<SignatureEditor key={signature.data.signatureId+":"+(current?.version.toString()??"new")}
      channel={channel} locale={locale} {...(current?{existing:current}:{})} id={signature.data.signatureId} refresh={reloadSignature} disabled={disabled}/>}
  </section>;
}
export function CompositionTools({channel,disabled,onInsert}:{channel:C;disabled:boolean;onInsert?:(value:Insert)=>void}){
  const [open,setOpen]=useState(false);
  const [locale,setLocale]=useState("ru");
  const [draft,setDraft]=useState("ru");
  return <section aria-label="Шаблоны и подписи" onKeyDown={event=>{
    // This panel is nested inside the existing message composer. Enter in
    // a settings input is not a request to submit the parent message.
    if(event.key==="Enter"&&event.target instanceof HTMLInputElement)event.preventDefault();
  }}>
    <Button type="button" variant="secondary" disabled={disabled} onClick={()=>setOpen(!open)}>{open?"Скрыть шаблоны и подпись":"Шаблоны и подпись"}</Button>
    {open&&<>
      <p>Выберите язык текста. Вставка не отправляет сообщение и не заменяет проверку разрешений. Не сохраняйте данные клиентов в общих шаблонах.</p>
      <label>Язык шаблонов<input value={draft} maxLength={35} placeholder="ru, en-US, pl-PL" disabled={disabled} onChange={event=>setDraft(event.target.value)}/></label>
      <Button type="button" variant="secondary" disabled={disabled||!validLocale(draft)||draft===locale} onClick={()=>setLocale(draft)}>Выбрать язык</Button>
      <Catalog key={channel+":"+locale} channel={channel} locale={locale} disabled={disabled} {...(onInsert?{onInsert}:{})}/>
    </>}
  </section>;
}

export function CompositionSettings(){
  const [channel,setChannel]=useState<C>(C.TELEGRAM);
  const [open,setOpen]=useState(false);
  return <section aria-label="Настройки текстов коммуникаций">
    <Button type="button" variant="secondary" onClick={()=>setOpen(!open)}>{open?"Закрыть настройки текстов":"Настройки шаблонов и подписей"}</Button>
    {open&&<>
      <label>Канал шаблонов<select value={channel} onChange={event=>{
        const next=Number(event.target.value);
        if(next===C.TELEGRAM||next===C.EMAIL||next===C.WEB_CHAT||next===C.SMS)setChannel(next);
      }}>
        <option value={C.TELEGRAM}>Telegram</option><option value={C.EMAIL}>Email</option>
        <option value={C.WEB_CHAT}>Web Chat</option><option value={C.SMS}>SMS</option>
      </select></label>
      <CompositionTools key={channel} channel={channel} disabled={false}/>
    </>}
  </section>;
}
