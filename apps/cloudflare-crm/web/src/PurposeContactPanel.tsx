import {useCallback,useState} from "react";
import {Button,Card,FormGrid,TextField,SelectField} from "@ultimate-crm/ui";
import {MemberRole,PurposeContactStatus} from "@ultimate-crm/client/cloudflare";
import {api,field,newId} from "./api";
import {AccountPicker,PartyPicker,ContactPointPicker,PartyName,AccountName} from "./Pickers";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {allMembers,humanMember} from "./memberCatalog";
import {taskHref} from "./routes";

const statuses:Record<number,string>={
  [PurposeContactStatus.QUEUED]:"В очереди",
  [PurposeContactStatus.CLAIMED]:"Проверяется результат",
  [PurposeContactStatus.COMPLETED]:"Задача создана",
  [PurposeContactStatus.DENIED]:"Контакт запрещён",
  [PurposeContactStatus.CANCELLED]:"Отменено",
};

export function PurposeContactPanel({initialPartyId=""}:{initialPartyId?:string}) {
  const [party,setParty]=useState(initialPartyId);
  const [cursor,setCursor]=useState("");
  const [draft,setDraft]=useState(newId);
  const me=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const members=useQuery(useCallback(allMembers,[]));
  const query=useQuery(useCallback((signal:AbortSignal)=>api.purposeContacts.listPurposeContacts({
    ...(initialPartyId?{partyId:initialPartyId}:{}),page:{pageSize:25,pageToken:cursor}
  },{signal}),[cursor,initialPartyId]));
  const mutation=useMutation({storageKey:"crm.purpose-contact.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.purposeContacts.getPurposeContact({intentId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:query.reload});
  const admin=me.data?.active===true&&me.data.role===MemberRole.ADMIN&&humanMember(me.data.email);
  return <Card title="Запланированные контакты">
    <p>Планировщик создаёт задачу сотруднику только после повторной проверки действующего согласия и ограничений. Письмо не отправляется автоматически.</p>
    <QueryNotice query={me}/><QueryNotice query={query}/>
    {admin&&<form key={draft} onChange={mutation.changed} onSubmit={event=>{
      event.preventDefault();const data=new FormData(event.currentTarget);
      void mutation.runIntent(()=>{
        const due=Date.parse(field(data,"purposeDue"));
        if(!Number.isFinite(due))throw Error("Укажите время контакта");
        return prepareMutation(api.purposeContacts.queuePurposeContact,{
          intentId:draft,partyId:field(data,"partyId"),contactPointId:field(data,"purposeContact"),
          accountId:field(data,"accountId"),purpose:field(data,"purposeCode"),subject:field(data,"purposeSubject"),
          assigneeIdentity:field(data,"purposeOwner"),dueAtUnixNanos:BigInt(due)*1000000n,
          precondition:{idempotencyKey:mutation.key}
        },draft);
      },async()=>{setDraft(newId());setParty(initialPartyId);await query.reload();});
    }}>
      <FormGrid>
        <PartyPicker initialPartyId={initialPartyId} onSelect={setParty}/>
        <ContactPointPicker key={party} partyId={party} name="purposeContact" label="Подтверждённый email для контакта" required emailOnly verifiedOnly/>
        <AccountPicker/>
        <TextField name="purposeCode" label="Цель запланированного контакта" required/>
        <TextField name="purposeSubject" label="Название будущей задачи" required/>
        <TextField name="purposeDue" label="Время контакта" type="datetime-local" required/>
        <SelectField name="purposeOwner" label="Ответственный за контакт" defaultValue={me.data?.email??""} required>
          <option value="">Выберите сотрудника</option>
          {members.data?.filter(m=>m.active&&humanMember(m.email)).map(m=><option key={m.email} value={m.email}>{m.email}</option>)}
        </SelectField>
      </FormGrid>
      <QueryNotice query={members}/>
      <Button type="submit" disabled={mutation.busy||mutation.pending}>Запланировать контакт</Button>
    </form>}
    <Button variant="secondary" disabled={query.busy} onClick={()=>void query.reload()}>Обновить очередь контактов</Button>
    {query.data?.intents.map(intent=><Card key={intent.intentId} title={intent.subject}>
      <p><PartyName partyId={intent.partyId}/> · <AccountName accountId={intent.accountId}/></p>
      <p>{statuses[intent.status]??"Неизвестный статус"} · {intent.purpose} · {intent.assigneeIdentity}</p>
      <p>{new Date(Number(intent.dueAtUnixNanos/1000000n)).toLocaleString("ru-RU")}{intent.outcomeCode&&" · "+intent.outcomeCode}</p>
      {intent.taskId&&<a href={taskHref(intent.taskId,intent.accountId)}>Открыть созданную задачу</a>}
      {admin&&(intent.status===PurposeContactStatus.QUEUED||intent.status===PurposeContactStatus.CLAIMED)&&
        <Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.purposeContacts.cancelPurposeContact,{
          intentId:intent.intentId,precondition:{idempotencyKey:mutation.key,expectedVersion:intent.version}
        },intent.intentId),query.reload)}>Отменить контакт</Button>}
    </Card>)}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <MutationNotice state={mutation}/>
  </Card>;
}
