import {useCallback,useState} from "react";
import {Button,SelectField,TextField} from "@ultimate-crm/ui";
import {OrderReturnKind,OrderStatus} from "@ultimate-crm/client/cloudflare";
import type {Order} from "@ultimate-crm/client/cloudflare";
import {api,dateText,newId} from "./api";
import {orderMoney} from "./businessPresentation";
import {useQuery,useMutation,prepareMutation,MutationNotice,QueryNotice} from "./hooks";

export function OrderReturnIntents({order,canWrite,settlementVersion,onSelectRefund}:{
  order:Order;canWrite:boolean;settlementVersion:bigint|undefined;onSelectRefund:(id:string)=>void;
}){
  const [kind,setKind]=useState(OrderReturnKind.REFUND);
  const [amount,setAmount]=useState("");
  const [reason,setReason]=useState("");
  const [cancelReason,setCancelReason]=useState("");
  const [cursor,setCursor]=useState("");
  const intents=useQuery(useCallback(signal=>api.orders.listOrderReturnIntents({
    orderId:order.orderId,page:{pageSize:25,pageToken:cursor}
  },{signal}),[order.orderId,cursor,settlementVersion]));
  const mutation=useMutation({
    storageKey:"crm.orders.return-intents.pending.v1:"+order.orderId,
    lookup:async({resourceId,key},signal)=>(await api.orders.getOrderReturnIntent({
      intentId:resourceId,receiptIdempotencyKey:key
    },{signal})).confirmedMutation,
    refresh:async()=>{await intents.reload();}
  });
  const busy=mutation.busy||mutation.pending;
  return <section aria-label="Намерения возврата">
    <h3>Намерения возврата</h3>
    <p>Внутренние запросы. Сверенная сумма отражает только связанные учётные сведения оператора, не подтверждение платежа или физического получения товара.</p>
    <QueryNotice query={intents}/>
    {intents.data?.intents.map(intent=><div key={intent.intentId}>
      <p>{intent.kind===OrderReturnKind.RETURN?"Возврат товара":"Возврат средств"} · {orderMoney(order.quoteCalculation,intent.amount)} · {intent.cancelledAt?"Отменён":(intent.reconciledAmount?.minorUnits??0n)>0n?(intent.reconciledAmount?.minorUnits===intent.amount?.minorUnits?"Полностью сверено":"Частично сверено"):"Запрошен"} · {intent.reason} · {dateText(intent.requestedAt)}</p>
      {intent.kind===OrderReturnKind.REFUND&&<p>Сверено: {orderMoney(order.quoteCalculation,intent.reconciledAmount)} · Запрос {intent.intentId}</p>}
      {canWrite&&!intent.cancelledAt&&intent.kind===OrderReturnKind.REFUND&&(intent.reconciledAmount?.minorUnits??0n)<(intent.amount?.minorUnits??0n)&&
        <Button variant="secondary" disabled={busy} onClick={()=>onSelectRefund(intent.intentId)}>Связать учётные сведения</Button>}
      {intent.cancelledAt&&<p>Отменил {intent.cancelledBy} · {intent.cancellationReason}</p>}
      {canWrite&&!intent.cancelledAt&&(intent.reconciledAmount?.minorUnits??0n)===0n&&<Button variant="secondary" disabled={busy||!cancelReason.trim()} onClick={()=>void mutation.runIntent(()=>prepareMutation(api.orders.cancelOrderReturnIntent,{
        orderId:order.orderId,intentId:intent.intentId,reason:cancelReason.trim(),
        precondition:{idempotencyKey:mutation.key,expectedVersion:intent.version}
      },intent.intentId),async()=>{setCancelReason("");await intents.reload();})}>Отменить намерение {intent.intentId}</Button>}
    </div>)}
    {intents.data?.pageInfo?.nextPageToken&&<Button variant="secondary" onClick={()=>setCursor(intents.data?.pageInfo?.nextPageToken??"")}>Следующая страница намерений</Button>}
    {cursor&&<Button variant="secondary" onClick={()=>setCursor("")}>Первая страница намерений</Button>}
    {canWrite&&<>
      <TextField label="Причина отмены намерения" value={cancelReason} onChange={event=>{setCancelReason(event.target.value);mutation.changed();}}/>
      <form onSubmit={event=>{
        event.preventDefault();
        void mutation.runIntent(()=>{
          const currencyCode=order.quoteCalculation?.currencyCode;
          if(!currencyCode||!/^\d+$/.test(amount))throw Error("Укажите сумму в минимальных единицах валюты заказа");
          const intentId=newId();
          return prepareMutation(api.orders.requestOrderReturnIntent,{
            orderId:order.orderId,intentId,expectedOrderVersion:order.version,kind,
            amount:{minorUnits:BigInt(amount),currencyCode},reason:reason.trim(),
            precondition:{idempotencyKey:mutation.key}
          },intentId);
        },async()=>{setAmount("");setReason("");await intents.reload();});
      }}>
        <SelectField label="Вид намерения" value={kind} onChange={event=>{setKind(event.target.value===String(OrderReturnKind.RETURN)?OrderReturnKind.RETURN:OrderReturnKind.REFUND);mutation.changed();}}>
          <option value={OrderReturnKind.REFUND}>Возврат средств</option>
          <option value={OrderReturnKind.RETURN} disabled={order.status!==OrderStatus.FULFILLED}>Возврат товара</option>
        </SelectField>
        <TextField label="Сумма намерения (минимальные единицы)" value={amount} onChange={event=>{setAmount(event.target.value);mutation.changed();}} required/>
        <TextField label="Причина намерения" value={reason} onChange={event=>{setReason(event.target.value);mutation.changed();}} required/>
        <Button type="submit" disabled={busy||!reason.trim()||!/^\d+$/.test(amount)||BigInt(amount)<=0n}>Зарегистрировать намерение</Button>
      </form>
    </>}
    <MutationNotice state={mutation}/>
  </section>;
}
