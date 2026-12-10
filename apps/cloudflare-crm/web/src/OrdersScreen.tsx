import {OrderReturnIntents} from "./OrderReturnIntents";
import {OrderEconomics} from "./OrderEconomics";
import {OrderFinancialReconciliationPanel} from "./OrderFinancialReconciliationPanel";
import {orderStatusLabel,orderMoney} from "./businessPresentation";
import {useCallback,useEffect,useState} from "react";
import {Button,Card,FormGrid,PageHeader,SelectField,TextField} from "@ultimate-crm/ui";
import {
  MemberRole,OrderOperationKind,OrderOperationOutcome,OrderOperationStatus,OrderStatus,
  OrderSettlementAction,OrderSettlementDirection,OrderSettlementMatch,OrderSettlementSource
} from "@ultimate-crm/client/cloudflare";
import type {Order} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId,timestamp} from "./api";
import {accountHref,documentsHref,ordersHref} from "./routes";
import type {EconomicsSelection} from "./routes";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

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
const settlementSources=[
  [OrderSettlementSource.BANK_STATEMENT,"Банковская выписка"],
  [OrderSettlementSource.ERP_EXPORT,"Выгрузка ERP"],
  [OrderSettlementSource.OTHER_EXTERNAL_RECORD,"Другой внешний источник"],
] as const;
const settlementActions=[
  [OrderSettlementAction.RECORD,"Зарегистрировать"],
  [OrderSettlementAction.REVIEW,"Рассмотреть"],
  [OrderSettlementAction.CORRECT,"Исправить"],
  [OrderSettlementAction.VOID,"Аннулировать"],
] as const;
function settlementMatchLabel(value:OrderSettlementMatch):string {
  switch(value){
    case OrderSettlementMatch.MATCHED:return "Внутреннее совпадение сумм — не подтверждение оплаты";
    case OrderSettlementMatch.UNDER:return "Зарегистрированная сумма меньше суммы заказа";
    case OrderSettlementMatch.OVER:return "Зарегистрированная сумма больше суммы заказа";
    case OrderSettlementMatch.CURRENCY_MISMATCH:return "Расхождение валют — без конвертации";
    default:return "Нет активных подтверждений";
  }
}
// Display the immutable Quote snapshot using its own authoritative currency precision.
export function OrdersScreen({initialAccountId="",initialOrderId="",initialEconomics}:{initialAccountId?:string;initialOrderId?:string;initialEconomics?:EconomicsSelection}={}) {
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
  const selectedOrderId=selected?.orderId??"";
  const [historyBefore,setHistoryBefore]=useState<bigint>();
  const settlement=useQuery(useCallback(async(signal:AbortSignal)=>
    selectedOrderId?(await api.orders.getOrderSettlement({orderId:selectedOrderId,
      ...(historyBefore!==undefined?{historyBeforeVersion:historyBefore}:{})},{signal})).settlement:undefined,
    [selectedOrderId,historyBefore]));
  const [settlementAction,setSettlementAction]=useState<OrderSettlementAction>(OrderSettlementAction.RECORD);
  const [settlementSource,setSettlementSource]=useState<OrderSettlementSource>(OrderSettlementSource.BANK_STATEMENT);
  const [settlementReference,setSettlementReference]=useState("");
  const [settlementEvidence,setSettlementEvidence]=useState("");
  const [returnIntentId,setReturnIntentId]=useState("");
  const [settlementAmount,setSettlementAmount]=useState("");
  const [settlementDirection,setSettlementDirection]=useState<OrderSettlementDirection>(OrderSettlementDirection.RECEIPT);
  const [settlementCurrency,setSettlementCurrency]=useState("");
  const [settlementAt,setSettlementAt]=useState("");
  const [settlementReason,setSettlementReason]=useState("");
  const settlementFactRequired=settlementAction===OrderSettlementAction.RECORD||settlementAction===OrderSettlementAction.CORRECT;
  const refreshOrder=async(id:string)=>{
    setSelected((await api.orders.getOrder({orderId:id})).order);
    setHistoryBefore(undefined);
    await list.reload();
    if(id===selectedOrderId&&historyBefore===undefined)await settlement.reload();
  };
  const mutation=useMutation({
    storageKey:"crm.orders.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.orders.getOrder({orderId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:({resourceId})=>refreshOrder(resourceId)
  });
  const settlementMutation=useMutation({
    storageKey:"crm.orders.settlement.pending.v1",
    lookup:async({resourceId,key},signal)=>
      (await api.orders.getOrderSettlement({orderId:resourceId,receiptIdempotencyKey:key},{signal})).confirmedMutation,
    refresh:({resourceId})=>refreshOrder(resourceId)
  });
  const busy=mutation.busy||mutation.pending||settlementMutation.busy||settlementMutation.pending;
  const open=async(id:string)=>{
    try{
      setSelected((await api.orders.getOrder({orderId:id})).order);
      if(id===selectedOrderId)await settlement.reload();
      mutation.changed();settlementMutation.changed();
      if(id!==selectedOrderId){
        setHistoryBefore(undefined);
        setSettlementAction(OrderSettlementAction.RECORD);setSettlementReference("");setSettlementEvidence("");setReturnIntentId("");
        setSettlementAmount("");setSettlementDirection(OrderSettlementDirection.RECEIPT);setSettlementCurrency("");setSettlementAt("");setSettlementReason("");
      }
    }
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
    <OrderEconomics key={initialAccountId} accountId={initialAccountId} isAdmin={canWrite} initial={initialEconomics}/>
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
      <p><a href={ordersHref(initialAccountId,selected.orderId)}>Постоянная ссылка на заказ</a> · <a href={documentsHref(selected.accountId,{kind:"order",id:selected.orderId})}>Документы и счета заказа</a></p>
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
        · Catalog {line.catalogItemVersionId} · Price Book {line.priceBookVersionId} · Price Entry {line.priceEntryId}
        {line.promotion&&<> · Промоцена: {line.promotion.sourceReference} · v{line.promotion.sourceVersion.toString()}</>}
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
      <OrderReturnIntents key={selected.orderId} order={selected} canWrite={canWrite}
        settlementVersion={settlement.data?.version} onSelectRefund={id=>{setReturnIntentId(id);setSettlementDirection(OrderSettlementDirection.REFUND);setSettlementAction(OrderSettlementAction.RECORD);settlementMutation.changed();}}/>
      <OrderFinancialReconciliationPanel key={selected.orderId+"-financial"} order={selected} canWrite={canWrite} returnIntentId={returnIntentId}/>
      <h3>Сверка внешних расчётов</h3>
      <p>Только сведения, зарегистрированные оператором. CRM не проверяет движение денег и не изменяет оплату, исполнение или договор.</p>
      <QueryNotice query={settlement}/>
      {settlement.data&&settlement.data.orderId===selected.orderId&&<>
        <p>Сумма заказа: {orderMoney(selected.quoteCalculation,settlement.data.orderTotal)}</p>
        <p>Зарегистрировано в валюте заказа: {orderMoney(selected.quoteCalculation,settlement.data.recordedAmount)}</p>
        <p>Зарегистрировано возвратов: {orderMoney(selected.quoteCalculation,settlement.data.refundedAmount)}</p>
        <p>Нетто зарегистрированных сведений: {orderMoney(selected.quoteCalculation,settlement.data.netRecordedAmount)}</p>
        <p>{settlementMatchLabel(settlement.data.matchState)}</p>
        <p>Версия сверки: {settlement.data.version.toString()} · версия заказа: {settlement.data.orderVersion.toString()}</p>
        <h4>История подтверждений</h4>
        {settlement.data.events.length===0&&<p>История пуста.</p>}
        {settlement.data.events.map(event=><div key={event.version.toString()}>
          <p>v{event.version.toString()} · {settlementActions.find(([action])=>action===event.action)?.[1]}
            {" · "+(settlementSources.find(([source])=>source===event.source)?.[1]??"Неизвестный источник")}
            {" · "+event.sourceReference}
            {" · "+(event.fact?.direction===OrderSettlementDirection.REFUND?"Возврат":"Поступление")}
            {" · "+(event.fact?.amount?.minorUnits.toString()??"—")+" минимальных единиц "+(event.fact?.amount?.currencyCode??"")}
            {" · подтверждение: "+(event.fact?.evidenceReference??"—")}
            {event.fact?.returnIntentId&&" · Запрос возврата: "+event.fact.returnIntentId}
            {" · дата источника: "+dateText(event.fact?.occurredAt)}
            {" · оператор: "+event.actor+" · запись: "+dateText(event.recordedAt)}
            {" · основание: "+event.reason+" · Request: "+event.requestId}
          </p>
        </div>)}
        {historyBefore!==undefined&&<Button variant="secondary" disabled={busy||settlement.busy}
          onClick={()=>setHistoryBefore(undefined)}>К последним событиям сверки</Button>}
        {settlement.data.nextHistoryBeforeVersion!==undefined&&<Button variant="secondary" disabled={busy||settlement.busy}
          onClick={()=>setHistoryBefore(settlement.data?.nextHistoryBeforeVersion)}>Более ранние события сверки</Button>}
        {canWrite&&<>
          <FormGrid>
            <SelectField label="Действие сверки" value={settlementAction} onChange={e=>
              setSettlementAction(settlementActions.find(([action])=>String(action)===e.target.value)?.[0]??OrderSettlementAction.RECORD)}>
              {settlementActions.map(([action,label])=><option key={action} value={action}>{label}</option>)}
            </SelectField>
            <SelectField label="Тип внешнего источника" value={settlementSource} onChange={e=>
              setSettlementSource(settlementSources.find(([source])=>String(source)===e.target.value)?.[0]??OrderSettlementSource.BANK_STATEMENT)}>
              {settlementSources.map(([source,label])=><option key={source} value={source}>{label}</option>)}
            </SelectField>
            <TextField label="Внешний идентификатор расчёта" value={settlementReference} onChange={e=>setSettlementReference(e.target.value)} placeholder="Стабильный уникальный ID с пространством источника"/>
            {settlementFactRequired&&<>
              <SelectField label="Направление внешнего расчёта" value={settlementDirection}
                onChange={e=>setSettlementDirection(e.target.value===String(OrderSettlementDirection.REFUND)?OrderSettlementDirection.REFUND:OrderSettlementDirection.RECEIPT)}>
                <option value={OrderSettlementDirection.RECEIPT}>Поступление</option>
                <option value={OrderSettlementDirection.REFUND}>Возврат (сведения оператора)</option>
              </SelectField>
              {settlementDirection===OrderSettlementDirection.REFUND&&<TextField label="Связанный запрос возврата средств (необязательно)" value={returnIntentId} onChange={e=>{setReturnIntentId(e.target.value);settlementMutation.changed();}}/>}
              <TextField label="Сумма в минимальных единицах валюты" value={settlementAmount} onChange={e=>setSettlementAmount(e.target.value)} inputMode="numeric" placeholder="Например, 14 для 0.14 USD"/>
              <TextField label="Валюта расчёта" value={settlementCurrency} onChange={e=>setSettlementCurrency(e.target.value)} placeholder={settlement.data.orderTotal?.currencyCode??"USD"}/>
              <TextField label="Дата внешнего расчёта" value={settlementAt} onChange={e=>setSettlementAt(e.target.value)} placeholder="ISO 8601"/>
              <TextField label="Идентификатор подтверждающего материала" value={settlementEvidence} onChange={e=>setSettlementEvidence(e.target.value)} placeholder="Номер выписки / строки / документа"/>
            </>}
            <TextField label="Обоснование сверки" value={settlementReason} onChange={e=>setSettlementReason(e.target.value)}/>
          </FormGrid>
          <Button disabled={busy||settlement.busy||!!settlement.error||settlement.data.orderVersion!==selected.version||
            !settlementReference.trim()||!settlementReason.trim()||
            (settlementFactRequired&&(!/^[1-9]\d{0,18}$/.test(settlementAmount)||BigInt(settlementAmount)>9223372036854775807n||
              !/^[A-Z]{3}$/.test(settlementCurrency)||!settlementAt.trim()||!settlementEvidence.trim()))}
            onClick={()=>void settlementMutation.runIntent(()=>{
              const current=settlement.data;
              if(!current||current.orderId!==selected.orderId)throw Error("Сверка не загружена");
              const occurredAt=settlementFactRequired?timestamp(settlementAt):undefined;
              if(settlementFactRequired&&!occurredAt)throw Error("Дата расчёта обязательна");
              return prepareMutation(api.orders.applyOrderSettlement,{
                orderId:selected.orderId,expectedOrderVersion:current.orderVersion,
                action:settlementAction,source:settlementSource,sourceReference:settlementReference.trim(),
                ...(settlementFactRequired&&occurredAt?{fact:{amount:{minorUnits:BigInt(settlementAmount),currencyCode:settlementCurrency},
                  occurredAt,evidenceReference:settlementEvidence.trim(),direction:settlementDirection,
                  ...(settlementDirection===OrderSettlementDirection.REFUND&&returnIntentId.trim()?{returnIntentId:returnIntentId.trim()}:{})}}:{}),
                reason:settlementReason.trim(),precondition:{idempotencyKey:settlementMutation.key,expectedVersion:current.version}
              },selected.orderId);
            },refreshSelected)}>Сохранить сверку</Button>
        </>}
      </>}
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
    <MutationNotice state={settlementMutation}/>
  </>;
}
