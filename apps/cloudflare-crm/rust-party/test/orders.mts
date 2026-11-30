import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {OrderService,OrderOperationOutcome,OrderStatus} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;accountId:string;
  acceptedQuoteId:string;unacceptedQuoteId:string;cancellationQuoteId:string;
};
const key=()=>({idempotencyKey:"orders-"+randomUUID()});
const pre=(version:bigint)=>({...key(),expectedVersion:version});
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1_000_000});

export async function verifyOrders(f:Fixture){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const rpc=OrderService.method;
  const orderId="order-"+randomUUID();
  const create={orderId,quoteId:f.acceptedQuoteId,acceptedRevision:1n,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,viewer,create)).status,403,
    "Viewer cannot create an Order");
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,{
    ...create,orderId:"order-draft-"+randomUUID(),quoteId:f.unacceptedQuoteId,acceptedRevision:2n,precondition:key()
  })).status,409,"Approved or draft Quote revision is not a customer Order");
  const created=await fixtureRpc(dispatch,rpc.createOrder,admin,create);
  assert.equal(created.status,200);
  assert.equal(created.body.order?.status,OrderStatus.CONFIRMED);
  assert.equal(created.body.order?.version,1n);
  assert.equal(created.body.order?.quoteId,f.acceptedQuoteId);
  assert.equal(created.body.order?.quoteRevision,1n);
  assert.equal(created.body.order?.accountId,accountId);
  assert.equal(created.body.order?.quoteAcceptance?.recordedBy,"native-a@example.test");
  assert.equal(created.body.order?.quoteCalculation?.netAmount?.minorUnits,4n);
  assert.equal(created.body.order?.quoteCalculation?.lines[0]?.catalogItemVersionId.startsWith("quote-iv-"),true);
  assert.equal((await fixtureRpc(dispatch,rpc.createOrder,admin,create)).body.receipt?.replayed,true,
    "same idempotency key replays the original Order");
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,{
    ...create,orderId:"different-order-"+randomUUID()
  })).status,409,"idempotency key cannot be reused for a different order");
  assert.equal((await fixtureRpcError(dispatch,rpc.getOrder,tenantB,{orderId})).status,404,
    "Order is isolated to the signed tenant");
  const read=await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId});
  assert.equal(read.body.order?.quoteCalculation?.lines[0]?.priceBookVersionId.startsWith("quote-bv-"),true);
  assert.equal((await fixtureRpc(dispatch,rpc.listOrders,tenantB,{page:{pageSize:20}})).body.orders.length,0);

  const changed=await fixtureRpc(dispatch,rpc.changeOrder,admin,{
    orderId,reason:"Customer supplied purchase order",customerReference:"PO-2026-001",
    requestedDeliveryAt:ts(Date.now()+86_400_000),precondition:pre(1n)
  });
  assert.equal(changed.body.order?.version,2n);
  assert.equal(changed.body.order?.customerReference,"PO-2026-001");
  const race=await Promise.all([
    fixtureRpcRace(dispatch,rpc.changeOrder,admin,{orderId,reason:"Revision A",customerReference:"PO-A",precondition:pre(2n)}),
    fixtureRpcRace(dispatch,rpc.changeOrder,admin,{orderId,reason:"Revision B",customerReference:"PO-B",precondition:pre(2n)})
  ]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409],"concurrent changes are protected by CAS");
  const afterRace=(await fixtureRpc(dispatch,rpc.getOrder,admin,{orderId})).body.order;
  assert.equal(afterRace?.version,3n);

  const fulfillmentId="fulfillment-"+randomUUID();
  const handoffInput={orderId,operationId:fulfillmentId,precondition:pre(3n)};
  const handoff=await fixtureRpc(dispatch,rpc.requestFulfillment,admin,handoffInput);
  assert.equal(handoff.body.order?.status,OrderStatus.FULFILLMENT_PENDING);
  assert.equal(handoff.body.order?.operations.at(-1)?.operationId,fulfillmentId);
  assert.equal((await fixtureRpc(dispatch,rpc.requestFulfillment,admin,handoffInput)).body.receipt?.replayed,true,
    "fulfillment handoff is idempotent");
  const outcomeInput={orderId,operationId:fulfillmentId,outcome:OrderOperationOutcome.ACCEPTED,
    source:"manual",sourceReference:"warehouse-receipt-"+randomUUID(),occurredAt:ts(Date.now()-1000),
    precondition:pre(4n)};
  const fulfilled=await fixtureRpc(dispatch,rpc.recordFulfillmentOutcome,admin,outcomeInput);
  assert.equal(fulfilled.body.order?.status,OrderStatus.FULFILLED);
  assert.equal(fulfilled.body.order?.operations.at(-1)?.outcomeReference,outcomeInput.sourceReference);
  assert.equal((await fixtureRpc(dispatch,rpc.recordFulfillmentOutcome,admin,outcomeInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeOrder,admin,{
    orderId,reason:"late change",customerReference:"PO-LATE",precondition:pre(5n)
  })).status,409,"fulfilled Orders cannot be silently changed");
  const reconcile=await fixtureRpc(dispatch,rpc.reconcileOrder,viewer,{orderId});
  assert.equal(reconcile.body.reconciliationComplete,true);
  assert.equal(reconcile.body.pendingOperations,0);
  assert.equal(reconcile.body.acknowledgedOperations,1);
  const history=await fixtureRpc(dispatch,rpc.listOrderHistory,viewer,{orderId,page:{pageSize:20}});
  assert.equal(history.body.events.length,5,"create, change, CAS winner, handoff and outcome are retained");

  const cancelOrderId="order-cancel-"+randomUUID();
  const cancelCreated=await fixtureRpc(dispatch,rpc.createOrder,admin,{
    orderId:cancelOrderId,quoteId:f.cancellationQuoteId,acceptedRevision:1n,precondition:key()
  });
  assert.equal(cancelCreated.body.order?.status,OrderStatus.CONFIRMED);
  const cancelId="cancellation-"+randomUUID();
  const cancelRequest=await fixtureRpc(dispatch,rpc.requestCancellation,admin,{
    orderId:cancelOrderId,operationId:cancelId,reason:"Customer cancelled before dispatch",precondition:pre(1n)
  });
  assert.equal(cancelRequest.body.order?.status,OrderStatus.CANCELLATION_PENDING);
  const cancelOutcome=await fixtureRpc(dispatch,rpc.recordCancellationOutcome,admin,{
    orderId:cancelOrderId,operationId:cancelId,outcome:OrderOperationOutcome.ACCEPTED,
    source:"manual",sourceReference:"cancellation-confirmation-"+randomUUID(),
    occurredAt:ts(Date.now()-1000),precondition:pre(2n)
  });
  assert.equal(cancelOutcome.body.order?.status,OrderStatus.CANCELLED);
  assert.equal(cancelOutcome.body.order?.cancellationReason,"Customer cancelled before dispatch");
  assert.equal((await fixtureRpc(dispatch,rpc.reconcileOrder,viewer,{orderId:cancelOrderId})).body.reconciliationComplete,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeOrder,admin,{
    orderId:cancelOrderId,reason:"after cancel",customerReference:"PO-X",precondition:pre(3n)
  })).status,409);

  const head=await sql("SELECT version,status,account_id,quote_id,quote_revision FROM crm_order_records WHERE tenant=? AND order_id=?","tenant-a",orderId);
  assert.deepEqual(head,[{version:5,status:"fulfilled",account_id:accountId,quote_id:f.acceptedQuoteId,quote_revision:1}]);
  const events=await sql("SELECT version,action,actor,request_id FROM crm_order_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId);
  assert.deepEqual(events.map(row=>row.action),["create","change","change","fulfillment_requested","fulfillment_outcome"]);
  assert.ok(events.every(row=>row.actor==="native-a@example.test"));
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_order_receipts WHERE tenant=? AND order_id=?","tenant-a",orderId))[0]?.n,5);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",orderId))[0]?.n,5);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_order_records WHERE tenant=? AND quote_id=? AND quote_revision=1","tenant-a",f.acceptedQuoteId))[0]?.n,1);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  await assert.rejects(sql("UPDATE crm_order_events SET action=? WHERE tenant=? AND order_id=?","tampered","tenant-a",orderId));
  await assert.rejects(sql("DELETE FROM crm_order_events WHERE tenant=? AND order_id=?","tenant-a",orderId));
  console.log(JSON.stringify({event:"crm.native.orders",result:"PASS",quote_to_order:true,accepted_quote_snapshot:true,
    account_owner_resolution:true,versioned_changes:true,cas_race:true,fulfillment_replay:true,
    manual_fulfillment_reconciliation:true,cancellation_outcome:true,tenant_isolation:true,immutable_events:true}));
}
