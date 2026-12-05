import {useCallback,useEffect,useState} from "react";
import {Button,Card,FormGrid,PageHeader,TextField} from "@ultimate-crm/ui";
import {
  MemberRole,OrderOperationKind,OrderOperationOutcome,OrderOperationStatus,OrderStatus
} from "@ultimate-crm/client/cloudflare";
import type {Order} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {moneyText} from "./money";
import {accountHref,documentsHref,ordersHref} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

export function orderStatusLabel(status:OrderStatus):string {
  switch(status){
    case OrderStatus.CONFIRMED:return "Подтверждён";
    case OrderStatus.FULFILLMENT_PENDING:return "Ожидает подтверждения исполнения";
    case OrderStatus.FULFILLED:return "Исполнен";
    case OrderStatus.CANCELLATION_PENDING:return "Ожидает подтверждения отмены";
    case OrderStatus.CANCELLED:return "Отменён";
    default:return "Неизвестный статус";
  }
}
function operationLabel(kind:OrderOperationKind):string {
  return kind===OrderOperationKind.FULFILLMENT?"Исполнение":"Отмена";
}
function operationStatusLabel(status:OrderOperationStatus):string {
  switch(status){
    case OrderOperationStatus.REQUESTED:return "запрошено";
    case OrderOperationStatus.ACKNOWLEDGED:return "подтверждено";
    case OrderOperationStatus.REJECTED:return "отклонено";
    default:return "неизвестно";
  }
}
// Display the immutable Quote snapshot using its own authoritative currency precision.
export function orderMoney(calculation:Order["quoteCalculation"],amount:NonNullable<Order["quoteCalculation"]>["netAmount"]):string {
  return calculation?moneyText(amount,new Map([[calculation.currencyCode,calculation.currencyPrecision]])):"—";
}
export function OrdersScreen({initialAccountId="",initialOrderId=""}:{initialAccountId?:string;initialOrderId?:string}={}) {
  const [cursor,setCursor]=useState("");
  const list=useQuery(useCallback((signal:AbortSignal)=>
    api.orders.listOrders({page:{pageSize:50,pageToken:cursor},
      ...(initialAccountId?{accountId:initialAccountId}:{})},{signal}),[initialAccountId,cursor]));
  const focused=useQuery(useCallback(async(signal:AbortSignal)=>{
    if(!initialOrderId)return undefined;
    const value=(await api.orders.getOrder({orderId:initialOrderId},{signal})).order;
    if(!value||(initialAccountId&&value.accountId!==initialAccountId))throw Error("Заказ не найден у этого клиента");
    return value;
  },[initialAccountId,initialOrderId]));
  const membership=useQuery(useCallback(async(signal:AbortSignal)=>
    (await api.members.getMyMembership({},{signal})).member,[]));
  const canWrite=membership.data?.active===true&&membership.data.role===MemberRole.ADMIN;
  const [selected,setSelected]=useState<Order>();
  useEffect(()=>{if(focused.data)setSelected(focused.data);},[focused.data]);
  const [orderId,setOrderId]=useState<string>(newId);
  const [quoteId,setQuoteId]=useState("");
  const [quoteRevision,setQuoteRevision]=useState("1");
  const [changeReason,setChangeReason]=useState("");
  const [customerReference,setCustomerReference]=useState("");
  const [deliveryAt,setDeliveryAt]=useState("");
  const [cancelReason,setCancelReason]=useState("");
  const [fulfillmentReference,setFulfillmentReference]=useState("");
  const [cancellationReference,setCancellationReference]=useState("");
  const refreshOrder=async(id:string)=>{
    setSelected((await api.orders.getOrder({orderId:id})).order);
    await list.reload();
  };
  const mutation=useMutation({
    storageKey:"crm.orders.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.orders.getOrder({orderId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:({resourceId})=>refreshOrder(resourceId)
  });
  const busy=mutation.busy||mutation.pending;
  const open=async(id:string)=>{
    try{setSelected((await api.orders.getOrder({orderId:id})).order);mutation.changed();}
    catch(error){await mutation.reportError(error);}
  };
  const pendingFulfillment=selected?[...selected.operations].reverse().find(op=>
    op.kind===OrderOperationKind.FULFILLMENT&&op.status===OrderOperationStatus.REQUESTED):undefined;
  const pendingCancellation=selected?[...selected.operations].reverse().find(op=>
    op.kind===OrderOperationKind.CANCELLATION&&op.status===OrderOperationStatus.REQUESTED):undefined;
  const refreshSelected=()=>selected?refreshOrder(selected.orderId):list.reload();
  return <>
    <PageHeader title="Заказы" description="Заказ создаётся только из принятой клиентом редакции Quote. Исполнение и отмена сверяются по явным подтверждениям."/>
    {initialAccountId&&<p><a href={accountHref(initialAccountId)}>Карточка клиента</a> · <a href={ordersHref("")}>Все заказы</a></p>}
    {initialOrderId&&<QueryNotice query={focused}/>}
    {canWrite&&!initialAccountId&&<Card title="Создать заказ из принятого предложения">
      <FormGrid>
        <TextField label="Order ID" value={orderId} onChange={e=>setOrderId(e.target.value)}/>
        <TextField label="Quote ID" value={quoteId} onChange={e=>setQuoteId(e.target.value)}/>
        <TextField label="Принятая редакция Quote" value={quoteRevision} onChange={e=>setQuoteRevision(e.target.value)}/>
      </FormGrid>
      <Button disabled={busy||!orderId.trim()||!quoteId.trim()||!/^\d+$/.test(quoteRevision)||BigInt(quoteRevision)<1n}
        onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.createOrder,{
          orderId,quoteId,acceptedRevision:BigInt(quoteRevision),
          precondition:{idempotencyKey:mutation.key}
        },orderId),async()=>{setQuoteId("");setQuoteRevision("1");await list.reload();})}>
        Создать из принятого Quote
      </Button>
    </Card>}
    <QueryNotice query={list}/>
    {!list.error&&list.data?.orders.length===0&&<p>Заказов нет.</p>}
    {!list.error&&list.data?.orders.map(order=><Card key={order.orderId} title={order.orderId}>
      <p>{orderStatusLabel(order.status)} · версия {order.version.toString()} · Quote {order.quoteId} / редакция {order.quoteRevision.toString()}</p>
      <p>Клиент: {order.accountId||"—"} · Сумма: {orderMoney(order.quoteCalculation,order.quoteCalculation?.netAmount)}</p>
      <Button variant="secondary" disabled={busy} onClick={()=>void open(order.orderId)}>Открыть заказ {order.orderId}</Button>
    </Card>)}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница заказов</Button>}
    {!list.error&&list.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(list.data?.pageInfo?.nextPageToken??"")}>Следующая страница заказов</Button>}
    {selected&&<Card title={"Заказ "+selected.orderId}>
      <p><a href={documentsHref(selected.accountId,{kind:"order",id:selected.orderId})}>Документы и счета заказа</a></p>
      <p>{orderStatusLabel(selected.status)} · версия {selected.version.toString()}</p>
      <p>Клиент: {selected.accountId||"—"} · Сделка: {selected.dealId}</p>
      <p>Принятый Quote: {selected.quoteId}, редакция {selected.quoteRevision.toString()}, событие принятия v{selected.quoteAcceptedEventVersion.toString()}</p>
      <p>Доказательство: {selected.quoteAcceptance?.source} / {selected.quoteAcceptance?.evidenceRef} · {selected.quoteAcceptance?.recordedBy}</p>
      <p>Создан: {dateText(selected.createdAt)} · Обновлён: {dateText(selected.updatedAt)}</p>
      <p>Изменение: {selected.changeReason||"—"} · Заказ клиента: {selected.customerReference||"—"} · Доставка: {selected.requestedDeliveryAt?dateText(selected.requestedDeliveryAt):"—"}</p>
      {selected.cancellationReason&&<p>Причина отмены: {selected.cancellationReason}</p>}
      <h3>Снимок состава и цен</h3>
      {selected.quoteCalculation?.lines.map((line,index)=><p key={index}>
        {line.itemName} · {line.quantity} · {orderMoney(selected.quoteCalculation,line.netAmount)}
        · Catalog {line.catalogItemVersionId} · Price Book {line.priceBookVersionId}
      </p>)}
      <p>Итого: {orderMoney(selected.quoteCalculation,selected.quoteCalculation?.netAmount)}</p>
      {selected.operations.map(op=><p key={op.operationId}>
        {operationLabel(op.kind)} {op.operationId}: {operationStatusLabel(op.status)}
        {" · запросил "+op.requestedBy+" · "+dateText(op.requestedAt)}
        {op.outcomeSource?" · Источник: "+op.outcomeSource:""}
        {op.outcomeReference?" · Ссылка: "+op.outcomeReference:""}
        {op.outcomeBy?" · Оператор: "+op.outcomeBy:""}
        {op.outcomeAt?" · Время: "+dateText(op.outcomeAt):""}
        {op.outcomeRequestId?" · Request: "+op.outcomeRequestId:" · ожидает подтверждения"}
      </p>)}
      {canWrite&&selected.status===OrderStatus.CONFIRMED&&<>
        <h3>Изменить заказ</h3>
        <FormGrid>
          <TextField label="Причина изменения" value={changeReason} onChange={e=>setChangeReason(e.target.value)}/>
          <TextField label="Номер заказа клиента" value={customerReference} onChange={e=>setCustomerReference(e.target.value)}/>
          <TextField label="Запрошенная дата исполнения" value={deliveryAt} onChange={e=>setDeliveryAt(e.target.value)} placeholder="ISO 8601"/>
        </FormGrid>
        <Button disabled={busy||!changeReason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.changeOrder,{
          orderId:selected.orderId,reason:changeReason,
          ...(customerReference.trim()?{customerReference:customerReference.trim()}:{}),
          ...(deliveryAt.trim()?{requestedDeliveryAt:timestamp(deliveryAt)}:{}),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),async()=>{setChangeReason("");await refreshSelected();})}>Сохранить изменение</Button>
        {" "}<Button variant="secondary" disabled={busy} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.requestFulfillment,{
          orderId:selected.orderId,operationId:newId(),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),refreshSelected)}>Запросить исполнение</Button>
        <h3>Запросить отмену</h3>
        <TextField label="Причина отмены" value={cancelReason} onChange={e=>setCancelReason(e.target.value)}/>
        <Button variant="secondary" disabled={busy||!cancelReason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.requestCancellation,{
          orderId:selected.orderId,operationId:newId(),reason:cancelReason,
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),async()=>{setCancelReason("");await refreshSelected();})}>Запросить отмену</Button>
      </>}
      {canWrite&&pendingFulfillment&&<>
        <h3>Ручное подтверждение исполнения</h3>
        <TextField label="Ссылка на подтверждение склада / исполнителя" value={fulfillmentReference} onChange={e=>setFulfillmentReference(e.target.value)}/>
        <Button disabled={busy||!fulfillmentReference.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.recordFulfillmentOutcome,{
          orderId:selected.orderId,operationId:pendingFulfillment.operationId,
          outcome:OrderOperationOutcome.ACCEPTED,source:"manual",sourceReference:fulfillmentReference,
          occurredAt:timestamp(new Date().toISOString()),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),async()=>{setFulfillmentReference("");await refreshSelected();})}>Подтвердить исполнение</Button>
        {" "}<Button variant="secondary" disabled={busy||!fulfillmentReference.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.recordFulfillmentOutcome,{
          orderId:selected.orderId,operationId:pendingFulfillment.operationId,
          outcome:OrderOperationOutcome.REJECTED,source:"manual",sourceReference:fulfillmentReference,
          occurredAt:timestamp(new Date().toISOString()),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),refreshSelected)}>Отклонить исполнение</Button>
      </>}
      {canWrite&&pendingCancellation&&<>
        <h3>Ручное подтверждение отмены</h3>
        <TextField label="Ссылка на подтверждение отмены" value={cancellationReference} onChange={e=>setCancellationReference(e.target.value)}/>
        <Button disabled={busy||!cancellationReference.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.recordCancellationOutcome,{
          orderId:selected.orderId,operationId:pendingCancellation.operationId,
          outcome:OrderOperationOutcome.ACCEPTED,source:"manual",sourceReference:cancellationReference,
          occurredAt:timestamp(new Date().toISOString()),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),async()=>{setCancellationReference("");await refreshSelected();})}>Подтвердить отмену</Button>
        {" "}<Button variant="secondary" disabled={busy||!cancellationReference.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.recordCancellationOutcome,{
          orderId:selected.orderId,operationId:pendingCancellation.operationId,
          outcome:OrderOperationOutcome.REJECTED,source:"manual",sourceReference:cancellationReference,
          occurredAt:timestamp(new Date().toISOString()),
          precondition:{idempotencyKey:mutation.key,expectedVersion:selected.version}
        },selected.orderId),refreshSelected)}>Отклонить отмену</Button>
      </>}
      <Button variant="secondary" disabled={busy} onClick={()=>void open(selected.orderId)}>Обновить заказ</Button>
    </Card>}
    <MutationNotice state={mutation}/>
  </>;
}
