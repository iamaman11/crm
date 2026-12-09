import {useCallback,useState} from "react";
import {Button,FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import {
  DocumentKind,DocumentSourceKind,DocumentStatus,
  OrderFinancialAction,OrderFinancialDirection,OrderFinancialEvidenceOrigin,
  OrderFinancialObservationStatus,OrderFinancialSourceSystem,OrderFinancialStatus
} from "@ultimate-crm/client/cloudflare";
import type {Order,OrderFinancialReconciliation} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {orderMoney} from "./businessPresentation";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

const sources=[
  [OrderFinancialSourceSystem.BANK_STATEMENT,"Банковская выписка"],
  [OrderFinancialSourceSystem.ERP_EXPORT,"ERP"],
  [OrderFinancialSourceSystem.PAYMENT_PROCESSOR,"Платёжная система"],
  [OrderFinancialSourceSystem.TAX_AUTHORITY,"Налоговый источник"],
  [OrderFinancialSourceSystem.OTHER_EXTERNAL_RECORD,"Другой внешний источник"],
] as const;
function statusLabel(value:OrderFinancialStatus):string {
  switch(value){
    case OrderFinancialStatus.REQUESTED:return "Запрошено · источник ещё не проверен";
    case OrderFinancialStatus.UNKNOWN:return "Состояние источника неизвестно";
    case OrderFinancialStatus.SOURCE_REPORTED:return "Источник сообщил · не подтверждено CRM";
    case OrderFinancialStatus.VERIFIED:return "Подтверждено доверенным источником";
    case OrderFinancialStatus.VOID:return "Аннулировано источником";
    default:return "Неизвестный статус";
  }
}
function sourceLabel(value:OrderFinancialSourceSystem):string {
  return sources.find(([source])=>source===value)?.[1]??"Внешний источник";
}
function observationTime(value:string) {
  try {return timestamp(value);}catch{return undefined;}
}
function directionLabel(value:OrderFinancialDirection):string {
  return value===OrderFinancialDirection.REFUND?"Возврат средств":"Поступление";
}

export function OrderFinancialReconciliationPanel({order,canWrite,returnIntentId=""}:{
  order:Order;canWrite:boolean;returnIntentId?:string;
}) {
  const [cursor,setCursor]=useState("");
  const contracts=useQuery(useCallback(signal=>api.contracts.listContracts({
    accountId:order.accountId,orderId:order.orderId,page:{pageSize:50}
  },{signal}),[order.accountId]));
  const documents=useQuery(useCallback(signal=>api.documents.listDocuments({
    accountId:order.accountId,kind:DocumentKind.PAYMENT_REQUEST,status:DocumentStatus.ISSUED,
    sourceId:order.orderId,page:{pageSize:25}
  },{signal}),[order.accountId,order.orderId]));
  const list=useQuery(useCallback(signal=>api.orders.listOrderFinancialReconciliations({
    orderId:order.orderId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[order.orderId,cursor]));
  const [selectedId,setSelectedId]=useState("");
  const [contractId,setContractId]=useState("");
  const [documentId,setDocumentId]=useState("");
  const detail=useQuery(useCallback(async signal=>{
    if(!selectedId)return undefined;
    return (await api.orders.getOrderFinancialReconciliation({reconciliationId:selectedId},{signal})).reconciliation;
  },[selectedId]));
  const requestMutation=useMutation({
    storageKey:"crm.orders.financial-reconciliation.request.v1:"+order.orderId,
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.orders.getOrderFinancialReconciliation({
      reconciliationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await list.reload();}
  });
  const observationMutation=useMutation({
    storageKey:"crm.orders.financial-reconciliation.observation.v1:"+order.orderId,
    readOnlyRecovery:true,
    lookup:async({resourceId,key},signal)=>(await api.orders.getOrderFinancialReconciliation({
      reconciliationId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await list.reload();if(selectedId)await detail.reload();}
  });
  const [direction,setDirection]=useState(OrderFinancialDirection.RECEIPT);
  const [sourceSystem,setSourceSystem]=useState<OrderFinancialSourceSystem>(OrderFinancialSourceSystem.BANK_STATEMENT);
  const [amount,setAmount]=useState("");
  const [invoiceReference,setInvoiceReference]=useState("");
  const [paymentReference,setPaymentReference]=useState("");
  const [taxReference,setTaxReference]=useState("");
  const [erpReference,setErpReference]=useState("");
  const [observationStatus,setObservationStatus]=useState(OrderFinancialObservationStatus.UNKNOWN);
  const [sourceEventReference,setSourceEventReference]=useState("");
  const [sourceSequence,setSourceSequence]=useState("1");
  const [occurredAt,setOccurredAt]=useState("");
  const [evidenceReference,setEvidenceReference]=useState("");
  const [reason,setReason]=useState("");
  const busy=requestMutation.busy||requestMutation.pending||observationMutation.busy||observationMutation.pending;
  const currency=order.quoteCalculation?.currencyCode??"";
  const linkedContracts=contracts.data?.contracts.filter(value=>value.source?.orderId===order.orderId)??[];
  const linkedDocuments=documents.data?.documents.filter(value=>value.source?.kind===DocumentSourceKind.ORDER
    &&value.source.sourceId===order.orderId&&value.template?.kind===DocumentKind.PAYMENT_REQUEST&&value.status===DocumentStatus.ISSUED)??[];
  const selectedContract=linkedContracts.find(value=>value.contractId===contractId);
  const selectedDocument=linkedDocuments.find(value=>value.documentId===documentId);
  const listed=list.data?.reconciliations.find(x=>x.reconciliationId===selectedId);
  const current=(detail.data?.reconciliationId===selectedId?detail.data:listed) as OrderFinancialReconciliation|undefined;
  const validSourceSequence=/^[1-9]\d{0,18}$/.test(sourceSequence)&&BigInt(sourceSequence)<=9223372036854775807n
    &&BigInt(sourceSequence)>(current?.lastSourceSequence??0n);
  const parsedOccurredAt=observationTime(occurredAt);
  const requestedAt=current?.requestedAt;
  const validObservationTime=!!parsedOccurredAt&&!!requestedAt&&
    parsedOccurredAt.seconds*1000000000n+BigInt(parsedOccurredAt.nanos)>=requestedAt.seconds*1000000000n+BigInt(requestedAt.nanos)&&
    parsedOccurredAt.seconds*1000000000n+BigInt(parsedOccurredAt.nanos)<=BigInt(Date.now())*1000000n;
  const canRequest=!!currency&&!!invoiceReference.trim()&&/^[1-9]\d{0,18}$/.test(amount)
    &&BigInt(amount)<=9223372036854775807n
    &&(!contractId||!!selectedContract?.source)
    &&(!documentId||!!selectedDocument?.source)
    &&(direction!==OrderFinancialDirection.REFUND||!!returnIntentId);
  const submitRequest=()=>{
    if(!canRequest)return;
    const reconciliationId=newId();
    void requestMutation.runIntent(()=>prepareMutation(api.orders.requestOrderFinancialReconciliation,{
      orderId:order.orderId,reconciliationId,expectedOrderVersion:order.version,direction,
      amount:{minorUnits:BigInt(amount),currencyCode:currency},sourceSystem,
      invoiceReference:invoiceReference.trim(),
      ...(paymentReference.trim()?{paymentReference:paymentReference.trim()}:{}),
      ...(taxReference.trim()?{taxReference:taxReference.trim()}:{}),
      ...(erpReference.trim()?{erpReference:erpReference.trim()}:{}),
      ...(selectedContract?.source?{contractId:selectedContract.contractId,contractVersion:selectedContract.version,
        contractOrderVersion:selectedContract.source.orderVersion}:{}),
      ...(selectedDocument?.source?{documentId:selectedDocument.documentId,documentVersion:selectedDocument.version,
        documentSourceVersion:selectedDocument.source.sourceVersion}:{}),
      ...(direction===OrderFinancialDirection.REFUND?{returnIntentId}:{}),
      precondition:{idempotencyKey:requestMutation.key}
    },reconciliationId),async()=>{
      setAmount("");setInvoiceReference("");setPaymentReference("");setTaxReference("");setErpReference("");
      setDirection(OrderFinancialDirection.RECEIPT);await list.reload();
    });
  };
  const submitObservation=()=>{
    if(!current||!sourceEventReference.trim()||!evidenceReference.trim()||!reason.trim()
      ||!validSourceSequence||!parsedOccurredAt||!validObservationTime)return;
    const action=observationStatus===OrderFinancialObservationStatus.VOID
      ?OrderFinancialAction.VOID
      :(current.observation?OrderFinancialAction.CORRECT:OrderFinancialAction.OBSERVE);
    void observationMutation.runIntent(()=>prepareMutation(api.orders.recordOrderFinancialObservation,{
      reconciliationId:current.reconciliationId,action,
      observation:{
        status:observationStatus,origin:OrderFinancialEvidenceOrigin.MANUAL,
        sourceEventReference:sourceEventReference.trim(),sourceSequence:BigInt(sourceSequence),
        amount:{minorUnits:current.amount?.minorUnits??0n,currencyCode:current.amount?.currencyCode??currency},
        occurredAt:parsedOccurredAt,evidenceReference:evidenceReference.trim(),reason:reason.trim()
      },
      precondition:{idempotencyKey:observationMutation.key,expectedVersion:current.version}
    },current.reconciliationId),async()=>{
      setSourceEventReference("");setSourceSequence(String(BigInt(sourceSequence)+1n));
      setOccurredAt("");setEvidenceReference("");setReason("");await list.reload();await detail.reload();
    });
  };
  return <section aria-label="Внешние финансовые намерения">
    <h3>Внешний счёт и сверка источника</h3>
    <p>CRM хранит внутреннее намерение и неизменяемые наблюдения внешних источников. CRM не инициирует платёж и не вызывает внешний источник автоматически. Это не платёжный шлюз: CRM не списывает и не переводит деньги. «Источник сообщил» и тестовые данные не означают подтверждённую оплату и не меняют бухгалтерскую сверку заказа.</p>
    <QueryNotice query={list}/>
    {list.data?.reconciliations.map(item=><div key={item.reconciliationId}>
      <p><strong>{directionLabel(item.direction)}</strong> · {orderMoney(order.quoteCalculation,item.amount)} · {sourceLabel(item.sourceSystem)} · <span>{statusLabel(item.status)}</span></p>
      <p>Счёт: {item.invoiceReference} · Платёж: {item.paymentReference||"—"} · Налог: {item.taxReference||"—"} · ERP: {item.erpReference||"—"}</p>
      <p>Quote {item.quoteId} / редакция {item.quoteRevision.toString()} · Order v{item.orderVersion.toString()}
        {item.contractId?(" · Contract "+item.contractId+" v"+item.contractVersion?.toString()+" / Order v"+item.contractOrderVersion?.toString()):""}
        {item.documentId?(" · Document "+item.documentId+" v"+item.documentVersion?.toString()+" / source Order v"+item.documentSourceVersion?.toString()):""}</p>
      {item.returnIntentId&&<p>Связанное намерение возврата: {item.returnIntentId}</p>}
      <Button variant="secondary" disabled={busy||detail.busy} onClick={()=>{setSelectedId(item.reconciliationId);setSourceSequence(String(item.lastSourceSequence+1n));}}>
        {selectedId===item.reconciliationId?"Обновить историю":"Открыть историю"}
      </Button>
    </div>)}
    {list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница</Button>}
    {selectedId&&<div>
      <QueryNotice query={detail}/>
      {current&&<><h4>История {current.reconciliationId}</h4>
        <p>Состояние: {statusLabel(current.status)} · последовательность источника: {current.lastSourceSequence.toString()}</p>
        {current.events.map(event=><p key={event.version.toString()}>
          v{event.version.toString()} · {event.action===OrderFinancialAction.REQUEST?"Запрос":event.action===OrderFinancialAction.CORRECT?"Исправление":event.action===OrderFinancialAction.VOID?"Аннулирование":"Наблюдение"}
          {event.observation&&<> · {event.observation.status===OrderFinancialObservationStatus.SOURCE_REPORTED?"Источник сообщил":event.observation.status===OrderFinancialObservationStatus.VOID?"Аннулировано":"Неизвестно"}
            · {event.observation.origin===OrderFinancialEvidenceOrigin.FIXTURE?"Fixture":"Ручная запись"}
            · {event.observation.sourceEventReference} · seq {event.observation.sourceSequence.toString()}
            · доказательство {event.observation.evidenceReference} · {dateText(event.observation.occurredAt)}
          </>}
          · {event.actor} · {dateText(event.recordedAt)} · {event.observation?.reason||"Запрос"}
        </p>)}
        {canWrite&&current.status!==OrderFinancialStatus.VERIFIED&&<>
          <h4>Записать наблюдение источника</h4>
          <p>Ручная запись не подтверждает движение денег. Для возврата сначала создайте и выберите намерение возврата средств.</p>
          <FormGrid>
            <SelectField label="Состояние источника" value={observationStatus} onChange={e=>setObservationStatus(
              e.target.value===String(OrderFinancialObservationStatus.SOURCE_REPORTED)?OrderFinancialObservationStatus.SOURCE_REPORTED:
              e.target.value===String(OrderFinancialObservationStatus.VOID)?OrderFinancialObservationStatus.VOID:OrderFinancialObservationStatus.UNKNOWN)}>
              <option value={OrderFinancialObservationStatus.UNKNOWN}>Неизвестно / нет ответа</option>
              <option value={OrderFinancialObservationStatus.SOURCE_REPORTED}>Источник сообщил о результате (не проверено)</option>
              <option value={OrderFinancialObservationStatus.VOID}>Аннулировано источником</option>
            </SelectField>
            <TextField label="ID события источника" value={sourceEventReference} onChange={e=>setSourceEventReference(e.target.value)}/>
            <TextField label="Порядковый номер события" value={sourceSequence} onChange={e=>setSourceSequence(e.target.value)}/>
            <TextField label="Дата события источника" value={occurredAt} onChange={e=>setOccurredAt(e.target.value)} placeholder="ISO 8601, например 2026-12-09T12:00:00Z"/>
            <p>Дата события не раньше запроса ({dateText(current.requestedAt)}) и не позднее текущего момента. Укажите часовой пояс.</p>
            {occurredAt&&!validObservationTime&&<p role="status">Проверьте дату события источника.</p>}
            {!validSourceSequence&&<p role="status">Номер события должен быть больше {current.lastSourceSequence.toString()}.</p>}
            <TextField label="Ссылка на подтверждающий материал" value={evidenceReference} onChange={e=>setEvidenceReference(e.target.value)}/>
            <TextField label="Обоснование" value={reason} onChange={e=>setReason(e.target.value)}/>
          </FormGrid>
          <Button disabled={busy||!sourceEventReference.trim()||!evidenceReference.trim()||!reason.trim()
            ||!validSourceSequence||!validObservationTime}
            onClick={submitObservation}>Сохранить наблюдение</Button>
        </>}
      </>}
    </div>}
    {canWrite&&<><h4>Создать внутреннее намерение сверки</h4>
      <QueryNotice query={contracts}/>
      <QueryNotice query={documents}/>
      <FormGrid>
        <SelectField label="Договор по заказу (необязательно)" value={contractId} onChange={e=>setContractId(e.target.value)}>
          <option value="">Не связывать с договором</option>
          {linkedContracts.map(value=><option key={value.contractId} value={value.contractId}>
            {value.contractId} · v{value.version.toString()} · Order v{value.source?.orderVersion.toString()}
          </option>)}
        </SelectField>
        <SelectField label="Выставленный счёт по заказу (необязательно)" value={documentId} onChange={e=>setDocumentId(e.target.value)}>
          <option value="">Не связывать со счётом</option>
          {linkedDocuments.map(value=><option key={value.documentId} value={value.documentId}>
            {(value.number||value.documentId)} · v{value.version.toString()}
          </option>)}
        </SelectField>
        <SelectField label="Направление" value={direction} onChange={e=>setDirection(
          e.target.value===String(OrderFinancialDirection.REFUND)?OrderFinancialDirection.REFUND:OrderFinancialDirection.RECEIPT)}>
          <option value={OrderFinancialDirection.RECEIPT}>Поступление по счёту</option>
          <option value={OrderFinancialDirection.REFUND}>Возврат средств</option>
        </SelectField>
        <SelectField label="Внешний источник" value={sourceSystem} onChange={e=>setSourceSystem(
          sources.find(([source])=>String(source)===e.target.value)?.[0]??OrderFinancialSourceSystem.BANK_STATEMENT)}>
          {sources.map(([source,label])=><option key={source} value={source}>{label}</option>)}
        </SelectField>
        <TextField label="Сумма внешнего счёта в минимальных единицах валюты" value={amount} onChange={e=>setAmount(e.target.value)} placeholder="Например, 12500 для 125.00 USD"/>
        <TextField label="Внешний номер счёта" value={invoiceReference} onChange={e=>setInvoiceReference(e.target.value)}/>
        <TextField label="Внешний ID платежа (если есть)" value={paymentReference} onChange={e=>setPaymentReference(e.target.value)}/>
        <TextField label="Налоговый reference (если есть)" value={taxReference} onChange={e=>setTaxReference(e.target.value)}/>
        <TextField label="ERP reference (если есть)" value={erpReference} onChange={e=>setErpReference(e.target.value)}/>
      </FormGrid>
      {!contracts.busy&&linkedContracts.length===0&&<p>Для этого заказа пока нет связанных договоров.</p>}
      {!documents.busy&&linkedDocuments.length===0&&<p>Для этого заказа пока нет выставленных счетов.</p>}
      {direction===OrderFinancialDirection.REFUND&&<p>{returnIntentId
        ?("Связано с намерением возврата "+returnIntentId)
        :"Сначала зарегистрируйте намерение возврата средств выше и выберите его через «Связать учётные сведения»."}</p>}
      <Button disabled={busy||!canRequest} onClick={submitRequest}>Создать намерение сверки</Button>
    </>}
    <MutationNotice state={requestMutation}/>
    <MutationNotice state={observationMutation}/>
  </section>;
}
