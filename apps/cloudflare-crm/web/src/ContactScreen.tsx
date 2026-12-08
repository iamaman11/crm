import {useCallback,useState} from "react";
import {Button,Card,FeedbackPanel,RecordPanel,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import type {ContactPoint} from "@ultimate-crm/client/cloudflare";
import {api,field,newId,timestamp,dateText} from "./api";
import {ContactPointKind,ContactPointStatus} from "@ultimate-crm/client/cloudflare";
import {enumValue} from "./enumFields";
import {contactKindLabel} from "./contactLabels";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {PartyPicker,PartyName} from "./Pickers";
import {TimeFields} from "./TimeFields";
import {contactHref,scopeHref} from "./routes";
import {timePatch} from "./timePatch";

export function ContactScreen({initialPartyId="",focusedContactPointId=""}:{
  initialPartyId?:string;focusedContactPointId?:string;
}) {
  const [cursor,setCursor]=useState("");
  const [partyId,setPartyId]=useState(initialPartyId);
  const [kind,setKind]=useState("");
  const [status,setStatus]=useState("");
  const [selected,setSelected]=useState<ContactPoint>();
  const [editorOpen,setEditorOpen]=useState(false);
  const [draftId,setDraftId]=useState(newId);
  const query=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(focusedContactPointId)return undefined; // Direct Get, never a paginated search.
    return api.contactPoints.listContactPoints({page:{pageSize:25,pageToken:cursor},
      ...(partyId?{partyId}:{}),
      ...(kind?{kind:enumValue(kind,[ContactPointKind.EMAIL,ContactPointKind.PHONE,ContactPointKind.POSTAL,ContactPointKind.WEB,ContactPointKind.MESSAGING,ContactPointKind.SOCIAL],"Способ связи")}:{}),
      ...(status?{status:enumValue(status,[ContactPointStatus.ACTIVE,ContactPointStatus.INACTIVE],"Статус контакта")}:{})
    },{signal});
  },[focusedContactPointId,cursor,partyId,kind,status]));
  const focused=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!focusedContactPointId)return undefined;
    const contact=(await api.contactPoints.getContactPoint({
      contactPointId:focusedContactPointId
    },{signal})).contactPoint;
    return contact;
  },[focusedContactPointId,initialPartyId]));
  const refresh=async()=>{await Promise.all([query.reload(),focused.reload()]);};
  // Do not expose a successful Get under an unrelated Party route.
  // Scope validation is presentation state, not a generic Connect failure.
  const scopedContact=focused.data&&(!initialPartyId||focused.data.partyId===initialPartyId)
    ?focused.data:undefined;
  const scopeMismatch=!!focusedContactPointId&&!focused.busy&&!focused.error&&!scopedContact;
  const visible=focusedContactPointId?(scopedContact?[scopedContact]:[]):query.data?.contactPoints??[];
  const mutation=useMutation({
    storageKey:"crm.contact.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.contactPoints.getContactPoint({
      contactPointId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh
  });
  return <>
    <PageHeader title={focusedContactPointId?"Карточка контакта":"Контакты"}
      description="Email, телефоны и другие способы связи. Email подтверждает владелец через Access или тестовый администратор в dev."
      actions={focusedContactPointId
        ?<a href={scopeHref("contacts",initialPartyId||focused.data?.partyId||"")}>К контактам участника</a>
        :<Button disabled={mutation.busy||mutation.pending} onClick={()=>{setSelected(undefined);setEditorOpen(true);mutation.changed();}}>Создать контакт</Button>}/>
    {!focusedContactPointId&&<>
    <PartyPicker label="Фильтр по участнику" value={partyId} required={false}
      onSelect={id=>{setPartyId(id);setCursor("");}}/>
    <SelectField label="Способ связи" value={kind} onChange={event=>{setKind(event.target.value);setCursor("");}}>
      <option value="">Все способы</option>
      <option value={ContactPointKind.EMAIL}>Email</option>
      <option value={ContactPointKind.PHONE}>Телефон</option>
      <option value={ContactPointKind.POSTAL}>Почтовый адрес</option>
      <option value={ContactPointKind.WEB}>Сайт</option>
      <option value={ContactPointKind.MESSAGING}>Мессенджер</option><option value={ContactPointKind.SOCIAL}>Профиль соцсети (URL)</option>
    </SelectField>
    <SelectField label="Статус контактов" value={status} onChange={event=>{setStatus(event.target.value);setCursor("");}}>
      <option value="">Все статусы</option>
      <option value={ContactPointStatus.ACTIVE}>Активные</option>
      <option value={ContactPointStatus.INACTIVE}>Неактивные</option>
    </SelectField>
    </>}
    <QueryNotice query={focusedContactPointId?focused:query}/>
    {scopeMismatch&&<FeedbackPanel tone="danger" title="Контакт не принадлежит выбранному участнику"/>}
    {visible.map(p=><Card key={p.contactPointId} title={p.displayValue}>
      <p>{contactKindLabel(p.kind)} · Участник: <PartyName partyId={p.partyId}/> · {p.status===ContactPointStatus.ACTIVE?"Активен":p.status===ContactPointStatus.INACTIVE?"Неактивен":"Неизвестный статус"}{p.preferred?" · предпочтительный":""}</p>
      <p>{p.verified?"Подтверждён доверенными данными":"Не подтверждён"} · {p.normalizedValue}</p>
      <p>ID контакта: {p.contactPointId}</p>
      {p.kind===ContactPointKind.EMAIL&&!p.verified&&<Button variant="secondary" disabled={mutation.busy||mutation.pending}
        onClick={()=>void mutation.runIntent(()=>prepareMutation(api.contactPoints.verifyOwnEmailContactPoint,{
          contactPointId:p.contactPointId,
          precondition:{idempotencyKey:mutation.key,expectedVersion:p.version}
        },p.contactPointId),refresh)}>Подтвердить email (Access / тестовый администратор)</Button>}{" "}
      <p>С {dateText(p.validFrom)} до {dateText(p.validUntil)}</p>
      {!focusedContactPointId&&<p><a href={contactHref(p.contactPointId,p.partyId)}>Открыть карточку контакта</a></p>}
      <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={async()=>{
        try {setSelected((await api.contactPoints.getContactPoint({contactPointId:p.contactPointId})).contactPoint);setEditorOpen(true);mutation.changed();}
        catch(error){await mutation.reportError(error);}
      }}>Редактировать контакт</Button>
    </Card>)}
    {!focusedContactPointId&&!query.busy&&visible.length===0&&<p>Контактов пока нет.</p>}
    {!focusedContactPointId&&<Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy}
      onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>}
    <RecordPanel open={editorOpen} title={selected?"Изменить контакт":"Новый контакт"} onClose={()=>{if(mutation.busy||mutation.pending)return;setEditorOpen(false);setSelected(undefined);}}><form key={selected?selected.contactPointId+selected.version:draftId}
      onChange={mutation.changed} onSubmit={e=>{
        e.preventDefault();const data=new FormData(e.currentTarget);
        void mutation.runIntent(()=>{
          const common={value:field(data,"value"),preferred:data.get("preferred")==="on"};
          if(selected){
            const validFrom=timePatch(data,"from"),validUntil=timePatch(data,"until");
            return prepareMutation(api.contactPoints.updateContactPoint,{contactPointId:selected.contactPointId,...common,
              status:enumValue(field(data,"status"),[ContactPointStatus.ACTIVE,ContactPointStatus.INACTIVE],"Статус контакта"),...(validFrom?{validFrom}:{}),...(validUntil?{validUntil}:{}),
              precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}},selected.contactPointId);
          }
          const validFrom=timestamp(field(data,"from")),validUntil=timestamp(field(data,"until"));
          return prepareMutation(api.contactPoints.createContactPoint,{contactPointId:draftId,partyId:field(data,"partyId"),
            kind:enumValue(field(data,"kind"),[ContactPointKind.EMAIL,ContactPointKind.PHONE,ContactPointKind.POSTAL,ContactPointKind.WEB,ContactPointKind.MESSAGING,ContactPointKind.SOCIAL],"Тип контакта"),...common,...(validFrom?{validFrom}:{}),...(validUntil?{validUntil}:{}),
            precondition:{idempotencyKey:mutation.key}},draftId);
        },async()=>{setEditorOpen(false);setSelected(undefined);setDraftId(newId());await refresh();});
      }}><FormGrid>
        {!selected&&<><PartyPicker initialPartyId={partyId}/><SelectField label="Тип контакта" name="kind" defaultValue="1">
          <option value={ContactPointKind.EMAIL}>Email</option><option value={ContactPointKind.PHONE}>Телефон</option><option value={ContactPointKind.POSTAL}>Почтовый адрес</option><option value={ContactPointKind.WEB}>Сайт</option><option value={ContactPointKind.MESSAGING}>Мессенджер</option><option value={ContactPointKind.SOCIAL}>Профиль соцсети (URL)</option>
        </SelectField></>}
        <TextField label="Значение контакта" name="value" defaultValue={selected?.displayValue??""} required/>
        <TextField label="Предпочтительный" name="preferred" type="checkbox" defaultChecked={selected?.preferred??false}/>
        {selected&&<SelectField label="Статус" name="status" defaultValue={selected.status}><option value={ContactPointStatus.ACTIVE}>Активен</option><option value={ContactPointStatus.INACTIVE}>Неактивен</option></SelectField>}
        <TimeFields name="from" label="Действует с" editing={!!selected}/><TimeFields name="until" label="Действует до" editing={!!selected}/>
      </FormGrid><Button type="submit" disabled={mutation.busy||mutation.pending}>Сохранить контакт</Button>{" "}
      {selected&&<Button type="button" variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>{setEditorOpen(false);setSelected(undefined);mutation.changed();}}>Отмена</Button>}
    </form><MutationNotice state={mutation}/></RecordPanel>
    {!editorOpen&&<MutationNotice state={mutation}/>}
  </>;
}
