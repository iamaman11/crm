import {useCallback,useState} from "react";
import {Button,Card,RecordPanel,RecordActions,FeedbackPanel,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {api,field,timestamp,dateText} from "./api";
import {RawPayloadPolicy,EnrichmentDraftStatusFilter,EnrichmentAuthorizationStatus,EnrichmentResponseClass,EnrichmentReviewKind} from "@ultimate-crm/client/cloudflare";
import {enumValue,boundedInt} from "./enumFields";
import {PartyPicker} from "./Pickers";
import {partyHref} from "./routes";
import {useQuery,useReadAction,useMutation,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
function authorizationStatusText(status:EnrichmentAuthorizationStatus):string {
  switch(status){
    case EnrichmentAuthorizationStatus.NOT_RECORDED:return "Разрешение субъекта не зафиксировано.";
    case EnrichmentAuthorizationStatus.CURRENT:return "Подтверждение субъекта актуально на момент проверки.";
    case EnrichmentAuthorizationStatus.REQUEST_CLOSED:return "Текущее состояние задания не допускает новой отправки.";
    case EnrichmentAuthorizationStatus.WINDOW_ELAPSED:return "Срок исполнения задания истёк.";
    case EnrichmentAuthorizationStatus.CONTACT_CHANGED:return "Версия подтверждённого контакта изменилась; необходимо новое разрешение.";
    case EnrichmentAuthorizationStatus.SUBJECT_PROOF_INVALID:return "Подтверждение принадлежности контакта больше не действует.";
    default:return "Действительность разрешения не установлена.";
  }
}
function requestStatusText(status:string):string {
  switch(status){
    case "created":return "Ожидает проверки основания";
    case "queued":return "Разрешено субъектом; ожидает исполнения";
    case "dispatched":return "Подготовлена попытка отправки";
    case "suggestions_materialized":return "Ответ и предложения сохранены";
    case "failed_retryable":return "Ошибка; возможна повторная попытка";
    case "failed_terminal":return "Окончательная ошибка";
    case "cancelled":return "Отменено";
    case "expired":return "Истекло";
    default:return "Неизвестный статус";
  }
}
function responseClassText(status:EnrichmentResponseClass):string {
  switch(status){
    case EnrichmentResponseClass.SUCCESS:return "Получены предложения";
    case EnrichmentResponseClass.NO_MATCH:return "Совпадений нет";
    case EnrichmentResponseClass.RETRYABLE_FAILURE:return "Временная ошибка";
    case EnrichmentResponseClass.TERMINAL_FAILURE:return "Окончательная ошибка";
    default:return "Неизвестный результат";
  }
}
export function EnrichmentScreen({initialPartyId=""}:{initialPartyId?:string}={}) {
  const [profileCursor,setProfileCursor]=useState("");
  const [mappingCursor,setMappingCursor]=useState("");
  const profiles=useQuery(useCallback((signal:AbortSignal)=>api.enrichment.listProviderProfiles({page:{pageSize:25,pageToken:profileCursor}},{signal}),[profileCursor]));
  const mappings=useQuery(useCallback((signal:AbortSignal)=>api.enrichment.listMappings({page:{pageSize:25,pageToken:mappingCursor}},{signal}),[mappingCursor]));
  const [draftCursor,setDraftCursor]=useState("");
  const [draftParty,setDraftParty]=useState(initialPartyId);
  const [draftStatus,setDraftStatus]=useState<EnrichmentDraftStatusFilter>(EnrichmentDraftStatusFilter.UNSPECIFIED);
  const drafts=useQuery(useCallback((signal:AbortSignal)=>api.enrichment.listEnrichmentDrafts({
    partyId:draftParty,status:draftStatus,page:{pageSize:25,pageToken:draftCursor}
  },{signal}),[draftCursor,draftStatus,draftParty]));
  const draftReview=useReadAction<{requestId:string;result:Awaited<ReturnType<typeof api.enrichment.getEnrichmentDraft>>}>();
  const draftMutation=useMutation({
    storageKey:"crm.enrichment.draft.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.enrichment.getEnrichmentDraft({enrichmentRequestId:"",receiptIdempotencyKey:marker.key},{signal});
      return result.draft&&(result.draft.partyId===marker.resourceId||result.draft.requestId===marker.resourceId)?result.confirmedMutation:undefined;
    },
    refresh:drafts.reload
  });
  const suggestionMutation=useMutation({
    storageKey:"crm.enrichment.review.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.enrichment.getEnrichmentDraft({
        enrichmentRequestId:marker.resourceId,reviewReceiptIdempotencyKey:marker.key
      },{signal});
      return result.draft?.requestId===marker.resourceId&&result.confirmedReview?result.confirmedReviewMutation:undefined;
    },
    refresh:drafts.reload
  });
  const applicationMutation=useMutation({
    storageKey:"crm.enrichment.application.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.enrichment.getEnrichmentDraft({
        enrichmentRequestId:marker.resourceId,applicationReceiptIdempotencyKey:marker.key
      },{signal});
      return result.draft?.requestId===marker.resourceId&&result.confirmedApplication?result.confirmedApplicationMutation:undefined;
    },
    refresh:drafts.reload
  });
  const executionMutation=useMutation({
    storageKey:"crm.enrichment.execution.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.enrichment.getEnrichmentDraft({
        enrichmentRequestId:marker.resourceId,executionReceiptIdempotencyKey:marker.key
      },{signal});
      return result.draft?.requestId===marker.resourceId?result.confirmedExecutionMutation:undefined;
    },
    refresh:drafts.reload
  });
  const requestPreview=useReadAction<Awaited<ReturnType<typeof api.enrichment.previewEnrichment>>>();
  const profileDetail=useReadAction<Awaited<ReturnType<typeof api.enrichment.getProviderProfile>>>();
  const mappingDetail=useReadAction<Awaited<ReturnType<typeof api.enrichment.getMapping>>>();
  const profileMutation=useMutation({
    storageKey:"crm.enrichment.profile.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.enrichment.getProviderProfile({
        profileVersionId:"",receiptIdempotencyKey:marker.key
      },{signal});
      return result.profile?.providerKey===marker.resourceId?result.confirmedMutation:undefined;
    },
    refresh:profiles.reload
  });
  const mappingMutation=useMutation({
    storageKey:"crm.enrichment.mapping.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.enrichment.getMapping({
        mappingVersionId:"",receiptIdempotencyKey:marker.key
      },{signal});
      return result.mapping?.mappingKey===marker.resourceId?result.confirmedMutation:undefined;
    },
    refresh:mappings.reload
  });
  const [publishMode,setPublishMode]=useState<"profile"|"mapping"|null>(null);
  const [detailMode,setDetailMode]=useState<"profile"|"mapping"|null>(null);
  return <>
    <PageHeader title="Обогащение данных" description="Настройки, задания, сравнение предложений и применение подтверждённых изменений. Внешний провайдер пока не подключён." actions={<RecordActions><Button disabled={profileMutation.busy||profileMutation.pending} onClick={()=>{setPublishMode("profile");profileMutation.changed();}}>Новый профиль</Button><Button variant="secondary" disabled={mappingMutation.busy||mappingMutation.pending} onClick={()=>{setPublishMode("mapping");mappingMutation.changed();}}>Новое сопоставление</Button></RecordActions>}/>
    {initialPartyId&&<p><a href={partyHref(initialPartyId)}>К карточке участника</a></p>}
    <Card title="Предварительная проверка задания">
      <form onSubmit={e=>{
        e.preventDefault();const data=new FormData(e.currentTarget);
        draftMutation.changed();
        void requestPreview.run(async signal=>{
          const partyId=field(data,"partyId");
          const party=(await api.partyRecords.getParty({partyId},{signal})).party;
          if(!party)throw Error("Участник не найден");
          return api.enrichment.previewEnrichment({
            partyId,expectedPartyVersion:party.version,
            providerProfileVersionId:field(data,"profile"),mappingVersionId:field(data,"mapping"),
            purposeCode:field(data,"purpose")
          },{signal});
        });
      }}><FormGrid>
        <PartyPicker initialPartyId={initialPartyId}/>
        <SelectField label="Версия профиля" name="profile" required defaultValue="">
          <option value="">Выберите профиль из текущей страницы</option>
          {profiles.data?.profiles.map(p=><option key={p.profileVersionId} value={p.profileVersionId}>{p.providerKey} · {p.profileVersionId}</option>)}
        </SelectField>
        <SelectField label="Версия сопоставления" name="mapping" required defaultValue="">
          <option value="">Выберите сопоставление из текущей страницы</option>
          {mappings.data?.mappings.map(m=><option key={m.mappingVersionId} value={m.mappingVersionId}>{m.mappingKey} · {m.mappingVersionId}</option>)}
        </SelectField>
        <TextField name="purpose" label="Цель обработки" defaultValue="customer_profile_enrichment" required/>
      </FormGrid><Button type="submit" disabled={requestPreview.busy}>Проверить</Button></form>
      {requestPreview.error&&<FeedbackPanel tone="danger" title={requestPreview.error}/>}
      {requestPreview.data&&<div>
        <p><a href={partyHref(requestPreview.data.partyId)}>Исходная карточка</a> · версия {requestPreview.data.currentPartyVersion.toString()} · поле {requestPreview.data.targetField}</p>
        <p>{requestPreview.data.configurationReady?"Версии и настройки согласованы на момент проверки.":"Настройки или исходная запись требуют исправления."}</p>
        <ul>{requestPreview.data.configurationBlockers.map(code=><li key={code}>{({
          party_version_changed:"Изменилась версия участника",mapping_profile_mismatch:"Сопоставление принадлежит другому профилю",
          target_field_not_supported:"Поле не поддерживается профилем",provider_profile_not_effective:"Профиль не действует",
          purpose_not_permitted_by_profile:"Цель не разрешена профилем",governed_identity_review_required:"Требуется проверка канонической записи",privacy_processing_restricted:"Действует ограничение обработки персональных данных"
        } as Record<string,string>)[code]??code}</li>)}</ul>
        <p>Без разрешения субъекта можно сохранить локальный черновик. Отправка провайдеру недоступна.</p>
        <Button disabled={!requestPreview.data.configurationReady||requestPreview.busy||draftMutation.busy||draftMutation.pending}
          onClick={()=>void draftMutation.runIntent(()=>{
            const v=requestPreview.data!;
            return prepareMutation(api.enrichment.createEnrichmentDraft,{
              target:{partyId:v.partyId,expectedPartyVersion:v.currentPartyVersion,
                providerProfileVersionId:v.providerProfileVersionId,mappingVersionId:v.mappingVersionId,purposeCode:v.purposeCode},
              precondition:{idempotencyKey:draftMutation.key}
            },v.partyId);
          },drafts.reload)}>Сохранить черновик задания</Button>
        <form onSubmit={e=>{
          e.preventDefault();const data=new FormData(e.currentTarget);
          const v=requestPreview.data!;
          draftMutation.changed();
          void draftMutation.runIntent(()=>prepareMutation(api.enrichment.createOwnEnrichment,{
            target:{partyId:v.partyId,expectedPartyVersion:v.currentPartyVersion,
              providerProfileVersionId:v.providerProfileVersionId,mappingVersionId:v.mappingVersionId,purposeCode:v.purposeCode},
            verifiedContactPointId:field(data,"verifiedContactPointId"),affirmativeAuthorization:data.get("authorization")==="on",
            precondition:{idempotencyKey:draftMutation.key}
          },v.partyId),drafts.reload);
        }}>
          <FormGrid>
            <TextField name="verifiedContactPointId" label="ID моего проверенного email ContactPoint" required/>
            <label><input type="checkbox" name="authorization" required/> Разрешаю обработку моей записи для указанной цели, профиля и сопоставления. Передача провайдеру сейчас не выполняется.</label>
          </FormGrid>
          <Button type="submit" disabled={!requestPreview.data.configurationReady||requestPreview.busy||draftMutation.busy||draftMutation.pending}>Создать разрешённое мной задание</Button>
        </form>
      </div>}
    </Card>
    <Card title="Черновики заданий"><QueryNotice query={drafts}/>
      <PartyPicker label="Участник задания" required={false} value={draftParty} onSelect={id=>{setDraftParty(id);setDraftCursor("");}}/>
      <SelectField label="Статус черновика" value={draftStatus} onChange={e=>{
        setDraftStatus(enumValue(e.target.value,[EnrichmentDraftStatusFilter.UNSPECIFIED,EnrichmentDraftStatusFilter.CREATED,
          EnrichmentDraftStatusFilter.CANCELLED,EnrichmentDraftStatusFilter.EXPIRED,EnrichmentDraftStatusFilter.QUEUED,
          EnrichmentDraftStatusFilter.DISPATCHED,EnrichmentDraftStatusFilter.SUGGESTIONS_MATERIALIZED,
          EnrichmentDraftStatusFilter.FAILED_RETRYABLE,EnrichmentDraftStatusFilter.FAILED_TERMINAL],"Статус черновика"));setDraftCursor("");
      }}>
        <option value={EnrichmentDraftStatusFilter.UNSPECIFIED}>Все</option>
        <option value={EnrichmentDraftStatusFilter.CREATED}>Ожидает проверки</option>
        <option value={EnrichmentDraftStatusFilter.QUEUED}>Разрешено субъектом</option>
        <option value={EnrichmentDraftStatusFilter.CANCELLED}>Отменено</option>
        <option value={EnrichmentDraftStatusFilter.EXPIRED}>Истекло</option>
        <option value={EnrichmentDraftStatusFilter.DISPATCHED}>Подготовлена попытка отправки</option>
        <option value={EnrichmentDraftStatusFilter.SUGGESTIONS_MATERIALIZED}>Ответ сохранён</option>
        <option value={EnrichmentDraftStatusFilter.FAILED_RETRYABLE}>Временная ошибка</option>
        <option value={EnrichmentDraftStatusFilter.FAILED_TERMINAL}>Окончательная ошибка</option>
      </SelectField>
      <MutationNotice state={draftMutation}/>
      <MutationNotice state={suggestionMutation}/>
      <MutationNotice state={applicationMutation}/>
      <MutationNotice state={executionMutation}/>
      {draftReview.error&&<FeedbackPanel tone="danger" title={draftReview.error}/>}
      {drafts.data?.drafts.map(d=><article key={d.requestId} aria-label={"Задание "+d.requestId}>
        <p><a href={partyHref(d.partyId)}>Участник</a> · {d.purposeCode} · {requestStatusText(d.status)} · версия {d.version.toString()}</p>
        <p>{d.requestId} · {d.mappingVersionId}</p>
        <p>Срок действия: {dateText(d.expiresAt)} · исходная версия участника {d.partyVersion.toString()}</p>
        {d.ownAuthorizationRecorded&&<p>Зафиксировано разрешение субъекта на это задание. Это не подтверждение передачи или получения ответа провайдера.</p>}
        <Button variant="secondary" disabled={draftReview.busy} onClick={()=>void draftReview.run(async signal=>({
            requestId:d.requestId,result:await api.enrichment.getEnrichmentDraft({
              enrichmentRequestId:d.requestId
            },{signal})
          }))}>Перепроверить исходные данные</Button>
          {draftReview.data?.requestId===d.requestId&&draftReview.data.result.authorizationCheck&&<div>
            <p>{draftReview.data.result.authorizationCheck.configurationBlockers.length===0?"Исходные версии актуальны.":"Исходные версии или настройки изменились."}</p>
            <p>{authorizationStatusText(draftReview.data.result.authorizationCheck.status)}</p>
            <p>Проверено: {dateText(draftReview.data.result.authorizationCheck.evaluatedAt)}. Это не разрешение на отправку провайдеру.</p>
            <ul>{draftReview.data.result.authorizationCheck.configurationBlockers.map(code=><li key={code}>{code==="party_version_changed"?"Изменилась версия участника":code==="provider_profile_not_effective"?"Профиль не действует":code==="privacy_processing_restricted"?"Действует ограничение обработки персональных данных":code}</li>)}</ul>
          </div>}
        {draftReview.data?.requestId===d.requestId&&["queued","dispatched","failed_retryable"].includes(d.status)&&(()=>{
          const current=draftReview.data.result.draft;
          const check=draftReview.data.result.authorizationCheck;
          if(!current?.providerExecutionAvailable)return <p>Подключённого адаптера нет. Отправка не выполняется.</p>;
          return <Button disabled={executionMutation.busy||executionMutation.pending||draftMutation.busy||draftMutation.pending||
            current.version!==d.version||check?.status!==EnrichmentAuthorizationStatus.CURRENT||(check?.configurationBlockers.length??1)!==0}
            onClick={()=>{executionMutation.changed();void executionMutation.runIntent(()=>prepareMutation(api.enrichment.executeEnrichment,{
              enrichmentRequestId:d.requestId,expectedRequestVersion:current.version,expectedRetryGeneration:current.retryGeneration,
              precondition:{idempotencyKey:executionMutation.key}
            },d.requestId),async()=>{await drafts.reload();await draftReview.run(async signal=>({requestId:d.requestId,result:await api.enrichment.getEnrichmentDraft({enrichmentRequestId:d.requestId},{signal})}));});}}>
            {d.status==="dispatched"?"Возобновить попытку":d.status==="failed_retryable"?"Повторить отправку":"Выполнить задание"}
          </Button>;
        })()}
        {draftReview.data?.requestId===d.requestId&&draftReview.data.result.responseEvidence&&(()=>{
          const evidence=draftReview.data.result.responseEvidence;
          return <div aria-label="Сохранённый ответ">
            <p>{responseClassText(evidence.responseClass)} · {dateText(evidence.retrievedAt)}</p>
            <p>Квитанция: {evidence.providerReceiptId} · попытка {evidence.retryGeneration}</p>
            <p>Текущее имя: {evidence.currentDisplayName} · версия {evidence.currentPartyVersion.toString()}</p>
            {!evidence.targetVersionMatches&&<p>Исходная версия изменилась. Автоматическое применение невозможно.</p>}
            {evidence.suggestions.map(s=><div key={s.suggestionId}>
              <p>Предложение: {s.privacyMinimized?"Значение удалено по обращению о данных":s.proposedDisplayName}</p>
              {!s.privacyMinimized&&<>
                <p>Источник: профиль провайдера {s.providerProfileVersionId||"Не установлен"} · наблюдение: {dateText(s.observedAt)}</p>
                <p>Зафиксированная цель: {s.purposeCode||"Не установлена"} · основание: {s.legalBasisCode||"Не установлено"} · разрешённое использование: {s.permittedUseClass||"Не установлено"}</p>
                <p>Исторические сведения о разрешении не означают разрешение на новую обработку.</p>
              </>}
              <p>Лицензия: {s.licenseId}{s.confidenceBasisPoints!==undefined&&` · уверенность ${s.confidenceBasisPoints/100}%`}</p>
              <p>{s.fresh?"Актуально":"Не актуально"} · срок актуальности: {dateText(s.freshUntil)}</p>
              {s.review&&<p>{s.review.kind===EnrichmentReviewKind.ACCEPTED?"Принято сотрудником":"Отклонено"} · версия решения {s.review.version.toString()} · {dateText(s.review.decidedAt)}{!s.review.effective?" · срок решения истёк":""}</p>}
              {s.application&&<p>Применено к участнику · версия {s.application.resultingPartyVersion.toString()} · {dateText(s.application.appliedAt)}</p>}
              {d.status==="suggestions_materialized"&&!s.application&&!s.privacyMinimized&&<RecordActions>
                <Button variant="secondary" disabled={applicationMutation.busy||applicationMutation.pending||suggestionMutation.busy||suggestionMutation.pending||!s.fresh||!evidence.targetVersionMatches||
                  draftReview.data?.result.authorizationCheck?.status!==EnrichmentAuthorizationStatus.CURRENT||
                  (draftReview.data?.result.authorizationCheck?.configurationBlockers.length??1)!==0}
                  onClick={()=>{suggestionMutation.changed();void suggestionMutation.runIntent(()=>prepareMutation(api.enrichment.reviewEnrichmentSuggestion,{
                    enrichmentRequestId:d.requestId,suggestionId:s.suggestionId,kind:EnrichmentReviewKind.ACCEPTED,
                    expectedRequestVersion:d.version,precondition:{expectedVersion:s.review?.version,idempotencyKey:suggestionMutation.key}
                  },d.requestId),()=>draftReview.run(async signal=>({requestId:d.requestId,result:await api.enrichment.getEnrichmentDraft({enrichmentRequestId:d.requestId},{signal})})));}}>Принять предложение</Button>
                <Button variant="secondary" disabled={applicationMutation.busy||applicationMutation.pending||suggestionMutation.busy||suggestionMutation.pending||!s.expiresAt||Number(s.expiresAt.seconds)*1000+s.expiresAt.nanos/1000000<=Date.now()}
                  onClick={()=>{suggestionMutation.changed();void suggestionMutation.runIntent(()=>prepareMutation(api.enrichment.reviewEnrichmentSuggestion,{
                    enrichmentRequestId:d.requestId,suggestionId:s.suggestionId,kind:EnrichmentReviewKind.REJECTED,
                    expectedRequestVersion:d.version,precondition:{expectedVersion:s.review?.version,idempotencyKey:suggestionMutation.key}
                  },d.requestId),()=>draftReview.run(async signal=>({requestId:d.requestId,result:await api.enrichment.getEnrichmentDraft({enrichmentRequestId:d.requestId},{signal})})));}}>Отклонить предложение</Button>
                {s.review?.kind===EnrichmentReviewKind.ACCEPTED&&<Button disabled={applicationMutation.busy||applicationMutation.pending||suggestionMutation.busy||suggestionMutation.pending||
                  !s.review.effective||!s.fresh||!evidence.targetVersionMatches||
                  draftReview.data?.result.authorizationCheck?.status!==EnrichmentAuthorizationStatus.CURRENT||
                  (draftReview.data?.result.authorizationCheck?.configurationBlockers.length??1)!==0}
                  onClick={()=>{
                    const review=s.review;if(!review)return;
                    applicationMutation.changed();void applicationMutation.runIntent(()=>prepareMutation(api.enrichment.applyEnrichmentSuggestion,{
                      enrichmentRequestId:d.requestId,suggestionId:s.suggestionId,decisionId:review.decisionId,
                      expectedRequestVersion:d.version,expectedReviewVersion:review.version,precondition:{idempotencyKey:applicationMutation.key}
                    },d.requestId),()=>draftReview.run(async signal=>({requestId:d.requestId,result:await api.enrichment.getEnrichmentDraft({enrichmentRequestId:d.requestId},{signal})})));
                  }}>Применить к участнику</Button>}
              </RecordActions>}
            </div>)}
            <p>Сравнение не изменяет данные участника.</p>
            <p>Решение сохраняется отдельно. Принятие предложения не изменяет имя участника.</p>
          </div>;
        })()}
        {(d.status==="created"||d.status==="queued")&&<>
          <Button variant="secondary" disabled={draftMutation.busy||draftMutation.pending}
            onClick={()=>{draftMutation.changed();void draftMutation.runIntent(()=>prepareMutation(api.enrichment.cancelEnrichmentDraft,{
              enrichmentRequestId:d.requestId,precondition:{expectedVersion:d.version,idempotencyKey:draftMutation.key}
            },d.requestId),drafts.reload);}}>Отменить черновик</Button>
          {d.expiresAt&&Number(d.expiresAt.seconds)*1000+d.expiresAt.nanos/1000000<=Date.now()&&
            <Button variant="secondary" disabled={draftMutation.busy||draftMutation.pending}
              onClick={()=>{draftMutation.changed();void draftMutation.runIntent(()=>prepareMutation(api.enrichment.expireEnrichmentDraft,{
                enrichmentRequestId:d.requestId,precondition:{expectedVersion:d.version,idempotencyKey:draftMutation.key}
              },d.requestId),drafts.reload);}}>Закрыть истёкший черновик</Button>}
        </>}
      </article>)}
      <Paging next={drafts.data?.pageInfo?.nextPageToken??""} busy={drafts.busy} onFirst={()=>setDraftCursor("")} onNext={()=>setDraftCursor(drafts.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    <Card title="Профили провайдеров"><QueryNotice query={profiles}/>
      {profiles.data?.profiles.map(p=><p key={p.profileVersionId}>
        <Button variant="secondary" onClick={()=>{setDetailMode("profile");void profileDetail.run(signal=>api.enrichment.getProviderProfile({profileVersionId:p.profileVersionId},{signal}));}}>{p.providerKey} · {p.adapterContractVersion}</Button>
      </p>)}
      <Paging next={profiles.data?.pageInfo?.nextPageToken??""} busy={profiles.busy} onFirst={()=>setProfileCursor("")} onNext={()=>setProfileCursor(profiles.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
    <RecordPanel open={detailMode==="profile"} title="Профиль провайдера" onClose={()=>setDetailMode(null)}>
      {profileDetail.busy&&<p role="status">Загрузка…</p>}
      {profileDetail.error&&<FeedbackPanel tone="danger" title={profileDetail.error}/>}
      {profileDetail.data?.profile&&<><p>ID: {profileDetail.data.profile.profileVersionId}</p>
        <p>Лицензия: {profileDetail.data.profile.licenseId}; регион: {profileDetail.data.profile.residencyRegion}; хранение: {profileDetail.data.profile.retentionDays} дней.</p></>}
    </RecordPanel>
    <RecordPanel open={publishMode==="profile"} title="Опубликовать профиль" onClose={()=>{if(!profileMutation.busy&&!profileMutation.pending)setPublishMode(null);}}><form onChange={profileMutation.changed} onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget);
      void profileMutation.runIntent(()=>{
        const effectiveAt=timestamp(field(data,"effective"));
        if(!effectiveAt)throw Error("Укажите начало действия");
        const expiresAt=timestamp(field(data,"expires"));
        const providerKey=field(data,"provider");
        return prepareMutation(api.enrichment.publishProviderProfile,{
          providerKey,adapterKind:field(data,"adapter"),adapterContractVersion:field(data,"version"),
          purposeCodes:field(data,"purposes").split(",").map(x=>x.trim()).filter(Boolean),
          licenseId:field(data,"license"),permittedUseClass:field(data,"use"),residencyRegion:field(data,"region"),
          retentionDays:boundedInt(field(data,"retention"),0,3650,"Срок хранения"),rawPayloadPolicy:enumValue(field(data,"raw"),[RawPayloadPolicy.DIGEST_ONLY,RawPayloadPolicy.GOVERNED_PROTECTED_EVIDENCE],"Политика исходных данных"),
          credentialHandleAliases:field(data,"handles").split(",").map(x=>x.trim()).filter(Boolean),
          effectiveAt,...(expiresAt?{expiresAt}:{}),precondition:{idempotencyKey:profileMutation.key}
        },providerKey);
      },async()=>{setPublishMode(null);await profiles.reload();});
    }}><FormGrid>
      <TextField label="Ключ провайдера" name="provider" defaultValue="company_registry" required/>
      <TextField label="Вид адаптера" name="adapter" defaultValue="registry_http_v1" required/>
      <TextField label="Версия контракта адаптера" name="version" defaultValue="1.0.0" required/>
      <TextField label="Цели через запятую" name="purposes" defaultValue="customer_profile_enrichment" required/>
      <TextField label="Лицензия" name="license" required/>
      <TextField label="Класс разрешённого использования" name="use" defaultValue="customer_master_review" required/>
      <TextField label="Регион хранения" name="region" defaultValue="eu" required/>
      <TextField label="Срок хранения, дней" name="retention" type="number" min="0" max="3650" defaultValue="30" required/>
      <SelectField label="Исходные данные" name="raw" defaultValue="1"><option value={RawPayloadPolicy.DIGEST_ONLY}>Только хеш</option><option value={RawPayloadPolicy.GOVERNED_PROTECTED_EVIDENCE}>Защищённое доказательство</option></SelectField>
      <TextField label="Имена ссылок на учётные данные (не секреты)" name="handles"/>
      <TextField label="Начало действия" name="effective" type="datetime-local" step="1" required/>
      <TextField label="Окончание действия" name="expires" type="datetime-local" step="1"/>
    </FormGrid><Button type="submit" disabled={profileMutation.busy||profileMutation.pending}>Опубликовать профиль</Button></form><MutationNotice state={profileMutation}/></RecordPanel>
    {publishMode!=="profile"&&<MutationNotice state={profileMutation}/>}
    <Card title="Сопоставления"><QueryNotice query={mappings}/>
      {mappings.data?.mappings.map(m=><p key={m.mappingVersionId}><Button variant="secondary"
        onClick={()=>{setDetailMode("mapping");void mappingDetail.run(signal=>api.enrichment.getMapping({mappingVersionId:m.mappingVersionId},{signal}));}}>{m.mappingKey}</Button></p>)}
      <Paging next={mappings.data?.pageInfo?.nextPageToken??""} busy={mappings.busy} onFirst={()=>setMappingCursor("")} onNext={()=>setMappingCursor(mappings.data?.pageInfo?.nextPageToken??"")}/>
      </Card>
    <RecordPanel open={detailMode==="mapping"} title="Сопоставление" onClose={()=>setDetailMode(null)}>
      {mappingDetail.busy&&<p role="status">Загрузка…</p>}
      {mappingDetail.error&&<FeedbackPanel tone="danger" title={mappingDetail.error}/>}
      {mappingDetail.data?.mapping&&<p>ID: {mappingDetail.data.mapping.mappingVersionId}; поле: {mappingDetail.data.mapping.providerResponseFieldPath}; профиль: {mappingDetail.data.mapping.providerProfileVersionId}</p>}
    </RecordPanel>
    <RecordPanel open={publishMode==="mapping"} title="Опубликовать сопоставление" onClose={()=>{if(!mappingMutation.busy&&!mappingMutation.pending)setPublishMode(null);}}><form onChange={mappingMutation.changed} onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget);
      const mappingKey=field(data,"key");
      void mappingMutation.runIntent(()=>prepareMutation(api.enrichment.publishMapping,{
        mappingKey,providerProfileVersionId:field(data,"profile"),
        providerResponseFieldPath:field(data,"path"),maximumSuggestionsPerResponse:boundedInt(field(data,"maximum"),1,32,"Максимум предложений"),
        confidenceRequired:data.get("confidence")==="on",precondition:{idempotencyKey:mappingMutation.key}
      },mappingKey),async()=>{setPublishMode(null);await mappings.reload();});
    }}><FormGrid>
      <TextField label="Ключ сопоставления" name="key" defaultValue="party_display_name" required/>
      <SelectField label="Версия профиля" name="profile" required defaultValue="">
        <option value="">Выберите профиль из текущей страницы</option>
        {profiles.data?.profiles.map(p=><option value={p.profileVersionId} key={p.profileVersionId}>{p.providerKey} · {p.profileVersionId}</option>)}
      </SelectField>
      <TextField label="Поле ответа провайдера" name="path" defaultValue="organization.legal_name" required/>
      <TextField label="Максимум предложений" name="maximum" type="number" min="1" max="32" defaultValue="1" required/>
      <TextField label="Требовать оценку уверенности" name="confidence" type="checkbox" defaultChecked/>
    </FormGrid><Button type="submit" disabled={mappingMutation.busy||mappingMutation.pending}>Опубликовать сопоставление</Button></form><MutationNotice state={mappingMutation}/></RecordPanel>
    {publishMode!=="mapping"&&<MutationNotice state={mappingMutation}/>}
  </>;
}
