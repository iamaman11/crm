import {useCallback,useEffect,useRef,useState} from "react";
import {Button,Card,FeedbackPanel,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {api,newId} from "./api";
import {partyHref} from "./routes";
import {MemberRole,PartyKind} from "@ultimate-crm/client/cloudflare";
import {ImportJobStatus,ImportRowStatus,PartialExecutionPolicy,ImportSourceFormat,ImportTextEncoding,ImportHeaderMode,ImportParserVersion,ImportCanonicalizationVersion,PartyExportKind,PartyExportJobStatus,PartyExportField,SyncContractState} from "@ultimate-crm/client/cloudflare";

import {enumValue} from "./enumFields";
import {downloadCsv,downloadExportJob,sha256Bytes} from "./downloadCsv";
import {useReadAction,useMutation,prepareMutation,MutationNotice,useQuery} from "./hooks";

// Presentation only. Validation and error codes originate from the one Rust owner.
const csvColumnLabels:Record<string,string>={
  party_id:"ID исходной системы",kind:"Тип участника",
  display_name:"Имя или название",resource_version:"Версия исходной записи"
};
const csvErrorLabels:Record<string,string>={
  IMPORT_SOURCE_VERSION_INVALID:"Укажите положительное целое число.",
  IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID:"ID пустой или повторяется в этом файле.",
  IMPORT_KIND_INVALID:"Допустимы только person и organization.",
  IMPORT_ROW_ID_INVALID:"Недопустимый ID исходной записи.",
  IMPORT_TARGET_ID_INVALID:"Не удалось сформировать ID участника CRM.",
  IMPORT_PARTY_INVALID:"Недопустимое или пустое имя/название.",
  IMPORT_NAME_NONCANONICAL:"Уберите лишние пробелы и используйте нормализованное имя.",
  IMPORT_TARGET_PARTY_CONFLICT:"Участник с этим целевым ID уже существует и не совпадает с импортом.",
  IMPORT_SOURCE_ID_COLUMN_REQUIRED:"Для выбранного источника используйте CSV с четырьмя колонками, включая party_id.",
  IMPORT_SOURCE_NAME_INVALID:"Укажите название источника до 240 байт без управляющих символов.",
  IMPORT_SOURCE_ID_INVALID:"Выбранный источник не распознан.",
  IMPORT_SOURCE_NOT_FOUND:"Источник не найден в этой организации.",
  IMPORT_PREVIEW_FINGERPRINT_REQUIRED:"Повторно проверьте CSV перед записью.",
  IMPORT_PREVIEW_STALE:"Данные изменились после предпросмотра. Проверьте CSV повторно.",
  IMPORT_SOURCE_SELECTION_INVALID:"Повторно выберите источник и проверьте CSV.",
  IMPORT_SOURCE_IDENTITY_CONFLICT:"Известный ID источника связан с участником, но тип или имя отличаются.",
  IMPORT_SOURCE_IDENTITY_TARGET_MISSING:"Привязанный участник CRM больше не найден.",
  IMPORT_SOURCE_TARGET_PARTY_CONFLICT:"Целевой ID нового участника уже занят другой записью.",
  IMPORT_SOURCE_TARGET_MAPPING_CONFLICT:"Указанный целевой ID отличается от ранее закреплённого участника. Импорт не изменяет эту связь."
};


const MAX_DURABLE_SOURCE_BYTES=256*1024;
const DURABLE_SOURCE_CHUNK_BYTES=16*1024;
function importStatusLabel(status:number):string {
  switch(status){
    case ImportJobStatus.CREATED:return "Создано";
    case ImportJobStatus.VALIDATED:return "Проверено";
    case ImportJobStatus.EXECUTING:return "Выполняется";
    case ImportJobStatus.COMPLETED:return "Завершено";
    case ImportJobStatus.CANCELLED:return "Отменено";
    default:return "Неизвестный статус";
  }
}
function exportStatusLabel(status:number):string {
  switch(status){
    case PartyExportJobStatus.CREATED:return "Создано";
    case PartyExportJobStatus.SELECTING:return "Формируется выборка";
    case PartyExportJobStatus.READY:return "Готово к экспорту";
    case PartyExportJobStatus.EXECUTING:return "Формируется файл";
    case PartyExportJobStatus.COMPLETED:return "Завершено";
    case PartyExportJobStatus.FAILED_RETRYABLE:return "Можно повторить";
    case PartyExportJobStatus.CANCELLED:return "Отменено";
    default:return "Неизвестный статус";
  }
}

const exportFieldLabels={
  [PartyExportField.PARTY_ID]:"Идентификатор участника",
  [PartyExportField.KIND]:"Тип участника",
  [PartyExportField.DISPLAY_NAME]:"Имя или название",
  [PartyExportField.RESOURCE_VERSION]:"Версия записи"
} as Partial<Record<PartyExportField,string>>;
const allExportFields=[PartyExportField.PARTY_ID,PartyExportField.KIND,PartyExportField.DISPLAY_NAME,PartyExportField.RESOURCE_VERSION];

export function DataScreen() {
  const me=useQuery(useCallback(async(signal:AbortSignal)=>
    (await api.members.getMyMembership({}, {signal})).member,[]));
  const isAdmin=me.data?.role===MemberRole.ADMIN&&me.data.active;
  // New file selection supersedes all prior asynchronous file and preview results.
  const fileRevision=useRef(0);
  const [bytes,setBytes]=useState<Uint8Array>();
  const [fileName,setFileName]=useState("");
  const [fileError,setFileError]=useState("");
  const [kind,setKind]=useState("");
  const [exportKind,setExportKind]=useState<PartyExportKind>(PartyExportKind.ALL);
  const [exportFields,setExportFields]=useState<PartyExportField[]>(allExportFields);
  const [exportPin,setExportPin]=useState("");
  const [exportMaximum,setExportMaximum]=useState(100);
  const [preview,setPreview]=useState<Awaited<ReturnType<typeof api.csv.previewPartyImport>>>();
  const [previewBusy,setPreviewBusy]=useState(false);
  const [fileInputRevision,setFileInputRevision]=useState(0);
  const [sources,setSources]=useState<Awaited<ReturnType<typeof api.csv.listPartyImportSources>>["sources"]>([]);
  const [sourceId,setSourceId]=useState("");
  const [sourceName,setSourceName]=useState("");
  const [sourceBusy,setSourceBusy]=useState(false);
  const [sourceError,setSourceError]=useState("");

  const [importJobs,setImportJobs]=useState<Awaited<ReturnType<typeof api.dataOperations.listPartyImportJobs>>["importJobs"]>([]);
  const [exportJobs,setExportJobs]=useState<Awaited<ReturnType<typeof api.dataExport.listPartyExportJobs>>["exportJobs"]>([]);
  const [durableBytes,setDurableBytes]=useState<Uint8Array>();
  const [durableFileName,setDurableFileName]=useState("");
  const [durableFileError,setDurableFileError]=useState("");
  const [durableJobError,setDurableJobError]=useState("");
  const [durableBusy,setDurableBusy]=useState(false);
  const [durableAction,setDurableAction]=useState("");
  const [selectedImportJobId,setSelectedImportJobId]=useState("");
  const [selectedImportRowFilter,setSelectedImportRowFilter]=useState<ImportRowStatus>(ImportRowStatus.UNSPECIFIED);
  const [selectedImportNext,setSelectedImportNext]=useState("");
  const [durableMapping,setDurableMapping]=useState({
    partyKindColumn:"kind",displayNameColumn:"display_name",sourceExternalIdColumn:"party_id",
    targetPartyIdColumn:"",externalRowKeyColumn:""
  });
  const [mappingPin,setMappingPin]=useState("");
  const [syncCursorHash,setSyncCursorHash]=useState("");
  const [syncPage,setSyncPage]=useState("");
  const [contractReason,setContractReason]=useState("");
  const [contractImport,setContractImport]=useState<{schemaVersion:number;operations:number[];externalDeliveryAuthorized:boolean}>();
  const [contractImportError,setContractImportError]=useState("");
  useEffect(()=>{setContractImport(undefined);setContractImportError("");setContractReason("");},[sourceId]);
  const syncState=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!isAdmin||!sourceId)return undefined;
    const inbound=await api.dataOperations.getInboundSyncCheckpoint({sourceId},{signal});
    const contract=inbound.contract;
    if(!contract||contract.sourceId!==sourceId)throw Error("Не найден контракт источника");
    const outbound=contract.state===SyncContractState.SUSPENDED?undefined:await api.dataOperations.listOutboundSyncRecords({
      sourceId,page:{pageSize:25,pageToken:syncPage},
      contractSchemaVersion:contract.schemaVersion,contractRevision:contract.revision
    },{signal});
    return [inbound,outbound] as const;
  },[isAdmin,sourceId,syncPage]));
  const syncMutation=useMutation({
    storageKey:"crm.data.sync.pending.v1",
    readOnlyRecovery:true,
    lookup:async(marker,signal)=>(await api.dataOperations.getSyncMutationReceipt({
      sourceId:marker.resourceId,receiptIdempotencyKey:marker.key
    },{signal})).confirmedMutation,
    refresh:async(marker)=>{
      setSourceId(marker.resourceId);setSyncCursorHash("");setSyncPage("");
      if(sourceId===marker.resourceId)await syncState.reload();
    }
  });
  const [durableDelimiter,setDurableDelimiter]=useState("44");
  const [durablePolicy,setDurablePolicy]=useState<PartialExecutionPolicy>(PartialExecutionPolicy.ALL_VALID_ROWS);
  const [selectedImportRows,setSelectedImportRows]=useState<Awaited<ReturnType<typeof api.dataOperations.listPartyImportRows>>["importRows"]>([]);

  useEffect(()=>{
    if(!isAdmin){setSources([]);return;}
    let active=true;
    const controller=new AbortController();
    void api.csv.listPartyImportSources({}, {signal:controller.signal}).then(result=>{
      if(active)setSources(result.sources);
    }).catch(error=>{
      if(active&&!controller.signal.aborted)setSourceError(api.describeError(error));
    });
    return ()=>{active=false;controller.abort();};
  },[isAdmin]);
  const knownIdentityConflict=preview?.rowIssues.some(issue=>
    issue.code==="IMPORT_SOURCE_IDENTITY_CONFLICT"||
    issue.code==="IMPORT_SOURCE_IDENTITY_TARGET_MISSING")??false;
  const exported=useReadAction<Awaited<ReturnType<typeof api.csv.previewPartyExport>>>();
  const clearSelection=async()=>{
    fileRevision.current++;
    setFileInputRevision(revision=>revision+1);
    setBytes(undefined);setFileName("");setPreview(undefined);setFileError("");
  };
  const mutation=useMutation({
    storageKey:"crm.data.csv-import.pending.v1",
    lookup:async(marker,signal)=>{
      const result=await api.csv.previewPartyImport({
        csv:new Uint8Array(),receiptIdempotencyKey:marker.key
      },{signal});
      return result.csvSha256Hex===marker.resourceId?result.confirmedMutation:undefined;
    },
    refresh:clearSelection
  });

  const loadDurableJobs=useCallback((signal?:AbortSignal)=>Promise.all([
    api.dataOperations.listPartyImportJobs({page:{pageSize:50,pageToken:""}},signal?{signal}:{}),
    api.dataExport.listPartyExportJobs({page:{pageSize:50,pageToken:""}},signal?{signal}:{})
  ]),[]);
  const refreshDurableJobs=useCallback(async()=>{
    const [imports,exports]=await loadDurableJobs();
    setImportJobs(imports.importJobs);
    setExportJobs(exports.exportJobs);
  },[loadDurableJobs]);
  const refreshImportRows=async(jobId:string,status:ImportRowStatus=ImportRowStatus.UNSPECIFIED,pageToken="")=>{
    const result=await api.dataOperations.listPartyImportRows({
      importJobId:jobId,status,page:{pageSize:50,pageToken}
    });
    setSelectedImportRows(result.importRows);
    setSelectedImportJobId(jobId);
    setSelectedImportRowFilter(status);
    setSelectedImportNext(result.pageInfo?.nextPageToken??"");
  };
  useEffect(()=>{
    if(!isAdmin){
      setImportJobs([]);setExportJobs([]);
      setSelectedImportJobId("");setSelectedImportRows([]);setSelectedImportNext("");
      return;
    }
    let active=true;
    const controller=new AbortController();
    void loadDurableJobs(controller.signal).then(([imports,exports])=>{
      if(active){
        setImportJobs(imports.importJobs);
        setExportJobs(exports.exportJobs);
      }
    }).catch(error=>{
      if(active&&!controller.signal.aborted)setDurableJobError(api.describeError(error));
    });
    return ()=>{active=false;controller.abort();};
  },[isAdmin,loadDurableJobs]);
  const createDurableImport=async()=>{
    if(!durableBytes)throw Error("Выберите CSV-файл.");
    if(!sourceId)throw Error("Сначала выберите или зарегистрируйте источник CSV выше.");
    const source=sources.find(item=>item.sourceId===sourceId);
    if(!source)throw Error("Выбранный источник больше не найден. Обновите список источников.");
    if(durableBytes.length===0||durableBytes.length>MAX_DURABLE_SOURCE_BYTES)
      throw Error("Размер исходного CSV должен быть от 1 байта до 256 КиБ.");
    const mapped={
      partyKindColumn:durableMapping.partyKindColumn.trim(),
      displayNameColumn:durableMapping.displayNameColumn.trim(),
      sourceExternalIdColumn:durableMapping.sourceExternalIdColumn.trim(),
      targetPartyIdColumn:durableMapping.targetPartyIdColumn.trim(),
      externalRowKeyColumn:durableMapping.externalRowKeyColumn.trim()
    };
    if(!mapped.partyKindColumn||!mapped.displayNameColumn||!mapped.sourceExternalIdColumn)
      throw Error("Укажите колонки типа, имени и внешнего ID.");
    const contentHash=await sha256Bytes(durableBytes);
    const createdArtifact=await api.dataOperationsSource.createPartyImportSourceArtifact({
      expectedSizeBytes:BigInt(durableBytes.length),
      expectedSha256:contentHash,
      precondition:{idempotencyKey:newId()}
    });
    const artifactId=createdArtifact.sourceArtifact?.artifactId;
    if(!artifactId)throw Error("Сервер не вернул идентификатор исходного артефакта.");
    for(let offset=0,chunkIndex=1;offset<durableBytes.length;offset+=DURABLE_SOURCE_CHUNK_BYTES,chunkIndex++){
      const chunk=durableBytes.slice(offset,Math.min(offset+DURABLE_SOURCE_CHUNK_BYTES,durableBytes.length));
      await api.dataOperationsSource.appendPartyImportSourceChunk({
        artifactId,chunkIndex,chunkSha256:await sha256Bytes(chunk),chunkBytes:chunk,
        precondition:{idempotencyKey:newId()}
      });
    }
    await api.dataOperationsSource.finalizePartyImportSourceArtifact({
      artifactId,precondition:{idempotencyKey:newId()}
    });
    const createdJob=await api.dataOperationsSource.createPartyImportJobFromSourceArtifact({
      importJobId:newId(),artifactId,sourceId,sourceName:source.displayName,sourceSystemId:sourceId,
      parserProfile:{
        format:ImportSourceFormat.CSV,encoding:ImportTextEncoding.UTF8,
        delimiterAscii:Number(durableDelimiter),quoteAscii:34,headerMode:ImportHeaderMode.REQUIRED_FIRST_ROW,
        parserVersion:ImportParserVersion.CSV_V1,
        canonicalizationVersion:ImportCanonicalizationVersion.V1
      },
      mapping:{
        partyKindColumn:mapped.partyKindColumn,displayNameColumn:mapped.displayNameColumn,
        sourceExternalIdColumn:mapped.sourceExternalIdColumn,
        ...(mapped.targetPartyIdColumn?{targetPartyIdColumn:mapped.targetPartyIdColumn}:{}),
        ...(mapped.externalRowKeyColumn?{externalRowKeyColumn:mapped.externalRowKeyColumn}:{})
      },
      partialExecutionPolicy:durablePolicy,
      ...(mappingPin?{expectedMappingVersionId:mappingPin}:{}),
      precondition:{idempotencyKey:newId()}
    });
    const job=createdJob.importJob;
    if(!job)throw Error("Сервер не вернул созданное задание импорта.");
    setSelectedImportJobId(job.importJobId);
    await refreshDurableJobs();
    await refreshImportRows(job.importJobId);
    setDurableBytes(undefined);
    setDurableFileName("");
  };
  const validateNextImportBatch=async(jobId:string)=>{
    const latest=(await api.dataOperations.getPartyImportJob({importJobId:jobId})).importJob;
    if(!latest)throw Error("Задание импорта не найдено.");
    if(latest.status!==ImportJobStatus.CREATED)throw Error("Проверка доступна только для созданного задания.");
    const startRowPosition=latest.validRows+latest.invalidRows+1;
    if(startRowPosition>latest.totalRows)throw Error("Все строки уже проверены.");
    const result=await api.dataOperations.validatePartyImportRows({
      importJobId:jobId,startRowPosition,maxRows:20,expectedVersion:latest.version,
      precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
    await refreshImportRows(jobId);
    return result.importJob;
  };
  const finalizeImportValidation=async(jobId:string)=>{
    const latest=(await api.dataOperations.getPartyImportJob({importJobId:jobId})).importJob;
    if(!latest)throw Error("Задание импорта не найдено.");
    const validated=latest.validRows+latest.invalidRows;
    if(validated!==latest.totalRows)throw Error("Сначала проверьте все строки.");
    await api.dataOperations.finalizePartyImportValidation({
      importJobId:jobId,expectedVersion:latest.version,precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
    await refreshImportRows(jobId);
  };
  const executeImportBatch=async(jobId:string)=>{
    const latest=(await api.dataOperations.getPartyImportJob({importJobId:jobId})).importJob;
    if(!latest)throw Error("Задание импорта не найдено.");
    if(latest.status!==ImportJobStatus.VALIDATED&&latest.status!==ImportJobStatus.EXECUTING)
      throw Error("Задание не готово к выполнению.");
    await api.dataOperations.startPartyImportExecution({
      importJobId:jobId,expectedVersion:latest.version,precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
    await refreshImportRows(jobId);
  };
  const cancelImport=async(jobId:string)=>{
    const latest=(await api.dataOperations.getPartyImportJob({importJobId:jobId})).importJob;
    if(!latest)throw Error("Задание импорта не найдено.");
    await api.dataOperations.cancelPartyImportJob({
      importJobId:jobId,expectedVersion:latest.version,precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
    await refreshImportRows(jobId);
  };
  const createExportJob=async()=>{
    const created=await api.dataExport.createPartyExportJob({
      exportJobId:newId(),kindFilter:exportKind,maximumResources:exportMaximum,
      fields:exportFields,...(exportPin?{expectedSpecificationVersionId:exportPin}:{}),
      precondition:{idempotencyKey:newId()}
    });
    if(!created.exportJob)throw Error("Сервер не вернул задание экспорта.");
    await api.dataExport.startPartyExportExecution({
      exportJobId:created.exportJob.exportJobId,expectedVersion:created.exportJob.version,
      precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
  };
  const resumeExportJob=async(jobId:string)=>{
    const latest=(await api.dataExport.getPartyExportJob({exportJobId:jobId})).exportJob;
    if(!latest)throw Error("Задание экспорта не найдено.");
    await api.dataExport.startPartyExportExecution({
      exportJobId:jobId,expectedVersion:latest.version,precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
  };
  const cancelExportJob=async(jobId:string)=>{
    const latest=(await api.dataExport.getPartyExportJob({exportJobId:jobId})).exportJob;
    if(!latest)throw Error("Задание экспорта не найдено.");
    await api.dataExport.cancelPartyExportJob({
      exportJobId:jobId,expectedVersion:latest.version,precondition:{idempotencyKey:newId()}
    });
    await refreshDurableJobs();
  };
  const runDurableAction=async(action:string,operation:()=>Promise<unknown>)=>{
    setDurableAction(action);setDurableJobError("");
    try{await operation();}
    catch(error){setDurableJobError(api.describeError(error));}
    finally{setDurableAction("");}
  };

  if(me.busy&&!me.data)return <>
    <PageHeader title="Импорт и экспорт" description="Доступно администратору."/>
    <p role="status">Проверяем права доступа…</p>
  </>;
  if(me.error&&!me.data)return <>
    <PageHeader title="Импорт и экспорт" description="Доступно администратору."/>
    <FeedbackPanel tone="danger" title={me.error}/>
  </>;
  if(!isAdmin)return <>
    <PageHeader title="Импорт и экспорт" description="Доступно администратору."/>
    <p role="status">Раздел доступен только администратору.</p>
  </>;

  return <>
    <PageHeader title="Импорт и экспорт" description="Доступно администратору. CSV-импорт создаёт новых участников; ID исходной системы не заменяют ID CRM."/>
    <Card title="Экспорт участников">
      <SelectField label="Тип экспорта" value={kind} onChange={e=>{setKind(e.target.value===""?"":String(enumValue(e.target.value,[PartyKind.PERSON,PartyKind.ORGANIZATION],"Тип экспорта")));}}>
        <option value="">Все</option><option value={PartyKind.PERSON}>Люди</option><option value={PartyKind.ORGANIZATION}>Организации</option>
      </SelectField>
      <p><Button disabled={exported.busy} onClick={()=>void exported.run(async signal=>{
        const result=await api.csv.previewPartyExport(kind?
          {kind:enumValue(kind,[PartyKind.PERSON,PartyKind.ORGANIZATION],"Тип экспорта")}:{},{signal});
        // The generated Protobuf bytes are the downloaded file. No business REST route.
        downloadCsv(result.csv,"crm-parties.csv");
        return result;
      })}>Скачать CSV</Button></p>
      {exported.error&&<FeedbackPanel tone="danger" title={exported.error}/>}
      {exported.data&&<p>Записей: {exported.data.count}. Предел: {exported.data.maximumTenantParties} участников в организации.</p>}
      <p>Файл содержит party_id, kind, display_name, resource_version.</p>
    </Card>
    <Card title="Импорт участников">
      <SelectField label="Источник CSV (необязательно)" value={sourceId}
        disabled={mutation.busy||mutation.pending||previewBusy||sourceBusy} onChange={e=>{
        setSourceId(e.target.value);setMappingPin("");setSyncCursorHash("");setSyncPage("");setPreview(undefined);mutation.changed();
      }}>
        <option value="">Без источника — действующий импорт</option>
        {sources.map(source=><option key={source.sourceId} value={source.sourceId}>{source.displayName}</option>)}
      </SelectField>
      <TextField label="Название нового источника" value={sourceName}
        disabled={sourceBusy||previewBusy||mutation.busy||mutation.pending}
        onChange={e=>{setSourceName(e.target.value);mutation.changed();}}/>
      <p><Button disabled={!sourceName.trim()||sourceBusy||previewBusy||mutation.busy||mutation.pending} onClick={async()=>{
        setSourceBusy(true);setSourceError("");
        try {
          const registered=await api.csv.registerPartyImportSource({
            displayName:sourceName,precondition:{idempotencyKey:mutation.key}
          });
          mutation.changed();
          const refreshed=await api.csv.listPartyImportSources({});
          setSources(refreshed.sources);
          if(registered.source?.sourceId){setSourceId(registered.source.sourceId);setMappingPin("");setSyncCursorHash("");setSyncPage("");}
          setSourceName("");setPreview(undefined);mutation.changed();
        } catch(error) {
          setSourceError(api.describeError(error));
        } finally {setSourceBusy(false);}
      }}>Добавить источник</Button></p>
      {sourceError&&<FeedbackPanel tone="danger" title={sourceError}/>}
      <TextField key={fileInputRevision} label="CSV-файл" type="file" accept=".csv,text/csv" disabled={mutation.busy||mutation.pending||previewBusy||sourceBusy} onChange={async e=>{
        const file=e.target.files?.[0],revision=++fileRevision.current;
        setBytes(undefined);setPreview(undefined);setPreviewBusy(false);
        setFileError("");mutation.changed();
        if(!file){setFileName("");return;}
        setFileName(file.name);
        if(file.size>16*1024){setFileError("Максимальный размер — 16 КиБ.");return;}
        try {
          const selectedBytes=new Uint8Array(await file.arrayBuffer());
          if(revision===fileRevision.current)setBytes(selectedBytes);
        } catch(error) {
          if(revision===fileRevision.current)setFileError(api.describeError(error));
        }
      }}/>
      <p>Простой CSV: две колонки <code>kind,display_name</code>. Тип: <code>person</code> для человека или <code>organization</code> для организации. Существующий формат с четырьмя колонками <code>party_id,kind,display_name,resource_version</code> тоже поддерживается.</p>
      <p><a download="crm-parties-template.csv" href={"data:text/csv;charset=utf-8,"+encodeURIComponent("kind,display_name\r\nperson,Пример человека\r\norganization,Пример организации\r\n")}>Скачать простой шаблон CSV</a></p>
      <p>Файл UTF-8, до 20 строк и 16 КиБ. Без источника действует прежний create-only импорт. С выбранным источником нужен четырёхколоночный файл: CRM сопоставит внешний ID, найдёт прежнего участника и покажет расхождения до записи.</p>
      <Button disabled={!bytes||previewBusy||sourceBusy||mutation.busy||mutation.pending} onClick={async()=>{
        if(!bytes)return;
        const revision=fileRevision.current,selectedBytes=bytes;
        setPreviewBusy(true);setFileError("");
        try {
          const candidate=await api.csv.previewPartyImport({
            csv:selectedBytes,sourceId:sourceId||undefined
          });
          if(revision===fileRevision.current)setPreview(candidate);
        } catch(error) {
          if(revision===fileRevision.current)setFileError(api.describeError(error));
        } finally {
          if(revision===fileRevision.current)setPreviewBusy(false);
        }
      }}>Проверить импорт</Button>
      {fileError&&<FeedbackPanel tone="danger" title={fileError}/>}
      {preview&&<>
        {sourceId
          ?<p>{fileName}: записей {preview.count}; новых участников {preview.newCount}, найдено по внешнему ID {preview.matchedCount}.</p>
          :<p>{fileName}: записей {preview.count}, ранее импортировано {preview.previouslyImported}.</p>}
        {sourceId&&knownIdentityConflict&&<p role="status">Обнаружены расхождения по известному ID источника. Импорт всего файла запрещён; исправьте CSV. Данные не записаны.</p>}
        {preview.rowIssues.length>0?<section aria-label="Ошибки CSV">
          <p role="status">Найдено ошибок: {preview.rowIssues.length}. Импорт всего файла запрещён. Исправьте CSV и проверьте повторно; участники не созданы.</p>
          <ol>{preview.rowIssues.map((issue,index)=><li key={issue.rowPosition+"-"+issue.field+"-"+index}>
            Строка данных {issue.rowPosition} · {csvColumnLabels[issue.field]??issue.field}: {csvErrorLabels[issue.code]??"Некорректное значение ("+issue.code+")"}
          </li>)}</ol>
        </section>:<>
          <details><summary>{sourceId?"ID участников (новые и найденные)":"Создаваемые ID"}</summary><ul>{preview.targetPartyIds.map(id=><li key={id}>{id}</li>)}</ul></details>
          <p><Button disabled={mutation.busy||mutation.pending||sourceBusy||!bytes} onClick={()=>void mutation.runIntent(()=>{
            if(!bytes)throw Error("Выберите файл");
            return prepareMutation(api.csv.applyPartyImport,{
              csv:bytes,sourceId:sourceId||undefined,
              expectedSha256Hex:preview.csvSha256Hex,
              expectedPreviewFingerprint:sourceId?preview.previewFingerprint:"",
              precondition:{idempotencyKey:mutation.key}
            },preview.csvSha256Hex);
          },clearSelection)}>Подтвердить импорт</Button></p>
        </>}
      </>}<MutationNotice state={mutation}/>
    </Card>

    <Card title="Пакетные задания CSV">
      <p>Долгоживущий импорт хранит исходный файл частями, проверяет строки на сервере и выполняет запись ограниченными пакетами. React не разбирает CSV и не рассчитывает данные.</p>
      <p>Источник для задания: {sources.find(item=>item.sourceId===sourceId)?.displayName??"не выбран"}.</p>
      <TextField label="Файл для пакетного импорта" type="file" accept=".csv,text/csv" disabled={durableBusy||!!durableAction}
        onChange={async event=>{
          const file=event.target.files?.[0];setDurableBytes(undefined);setDurableFileName("");setDurableFileError("");
          if(!file)return;
          setDurableFileName(file.name);
          if(file.size===0||file.size>MAX_DURABLE_SOURCE_BYTES){
            setDurableFileError("Размер файла должен быть от 1 байта до 256 КиБ.");return;
          }
          try{setDurableBytes(new Uint8Array(await file.arrayBuffer()));}
          catch(error){setDurableFileError(api.describeError(error));}
        }}/>
      {durableFileName&&<p>Выбран файл: {durableFileName}</p>}
      <p>Лимит исходного файла — 256 КиБ, части передаются по 16 КиБ. Выбранный источник, профиль CSV v1 и маппинг сохраняются в задании. Проверка строк не меняет карточки участников.</p>
      <details><summary>Настроить профиль и колонки CSV</summary>
        {mappingPin&&<p>Выбрана сохранённая версия маппинга: <code>{mappingPin}</code></p>}
        {mappingPin&&<Button variant="secondary" disabled={durableBusy||!!durableAction}
          onClick={()=>setMappingPin("")}>Редактировать как новую версию</Button>}
        <SelectField label="Разделитель CSV" value={durableDelimiter} disabled={durableBusy||!!durableAction}
          onChange={e=>setDurableDelimiter(e.target.value)}>
          <option value="44">Запятая</option><option value="59">Точка с запятой</option><option value="9">Табуляция</option>
        </SelectField>
        {([["partyKindColumn","Колонка типа"],["displayNameColumn","Колонка имени"],
          ["sourceExternalIdColumn","Колонка внешнего ID"],["targetPartyIdColumn","Колонка целевого ID (необязательно)"],
          ["externalRowKeyColumn","Колонка ключа строки (необязательно)"]] as const).map(([field,label])=>
          <TextField key={field} label={label} value={durableMapping[field]} disabled={durableBusy||!!durableAction||!!mappingPin}
            onChange={e=>setDurableMapping(previous=>({...previous,[field]:e.target.value}))}/>)}
        <SelectField label="Политика выполнения" value={String(durablePolicy)} disabled={durableBusy||!!durableAction}
          onChange={e=>setDurablePolicy(enumValue(e.target.value,[PartialExecutionPolicy.ALL_VALID_ROWS,PartialExecutionPolicy.REQUIRE_ALL_VALID],"Политика"))}>
          <option value={PartialExecutionPolicy.ALL_VALID_ROWS}>Только корректные строки</option>
          <option value={PartialExecutionPolicy.REQUIRE_ALL_VALID}>Только если все строки корректны</option>
        </SelectField>
      </details>
      {durableFileError&&<FeedbackPanel tone="danger" title={durableFileError}/>}
      <Button disabled={!durableBytes||!sourceId||durableBusy||!!durableAction}
        onClick={()=>void runDurableAction("create-import",async()=>{
          setDurableBusy(true);
          try{await createDurableImport();}
          finally{setDurableBusy(false);}
        })}>Загрузить файл и создать задание импорта</Button>
      <Button disabled={durableBusy||!!durableAction} onClick={()=>void runDurableAction("refresh",refreshDurableJobs)}>Обновить задания</Button>
      {durableJobError&&<FeedbackPanel tone="danger" title={durableJobError}/>}
      <section aria-label="Задания импорта">
        <h3>Импорт</h3>
        {importJobs.length===0?<p>Заданий импорта пока нет.</p>:importJobs.map(job=>{
          const validated=job.validRows+job.invalidRows;
          const selected=selectedImportJobId===job.importJobId;
          return <article key={job.importJobId}>
            <p><strong>{job.sourceName}</strong> · {importStatusLabel(job.status)}</p>
            <p>Проверено: {validated}/{job.totalRows}; корректных: {job.validRows}; с ошибками: {job.invalidRows}; выполнено: {job.succeededRows}; checkpoint: {job.checkpointRowPosition}; версия: {job.version.toString()}</p>
            <p><code>{job.importJobId}</code></p>
            <details><summary>Сохранённая спецификация импорта</summary>
              <p>Источник: {job.sourceSystemId||"Не определён"} · артефакт: {job.sourceArtifactId}</p>
              <p>SHA-256 файла: <code>{job.sourceSha256Hex}</code></p>
              <p>Версия маппинга: <code>{job.mappingVersionId}</code></p>
              {job.mapping&&job.sourceId===sourceId&&<Button variant="secondary" disabled={durableBusy||!!durableAction}
                onClick={()=>{
                  const mapping=job.mapping;
                  if(!mapping)return;
                  setDurableMapping({partyKindColumn:mapping.partyKindColumn,displayNameColumn:mapping.displayNameColumn,
                    sourceExternalIdColumn:mapping.sourceExternalIdColumn??"",targetPartyIdColumn:mapping.targetPartyIdColumn??"",
                    externalRowKeyColumn:mapping.externalRowKeyColumn??""});
                  setMappingPin(job.mappingVersionId);
                }}>Использовать эту версию маппинга</Button>}
              <p>Парсер: {job.parserProfileVersion} · разделитель ASCII: {job.parserProfile?.delimiterAscii??"—"}</p>
              {job.mapping?<ul>
                <li>Тип: {job.mapping.partyKindColumn}</li><li>Имя: {job.mapping.displayNameColumn}</li>
                <li>Внешний ID: {job.mapping.sourceExternalIdColumn??"—"}</li>
                <li>Целевой ID: {job.mapping.targetPartyIdColumn??"Формируется сервером"}</li>
                <li>Ключ строки: {job.mapping.externalRowKeyColumn??"Позиция строки"}</li>
              </ul>:<p>Маппинг не предоставлен сервером.</p>}
            </details>
            {job.status===ImportJobStatus.CREATED&&validated<job.totalRows&&
              <Button disabled={!!durableAction||durableBusy} onClick={()=>void runDurableAction(job.importJobId,()=>validateNextImportBatch(job.importJobId))}>Проверить следующую пачку</Button>}
            {job.status===ImportJobStatus.CREATED&&validated===job.totalRows&&
              <Button disabled={!!durableAction||durableBusy} onClick={()=>void runDurableAction(job.importJobId,()=>finalizeImportValidation(job.importJobId))}>Завершить проверку</Button>}
            {(job.status===ImportJobStatus.VALIDATED||job.status===ImportJobStatus.EXECUTING)&&
              <Button disabled={!!durableAction||durableBusy} onClick={()=>void runDurableAction(job.importJobId,()=>executeImportBatch(job.importJobId))}>Выполнить следующую пачку</Button>}
            {job.status!==ImportJobStatus.COMPLETED&&job.status!==ImportJobStatus.CANCELLED&&
              <Button disabled={!!durableAction||durableBusy} onClick={()=>void runDurableAction(job.importJobId,()=>cancelImport(job.importJobId))}>Отменить</Button>}
            <Button disabled={!!durableAction||durableBusy} onClick={()=>void runDurableAction("rows-"+job.importJobId,()=>refreshImportRows(job.importJobId))}>Показать результаты строк</Button>
            {selected&&<>
              <SelectField label="Фильтр строк" value={String(selectedImportRowFilter)} disabled={!!durableAction||durableBusy}
                onChange={e=>{const status=enumValue(e.target.value,[ImportRowStatus.UNSPECIFIED,ImportRowStatus.VALID,
                  ImportRowStatus.INVALID,ImportRowStatus.SUCCEEDED,ImportRowStatus.FAILED_RETRYABLE],"Статус строки");
                  void runDurableAction("rows-filter",()=>refreshImportRows(job.importJobId,status));}}>
                <option value={ImportRowStatus.UNSPECIFIED}>Все</option><option value={ImportRowStatus.VALID}>Проверенные</option>
                <option value={ImportRowStatus.INVALID}>С ошибками</option><option value={ImportRowStatus.SUCCEEDED}>Записанные</option>
                <option value={ImportRowStatus.FAILED_RETRYABLE}>Ожидают повтора</option>
              </SelectField>
              {selectedImportRows.length===0?<p>Нет строк в выбранном состоянии.</p>:<ol>{selectedImportRows.map(row=><li key={row.importRowId}>
                Строка {row.rowPosition}: {row.displayName||"—"} · {row.status===ImportRowStatus.VALID?"проверена":row.status===ImportRowStatus.INVALID?"ошибка":row.status===ImportRowStatus.SUCCEEDED?"записана":row.status===ImportRowStatus.FAILED_RETRYABLE?"ожидает повтора":"—"}
                {row.status===ImportRowStatus.SUCCEEDED&&row.targetPartyId&&<> · <a href={partyHref(row.targetPartyId)}>Открыть участника</a></>}
                {row.expectedPartyVersion!==undefined&&<p>Версия найденной записи при проверке: {row.expectedPartyVersion.toString()}</p>}
                {row.sourceExternalIdSha256&&<details><summary>Хеш внешнего ID</summary><code>{row.sourceExternalIdSha256}</code></details>}
                {row.diagnostics.map((diagnostic,index)=><p key={index}>{csvErrorLabels[diagnostic.code]??diagnostic.code} ({diagnostic.field})</p>)}
                {row.lastExecutionErrorCode&&<p>Ошибка исполнения: {row.lastExecutionErrorCode}</p>}
              </li>)}</ol>}
              <Button variant="secondary" disabled={!!durableAction||durableBusy}
                onClick={()=>void runDurableAction("rows-first",()=>refreshImportRows(job.importJobId,selectedImportRowFilter))}>Первая страница</Button>
              <Button variant="secondary" disabled={!selectedImportNext||!!durableAction||durableBusy}
                onClick={()=>void runDurableAction("rows-next",()=>refreshImportRows(job.importJobId,selectedImportRowFilter,selectedImportNext))}>Следующая страница</Button>
            </>}
          </article>;
        })}
      </section>
      <section aria-label="Внутренняя синхронизация">
        <h3>Внутренняя синхронизация источника</h3>
        <p>Локальные подтверждения версий и курсоров. Внешний провайдер не подключён; подтверждение не означает доставку.</p>
        <MutationNotice state={syncMutation}/>
        {!sourceId?<p>Выберите источник CSV выше.</p>:<>
          {syncState.error&&<FeedbackPanel tone="danger" title={syncState.error}/>}
          <Button disabled={syncState.busy||!!durableAction} onClick={()=>void runDurableAction("sync-refresh",syncState.reload)}>Обновить состояние синхронизации</Button>
          {syncState.data?.[0].checkpoint&&<p>Входной checkpoint: {syncState.data[0].checkpoint.sequence.toString()} · {syncState.data[0].checkpoint.importJobId||"Нет принятого задания"}</p>}
          {syncState.data?.[0].contract?.sourceId===sourceId&&(()=>{
            const contract=syncState.data[0].contract!;
            return <>
              <p>Контракт синхронизации: схема v{contract.schemaVersion} · редакция {contract.revision.toString()} · {contract.state===SyncContractState.SUSPENDED?"Приостановлен":contract.revision===0n?"Совместимый исходный":"Активен"}</p>
              <p>Внешняя доставка не разрешена. {contract.reason}</p>
              {syncState.data?.[0].quota&&<p>Квота организации: {syncState.data[0].quota.used} из {syncState.data[0].quota.limit} новых подтверждений за минуту UTC. Сброс: {new Date(Number(syncState.data[0].quota.resetAtUnixSeconds)*1000).toISOString()}. Повторы и чтение не расходуют квоту.</p>}
              {syncState.data?.[0].reconciliation&&<p>
                Входной checkpoint {syncState.data[0].reconciliation.latestInboundSequence.toString()} · редакция контракта {syncState.data[0].reconciliation.latestInboundContractRevision.toString()} · локальных подтверждений {syncState.data[0].reconciliation.localOutboundAcknowledgements.toString()} · текущих неподтверждённых версий {syncState.data[0].reconciliation.currentUnacknowledgedBindings.toString()} · внешний результат: неизвестно.
              </p>}
              {syncState.data?.[0].reconciliation&&<p>
                Из неподтверждённых: ограничение обработки {syncState.data[0].reconciliation.indexedPrivacyBlockedBindings.toString()} · требуется каноническая привязка {syncState.data[0].reconciliation.indexedLineageBlockedBindings.toString()} · без этих блокировок {syncState.data[0].reconciliation.bindingsWithoutIndexedBlock.toString()}. Диагностика по индексам, не разрешение на отправку; проверки владельца и состояние контракта обязательны.
              </p>}
              {syncState.data?.[0].supportedProfile&&<Button variant="secondary" onClick={()=>{
                const profile=syncState.data?.[0].supportedProfile;
                if(profile)downloadCsv(new TextEncoder().encode(JSON.stringify({schemaVersion:profile.schemaVersion,operations:profile.operations,externalDeliveryAuthorized:profile.externalDeliveryAuthorized},null,2)),"crm-sync-contract-v"+profile.schemaVersion+".json","application/json");
              }}>Скачать профиль контракта</Button>}
              <TextField label="Импорт профиля контракта" type="file" accept=".json,application/json" onChange={async event=>{
                const file=event.target.files?.[0];setContractImport(undefined);setContractImportError("");
                if(!file)return;
                try{
                  if(file.size>4096)throw Error("Слишком большой профиль.");
                  const raw:unknown=JSON.parse(await file.text());
                  if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error("Некорректный профиль.");
                  const p=raw as Record<string,unknown>;
                  if(Object.keys(p).sort().join(",")!=="externalDeliveryAuthorized,operations,schemaVersion"||
                    typeof p.schemaVersion!=="number"||!Number.isInteger(p.schemaVersion)||
                    !Array.isArray(p.operations)||p.operations.length>16||!p.operations.every(x=>typeof x==="number"&&Number.isInteger(x))||
                    typeof p.externalDeliveryAuthorized!=="boolean")throw Error("Некорректный профиль.");
                  setContractImport({schemaVersion:p.schemaVersion,operations:p.operations as number[],externalDeliveryAuthorized:p.externalDeliveryAuthorized});
                }catch{setContractImportError("Не удалось прочитать профиль контракта.");}
              }}/>
              {contractImportError&&<FeedbackPanel tone="danger" title={contractImportError}/>}
              {contractImport&&<p>Профиль v{contractImport.schemaVersion} прочитан. Совместимость проверит сервер при изменении контракта. <Button variant="secondary" onClick={()=>setContractImport(undefined)}>Сбросить импорт</Button></p>}
              <TextField label="Причина изменения контракта" value={contractReason} onChange={e=>setContractReason(e.target.value)}/>
              <Button variant="secondary" disabled={!contractReason.trim()||syncMutation.busy||syncMutation.pending||syncState.busy}
                onClick={()=>void syncMutation.runIntent(()=>{
                  const prepared=prepareMutation(api.dataOperations.changeSyncContract,{
                    sourceId,schemaVersion:contract.schemaVersion,state:contract.state===SyncContractState.SUSPENDED?SyncContractState.ACTIVE:contract.revision===0n?SyncContractState.ACTIVE:SyncContractState.SUSPENDED,
                    reason:contractReason.trim(),precondition:{idempotencyKey:syncMutation.key,expectedVersion:contract.revision},
                    ...(contractImport?{importedProfile:contractImport}:{})
                  },sourceId);
                  return {...prepared,marker:{...prepared.marker,expectedVersion:contract.revision.toString()}};
                },async()=>{setContractReason("");setContractImport(undefined);setSyncPage("");await syncState.reload();})}>
                {contract.state===SyncContractState.SUSPENDED?"Возобновить контракт":contract.revision===0n?"Закрепить версию контракта":"Приостановить контракт"}
              </Button>
            </>;
          })()}
          <TextField label="SHA-256 нового входного курсора" value={syncCursorHash} onChange={e=>setSyncCursorHash(e.target.value)} />
          {importJobs.filter(job=>job.sourceId===sourceId&&job.status===ImportJobStatus.COMPLETED&&job.succeededRows===job.totalRows&&job.invalidRows===0).map(job=><p key={job.importJobId}>
            {job.importJobId} · {job.mappingVersionId}
            <Button disabled={!!durableAction||syncMutation.busy||syncMutation.pending||syncState.busy||!/^[a-f0-9]{64}$/.test(syncCursorHash)||!syncState.data?.[0].checkpoint||syncState.data[0].contract?.state!==SyncContractState.ACTIVE}
              onClick={()=>void syncMutation.runIntent(()=>{
                const checkpoint=syncState.data?.[0].checkpoint;
                if(!checkpoint||checkpoint.sourceId!==sourceId)throw Error("Обновите checkpoint источника.");
                const prepared=prepareMutation(api.dataOperations.commitInboundSyncCheckpoint,{
                  sourceId,expectedSequence:checkpoint.sequence,previousCursorSha256:checkpoint.cursorSha256,
                  nextCursorSha256:syncCursorHash,importJobId:job.importJobId,importJobVersion:job.version,
                  mappingVersionId:job.mappingVersionId,artifactSha256:job.sourceSha256Hex,
                  contractSchemaVersion:syncState.data?.[0].contract?.schemaVersion,
                  contractRevision:syncState.data?.[0].contract?.revision,
                  precondition:{idempotencyKey:syncMutation.key}
                },sourceId);
                // The receipt version is the next journal sequence, not a Party version.
                return {...prepared,marker:{...prepared.marker,expectedVersion:checkpoint.sequence.toString()}};
              },async()=>{setSyncCursorHash("");await syncState.reload();})}>Принять завершённое задание в checkpoint</Button>
          </p>)}
          <h4>Ожидающие подтверждения версии участников</h4>
          {syncState.data?.[1]?.records.map(record=><article key={record.externalIdSha256}>
            <p>{record.displayName||"Недоступна каноническая привязка"} · версия {record.partyVersion.toString()}</p>
            <p><a href={partyHref(record.partyId)}>Открыть участника</a> · {record.blockedReason||"Ожидает локального подтверждения"}</p>
            {!record.blockedReason&&<Button disabled={!!durableAction||syncState.busy||syncMutation.busy||syncMutation.pending} onClick={()=>void syncMutation.runIntent(()=>{
              if(record.sourceId!==sourceId||record.partyVersion<=0n)throw Error("Обновите версию источника.");
              const prepared=prepareMutation(api.dataOperations.acknowledgeOutboundSyncRecord,{
                sourceId:record.sourceId,externalIdSha256:record.externalIdSha256,
                partyId:record.partyId,partyVersion:record.partyVersion,envelopeSha256:record.envelopeSha256,
                contractSchemaVersion:syncState.data?.[0].contract?.schemaVersion,
                contractRevision:syncState.data?.[0].contract?.revision,
                precondition:{idempotencyKey:syncMutation.key}
              },sourceId);
              // Acknowledgement receipts identify the observed Party version.
              return {...prepared,marker:{...prepared.marker,expectedVersion:(record.partyVersion-1n).toString()}};
            },async()=>{setSyncPage("");await syncState.reload();})}>Подтвердить локальную версию</Button>}
          </article>)}
          <Button variant="secondary" disabled={!syncPage||syncState.busy||!!durableAction} onClick={()=>setSyncPage("")}>Первая страница синхронизации</Button>
          <Button variant="secondary" disabled={!syncState.data?.[1]?.pageInfo?.nextPageToken||syncState.busy||!!durableAction}
            onClick={()=>setSyncPage(syncState.data?.[1]?.pageInfo?.nextPageToken??"")}>Следующая страница синхронизации</Button>
        </>}
      </section>
      <section aria-label="Задания экспорта">
        <h3>Экспорт</h3>
        <SelectField label="Тип пакетного экспорта" value={exportKind}
          disabled={!!exportPin||!!durableAction||durableBusy}
          onChange={e=>setExportKind(enumValue(e.target.value,[PartyExportKind.ALL,PartyExportKind.PERSON,PartyExportKind.ORGANIZATION],"Тип пакетного экспорта"))}>
          <option value={PartyExportKind.ALL}>Все</option><option value={PartyExportKind.PERSON}>Люди</option><option value={PartyExportKind.ORGANIZATION}>Организации</option>
        </SelectField>
        <p>Поля CSV пакетного экспорта (порядок определён сервером; идентификатор обязателен).</p>
        {allExportFields.map(field=><TextField key={field} type="checkbox" label={exportFieldLabels[field]??""}
          checked={exportFields.includes(field)} disabled={field===PartyExportField.PARTY_ID||!!exportPin||!!durableAction||durableBusy}
          onChange={event=>setExportFields(old=>event.target.checked?[...old,field]:old.filter(value=>value!==field))}/>)}
        <TextField label="Максимум записей экспорта" type="number" min={1} max={100} step={1} value={exportMaximum}
          disabled={!!exportPin||!!durableAction||durableBusy} onChange={event=>setExportMaximum(Number(event.target.value))}/>
        {exportPin&&<p>Закреплена версия <code>{exportPin}</code>. <Button variant="secondary" disabled={!!durableAction||durableBusy}
          onClick={()=>setExportPin("")}>Изменить спецификацию</Button></p>}
        <Button disabled={!!durableAction||durableBusy||!Number.isInteger(exportMaximum)||exportMaximum<1||exportMaximum>100} onClick={()=>void runDurableAction("create-export",createExportJob)}>Создать пакетный экспорт участников</Button>
        {exportJobs.length===0?<p>Заданий экспорта пока нет.</p>:exportJobs.map(job=><article key={job.exportJobId}>
          <p><strong>{job.exportJobId}</strong> · {exportStatusLabel(job.status)}</p>
          {job.privacyCaseId&&<p>Частичный экспорт Privacy: обращение {job.privacyCaseId} · версия {job.privacyCaseVersion?.toString()} · <a href={partyHref(job.privacySubjectPartyId??"")}>Исходный субъект</a></p>}
          <p>Версия спецификации: <code>{job.specificationVersionId}</code></p>
          <p>Поля: {job.fields.map(field=>exportFieldLabels[field]??"Неизвестно").join(", ")}</p>
          <Button variant="secondary" disabled={!!job.privacyCaseId||!job.specificationVersionId||!job.fields.length||!!durableAction||durableBusy}
            onClick={()=>{setExportKind(job.kindFilter);
              setExportMaximum(job.maximumResources);setExportFields(job.fields);setExportPin(job.specificationVersionId);}}>Использовать спецификацию экспорта</Button>
          <p>Выбрано: {job.selectedResources}; checkpoint: {job.checkpointManifestPosition}; попыток: {job.executionAttempts}; частей: {job.chunkCount}; размер: {job.sizeBytes.toString()} байт.</p>
          {job.privacyStale&&<p role="status">Доступ к прежнему CSV закрыт после минимизации исходных данных. История сохранена; файл не считается удалённым. Создайте новый экспорт актуальных записей.</p>}
          {job.status!==PartyExportJobStatus.COMPLETED&&job.status!==PartyExportJobStatus.CANCELLED&&
            <Button disabled={job.privacyStale||!!durableAction||durableBusy} onClick={()=>void runDurableAction(job.exportJobId,()=>resumeExportJob(job.exportJobId))}>Продолжить экспорт</Button>}
          {job.status!==PartyExportJobStatus.COMPLETED&&job.status!==PartyExportJobStatus.CANCELLED&&
            <Button disabled={!!durableAction||durableBusy} onClick={()=>void runDurableAction("cancel-"+job.exportJobId,()=>cancelExportJob(job.exportJobId))}>Отменить</Button>}
          {job.status===PartyExportJobStatus.COMPLETED&&
            <Button disabled={job.privacyStale||!!durableAction||durableBusy} onClick={()=>void runDurableAction("download-"+job.exportJobId,()=>downloadExportJob(job.exportJobId))}>Скачать неизменяемый файл</Button>}
        </article>)}
      </section>
    </Card>
  </>;
}
