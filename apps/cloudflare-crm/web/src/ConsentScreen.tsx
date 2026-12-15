import {useCallback,useState} from "react";
import {PurposeContactPanel} from "./PurposeContactPanel";
import {Button,Card,RecordPanel,RecordActions,FeedbackPanel,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {api,field,newId} from "./api";
import {CommunicationChannel,ConsentEffect,ConsentStatus,EvaluationReason,ContactPointKind} from "@ultimate-crm/client/cloudflare";
import {enumValue} from "./enumFields";
import {useQuery,useReadAction,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
import {PartyPicker,PartyName,ContactPointPicker} from "./Pickers";
import {partyHref} from "./routes";
const reasonLabels:Partial<Record<EvaluationReason,string>>={
  [EvaluationReason.UNSPECIFIED]:"Не указано",
  [EvaluationReason.ACTIVE_GRANT]:"Действующее согласие",
  [EvaluationReason.ACTIVE_DENY]:"Действующий запрет",
  [EvaluationReason.WITHDRAWN]:"Согласие отозвано",
  [EvaluationReason.NO_APPLICABLE_GRANT]:"Подходящего согласия нет"
};
const channelLabels:Partial<Record<CommunicationChannel,string>>={
  [CommunicationChannel.EMAIL]:"Email",[CommunicationChannel.PHONE]:"Телефон",
  [CommunicationChannel.SMS]:"SMS",[CommunicationChannel.POSTAL]:"Почта",
  [CommunicationChannel.MESSAGING]:"Мессенджер",[CommunicationChannel.PUSH]:"Push"
};
const sourceLabels:Record<string,string>={
  "crm.access.operator":"Запрет оператора",
  "cloudflare.access.email":"Подписанное подтверждение email владельцем",
  "cloudflare.access.messaging":"Личное согласие на подтверждённый мессенджер",
  "crm.dev.agent":"Тестовый сервисный агент"
};
function dateOf(nanos:bigint) {
  return nanos>0n?new Date(Number(nanos/1000000n)).toLocaleString("ru-RU"):"Не указано";
}
function ScopeFields({initialPartyId=""}:{initialPartyId?:string}) {
  const [selectedPartyId,setSelectedPartyId]=useState(initialPartyId);
  return <><PartyPicker initialPartyId={initialPartyId} onSelect={setSelectedPartyId}/><ContactPointPicker key={selectedPartyId} partyId={selectedPartyId} label="Контакт (необязательно)"/>
    <TextField label="Цель" name="purpose" defaultValue="marketing" required/>
    <SelectField label="Канал" name="channel" defaultValue="1">
      <option value={CommunicationChannel.EMAIL}>Email</option><option value={CommunicationChannel.PHONE}>Телефон</option><option value={CommunicationChannel.SMS}>SMS</option>
      <option value={CommunicationChannel.POSTAL}>Почта</option><option value={CommunicationChannel.MESSAGING}>Мессенджер</option><option value={CommunicationChannel.PUSH}>Push</option>
    </SelectField></>;
}
function scope(data:FormData) {
  const contact=data.get("contact");
  return {partyId:field(data,"partyId"),purpose:field(data,"purpose"),channel:enumValue(field(data,"channel"),[CommunicationChannel.EMAIL,CommunicationChannel.PHONE,CommunicationChannel.SMS,CommunicationChannel.POSTAL,CommunicationChannel.MESSAGING,CommunicationChannel.PUSH],"Канал"),
    ...(typeof contact==="string"&&contact?{contactPointId:contact}:{})};
}
function ConsentDecision({data}:{data:Awaited<ReturnType<typeof api.consents.evaluateConsent>>}) {
  return <FeedbackPanel tone={data.allowed?"success":"warning"}
    title={data.allowed?"Контакт разрешён":"Контакт не разрешён"}>
    <p>{data.blockingRestrictionId?"Действующее ограничение коммуникаций (Privacy)":reasonLabels[data.reason]??"Неизвестная причина"}</p>
    {data.blockingRestrictionId&&<p>ID ограничения: {data.blockingRestrictionId}</p>}
    {data.determiningAuthorizationIds.length>0&&<p>Записи, определившие решение: {data.determiningAuthorizationIds.join(", ")}</p>}
  </FeedbackPanel>;
}
export function ConsentScreen({initialPartyId=""}:{initialPartyId?:string}={}) {
  const [cursor,setCursor]=useState("");
  const [partyId,setPartyId]=useState(initialPartyId);
  const [grantPartyId,setGrantPartyId]=useState(initialPartyId);
  const [grantContactId,setGrantContactId]=useState("");
  const [grantChannel,setGrantChannel]=useState<"email"|"messaging">("email");
  const [identityContactId,setIdentityContactId]=useState("");
  const [evaluatedAuthorizationId,setEvaluatedAuthorizationId]=useState("");
  const [evaluationVisible,setEvaluationVisible]=useState(false);
  const [draftId,setDraftId]=useState(newId);
  const [composer,setComposer]=useState<"grant"|"suppress"|null>(null);
  const evaluation=useReadAction<Awaited<ReturnType<typeof api.consents.evaluateConsent>>>();
  const query=useQuery(useCallback((signal:AbortSignal)=>api.consents.listConsentAuthorizations({page:{pageSize:25,pageToken:cursor},
    ...(partyId?{partyId}:{})},{signal}),[cursor,partyId]));
  const refresh=async()=>{setEvaluationVisible(false);await query.reload();};
  const mutation=useMutation({
    storageKey:"crm.consents.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.consents.getConsentAuthorization({
      authorizationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh
  });
  return <>
    <PageHeader title="Коммуникации" description="Проверка разрешений, отзыв и запрет. Подписанный Access-владелец выдаёт личное согласие; сервисный администратор dev может проводить отдельный тестовый сценарий." actions={<RecordActions><Button disabled={mutation.busy||mutation.pending} onClick={()=>{setGrantPartyId(initialPartyId);setGrantContactId("");setIdentityContactId("");setGrantChannel("email");setComposer("grant");mutation.changed();}}>Выдать согласие</Button><Button disabled={mutation.busy||mutation.pending} variant="secondary" onClick={()=>{setComposer("suppress");mutation.changed();}}>Запретить коммуникацию</Button></RecordActions>}/>
    {initialPartyId&&<p><a href={partyHref(initialPartyId)}>К карточке участника</a></p>}
    <PurposeContactPanel initialPartyId={initialPartyId}/>
    <Card title="Проверить возможность контакта"><form onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget);
      setEvaluatedAuthorizationId("");setEvaluationVisible(true);
      void evaluation.run(signal=>api.consents.evaluateConsent(scope(data),{signal}));
    }}><FormGrid><ScopeFields initialPartyId={initialPartyId}/></FormGrid><Button type="submit" disabled={evaluation.busy}>Проверить разрешение</Button></form>
      {!evaluatedAuthorizationId&&evaluationVisible&&!evaluation.busy&&evaluation.error&&<FeedbackPanel tone="danger" title={evaluation.error}/>}
      {!evaluatedAuthorizationId&&evaluationVisible&&!evaluation.busy&&evaluation.data&&<ConsentDecision data={evaluation.data}/>}
    </Card>
    <PartyPicker label="Фильтр по участнику" required={false} value={partyId} onSelect={id=>{setPartyId(id);setCursor("");}}/>
    <QueryNotice query={query}/>
    {query.data?.authorizations.map(a=><Card key={a.authorizationId} title={a.effect===ConsentEffect.DENY?"Запрет":a.effect===ConsentEffect.GRANT?"Согласие":"Неизвестный тип"}>
      <p><PartyName partyId={a.partyId}/> · {a.purpose} · {a.jurisdiction}</p><p>{a.status===ConsentStatus.ACTIVE?"Действует":a.status===ConsentStatus.WITHDRAWN?"Отозвано":"Неизвестный статус"} · версия {a.version.toString()}</p>
      <p>Канал: {channelLabels[a.channel]??"Неизвестный"} · Область: {a.contactPointId??"Участник целиком"}</p>
      <p>Источник: {sourceLabels[a.sourceCode]??(a.sourceCode||"Неизвестный")} · Основание: {a.legalBasisCode||"Не указано"}</p>
      <p>Действует с: {dateOf(a.effectiveFromUnixNanos)}{a.expiresAtUnixNanos!==undefined&&<> · Истекает: {dateOf(a.expiresAtUnixNanos)}</>}{a.withdrawnAtUnixNanos!==undefined&&<> · Отозвано: {dateOf(a.withdrawnAtUnixNanos)}</>}</p>
      <Button variant="secondary" disabled={evaluation.busy} onClick={()=>{
        setEvaluatedAuthorizationId(a.authorizationId);setEvaluationVisible(true);
        void evaluation.run(signal=>api.consents.evaluateConsent({partyId:a.partyId,
          ...(a.contactPointId?{contactPointId:a.contactPointId}:{}),
          purpose:a.purpose,channel:a.channel},{signal}));
      }}>Проверить разрешение</Button>
      {evaluatedAuthorizationId===a.authorizationId&&evaluationVisible&&!evaluation.busy&&evaluation.error&&
        <FeedbackPanel tone="danger" title={evaluation.error}/>}
      {evaluatedAuthorizationId===a.authorizationId&&evaluationVisible&&!evaluation.busy&&evaluation.data&&
        <ConsentDecision data={evaluation.data}/>}
      {a.effect===ConsentEffect.GRANT&&a.status===ConsentStatus.ACTIVE&&<Button variant="danger" disabled={mutation.busy||mutation.pending}
        onClick={()=>void mutation.runIntent(
          ()=>prepareMutation(api.consents.withdrawConsentAuthorization,{
            authorizationId:a.authorizationId,
            precondition:{idempotencyKey:mutation.key,expectedVersion:a.version}
          },a.authorizationId),refresh
        )}>Отозвать согласие</Button>}
    </Card>)}
    <Paging next={query.data?.pageInfo?.nextPageToken??""} busy={query.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>
    <RecordPanel open={composer==="grant"} title={grantChannel==="email"?"Согласие для подтверждённого email":"Личное согласие для мессенджера"} onClose={()=>{if(!mutation.busy&&!mutation.pending)setComposer(null);}}>
      <p>Сначала подтвердите email в разделе «Контакты». Сервисный администратор проверяет только тестовые контакты и записывается в аудит как агент, не как человек.</p>
      <form key={"grant-"+draftId} onChange={mutation.changed} onSubmit={e=>{
        e.preventDefault();const data=new FormData(e.currentTarget);
        const input={authorizationId:draftId,partyId:field(data,"partyId"),
          contactPointId:field(data,"verifiedContactId"),purpose:field(data,"grantPurpose"),
          jurisdiction:field(data,"grantJurisdiction"),precondition:{idempotencyKey:mutation.key}};
        void mutation.runIntent(()=>grantChannel==="messaging"
          ?prepareMutation(api.consents.grantVerifiedMessagingConsent,{...input,identityEmailContactPointId:identityContactId},draftId)
          :prepareMutation(api.consents.grantVerifiedEmailConsent,input,draftId),
          async()=>{setComposer(null);setGrantPartyId("");setGrantContactId("");setIdentityContactId("");setDraftId(newId());await refresh();});
      }}>
        <FormGrid>
          <PartyPicker initialPartyId={initialPartyId} onSelect={id=>{setGrantPartyId(id);setGrantContactId("");setIdentityContactId("");}}/>
          <SelectField label="Канал личного согласия" value={grantChannel} onChange={event=>{setGrantChannel(event.target.value==="messaging"?"messaging":"email");setGrantContactId("");setIdentityContactId("");}}>
            <option value="email">Email</option><option value="messaging">Мессенджер</option>
          </SelectField>
          {grantChannel==="messaging"&&<><p>Только для физического лица. Укажите собственный подтверждённый email для установления личности и отдельно подтверждённый контакт мессенджера того же участника. Это явное согласие, а не проверка контакта.</p>
            <ContactPointPicker key={"identity-"+grantPartyId} partyId={grantPartyId} name="identityEmailContactId" label="Ваш подтверждённый email" onSelect={setIdentityContactId} emailOnly verifiedOnly required/></>}
          <ContactPointPicker key={grantPartyId+"-"+grantChannel} partyId={grantPartyId} name="verifiedContactId"
            label={grantChannel==="email"?"Подтверждённый email":"Подтверждённый контакт мессенджера"} onSelect={setGrantContactId} kind={grantChannel==="email"?ContactPointKind.EMAIL:ContactPointKind.MESSAGING} verifiedOnly required/>
          <TextField label="Цель согласия" name="grantPurpose" defaultValue="marketing" required/>
          <TextField label="Юрисдикция согласия" name="grantJurisdiction" defaultValue="EU" required/>
        </FormGrid>
        <Button type="submit" disabled={!grantPartyId||!grantContactId||(grantChannel==="messaging"&&!identityContactId)||mutation.busy||mutation.pending}>{grantChannel==="email"?"Выдать согласие на email-коммуникацию":"Подтвердить личное согласие"}</Button>
      </form>
      <MutationNotice state={mutation}/>
    </RecordPanel>
    <RecordPanel open={composer==="suppress"} title="Запретить коммуникацию" onClose={()=>{if(!mutation.busy&&!mutation.pending)setComposer(null);}}><form key={draftId} onChange={mutation.changed} onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget);
      void mutation.runIntent(()=>prepareMutation(api.consents.suppressCommunication,{
        authorizationId:draftId,...scope(data),
        jurisdiction:field(data,"jurisdiction"),precondition:{idempotencyKey:mutation.key}
      },draftId),async()=>{setComposer(null);setDraftId(newId());await refresh();});
    }}><FormGrid><ScopeFields initialPartyId={initialPartyId}/><TextField label="Юрисдикция" name="jurisdiction" defaultValue="EU" required/></FormGrid>
      <Button type="submit" disabled={mutation.busy||mutation.pending} variant="danger">Запретить контакт</Button>
    </form><MutationNotice state={mutation}/></RecordPanel>
    {composer===null&&<MutationNotice state={mutation}/>}
  </>;
}
