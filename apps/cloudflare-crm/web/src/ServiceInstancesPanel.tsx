import {useCallback,useState} from "react";
import {Button,Card,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import {ContractState,ServiceEvidenceKind} from "@ultimate-crm/client/cloudflare";
import type {Contract,RegisteredServiceInstance} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

export function ServiceInstancesPanel({contract,canWrite,parentBusy}:{contract:Contract;canWrite:boolean;parentBusy:boolean}){
  const [cursor,setCursor]=useState("");
  const [instanceId,setInstanceId]=useState<string>(newId);
  const [lineIndex,setLineIndex]=useState("");
  const [serial,setSerial]=useState("");
  const [selectedId,setSelectedId]=useState("");
  const [kind,setKind]=useState<ServiceEvidenceKind>(ServiceEvidenceKind.DELIVERY);
  const [occurredAt,setOccurredAt]=useState("");
  const [reference,setReference]=useState("");
  const [extensionReason,setExtensionReason]=useState("");
  const [historyVersion,setHistoryVersion]=useState("");
  const [historical,setHistorical]=useState<RegisteredServiceInstance>();
  const list=useQuery(useCallback((signal:AbortSignal)=>api.contracts.listServiceInstances({contractId:contract.contractId,page:{pageSize:50,pageToken:cursor}},{signal}),[contract.contractId,cursor]));
  const detail=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!selectedId)return undefined;
    const value=(await api.contracts.getServiceInstance({instanceId:selectedId},{signal})).instance;
    if(!value||value.contractId!==contract.contractId)throw Error("Экземпляр не принадлежит договору");
    return value;
  },[selectedId,contract.contractId]));
  const mutation=useMutation({
    storageKey:"crm.contracts.service-instance.pending.v1."+contract.contractId,
    lookup:async({resourceId,key},signal)=>(await api.contracts.getServiceInstance({instanceId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:async({resourceId})=>{setSelectedId(resourceId);setHistorical(undefined);await list.reload();await detail.reload();}
  });
  const busy=parentBusy||mutation.busy||mutation.pending;
  const selected=detail.data?.instanceId===selectedId?detail.data:undefined;
  const active=contract.effectiveState===ContractState.ACTIVE;
  const current=historical??selected;
  const register=()=>void mutation.runIntent(()=>prepareMutation(api.contracts.registerServiceInstance,{
    instanceId,contractId:contract.contractId,contractVersion:contract.version,lineIndex:Number(lineIndex),...(serial.trim()?{serial:serial.trim()}:{}),
    precondition:{idempotencyKey:mutation.key}
  },instanceId),async()=>{setSelectedId(instanceId);setHistorical(undefined);setInstanceId(newId());setSerial("");await list.reload();});
  const record=()=>{if(!selected)return;void mutation.runIntent(()=>prepareMutation(api.contracts.recordServiceInstanceEvidence,{
    instanceId:selected.instanceId,kind,occurredAt:timestamp(occurredAt),reference,
    precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
  },selected.instanceId),async()=>{setOccurredAt("");setReference("");await Promise.all([detail.reload(),list.reload()]);});};
  const extend=()=>{if(!selected)return;void mutation.runIntent(()=>prepareMutation(api.contracts.extendServiceInstanceWarranty,{
    instanceId:selected.instanceId,contractVersion:contract.version,reason:extensionReason,
    precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
  },selected.instanceId),async()=>{setExtensionReason("");await Promise.all([detail.reload(),list.reload()]);});};
  const readHistory=async()=>{
    if(!selected)return;
    try{const response=await api.contracts.getServiceInstance({instanceId:selected.instanceId,version:BigInt(historyVersion)});
      if(!response.instance||response.instance.contractId!==contract.contractId)throw Error("Версия не найдена");
      setHistorical(response.instance);
    }catch(error){await mutation.reportError(error);}
  };
  return <Card title="Обслуживаемые экземпляры и гарантия">
    <p>Каждый экземпляр связан с одной позицией договора и редакцией гарантийных условий при регистрации.</p>
    {canWrite&&active&&<FormGrid>
      <TextField label="ID экземпляра" value={instanceId} onChange={e=>{setInstanceId(e.target.value);mutation.changed();}}/>
      <SelectField label="Позиция экземпляра" value={lineIndex} onChange={e=>{setLineIndex(e.target.value);mutation.changed();}}>
        <option value="">Выберите позицию</option>
        {contract.source?.lines.map((l,i)=><option key={i} value={String(i)}>{i+1}. {l.itemName} · количество {l.quantity}</option>)}
      </SelectField>
      <TextField label="Серийный номер (необязательно)" value={serial} onChange={e=>{setSerial(e.target.value);mutation.changed();}}/>
      <Button disabled={busy||lineIndex===""||!instanceId.trim()} onClick={register}>Зарегистрировать экземпляр</Button>
    </FormGrid>}
    <QueryNotice query={list}/>
    {list.data?.instances.map(i=><p key={i.instanceId}>
      <Button variant="secondary" disabled={busy} onClick={()=>{setSelectedId(i.instanceId);setHistorical(undefined);setHistoryVersion("");mutation.changed();}}>Экземпляр {i.serial??i.instanceId}</Button>
      {" · позиция "}{(i.line?.lineIndex??0)+1} · v{i.version.toString()}
    </p>)}
    {cursor&&<Button variant="secondary" disabled={busy} onClick={()=>setCursor("")}>Первая страница экземпляров</Button>}
    {list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" disabled={busy} onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница экземпляров</Button>}
    {selectedId&&<QueryNotice query={detail}/>}
    {current&&<Card title={"Экземпляр "+current.instanceId}>
      <p>Версия {current.version.toString()} · серийный номер {current.serial??"—"} · редакция договора {current.contractRevision.toString()}</p>
      <p>Поставка: {dateText(current.delivery?.occurredAt)} · {current.delivery?.reference??"—"}</p>
      <p>Установка: {dateText(current.installation?.occurredAt)} · {current.installation?.reference??"—"}</p>
      <p>Приёмка: {dateText(current.acceptance?.occurredAt)} · {current.acceptance?.reference??"—"}</p>
      <p>{current.warranty?"Гарантийные условия зафиксированы при регистрации":"Гарантийные условия не определены"}.</p>
      {current.warranty&&<p>Покрытие: {current.warranty.coveredServiceCodes.join(", ")} · исключения: {current.warranty.excludedServiceCodes.join(", ")||"—"} · {current.warranty.survivesContractEnd?"сохраняется после окончания договора":"только при действующем договоре"}</p>}
      {current.extensions.map(e=><section key={e.contractRevision.toString()}><h4>Продление по редакции {e.contractRevision.toString()}</h4><p>{dateText(e.previousEnd)} → {dateText(e.extendedEnd)} · {e.reason} · зафиксировано {dateText(e.recordedAt)}</p></section>)}
      {canWrite&&active&&!historical&&selected&&!detail.stale&&!detail.busy&&selected.warranty&&contract.effectiveRevision!==undefined&&contract.effectiveRevision>(selected.extensions.at(-1)?.contractRevision??selected.contractRevision)&&<FormGrid>
        <p>Применить гарантию из действующей новой редакции договора. Сервер проверит, что покрытие не уменьшается и срок увеличивается.</p>
        <TextField label="Основание продления гарантии" value={extensionReason} onChange={e=>{setExtensionReason(e.target.value);mutation.changed();}}/>
        <Button disabled={busy||!extensionReason.trim()} onClick={extend}>Применить продление гарантии</Button>
      </FormGrid>}
      <TextField label="Историческая версия экземпляра" value={historyVersion} onChange={e=>setHistoryVersion(e.target.value)}/>
      <Button variant="secondary" disabled={busy||!selected||!/^\d+$/.test(historyVersion)||BigInt(historyVersion)<1n} onClick={()=>void readHistory()}>Показать версию экземпляра</Button>
      {historical&&<Button variant="secondary" onClick={()=>setHistorical(undefined)}>Текущая версия экземпляра</Button>}
      {canWrite&&!historical&&selected&&!detail.stale&&!detail.busy&&<FormGrid>
        <SelectField label="Гарантийное событие" value={String(kind)} onChange={e=>{setKind(Number(e.target.value) as ServiceEvidenceKind);mutation.changed();}}>
          <option value={ServiceEvidenceKind.DELIVERY} disabled={!!selected.delivery}>Поставка</option>
          <option value={ServiceEvidenceKind.INSTALLATION} disabled={!!selected.installation}>Установка</option>
          <option value={ServiceEvidenceKind.ACCEPTANCE} disabled={!!selected.acceptance}>Приёмка</option>
        </SelectField>
        <TextField label="Дата события" type="datetime-local" value={occurredAt} onChange={e=>{setOccurredAt(e.target.value);mutation.changed();}}/>
        <TextField label="Ссылка на подтверждение события" value={reference} onChange={e=>{setReference(e.target.value);mutation.changed();}}/>
        <Button disabled={busy||!occurredAt||!reference.trim()||(kind===ServiceEvidenceKind.DELIVERY&&!!selected.delivery)||(kind===ServiceEvidenceKind.INSTALLATION&&!!selected.installation)||(kind===ServiceEvidenceKind.ACCEPTANCE&&!!selected.acceptance)} onClick={record}>Зафиксировать гарантийное событие</Button>
      </FormGrid>}
    </Card>}
    <MutationNotice state={mutation}/>
  </Card>;
}
