import {useCallback,useState} from "react";
import {Button,TextField,SelectField} from "@ultimate-crm/ui";
import {DocumentDeliveryAction,SignatureEvidenceOrigin,SignatureState} from "@ultimate-crm/client/cloudflare";
import type {CommercialDocument} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {useQuery,useMutation,prepareMutation,QueryNotice,MutationNotice,Paging} from "./hooks";
import {signatureLabels} from "./BuyerDocumentScreen";

const open=(state:SignatureState)=>state===SignatureState.REQUESTED||state===SignatureState.PENDING||state===SignatureState.UNKNOWN;
const observations=[SignatureState.PENDING,SignatureState.UNKNOWN,SignatureState.CONFIRMED,SignatureState.REJECTED,SignatureState.CANCELLED,SignatureState.EXPIRED];

export function DocumentCirculationPanel({document,allowDelivery}:{document:CommercialDocument;allowDelivery:boolean}){
  const documentId=document.documentId;
  const [cursor,setCursor]=useState("");
  const list=useQuery(useCallback(signal=>api.documents.listDocumentDeliveries({documentId,page:{pageSize:20,pageToken:cursor}},{signal}),[documentId,cursor]));
  const policy=useQuery(useCallback(signal=>api.documents.getDocumentArtifactPolicy({documentId},{signal}),[documentId]));
  const refresh=async()=>{await list.reload();await policy.reload();};
  const deliveryMutation=useMutation({storageKey:"crm.document.delivery.pending.v1:"+documentId,
    lookup:async({resourceId,key},signal)=>(await api.documents.getDocumentDelivery({deliveryId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh});
  const policyMutation=useMutation({storageKey:"crm.document.artifact.pending.v1:"+documentId,
    lookup:async({resourceId,key},signal)=>(await api.documents.getDocumentArtifactPolicy({documentId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh});
  const busy=deliveryMutation.busy||deliveryMutation.pending||policyMutation.busy||policyMutation.pending;
  const [recipient,setRecipient]=useState("");
  const [expiry,setExpiry]=useState("");
  const [requestSignature,setRequestSignature]=useState(false);
  const [selectedId,setSelectedId]=useState("");
  const [envelope,setEnvelope]=useState("");
  const [eventRef,setEventRef]=useState("");
  const [state,setState]=useState<SignatureState>(SignatureState.PENDING);
  const selected=list.data?.deliveries.find(d=>d.deliveryId===selectedId);
  const [draft,setDraft]=useState<{retain:string;hold:boolean;quarantine:boolean;reason:string}>();
  const current=policy.data?.policy;
  const currentRetainUntil=current?.retainUntilUnixMillis?Number(current.retainUntilUnixMillis):Number.POSITIVE_INFINITY;
  const nextRetainUntil=draft?.retain?Date.parse(draft.retain+"Z"):Number.POSITIVE_INFINITY;
  const shortensProtectedRetention=!!draft&&(!!current?.legalHold||draft.hold)&&nextRetainUntil<currentRetainUntil;
  const setField=(patch:Partial<NonNullable<typeof draft>>)=>{setDraft(v=>v?{...v,...patch}:v);policyMutation.changed();};
  return <section aria-label="Передача документа и свидетельства">
    <h3>Передача документа покупателю</h3>
    <p>Доступ предоставляется конкретной подписанной личности к выпущенной версии. Запрос подписи не означает её наличие.</p>
    <p>CRM не отправляет письмо и не вызывает провайдера подписи: «Запросить подпись» фиксирует только внутреннее намерение. Ссылку получателю нужно передать отдельно.</p>
    <QueryNotice query={list}/><QueryNotice query={policy}/>
    {allowDelivery&&<section>
      <TextField label="Email получателя документа" value={recipient} onChange={e=>{setRecipient(e.target.value);deliveryMutation.changed();}}/>
      <TextField label="Доступ до" type="datetime-local" value={expiry} onChange={e=>{setExpiry(e.target.value);deliveryMutation.changed();}}/>
      <label><input type="checkbox" checked={requestSignature} onChange={e=>{setRequestSignature(e.target.checked);deliveryMutation.changed();}}/>Запросить подпись</label>
      <Button disabled={busy||!recipient.trim()||!(Date.parse(expiry)>Date.now())||!!current?.quarantined} onClick={()=>void deliveryMutation.runIntent(()=>{
        const deliveryId=newId();
        return prepareMutation(api.documents.requestDocumentDelivery,{deliveryId,documentId,documentVersion:document.version,
          recipient:recipient.trim().toLowerCase(),expiresAtUnixMillis:BigInt(Date.parse(expiry)),requestSignature,precondition:{idempotencyKey:deliveryMutation.key}},deliveryId);
      },async()=>{setRecipient("");setExpiry("");await refresh();})}>Предоставить доступ</Button>
    </section>}
    {!list.stale&&list.data?.deliveries.map(d=><article key={d.deliveryId}>
      <p>{d.recipient} · версия документа {d.documentVersion.toString()} · до {new Date(Number(d.expiresAtUnixMillis)).toLocaleString()}</p>
      <p>SHA-256: {d.artifactSha256}</p>
      <p>Подпись: {signatureLabels[d.signatureState]??"Нет сведений"} · {d.revoked?"Доступ отозван":"Доступ выдан"}</p>
      {d.observation&&<p>{d.observation.origin===SignatureEvidenceOrigin.FIXTURE?"Тестовое свидетельство":"Ручное свидетельство"}: {d.observation.envelopeReference} / {d.observation.eventReference}</p>}
      {!d.revoked&&<><a href={"#buyer-document/"+d.deliveryId+"/"+d.documentVersion} target="_blank" rel="noreferrer">Ссылка получателю</a>{" "}
        <Button variant="secondary" disabled={busy} onClick={()=>void deliveryMutation.runIntent(()=>prepareMutation(api.documents.changeDocumentDelivery,{
          deliveryId:d.deliveryId,action:DocumentDeliveryAction.REVOKE,precondition:{idempotencyKey:deliveryMutation.key,expectedVersion:d.version}},d.deliveryId),refresh)}>Отозвать доступ</Button></>}
      {open(d.signatureState)&&<>
        <Button variant="secondary" disabled={busy} onClick={()=>{setSelectedId(d.deliveryId);setEnvelope(d.observation?.envelopeReference??"");setEventRef("");deliveryMutation.changed();}}>Записать свидетельство</Button>
        <Button variant="secondary" disabled={busy} onClick={()=>void deliveryMutation.runIntent(()=>prepareMutation(api.documents.changeDocumentDelivery,{
          deliveryId:d.deliveryId,action:DocumentDeliveryAction.CANCEL_SIGNATURE,precondition:{idempotencyKey:deliveryMutation.key,expectedVersion:d.version}},d.deliveryId),refresh)}>Отменить запрос подписи</Button>
        {Number(d.expiresAtUnixMillis)<=Date.now()&&<Button variant="secondary" disabled={busy} onClick={()=>void deliveryMutation.runIntent(()=>prepareMutation(api.documents.changeDocumentDelivery,{
          deliveryId:d.deliveryId,action:DocumentDeliveryAction.EXPIRE_SIGNATURE,precondition:{idempotencyKey:deliveryMutation.key,expectedVersion:d.version}},d.deliveryId),refresh)}>Зафиксировать истечение</Button>}
      </>}
    </article>)}
    <Paging next={list.data?.pageInfo?.nextPageToken??""} busy={list.busy} onFirst={()=>setCursor("")} onNext={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}/>
    {selected&&open(selected.signatureState)&&<section>
      <h4>Ручное свидетельство для {selected.recipient}</h4>
      <p>Это запись сотрудника, а не проверенная электронная подпись провайдера.</p>
      <SelectField label="Состояние подписи" value={String(state)} onChange={e=>{setState(Number(e.target.value) as SignatureState);deliveryMutation.changed();}}>
        {observations.map(s=><option key={s} value={String(s)}>{signatureLabels[s]}</option>)}
      </SelectField>
      <TextField label="Номер конверта" value={envelope} onChange={e=>{setEnvelope(e.target.value);deliveryMutation.changed();}}/>
      <TextField label="Идентификатор свидетельства" value={eventRef} onChange={e=>{setEventRef(e.target.value);deliveryMutation.changed();}}/>
      <Button disabled={busy||!envelope.trim()||!eventRef.trim()||selected.observation?.origin===SignatureEvidenceOrigin.FIXTURE} onClick={()=>void deliveryMutation.runIntent(()=>prepareMutation(api.documents.changeDocumentDelivery,{
        deliveryId:selected.deliveryId,action:DocumentDeliveryAction.OBSERVE,observation:{state,origin:SignatureEvidenceOrigin.MANUAL,signer:selected.recipient,
          artifactSha256:selected.artifactSha256,envelopeReference:envelope.trim(),eventReference:eventRef.trim(),sequence:(selected.observation?.sequence??0n)+1n},
        precondition:{idempotencyKey:deliveryMutation.key,expectedVersion:selected.version}},selected.deliveryId),async()=>{setSelectedId("");await refresh();})}>Зафиксировать свидетельство</Button>
    </section>}
    <MutationNotice state={deliveryMutation}/>
    <h3>Политика оригинала</h3>
    {current&&<p>Версия политики {current.version.toString()} · {current.legalHold?"Правовое удержание":"Без удержания"} · {current.quarantined?"Карантин":"Без карантина"} · {current.reason}</p>}
    <Button variant="secondary" disabled={busy||policy.busy||policy.stale} onClick={()=>{setDraft({retain:current?.retainUntilUnixMillis?new Date(Number(current.retainUntilUnixMillis)).toISOString().slice(0,16):"",hold:current?.legalHold??false,quarantine:current?.quarantined??false,reason:""});policyMutation.changed();}}>Изменить политику оригинала</Button>
    {draft&&<section>
      <TextField label="Хранить до (UTC)" type="datetime-local" value={draft.retain} onChange={e=>setField({retain:e.target.value})}/>
      <label><input type="checkbox" checked={draft.hold} onChange={e=>setField({hold:e.target.checked})}/>Правовое удержание</label>
      <label><input type="checkbox" checked={draft.quarantine} onChange={e=>setField({quarantine:e.target.checked})}/>Карантин: запрет выдачи оригинала</label>
      <TextField label="Причина изменения политики" value={draft.reason} onChange={e=>setField({reason:e.target.value})}/>
      {shortensProtectedRetention&&<p role="alert">Нельзя сокращать срок хранения одновременно с включением или снятием правового удержания. Сначала сохраните изменение удержания без сокращения срока, затем измените срок отдельной операцией.</p>}
      <Button disabled={busy||!draft.reason.trim()||shortensProtectedRetention||!!(draft.retain&&!Number.isFinite(Date.parse(draft.retain+"Z")))} onClick={()=>void policyMutation.runIntent(()=>prepareMutation(api.documents.setDocumentArtifactPolicy,{
        documentId,documentVersion:document.version,...(draft.retain?{retainUntilUnixMillis:BigInt(Date.parse(draft.retain+"Z"))}:{}),legalHold:draft.hold,quarantined:draft.quarantine,
        reason:draft.reason.trim(),precondition:{idempotencyKey:policyMutation.key,...(current?{expectedVersion:current.version}:{})}},documentId),
        async()=>{setDraft(undefined);await refresh();})}>Сохранить политику</Button>
    </section>}
    <MutationNotice state={policyMutation}/>
  </section>;
}
