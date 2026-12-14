import {useCallback,useEffect,useState} from "react";
import {Button,Card,RecordPanel,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {ContactPointPicker,PartyPicker} from "./Pickers";
import {partyHref} from "./routes";
import {downloadCsv,downloadExportJob} from "./downloadCsv";
import type {PrivacyCase} from "@ultimate-crm/client/cloudflare";
import {api,newId} from "./api";
import {PrivacyCaseKind,PrivacyCaseStatus,PartyExportKind,PartyExportJobStatus,MemberRole,PrivacyScopeAdvisoryAction,PrivacyRestrictionScope,serializePrivacyContactDisclosure,serializePrivacyConsentDisclosure} from "@ultimate-crm/client/cloudflare";
import {enumValue} from "./enumFields";
import {useQuery,useMutation,useReadAction,prepareMutation,MutationNotice,QueryNotice,Paging} from "./hooks";
const kinds:Partial<Record<PrivacyCaseKind,string>>={
  [PrivacyCaseKind.UNSPECIFIED]:"Не указан",
  [PrivacyCaseKind.ACCESS]:"Доступ к данным",
  [PrivacyCaseKind.PORTABILITY_EXPORT]:"Переносимость данных",
  [PrivacyCaseKind.RESTRICT_PROCESSING]:"Ограничение обработки",
  [PrivacyCaseKind.ERASURE]:"Удаление данных",
};
const statuses:Partial<Record<PrivacyCaseStatus,string>>={
  [PrivacyCaseStatus.UNSPECIFIED]:"Не указан",
  [PrivacyCaseStatus.DRAFT]:"Черновик",
  [PrivacyCaseStatus.SUBMITTED]:"Подано",
  [PrivacyCaseStatus.SUBJECT_VERIFIED]:"Личность подтверждена",
  [PrivacyCaseStatus.SCOPING]:"Определение состава",
  [PrivacyCaseStatus.SCOPED]:"Состав определён",
  [PrivacyCaseStatus.PLANNED]:"Запланировано",
  [PrivacyCaseStatus.AWAITING_APPROVAL]:"Ожидание согласования",
  [PrivacyCaseStatus.EXECUTING]:"Исполнение",
  [PrivacyCaseStatus.CONVERGING]:"Согласование результатов",
  [PrivacyCaseStatus.RESCOPE_REQUIRED]:"Пересмотр состава",
  [PrivacyCaseStatus.FAILED_RETRYABLE]:"Повторяемая ошибка",
  [PrivacyCaseStatus.COMPLETED]:"Завершено",
  [PrivacyCaseStatus.PARTIALLY_COMPLETED]:"Частично завершено",
  [PrivacyCaseStatus.DENIED]:"Отказано",
  [PrivacyCaseStatus.CANCELLED]:"Отменено",
  [PrivacyCaseStatus.FAILED_TERMINAL]:"Окончательная ошибка",
};
const holdScopeOptions=[
  ["all","Все данные"],
  ["class:public","Класс: публичные"],
  ["class:internal","Класс: внутренние"],
  ["class:confidential","Класс: конфиденциальные"],
  ["class:restricted","Класс: ограниченного доступа"],
  ["class:personal","Класс: персональные"],
  ["class:sensitive_personal","Класс: чувствительные персональные"],
  ["class:biometric","Класс: биометрические"],
  ["class:financial","Класс: финансовые"],
  ["class:credential","Класс: учётные данные"],
  ...["crm.parties","crm.customer-accounts","crm.contact-points","crm.party-relationships","crm.consents",
    "crm.identity-resolution","crm.customer-data-operations","crm.data-quality","crm.customer-enrichment","crm.communications"].map(owner=>["owner:"+owner,"Владелец: "+owner])
];
const advisoryLabels:Partial<Record<PrivacyScopeAdvisoryAction,string>>={
  [PrivacyScopeAdvisoryAction.RETAIN]:"Сохранить",
  [PrivacyScopeAdvisoryAction.RESTRICT_ONLY]:"Ограничить обработку",
  [PrivacyScopeAdvisoryAction.ANONYMIZE]:"Обезличить",
  [PrivacyScopeAdvisoryAction.DELETE]:"Удалить",
  [PrivacyScopeAdvisoryAction.CRYPTO_SHRED]:"Уничтожить ключ",
  [PrivacyScopeAdvisoryAction.NO_OP_ALREADY_COMPLIANT]:"Изменений не требуется",
  [PrivacyScopeAdvisoryAction.BLOCKED]:"Исполнение недоступно"
};
const retentionReasonLabels:Record<string,string>={
  active_legal_hold:"Действующий Legal Hold запрещает уничтожение",
  mandatory_retention:"Обязательное сохранение доказательств",
  proposed_action_only:"Предложение не является разрешением на исполнение",
  planning_blocked:"Требуемый способ исполнения недоступен"
};
const evidenceLabels:Record<string,string>={
  destroyable_subject_data:"Данные субъекта",
  retain_minimized_evidence:"Сохраняемое минимальное доказательство",
  immutable_required_evidence:"Обязательное неизменяемое доказательство",
  derived_rebuildable_state:"Восстанавливаемая проекция",
  crypto_shreddable_data:"Данные с уничтожаемым ключом"
};
export function PrivacyScreen({initialPartyId=""}:{initialPartyId?:string}={}) {
  const [cursor,setCursor]=useState("");
  const [caseParty,setCaseParty]=useState(initialPartyId);
  const [holdParty,setHoldParty]=useState(initialPartyId);
  const [holdCursor,setHoldCursor]=useState("");
  const [holdId,setHoldId]=useState(newId);
  const holds=useQuery(useCallback(async(signal:AbortSignal)=>holdParty?
    api.privacy.listLegalHolds({partyId:holdParty,page:{pageSize:25,pageToken:holdCursor}},{signal}):undefined,
    [holdParty,holdCursor]));
  const holdMutation=useMutation({
    storageKey:"crm.privacy.hold.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.privacy.getLegalHold({
      holdId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:holds.reload
  });
  const [restrictionParty,setRestrictionParty]=useState(initialPartyId);
  const [restrictionCursor,setRestrictionCursor]=useState("");
  const [restrictionId,setRestrictionId]=useState(newId);
  const restrictions=useQuery(useCallback(async(signal:AbortSignal)=>restrictionParty?
    api.privacy.listCommunicationRestrictions({partyId:restrictionParty,page:{pageSize:25,pageToken:restrictionCursor}},{signal}):undefined,
    [restrictionParty,restrictionCursor]));
  const restrictionMutation=useMutation({
    storageKey:"crm.privacy.restriction.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.privacy.getCommunicationRestriction({
      restrictionId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:restrictions.reload
  });
  const [selected,setSelected]=useState<PrivacyCase>();
  const [verificationParty,setVerificationParty]=useState(initialPartyId);
  const [completion,setCompletion]=useState<Awaited<ReturnType<typeof api.privacy.getPrivacyCase>>["completion"]>();
  const [acceptPartial,setAcceptPartial]=useState(false);
  const planReview=useReadAction<Awaited<ReturnType<typeof api.privacy.getPrivacyPlan>>>();
  const [disclosureBusy,setDisclosureBusy]=useState(false);
  const [disclosureError,setDisclosureError]=useState("");
  const downloadContactDisclosure=async(caseId:string,caseVersion:bigint,planDigest:Uint8Array,contactPointId:string,sourceVersion:bigint)=>{
    setDisclosureBusy(true);setDisclosureError("");
    try{
      const response=await api.privacy.getPrivacyPlan({caseId,contactDisclosure:{
        contactPointId,expectedCaseVersion:caseVersion,planDigest
      }});
      const disclosure=response.contactDisclosure;
      if(!disclosure||disclosure.caseId!==caseId||disclosure.caseVersion!==caseVersion||
        disclosure.contactPoint?.contactPointId!==contactPointId||disclosure.contactPoint.version!==sourceVersion||
        disclosure.manifestDigest.length!==32||disclosure.planItemDigest.length!==32)
        throw Error("Полученная запись не соответствует утверждённому составу.");
      downloadCsv(new TextEncoder().encode(serializePrivacyContactDisclosure(disclosure)),
        "crm-privacy-contact-"+contactPointId+".json","application/json;charset=utf-8");
    }catch(error){setDisclosureError(api.describeError(error));}
    finally{setDisclosureBusy(false);}
  };
  const downloadConsentDisclosure=async(caseId:string,caseVersion:bigint,planDigest:Uint8Array,authorizationId:string,sourceVersion:bigint)=>{
    setDisclosureBusy(true);setDisclosureError("");
    try{
      const response=await api.privacy.getPrivacyPlan({caseId,consentDisclosure:{
        authorizationId,expectedCaseVersion:caseVersion,planDigest
      }});
      const disclosure=response.consentDisclosure;
      if(!disclosure||disclosure.caseId!==caseId||disclosure.caseVersion!==caseVersion||
        disclosure.authorization?.authorizationId!==authorizationId||disclosure.authorization.version!==sourceVersion||
        disclosure.manifestDigest.length!==32||disclosure.planItemDigest.length!==32)
        throw Error("Полученное согласие не соответствует утверждённому составу.");
      downloadCsv(new TextEncoder().encode(serializePrivacyConsentDisclosure(disclosure)),
        "crm-privacy-consent-"+authorizationId+".json","application/json;charset=utf-8");
    }catch(error){setDisclosureError(api.describeError(error));}
    finally{setDisclosureBusy(false);}
  };
  const privacyCommandKey=async(operation:string,caseId:string,caseVersion:bigint,planDigest:Uint8Array,target="")=>{
    const bytes=new TextEncoder().encode(JSON.stringify([operation,caseId,caseVersion.toString(),Array.from(planDigest),target]));
    const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
    return "privacy-"+Array.from(hash,value=>value.toString(16).padStart(2,"0")).join("");
  };
  const downloadDisclosureBundle=async(caseId:string,caseVersion:bigint,planDigest:Uint8Array)=>{
    setDisclosureBusy(true);setDisclosureError("");
    try{
      const idempotencyKey=await privacyCommandKey("save-export",caseId,caseVersion,planDigest);
      const file=await api.privacy.savePrivacyExport({caseId,planDigest,precondition:{expectedVersion:caseVersion,idempotencyKey}});
      if(!file.receipt?.originalRequestId||!file.fileId||file.contentSha256.length!==32||file.jsonBytes.length===0)
        throw Error("Сохранённый файл не подтверждён.");
      const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",new Uint8Array(file.jsonBytes)));
      if(!hash.every((value,index)=>value===file.contentSha256[index]))
        throw Error("Контрольная сумма файла не совпадает.");
      downloadCsv(file.jsonBytes,"crm-privacy-"+(file.unresolvedItemCount?"partial-":"")+caseId+".json","application/json;charset=utf-8");
    }catch(error){setDisclosureError(api.describeError(error));}
    finally{setDisclosureBusy(false);}
  };
  const [erasureBusy,setErasureBusy]=useState(false);
  const [erasureError,setErasureError]=useState("");
  const [erasureProgress,setErasureProgress]=useState<{completedTargets:number;remainingTargets:number}>();
  const runApprovedErasure=async(caseId:string,caseVersion:bigint,planDigest:Uint8Array)=>{
    setErasureBusy(true);setErasureError("");setErasureProgress(undefined);
    try{
      const plan=await api.privacy.getPrivacyPlan({caseId});
      if(plan.privacyCase?.caseId!==caseId||plan.privacyCase.version!==caseVersion||
        plan.privacyCase.status!==PrivacyCaseStatus.PLANNED||plan.approvedAtUnixNanos===undefined||
        plan.planDigest.length!==32||planDigest.length!==32||
        !plan.planDigest.every((value,index)=>value===planDigest[index]))
        throw Error("Утверждённый план изменился. Перечитайте обращение перед исполнением.");
      for(const target of plan.exportErasureTargets.filter(item=>!item.completed)){
        const idempotencyKey=await privacyCommandKey("erase-export",caseId,caseVersion,planDigest,target.fileId);
        await api.privacy.eraseApprovedPrivacyExport({caseId,fileId:target.fileId,planDigest,
          precondition:{expectedVersion:caseVersion,idempotencyKey}});
      }
      for(const target of plan.contactErasureTargets.filter(item=>!item.completed)){
        const idempotencyKey=await privacyCommandKey("erase-contact",caseId,caseVersion,planDigest,target.contactPointId);
        await api.privacy.eraseApprovedContactPoint({caseId,contactPointId:target.contactPointId,planDigest,
          precondition:{expectedVersion:caseVersion,idempotencyKey}});
      }
      const refreshed=await api.privacy.getPrivacyPlan({caseId});
      const targets=[...refreshed.contactErasureTargets,...refreshed.exportErasureTargets];
      const completedTargets=targets.filter(target=>target.completed).length;
      setErasureProgress({completedTargets,remainingTargets:targets.length-completedTargets});
    }catch(error){setErasureError(api.describeError(error));}
    finally{
      try{await planReview.run(signal=>api.privacy.getPrivacyPlan({caseId},{signal}));}
      finally{setErasureBusy(false);}
    }
  };
  const contactErasure=useMutation({
    storageKey:"crm.privacy.contact-erasure.pending.v2",
    lookup:async({resourceId,key},signal)=>(await api.privacy.getPrivacyPlan({
      caseId:resourceId,contactErasureReceiptIdempotencyKey:key
    },{signal})).confirmedContactErasure,
    refresh:async()=>{if(selected)await planReview.run(signal=>api.privacy.getPrivacyPlan({caseId:selected.caseId},{signal}));}
  });
  const member=useQuery(useCallback(async(signal:AbortSignal)=>(await api.members.getMyMembership({},{signal})).member,[]));
  const canWrite=!member.busy&&!member.stale&&!member.error&&member.data?.active===true&&member.data.role===MemberRole.ADMIN;
  const planCase=planReview.data?.privacyCase;
  const confirmedPlan=canWrite&&!planReview.busy&&!planReview.error&&selected&&planCase&&
    planCase.caseId===selected.caseId&&planCase.version===selected.version&&
    planCase.actionPlanId===selected.actionPlanId?planReview.data:undefined;
  const reviewCaseId=canWrite&&selected?.actionPlanId&&!completion?selected.caseId:"";
  const reviewVersion=selected?.version;
  const readPlan=planReview.run;
  useEffect(()=>{
    if(reviewCaseId)void readPlan(signal=>api.privacy.getPrivacyPlan({caseId:reviewCaseId},{signal}));
  },[reviewCaseId,reviewVersion,readPlan]);
  const [exportId,setExportId]=useState(newId);
  const [exportCursor,setExportCursor]=useState("");
  const [exportAction,setExportAction]=useState("");
  const [exportActionError,setExportActionError]=useState("");
  const [exportActionRefreshed,setExportActionRefreshed]=useState(false);
  const exportCaseId=canWrite&&selected?.subjectVerified&&
    (selected.kind===PrivacyCaseKind.ACCESS||selected.kind===PrivacyCaseKind.PORTABILITY_EXPORT)?selected.caseId:"";
  const caseExports=useQuery(useCallback(async(signal:AbortSignal)=>exportCaseId?
    api.dataExport.listPartyExportJobs({privacyCaseId:exportCaseId,page:{pageSize:25,pageToken:exportCursor}},{signal}):undefined,
    [exportCaseId,exportCursor]));
  const runCaseExportAction=async(jobId:string,action:"execute"|"cancel"|"download")=>{
    setExportAction(jobId);setExportActionError("");setExportActionRefreshed(false);
    try {
      if(action==="download")await downloadExportJob(jobId);
      else {
        const job=(await api.dataExport.getPartyExportJob({exportJobId:jobId})).exportJob;
        if(!job||job.privacyCaseId!==exportCaseId)throw Error("Задание не относится к открытому обращению.");
        const input={exportJobId:jobId,expectedVersion:job.version,precondition:{idempotencyKey:newId()}};
        if(action==="execute")await api.dataExport.startPartyExportExecution(input);
        else await api.dataExport.cancelPartyExportJob(input);
      }
    }catch(error){setExportActionError(api.describeError(error));}
    finally{
      try {await caseExports.reload();setExportActionRefreshed(true);}
      catch(error){setExportActionError(previous=>previous||api.describeError(error));}
      finally{setExportAction("");}
    }
  };
  const caseExportMutation=useMutation({
    storageKey:"crm.privacy.case-export.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.dataExport.getPartyExportJob({
      exportJobId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:caseExports.reload
  });
  const [caseRestrictionCursor,setCaseRestrictionCursor]=useState("");
  const [caseRestrictionId,setCaseRestrictionId]=useState(newId);
  const restrictionCaseId=selected?.kind===PrivacyCaseKind.RESTRICT_PROCESSING&&selected.subjectVerified?selected.caseId:"";
  const caseRestrictions=useQuery(useCallback(async(signal:AbortSignal)=>restrictionCaseId?
    api.privacy.listCommunicationRestrictions({privacyCaseId:restrictionCaseId,page:{pageSize:25,pageToken:caseRestrictionCursor}},{signal}):undefined,
    [restrictionCaseId,caseRestrictionCursor]));
  const caseRestrictionMutation=useMutation({
    storageKey:"crm.privacy.case-restriction.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.privacy.getCommunicationRestriction({
      restrictionId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await Promise.all([caseRestrictions.reload(),restrictions.reload()]);}
  });
  const [createOpen,setCreateOpen]=useState(false);
  const [draftKind,setDraftKind]=useState<PrivacyCaseKind>(PrivacyCaseKind.ACCESS);
  const [draftId,setDraftId]=useState(newId);
  const query=useQuery(useCallback((signal:AbortSignal)=>api.privacy.listPrivacyCases({
    verifiedPartyId:caseParty,page:{pageSize:25,pageToken:cursor}
  },{signal}),[cursor,caseParty]));
  const scope=useReadAction<Awaited<ReturnType<typeof api.privacy.previewOwnPrivacyScope>>>();
  const [captureId,setCaptureId]=useState(newId);
  const scopeCaseId=selected?.status===PrivacyCaseStatus.SUBJECT_VERIFIED?selected.caseId:"";
  // Scope evidence is an explicit own-subject action, not an automatic
  // request for every staff-visible case in the register.
  const capturedScope=useReadAction<Awaited<ReturnType<typeof api.privacy.getOwnPrivacyScopeCapture>>>();
  const loadCapture=async(resourceId:string)=>{
    const result=await capturedScope.run(signal=>api.privacy.getOwnPrivacyScopeCapture({captureId:resourceId},{signal}));
    if(!result?.capture)throw Error("Не удалось перечитать сохранённое наблюдение.");
  };
  const captureMutation=useMutation({
    storageKey:"crm.privacy.scope-capture.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.privacy.getOwnPrivacyScopeCapture({
      captureId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async({resourceId})=>{await loadCapture(resourceId);}
  });
  const [showCaptured,setShowCaptured]=useState(false);
  const capturePreview=capturedScope.data?.capture?.preview;
  const confirmedCapture=canWrite&&!capturedScope.busy&&!capturedScope.error&&selected&&capturePreview&&
    capturePreview.caseId===selected.caseId&&capturePreview.caseVersion===selected.version?capturedScope.data:undefined;
  const confirmedScope=canWrite&&!scope.busy&&!scope.error?scope.data:undefined;
  const displayedScope=showCaptured?confirmedCapture?.capture?.preview:confirmedScope;
  const mutation=useMutation({
    storageKey:"crm.privacy.pending.v1",
    lookup:async({resourceId,key},signal)=>(await api.privacy.getPrivacyCase({
      caseId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:query.reload
  });
  return <>
    <PageHeader title="Запросы о данных" description="Просмотр и выгрузка данных клиента, ограничение обработки, удаление и обезличивание. По каждому обращению видны выполненные действия и исключения." actions={canWrite?<Button disabled={mutation.busy||mutation.pending} onClick={()=>{setSelected(undefined);setDraftKind(PrivacyCaseKind.ACCESS);setCreateOpen(true);mutation.changed();}}>Новое обращение</Button>:undefined}/>
    <QueryNotice query={member}/>
    {!member.busy&&!member.error&&!member.stale&&member.data?.role===MemberRole.VIEWER&&<p role="status">Режим просмотра: доступны реестр и действующие ограничения. Изменение данных и исполнение обращений доступны администратору.</p>}
    {initialPartyId&&<p><a href={partyHref(initialPartyId)}>К карточке участника</a>. Ниже сохранение, ограничения и подтверждённые обращения исходной записи.</p>}
    <Card title="Обязательное сохранение данных (Legal Hold)">
      <p>Сохранение всего состава, класса или данных одного владельца до явного снятия. Ссылка на основание фиксирует заявление сотрудника, а не проверку внешнего документа.</p>
      <PartyPicker label="Участник для сохранения" value={holdParty} onSelect={id=>{setHoldParty(id);setHoldCursor("");setHoldId(newId());holdMutation.changed();}}/>
      {holdParty&&canWrite&&<form onChange={holdMutation.changed} onSubmit={e=>{
        e.preventDefault();const data=new FormData(e.currentTarget);
        const selection=String(data.get("holdScope")??"all");
        const scope=selection.startsWith("class:")?{case:"dataClass" as const,value:selection.slice(6)}:
          selection.startsWith("owner:")?{case:"ownerModuleId" as const,value:selection.slice(6)}:
          {case:"allCustomerData" as const,value:true};
        void holdMutation.runIntent(()=>prepareMutation(api.privacy.placeLegalHold,{
          holdId,partyId:holdParty,authorityReference:String(data.get("authority")??""),
          reasonCode:String(data.get("reason")??""),scope:{scope},precondition:{idempotencyKey:holdMutation.key}
        },holdId),async()=>{setHoldId(newId());await holds.reload();});
      }}><FormGrid>
        <TextField name="authority" label="ID основания (без текста документа)" required/>
        <SelectField name="holdScope" label="Область сохранения" defaultValue="all" required>
          {holdScopeOptions.map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </SelectField>
        <SelectField name="reason" label="Причина сохранения" defaultValue="LEGAL_OBLIGATION" required>
          <option value="LEGAL_OBLIGATION">Правовая обязанность</option>
          <option value="DISPUTE_PRESERVATION">Сохранение для спора</option>
          <option value="REGULATORY_REQUEST">Запрос регулятора</option>
        </SelectField>
      </FormGrid><Button type="submit" disabled={holdMutation.busy||holdMutation.pending||holds.busy||holds.stale||!!holds.error}>Установить Legal Hold</Button></form>}
      {canWrite&&<MutationNotice state={holdMutation}/>}<QueryNotice query={holds}/>
      {!holds.stale&&!holds.error&&holds.data?.holds.map(h=><article key={h.holdId} aria-label={"Legal Hold "+h.holdId}>
        <p>{h.status==="active"?"Действует":"Снято"} · версия {h.version.toString()} · {h.reasonCode}</p>
        <p>ID: {h.holdId} · Основание: {h.authorityReference}</p>
        <p>Область: {h.scope?.scope.case==="dataClass"?"Класс: "+h.scope.scope.value:
          h.scope?.scope.case==="ownerModuleId"?"Владелец: "+h.scope.scope.value:"Все данные"}</p>
        {canWrite&&h.status==="active"&&<Button variant="secondary" disabled={holdMutation.busy||holdMutation.pending||holds.busy||holds.stale||!!holds.error}
          onClick={()=>{holdMutation.changed();void holdMutation.runIntent(()=>prepareMutation(api.privacy.releaseLegalHold,{
            holdId:h.holdId,precondition:{idempotencyKey:holdMutation.key,expectedVersion:h.version}
          },h.holdId),holds.reload);}}>Снять Legal Hold</Button>}
      </article>)}
      <Paging next={holds.data?.pageInfo?.nextPageToken??""} busy={holds.busy} onFirst={()=>setHoldCursor("")} onNext={()=>setHoldCursor(holds.data?.pageInfo?.nextPageToken??"")}/>
    </Card>
    <Card title="Ограничение коммуникаций">
      <p>Немедленный запрет через действующую политику согласий до явного снятия. Не заменяет ограничение всей обработки данных или отмену уже начатых операций.</p>
      <PartyPicker label="Участник для ограничения" value={restrictionParty} onSelect={id=>{setRestrictionParty(id);setRestrictionCursor("");setRestrictionId(newId());restrictionMutation.changed();}}/>
      {restrictionParty&&canWrite&&<Button disabled={restrictionMutation.busy||restrictionMutation.pending||restrictions.busy||restrictions.stale||!!restrictions.error}
        onClick={()=>void restrictionMutation.runIntent(()=>prepareMutation(api.privacy.placeCommunicationRestriction,{
          restrictionId,partyId:restrictionParty,precondition:{idempotencyKey:restrictionMutation.key}
        },restrictionId),async()=>{setRestrictionId(newId());await restrictions.reload();})}>Ограничить коммуникации</Button>}
      {canWrite&&<MutationNotice state={restrictionMutation}/>}<QueryNotice query={{...restrictions,stale:false}}/>
      {restrictionParty&&<Button variant="secondary" disabled={restrictions.busy||restrictionMutation.busy||restrictionMutation.pending}
        onClick={()=>void restrictions.reload().catch(()=>{})}>Обновить ограничения участника</Button>}
      {!restrictions.busy&&!restrictions.stale&&!restrictions.error&&restrictions.data?.restrictions.length===0&&<p>{restrictionCursor?"На этой странице ограничений нет.":"Ограничений участника не найдено."}</p>}
      {!restrictions.busy&&!restrictions.stale&&!restrictions.error&&restrictions.data?.restrictions.map(r=><article key={r.restrictionId} aria-label={"Ограничение "+r.restrictionId}>
        <p>{r.status==="active"?"Действует":"Снято"} · версия {r.version.toString()}</p>
        <p>ID: {r.restrictionId}</p>
        {canWrite&&r.status==="active"&&<Button variant="secondary" disabled={restrictionMutation.busy||restrictionMutation.pending||restrictions.busy||restrictions.stale||!!restrictions.error}
          onClick={()=>{restrictionMutation.changed();void restrictionMutation.runIntent(()=>prepareMutation(api.privacy.releaseCommunicationRestriction,{
            restrictionId:r.restrictionId,precondition:{idempotencyKey:restrictionMutation.key,expectedVersion:r.version}
          },r.restrictionId),restrictions.reload);}}>Снять ограничение коммуникаций</Button>}
      </article>)}
      {!restrictions.busy&&!restrictions.stale&&!restrictions.error&&restrictions.data&&<Paging next={restrictions.data.pageInfo?.nextPageToken??""} busy={restrictionMutation.busy||restrictionMutation.pending} onFirst={()=>setRestrictionCursor("")} onNext={()=>setRestrictionCursor(restrictions.data?.pageInfo?.nextPageToken??"")}/>}
    </Card>
    <h2>Реестр обращений</h2>
    <PartyPicker label="Подтверждённый субъект обращения" required={false} value={caseParty}
      onSelect={id=>{setCaseParty(id);setCursor("");}}/>
    {caseParty&&<p>Только обращения с подтверждённой привязкой к этому исходному участнику. Неподтверждённые обращения доступны в общем реестре.</p>}
    <Button variant="secondary" disabled={query.busy||mutation.busy||mutation.pending} onClick={()=>void query.reload().catch(()=>{})}>Обновить реестр обращений</Button>
    <QueryNotice query={query}/>
    {!query.busy&&!query.error&&query.data?.cases.length===0&&<p>Обращений в выбранном реестре нет.</p>}
    {!query.stale&&!query.error&&query.data?.cases.map(c=><Card key={c.caseId} title={kinds[c.kind]??"Запрос"}>
      <p>{statuses[c.status]??"Неизвестный статус"} · версия {c.version.toString()}</p>
      <p><small>ID: {c.caseId}</small></p><Button variant="secondary" disabled={mutation.busy||mutation.pending} onClick={async()=>{
        try {const result=await api.privacy.getPrivacyCase({caseId:c.caseId});setSelected(result.privacyCase);setVerificationParty(caseParty);setCompletion(result.completion);setAcceptPartial(false);setCaseRestrictionCursor("");setCaseRestrictionId(newId());setExportCursor("");setExportId(newId());setExportActionError("");setExportActionRefreshed(false);setCaptureId(newId());setShowCaptured(false);setErasureProgress(undefined);setErasureError("");mutation.changed();caseRestrictionMutation.changed();caseExportMutation.changed();captureMutation.changed();}
        catch(error){await mutation.reportError(error);}
      }}>Открыть запрос</Button>
    </Card>)}
    {!query.busy&&!query.error&&!query.stale&&query.data&&<Paging next={query.data.pageInfo?.nextPageToken??""} busy={mutation.busy||mutation.pending} onFirst={()=>setCursor("")} onNext={()=>setCursor(query.data?.pageInfo?.nextPageToken??"")}/>}
    <RecordPanel open={!!selected} title={selected?"Обращение "+selected.caseId:"Обращение"} onClose={()=>{if(!mutation.busy&&!mutation.pending&&!exportAction&&!disclosureBusy&&!erasureBusy)setSelected(undefined);}}>{selected&&<>
      <p>{statuses[selected.status]??"Неизвестный статус"} · {selected.subjectVerified?"Личность подтверждена":"Личность не подтверждена"}</p>
      {canWrite&&selected.status===PrivacyCaseStatus.SUBMITTED&&<form
        onChange={mutation.changed}
        onSubmit={e=>{
          e.preventDefault();
          const form=new FormData(e.currentTarget);
          void mutation.runIntent(()=>prepareMutation(api.privacy.verifyOwnPrivacyCaseSubject,{
            caseId:selected.caseId,
            partyId:String(form.get("partyId")??""),
            contactPointId:String(form.get("contactPointId")??""),
            precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
          },selected.caseId),async()=>{setSelected(undefined);await query.reload();});
        }}>
        <p>Подтверждение доступно только создателю обращения для собственного Person с активным email,
          уже проверенным по подписанной Cloudflare Access identity.</p>
        <FormGrid>
          <PartyPicker label="Мой участник (Person)" name="partyId" value={verificationParty} onSelect={setVerificationParty}/>
          <ContactPointPicker key={verificationParty} partyId={verificationParty} name="contactPointId"
            label="Подтверждённый email" emailOnly verifiedOnly required/>
        </FormGrid>
        <Button type="submit" disabled={mutation.busy||mutation.pending}>Подтвердить свою личность</Button>
      </form>}
      {!canWrite&&[PrivacyCaseStatus.COMPLETED,PrivacyCaseStatus.PARTIALLY_COMPLETED].includes(selected.status)&&<p>Статус обращения подтверждён. Подробный отчёт о персональных данных доступен только уполномоченному администратору.</p>}
      {canWrite&&completion&&<Card title="Итог обработки">
        <p>Разрешённые исходы: {completion.settledCount} из {completion.totalCount}. Неисполнено: {completion.unresolved.length}.</p>
        {selected.kind===PrivacyCaseKind.ERASURE&&<>
          <p>Исходная карточка: {completion.partyMinimized?"обезличена":"сохранена"}.</p>
          <p>Подтверждающий контакт: {completion.proofErased?"значение удалено":"сохранён"}.</p>
        </>}
        {completion.effectId&&<p>Подтверждённый результат: {completion.effectId}</p>}
        {completion.unresolved.map(item=><article key={item.sequence}>
          <p>{item.ownerModuleId} · {item.resourceType} · {item.resourceId}</p>
          <p>{item.action} · {item.reason==="active_legal_hold"?"Legal Hold":item.reason==="proof_required_by_open_case"?"Подтверждающий контакт нужен другому открытому обращению":item.reason==="proof_required_for_followup"?"Подтверждающий контакт сохранён для повторной проверки личности":item.reason==="party_required_by_open_case"?"Исходная карточка нужна другому открытому обращению":item.reason==="relationship_counterparty_hold"?"Связь защищена удержанием другой стороны":item.reason==="relationship_required_by_open_case"?"Связь нужна другому открытому обращению":item.reason==="account_required_by_open_case"?"Аккаунт нужен другому открытому обращению":item.reason==="account_shared_business_record"?"Общий бизнес-аккаунт сохранён":item.reason==="owner_payload_not_disclosed"?"Содержимое не выдано":item.reason==="partial_processing_boundary"?"Полное ограничение владельца не подтверждено":item.reason==="import_row_required_by_open_case"?"Строка импорта нужна другому открытому обращению":item.reason==="import_row_execution_pending"?"Безопасное удаление строки пока не подтверждено":item.reason==="quality_required_by_open_case"?"Данные качества нужны другому открытому обращению":"Операция владельца не подключена"}</p>
        </article>)}
        {completion.unresolved.length>0&&<>
          <p>Этот отчёт неизменяем. Для оставшихся действий создайте новое обращение, заново подтвердите личность, получите актуальный состав данных и утвердите новый план. Старое разрешение не переносится.</p>
          <Button variant="secondary" disabled={mutation.busy||mutation.pending}
            onClick={()=>{setDraftKind(selected.kind);setDraftId(newId());setSelected(undefined);setCompletion(undefined);setCreateOpen(true);mutation.changed();}}>Создать обращение для оставшихся действий</Button>
        </>}
      </Card>}
      {selected.actionPlanId&&!completion&&<Card title="План обработки">
        <p>Проверьте состав и действия перед исполнением. Утверждение плана само по себе не изменяет данные.</p>
        <details><summary>Реквизиты плана</summary><p>План: {selected.actionPlanId}</p><p>Состав: {selected.scopeSnapshotId}</p></details>
        {canWrite&&<>
          <Button variant="secondary" disabled={planReview.busy} onClick={()=>void planReview.run(
            signal=>api.privacy.getPrivacyPlan({caseId:selected.caseId},{signal})
          )}>Прочитать сохранённый план</Button>
          <QueryNotice query={planReview}/>
          {confirmedPlan?.privacyCase?.caseId===selected.caseId&&confirmedPlan.privacyCase.version===selected.version&&
            confirmedPlan.privacyCase.actionPlanId===selected.actionPlanId&&<>
              <p>Юрисдикция: {confirmedPlan.jurisdictionCode} · версия политики: {confirmedPlan.policyVersion}</p>
              <p>Заявленное основание: {confirmedPlan.policyAuthorityReference}</p>
              <p>Запланированные действия: {confirmedPlan.plannedActions.map(x=>(advisoryLabels[x.action]??"Неизвестно")+": "+x.resourceCount).join(" · ")}</p>
              <p>С учётом обязательного сохранения: {confirmedPlan.retentionActions.map(x=>(advisoryLabels[x.action]??"Неизвестно")+": "+x.resourceCount).join(" · ")}</p>
              <p>Под действующими Legal Hold: {confirmedPlan.heldResourceCount}</p>
              {confirmedPlan.approvedAtUnixNanos!==undefined&&<p>Квитанция утверждения и повторная проверка Retention сохранены.</p>}
              {(selected.kind===PrivacyCaseKind.ACCESS||selected.kind===PrivacyCaseKind.PORTABILITY_EXPORT)&&selected.status===PrivacyCaseStatus.PLANNED&&
                confirmedPlan.contactDisclosureTargets.length>0&&<>
                  <p>Контакты из утверждённого состава. Каждый JSON содержит одну исходную запись и ссылку на её план. Это не полный экспорт обращения.</p>
                  {confirmedPlan.contactDisclosureTargets.map(target=><article key={target.contactPointId}>
                    <p>Контакт {target.contactPointId} · версия {target.sourceVersion.toString()}</p>
                    <Button disabled={disclosureBusy||planReview.busy||!!planReview.error}
                      onClick={()=>{const plan=confirmedPlan;if(plan)void downloadContactDisclosure(selected.caseId,selected.version,
                        plan.planDigest,target.contactPointId,target.sourceVersion);}}>Скачать контакт (JSON)</Button>
                  </article>)}
                </>}
              {(selected.kind===PrivacyCaseKind.ACCESS||selected.kind===PrivacyCaseKind.PORTABILITY_EXPORT)&&selected.status===PrivacyCaseStatus.PLANNED&&
                confirmedPlan.consentDisclosureTargets.length>0&&<>
                  <p>Согласия из утверждённого состава: источник, цель, канал, основание, статус и версия. Сырые доказательства не выдаются.</p>
                  {confirmedPlan.consentDisclosureTargets.map(target=><article key={target.authorizationId}>
                    <p>Согласие {target.authorizationId} · версия {target.sourceVersion.toString()}</p>
                    <Button disabled={disclosureBusy||planReview.busy||!!planReview.error}
                      onClick={()=>{const plan=confirmedPlan;if(plan)void downloadConsentDisclosure(selected.caseId,selected.version,
                        plan.planDigest,target.authorizationId,target.sourceVersion);}}>Скачать согласие (JSON)</Button>
                  </article>)}
                </>}
              {(selected.kind===PrivacyCaseKind.ACCESS||selected.kind===PrivacyCaseKind.PORTABILITY_EXPORT)&&selected.status===PrivacyCaseStatus.PLANNED&&
                confirmedPlan.approvedAtUnixNanos!==undefined&&<>
                  <p>Один файл включает доступные персональные данные из всех подключённых разделов: карточку, контакты, согласия, связи, историю объединений, качество данных, историю запросов обогащения и строки импорта. Если часть данных не выдана, в файле будет перечень исключений. Повторное скачивание возвращает сохранённый файл.</p>
                  <Button disabled={disclosureBusy||planReview.busy||!!planReview.error}
                    onClick={()=>{const plan=confirmedPlan;if(plan)void downloadDisclosureBundle(selected.caseId,selected.version,plan.planDigest);}}>
                    Сформировать и скачать сохранённый JSON
                  </Button>
                </>}
              {disclosureError&&<p role="alert">{disclosureError}</p>}
              {selected.kind===PrivacyCaseKind.ERASURE&&selected.status===PrivacyCaseStatus.PLANNED&&<>
                <p>Удаление содержимого ранее сохранённых JSON-файлов и значений обычных контактов необратимо. Повтор продолжает с сохранённых результатов. Подтверждающий контакт и остальные владельцы пока не обрабатываются этой командой.</p>
                <Button variant="danger" disabled={erasureBusy||contactErasure.busy||contactErasure.pending||planReview.busy||!!planReview.error||
                  ![...confirmedPlan.contactErasureTargets,...confirmedPlan.exportErasureTargets].some(target=>!target.completed)}
                  onClick={()=>{const plan=confirmedPlan;if(plan)void runApprovedErasure(selected.caseId,selected.version,plan.planDigest);}}>
                  Исполнить разрешённое удаление
                </Button>
                {erasureProgress&&<p role="status">Исполнено операций: {erasureProgress.completedTargets} · осталось: {erasureProgress.remainingTargets} · остальные действия не входят в эту операцию.</p>}
                {erasureError&&<p role="alert">{erasureError} · Результаты исполненных действий сохранены. Повтор продолжит оставшиеся.</p>}
                {confirmedPlan.exportErasureTargets.map(target=><article key={target.fileId}>
                  <p>JSON-файл {target.fileId} · {target.completed?"Содержимое удалено, доказательство сохранено":"Ожидает удаления"}</p>
                  {target.completed&&<p>Результат {target.outcomeId}</p>}
                </article>)}
                {confirmedPlan.contactErasureTargets.map(target=><article key={target.contactPointId}>
                  <p>Контакт {target.contactPointId} · исходная версия {target.sourceVersion.toString()} · {target.completed?"Значения и исторические ответы минимизированы":"Ожидает исполнения"}</p>
                  {target.completed&&target.resultVersion!==undefined&&<p>Итоговая версия: {target.resultVersion.toString()} · результат {target.outcomeId}</p>}
                  {!target.completed&&<Button disabled={erasureBusy||contactErasure.busy||contactErasure.pending||planReview.busy||!!planReview.error}
                    onClick={()=>{const plan=confirmedPlan;if(plan){
                      contactErasure.changed();void contactErasure.runIntent(()=>prepareMutation(api.privacy.eraseApprovedContactPoint,{
                        caseId:selected.caseId,contactPointId:target.contactPointId,planDigest:plan.planDigest,
                        precondition:{expectedVersion:selected.version,idempotencyKey:contactErasure.key}
                      },selected.caseId),async()=>{await planReview.run(signal=>api.privacy.getPrivacyPlan({caseId:selected.caseId},{signal}));});
                    }}}>Необратимо удалить значения</Button>}
                </article>)}
                {[...confirmedPlan.contactErasureTargets,...confirmedPlan.exportErasureTargets].some(target=>target.completed)?
                  <p role="status">Часть плана исполнена необратимо. Отмена обращения недоступна; остальные действия требуют завершения.</p>:
                  <Button variant="danger" disabled={mutation.busy||mutation.pending||erasureBusy||contactErasure.busy||contactErasure.pending||planReview.busy||!!planReview.error}
                    onClick={()=>{mutation.changed();void mutation.runIntent(()=>prepareMutation(api.privacy.cancelPrivacyCase,{
                      caseId:selected.caseId,precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
                    },selected.caseId),async()=>{setSelected(undefined);await query.reload();});}}>Отменить неисполненное обращение</Button>}
                <MutationNotice state={contactErasure}/>
              </>}
              {selected.status===PrivacyCaseStatus.PLANNED&&confirmedPlan.approvedAtUnixNanos!==undefined&&<>
                <p>Завершение сохраняет фактический итог. Для удаления сначала исполните все доступные операции; для доступа подтвердите выдачу сохранённого файла; для ограничения сначала установите утверждённое ограничение. Подтверждающий контакт удаляется последним только при полном исполнении плана и отсутствии других открытых обращений. При частичном результате контакт сохраняется для повторной проверки личности. После закрытия новые выдачи и операции по этому плану недоступны.</p>
                <label><input type="checkbox" checked={acceptPartial} onChange={event=>{setAcceptPartial(event.target.checked);mutation.changed();}}/> Допускаю частичный итог с перечнем неисполненных действий</label>
                <Button disabled={mutation.busy||mutation.pending||erasureBusy||disclosureBusy||planReview.busy||!!planReview.error}
                  onClick={()=>{const plan=confirmedPlan;if(plan){
                    mutation.changed();void mutation.runIntent(()=>prepareMutation(api.privacy.finishPrivacyCase,{
                      caseId:selected.caseId,planDigest:plan.planDigest,acceptPartial,
                      precondition:{expectedVersion:selected.version,idempotencyKey:mutation.key}
                    },selected.caseId),async()=>{
                      const result=await api.privacy.getPrivacyCase({caseId:selected.caseId});
                      setSelected(result.privacyCase);setCompletion(result.completion);await query.reload();
                    });
                  }}}>Завершить обращение с отчётом</Button>
              </>}
              {selected.status===PrivacyCaseStatus.AWAITING_APPROVAL&&<Button
                disabled={mutation.busy||mutation.pending||planReview.busy||!!planReview.error}
                onClick={()=>{const plan=confirmedPlan;if(plan&&selected.actionPlanId){
                  mutation.changed();void mutation.runIntent(()=>prepareMutation(api.privacy.approvePrivacyPlan,{
                    caseId:selected.caseId,planId:selected.actionPlanId!,planDigest:plan.planDigest,
                    precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
                  },selected.caseId),async()=>{setSelected((await api.privacy.getPrivacyCase({caseId:selected.caseId})).privacyCase);await query.reload();});
                }}}>Утвердить точный план</Button>}
            </>}
        </>}
        {selected.status===PrivacyCaseStatus.PLANNED&&<p>План утверждён. Полное исполнение обращения ещё не подтверждено.</p>}
      </Card>}
      {exportCaseId&&<Card title="Экспорт исходной записи по обращению">
        <p>CSV включает только исходную запись подтверждённого человека. Это часть ответа, а не полный экспорт персональных данных.</p>
        <QueryNotice query={caseExports}/>
        {exportActionError&&<p role="alert">{exportActionError}{exportActionRefreshed?" · Состояние задания перечитано; проверьте его перед повтором.":""}</p>}
        {(selected.status===PrivacyCaseStatus.SUBJECT_VERIFIED||
          (selected.status===PrivacyCaseStatus.PLANNED&&confirmedPlan?.privacyCase?.caseId===selected.caseId&&
            confirmedPlan.privacyCase.version===selected.version&&confirmedPlan.approvalRetentionDigest.length===32))&&<Button
          disabled={!!exportAction||caseExports.busy||!!caseExports.error||caseExportMutation.busy||caseExportMutation.pending}
          onClick={()=>void caseExportMutation.runIntent(()=>prepareMutation(api.dataExport.createPartyExportJob,{
            exportJobId:exportId,kindFilter:PartyExportKind.PERSON,maximumResources:1,
            privacyCaseId:selected.caseId,expectedPrivacyCaseVersion:selected.version,
            ...(selected.status===PrivacyCaseStatus.PLANNED&&confirmedPlan?{approvedPrivacyPlanDigest:confirmedPlan.planDigest}:{}),
            precondition:{idempotencyKey:caseExportMutation.key}
          },exportId),async()=>{setExportId(newId());await caseExports.reload();})}>{selected.status===PrivacyCaseStatus.PLANNED?
          "Создать утверждённый экспорт исходной записи":"Создать экспорт исходной записи"}</Button>}
        {!caseExports.stale&&!caseExports.error&&caseExports.data?.exportJobs.map(job=><article key={job.exportJobId} aria-label={"Экспорт обращения "+job.exportJobId}>
          <p>Задание {job.exportJobId} · {job.status===PartyExportJobStatus.COMPLETED?"Файл сформирован":job.status===PartyExportJobStatus.CANCELLED?"Отменено":"Ожидает исполнения"} · версия {job.version.toString()}</p>
          <p>Выбрано записей: {job.selectedResources} · частей файла: {job.chunkCount}</p>
          {job.privacyStale&&<p role="status">Содержимое отозвано решением Privacy. История задания сохранена; повторное исполнение и скачивание недоступны.</p>}
          {job.status!==PartyExportJobStatus.COMPLETED&&job.status!==PartyExportJobStatus.CANCELLED&&<>
            <Button disabled={(selected.status!==PrivacyCaseStatus.SUBJECT_VERIFIED&&selected.status!==PrivacyCaseStatus.PLANNED)||
              job.privacyCaseVersion!==selected.version||job.privacyStale||!!exportAction||caseExports.busy||caseExportMutation.pending}
              onClick={()=>void runCaseExportAction(job.exportJobId,"execute")}>Выполнить экспорт обращения</Button>
            <Button variant="secondary" disabled={!!exportAction||caseExports.busy||caseExportMutation.pending}
              onClick={()=>void runCaseExportAction(job.exportJobId,"cancel")}>Отменить экспорт обращения</Button>
          </>}
          {job.status===PartyExportJobStatus.COMPLETED&&<Button disabled={job.privacyStale||!!exportAction||caseExports.busy||
            job.privacyCaseVersion!==selected.version||
            (selected.status!==PrivacyCaseStatus.SUBJECT_VERIFIED&&selected.status!==PrivacyCaseStatus.PLANNED)}
            onClick={()=>void runCaseExportAction(job.exportJobId,"download")}>Скачать CSV исходной записи</Button>}
        </article>)}
        <Paging next={caseExports.data?.pageInfo?.nextPageToken??""} busy={caseExports.busy}
          onFirst={()=>setExportCursor("")} onNext={()=>setExportCursor(caseExports.data?.pageInfo?.nextPageToken??"")}/>
        {canWrite&&<MutationNotice state={caseExportMutation}/>}
      </Card>}
      {restrictionCaseId&&<Card title="Исполнение обращения: ограничения">
        <p>До утверждения доступен запрет коммуникаций. Утверждённое ограничение также блокирует обогащение, исполнение импорта из источника, обычный CSV-экспорт и исходящую синхронизацию данных. Остальные операции ещё не полностью подключены; обращение не считается исполненным полностью.</p>
        <QueryNotice query={{...caseRestrictions,stale:false}}/>
        <Button variant="secondary" disabled={caseRestrictions.busy||caseRestrictionMutation.busy||caseRestrictionMutation.pending} onClick={()=>void caseRestrictions.reload().catch(()=>{})}>Обновить ограничения по обращению</Button>
        {!caseRestrictions.busy&&!caseRestrictions.stale&&!caseRestrictions.error&&caseRestrictions.data?.restrictions.length===0&&<p>{caseRestrictionCursor?"На этой странице ограничений нет.":"Исполненные ограничения по обращению не найдены."}</p>}
        {canWrite&&(selected.status===PrivacyCaseStatus.SUBJECT_VERIFIED||
          (selected.status===PrivacyCaseStatus.PLANNED&&confirmedPlan?.privacyCase?.caseId===selected.caseId&&
            confirmedPlan.privacyCase.version===selected.version&&confirmedPlan.approvalRetentionDigest.length===32))&&<Button
          disabled={caseRestrictions.busy||caseRestrictions.stale||!!caseRestrictions.error||caseRestrictionMutation.busy||caseRestrictionMutation.pending||!!caseRestrictions.data?.restrictions.some(r=>r.status==="active")}
          onClick={()=>void caseRestrictionMutation.runIntent(()=>prepareMutation(api.privacy.placeCommunicationRestriction,{
            restrictionId:caseRestrictionId,privacyCaseId:selected.caseId,expectedPrivacyCaseVersion:selected.version,
            ...(selected.status===PrivacyCaseStatus.PLANNED&&selected.actionPlanId&&confirmedPlan?{approvedPlanId:selected.actionPlanId,approvedPlanDigest:confirmedPlan.planDigest,
              scope:PrivacyRestrictionScope.PROCESSING_AND_COMMUNICATION}:{}),
            precondition:{idempotencyKey:caseRestrictionMutation.key}
          },caseRestrictionId),async()=>{setCaseRestrictionId(newId());await Promise.all([caseRestrictions.reload(),restrictions.reload()]);})}>{selected.status===PrivacyCaseStatus.PLANNED?"Ограничить коммуникации и обработку":"Исполнить ограничение коммуникаций по обращению"}</Button>}
        {!caseRestrictions.busy&&!caseRestrictions.stale&&!caseRestrictions.error&&caseRestrictions.data?.restrictions.map(r=><article key={r.restrictionId} aria-label={"Исполнение "+r.restrictionId}>
          <p>{r.status==="active"?(r.scope===PrivacyRestrictionScope.PROCESSING_AND_COMMUNICATION?"Коммуникации, обогащение, исполнение импорта, обычный экспорт и исходящая синхронизация ограничены":"Коммуникации ограничены"):"Ограничение снято"} · версия {r.version.toString()}</p>
          <p><a href={partyHref(r.partyId)}>Подтверждённый субъект</a></p>
          {canWrite&&r.status==="active"&&<Button variant="secondary" disabled={caseRestrictionMutation.busy||caseRestrictionMutation.pending||caseRestrictions.busy||caseRestrictions.stale||!!caseRestrictions.error}
            onClick={()=>{caseRestrictionMutation.changed();void caseRestrictionMutation.runIntent(()=>prepareMutation(api.privacy.releaseCommunicationRestriction,{
              restrictionId:r.restrictionId,precondition:{idempotencyKey:caseRestrictionMutation.key,expectedVersion:r.version}
            },r.restrictionId),async()=>{await Promise.all([caseRestrictions.reload(),restrictions.reload()]);});}}>Снять ограничение по обращению</Button>}
        </article>)}
        {!caseRestrictions.busy&&!caseRestrictions.stale&&!caseRestrictions.error&&caseRestrictions.data&&<Paging next={caseRestrictions.data.pageInfo?.nextPageToken??""} busy={caseRestrictionMutation.busy||caseRestrictionMutation.pending}
          onFirst={()=>setCaseRestrictionCursor("")} onNext={()=>setCaseRestrictionCursor(caseRestrictions.data?.pageInfo?.nextPageToken??"")}/> }
        {canWrite&&<MutationNotice state={caseRestrictionMutation}/>}
      </Card>}
      {canWrite&&selected.status===PrivacyCaseStatus.SUBJECT_VERIFIED&&<>
        <Button variant="secondary" disabled={scope.busy} onClick={()=>{setShowCaptured(false);void scope.run(
          signal=>api.privacy.previewOwnPrivacyScope({caseId:selected.caseId},{signal})
        );}}>Посмотреть предварительный состав моих данных</Button>
        <Button variant="secondary" disabled={captureMutation.busy||captureMutation.pending}
          onClick={()=>void captureMutation.runIntent(()=>prepareMutation(api.privacy.captureOwnPrivacyScope,{
            captureId,caseId:selected.caseId,expectedCaseVersion:selected.version,
            precondition:{idempotencyKey:captureMutation.key}
          },captureId),async()=>{await loadCapture(captureId);await capturedScope.run(signal=>api.privacy.getOwnPrivacyScopeCapture({captureId,compareCurrent:true},{signal}));setCaptureId(newId());setShowCaptured(true);})}>Сохранить состав и предварительный план</Button>
        <Button variant="secondary" disabled={capturedScope.busy||captureMutation.busy}
          onClick={()=>{setShowCaptured(true);void capturedScope.run(signal=>api.privacy.getOwnPrivacyScopeCapture({caseId:selected.caseId},{signal}));}}>Открыть последнее сохранённое наблюдение</Button>
        {showCaptured&&confirmedCapture?.capture?.preview?.caseId===selected.caseId&&<Button variant="secondary"
          disabled={capturedScope.busy||captureMutation.busy}
          onClick={()=>{const id=confirmedCapture?.capture?.captureId;if(id)void capturedScope.run(signal=>api.privacy.getOwnPrivacyScopeCapture({captureId:id,compareCurrent:true},{signal}));}}>
          Сверить сохранённый состав с текущими данными
        </Button>}
        <QueryNotice query={capturedScope}/>
        {showCaptured&&confirmedCapture?.capture?.preview?.caseId===selected.caseId&&confirmedCapture.comparison&&(()=>{
          const comparison=confirmedCapture.comparison;
          return <Card title="Актуальность сохранённого состава">
            <p>{comparison.unchanged?"Изменений в наблюдаемом составе не обнаружено.":"Сохранённый состав изменился. Перед планированием требуется новое наблюдение."}</p>
            <p>Добавлено: {comparison.addedResources} · исчезло: {comparison.removedResources} · изменено: {comparison.changedResources}.</p>
            {comparison.changedOwnerModuleIds.length>0&&<p>Изменились доказательства владельцев: {comparison.changedOwnerModuleIds.join(", ")}.</p>}
            {comparison.legalHoldsChanged&&<p>Изменились действующие Legal Hold.</p>}
            {comparison.subjectProofChanged&&<p>Изменилось основание доступа субъекта.</p>}
            {comparison.caseChanged&&<p>Изменилась версия обращения.</p>}
            {comparison.registryChanged&&<p>Изменился реестр владельцев.</p>}
            {comparison.partialOwnerModuleIds.length>0&&<p>Неполные владельцы: {comparison.partialOwnerModuleIds.join(", ")}.</p>}
            {comparison.missingOwnerModuleIds.length>0&&<p>Отсутствующие владельцы: {comparison.missingOwnerModuleIds.join(", ")}.</p>}
            {comparison.scopeSnapshotCandidateId&&<p>Полный состав подтверждён повторной сверкой. Сформирован кандидат итогового состава; утверждение и исполнение не разрешены.</p>}
            {comparison.scopeSnapshotCandidateId&&!confirmedCapture?.capture?.discoverySnapshotId&&<Button
              disabled={captureMutation.busy||captureMutation.pending||capturedScope.busy}
              onClick={()=>{const source=confirmedCapture?.capture?.captureId;if(source)void captureMutation.runIntent(()=>prepareMutation(api.privacy.captureOwnPrivacyScope,{
                captureId,caseId:selected.caseId,expectedCaseVersion:selected.version,finalizeFromCaptureId:source,
                precondition:{idempotencyKey:captureMutation.key}
              },captureId),async()=>{await loadCapture(captureId);setCaptureId(newId());setShowCaptured(true);});}}>Зафиксировать полный состав данных</Button>}
            {!comparison.executionAuthorized&&<p>Сверка не разрешает исполнение полного плана.</p>}
          </Card>;
        })()}
        {showCaptured&&!capturedScope.busy&&!capturedScope.error&&capturedScope.data&&!capturedScope.data.capture&&<p>Сохранённых наблюдений нет.</p>}
        {confirmedCapture?.capture?.preview?.caseId===selected.caseId&&<p>Сохранённое наблюдение: {confirmedCapture.capture.captureId} · версия обращения {confirmedCapture.capture.preview.caseVersion.toString()}.</p>}
        {showCaptured&&confirmedCapture?.capture?.preview?.caseId===selected.caseId&&confirmedCapture.capture.discoverySnapshotId&&<p>Полный состав сохранён: {confirmedCapture.capture.discoverySnapshotId}. План обработки и разрешение на исполнение ещё не сформированы.</p>}
        {showCaptured&&confirmedCapture?.capture?.preview?.caseId===selected.caseId&&confirmedCapture.capture.discoverySnapshotId&&
          canWrite&&<form onChange={mutation.changed} onSubmit={e=>{
            e.preventDefault();const data=new FormData(e.currentTarget);const discoveryCaptureId=confirmedCapture?.capture?.captureId;
            if(discoveryCaptureId)void mutation.runIntent(()=>prepareMutation(api.privacy.submitOwnPrivacyPlanForApproval,{
              caseId:selected.caseId,discoveryCaptureId,jurisdictionCode:String(data.get("jurisdiction")??""),
              policyAuthorityReference:String(data.get("policyAuthority")??""),
              precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
            },selected.caseId),async()=>{setSelected((await api.privacy.getPrivacyCase({caseId:selected.caseId})).privacyCase);await query.reload();});
          }}><p>Укажите подтверждённое сотрудником основание применимой политики. План требует отдельного утверждения и не разрешает исполнение.</p>
            <FormGrid><TextField name="jurisdiction" label="Код юрисдикции" required/>
            <TextField name="policyAuthority" label="ID основания политики (без текста документа)" required/></FormGrid>
            <Button type="submit" disabled={mutation.busy||mutation.pending}>Сформировать план для утверждения</Button>
          </form>}
        {canWrite&&<MutationNotice state={captureMutation}/>}
        <QueryNotice query={scope}/>
        {displayedScope?.caseId===selected.caseId&&displayedScope.caseVersion===selected.version&&
          <Card title={confirmedCapture?.capture?.discoverySnapshotId&&showCaptured?"Подтверждённый состав данных":showCaptured?"Сохранённый неполный состав":"Неполный предварительный состав"}>
            <p>{showCaptured?"Показан сохранённый состав.":"Данные читаются из действующей CRM."} {confirmedCapture?.capture?.discoverySnapshotId&&showCaptured?"Состав зафиксирован; можно подготовить план действий.":"Проверьте и зафиксируйте состав перед утверждением плана."}</p>
            <p>Проверено владельцев: {displayedScope.owners.filter(owner=>!owner.partial).length} из {displayedScope.owners.length+displayedScope.missingOwnerModuleIds.length}.
              Данных: {displayedScope.resources.length}.</p>
            <ul>{displayedScope.owners.map(owner=><li key={owner.ownerModuleId}>
              {owner.ownerModuleId}: {owner.resourceCount} · страниц {owner.pageCount}
              {owner.partial&&" · Частичный состав"}
            </li>)}</ul>
            <details><summary>Все записи и правила обработки ({displayedScope.resources.length})</summary><ul>{displayedScope.resources.map(r=>
              <li key={r.ownerModuleId+":"+r.resourceType+":"+r.resourceId}>
                {r.resourceType}: {r.resourceId} · версия {r.resourceVersion.toString()}
                <p>{evidenceLabels[r.evidenceClass]??"Класс доказательства неизвестен"}
                  {" · Политика хранения: "}{r.retentionPolicyId||"Не определена"}
                  {" · Класс данных: "}{r.dataClass||"Не определён"}</p>
                <p>Предлагаемое действие: {advisoryLabels[r.proposedAction]??"Не определено"}.
                  {" · С учётом хранения: "}{advisoryLabels[r.retentionAction]??"Не определено"}.
                  {" · "}{retentionReasonLabels[r.retentionReasonCode]??r.retentionReasonCode}</p>
                <details><summary>Основание классификации</summary><code>{r.planningReasonCode}</code></details>
                {r.matchingActiveHoldCount>0&&<p>Действующих Legal Hold для записи: {r.matchingActiveHoldCount}</p>}
              </li>)}</ul></details>
            {displayedScope.activeLegalHold&&<p role="status">Действует Legal Hold: уничтожение охваченных данных запрещено.</p>}
            {displayedScope.activeLegalHold&&<p>Активных ограничений: {displayedScope.activeHoldCount}. Неохваченная запись не означает разрешение на удаление.</p>}
            <p>Записи, подлежащие обязательному хранению, не будут удалены.</p>
            {displayedScope.owners.some(owner=>owner.partial)&&<p>Частично охвачены: {displayedScope.owners.filter(owner=>owner.partial).map(owner=>owner.ownerModuleId).join(", ")}. Общие файлы и неподтверждённые записи не включены.</p>}
            <p>Ещё не охвачены: {displayedScope.missingOwnerModuleIds.length?displayedScope.missingOwnerModuleIds.join(", "):"нет"}.</p>
          </Card>}
      </>}
      {canWrite&&selected.status===PrivacyCaseStatus.DRAFT&&<Button disabled={mutation.busy||mutation.pending} onClick={()=>void mutation.runIntent(
        ()=>prepareMutation(api.privacy.submitPrivacyCase,{
          caseId:selected.caseId,precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.caseId),async()=>{setSelected(undefined);await query.reload();}
      )}>Подать запрос</Button>}{" "}
      {canWrite&&[PrivacyCaseStatus.DRAFT,PrivacyCaseStatus.SUBMITTED,PrivacyCaseStatus.SUBJECT_VERIFIED].includes(selected.status)&&<Button variant="danger" disabled={mutation.busy||mutation.pending} onClick={()=>void mutation.runIntent(
        ()=>prepareMutation(api.privacy.cancelPrivacyCase,{
          caseId:selected.caseId,precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.caseId),async()=>{setSelected(undefined);await query.reload();}
      )}>Отменить запрос</Button>}
      {canWrite&&<MutationNotice state={mutation}/>}
    </>}</RecordPanel>
    <RecordPanel open={createOpen&&canWrite} title="Новое обращение" onClose={()=>{if(!mutation.busy&&!mutation.pending)setCreateOpen(false);}}><form key={draftId} onChange={mutation.changed} onSubmit={e=>{
      e.preventDefault();const data=new FormData(e.currentTarget);
      void mutation.runIntent(()=>prepareMutation(api.privacy.createPrivacyCase,{
        caseId:draftId,
        kind:enumValue(String(data.get("kind")??""),[PrivacyCaseKind.ACCESS,PrivacyCaseKind.PORTABILITY_EXPORT,PrivacyCaseKind.RESTRICT_PROCESSING,PrivacyCaseKind.ERASURE],"Вид обращения"),
        precondition:{idempotencyKey:mutation.key}
      },draftId),async()=>{setCreateOpen(false);setDraftId(newId());await query.reload();});
    }}><FormGrid><SelectField label="Вид обращения" name="kind" defaultValue={String(draftKind)}>
      {[PrivacyCaseKind.ACCESS,PrivacyCaseKind.PORTABILITY_EXPORT,PrivacyCaseKind.RESTRICT_PROCESSING,PrivacyCaseKind.ERASURE].map(kind=><option key={kind} value={kind}>{kinds[kind]}</option>)}
    </SelectField></FormGrid><Button type="submit" disabled={mutation.busy||mutation.pending}>Создать обращение</Button></form>{canWrite&&<MutationNotice state={mutation}/>}</RecordPanel>
    {!createOpen&&!selected&&canWrite&&<MutationNotice state={mutation}/>}
    {!restrictionCaseId&&canWrite&&<MutationNotice state={caseRestrictionMutation}/>}
    {!exportCaseId&&canWrite&&<MutationNotice state={caseExportMutation}/>}
    {!scopeCaseId&&canWrite&&<MutationNotice state={captureMutation}/>}
  </>;
}
