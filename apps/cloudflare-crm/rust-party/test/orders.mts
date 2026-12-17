import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {OrderService,OrderOperationOutcome,OrderStatus,OrderSettlementAction,OrderSettlementDirection,OrderSettlementMatch,OrderSettlementSource,OrderReturnKind,OrderFinancialAction,OrderFinancialDirection,OrderFinancialEvidenceOrigin,OrderFinancialObservationStatus,OrderFinancialSourceSystem,OrderFinancialStatus} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import type {RequestOrderFinancialReconciliationRequest} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {QuoteService} from "../../../../packages/client/gen/crm/sales/v2/quote_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcPath,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;accountId:string;
  acceptedQuoteId:string;draftQuoteId:string;approvedUnacceptedQuoteId:string;cancellationQuoteId:string;browserQuoteId:string;buyerGrantId:string;
  base:string;sourceSha:string;economicsEurQuoteId:string;
  standardSaleLeadId:string;standardSaleDealId:string;reloadAutomationWorker:()=>Promise<void>;
};
const key=()=>({idempotencyKey:"orders-"+randomUUID()});
const pre=(version:bigint)=>({...key(),expectedVersion:version});
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1_000_000});


/** Join actual immutable original-owner rows, not generated IDs or a
 * parallel commercial model. Called after creation/recovery on the same D1. */
async function verifyStandardSaleLineage(f:Fixture,orderId:string,quoteId:string,requestId:string){
  const evidence=await f.sql(
    "SELECT l.id AS lead_id,d.id AS deal_id,q.quote_id,q.revision,o.order_id,o.account_id,"+
    " e.request_id,r.original_request_id,a.request_id AS audit_request_id,"+
    " json_extract(e.quote_snapshot,'$.accepted_request_id') AS accepted_request_id,q.request_id AS quote_request_id"+
    " FROM crm_sales_lead_records l"+
    " JOIN crm_sales_deal_records d ON d.tenant=l.tenant AND d.source_lead_id=l.id AND d.id=l.deal_id"+
    " JOIN crm_sales_quote_events q ON q.tenant=d.tenant AND q.deal_id=d.id AND q.action='accept'"+
    " JOIN crm_order_records o ON o.tenant=q.tenant AND o.quote_id=q.quote_id AND o.quote_revision=q.revision"+
    " JOIN crm_order_events e ON e.tenant=o.tenant AND e.order_id=o.order_id AND e.version=1 AND e.action='create'"+
    " JOIN crm_order_receipts r ON r.tenant=e.tenant AND r.key=e.idempotency_key AND r.order_id=e.order_id AND r.version=e.version"+
    " JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id AND a.action='orders.create'"+
    " WHERE l.tenant=? AND l.id=? AND d.id=? AND q.quote_id=? AND o.order_id=?"+
    " AND l.status='converted' AND json_extract(l.assessment_json,'$.score')=100",
    "tenant-a",f.standardSaleLeadId,f.standardSaleDealId,quoteId,orderId,
  );
  assert.equal(evidence.length,1,"one continuous qualified Lead / Deal / accepted Quote / Order / receipt / audit");
  const row=evidence[0];
  assert.ok(row);
  assert.equal(row.account_id,f.accountId);
  assert.equal(row.revision,1);
  assert.equal(row.request_id,requestId);
  assert.equal(row.original_request_id,requestId);
  assert.equal(row.audit_request_id,requestId);
  assert.equal(row.accepted_request_id,row.quote_request_id);
  assert.ok(row.quote_request_id);
}

export async function verifyOrders(f:Fixture){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const rpc=OrderService.method;
  const orderId="order-"+randomUUID();
  const create={orderId,quoteId:f.acceptedQuoteId,acceptedRevision:1n,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,viewer,create)).status,403,
    "Viewer cannot create an Order");
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,{
    ...create,orderId:"order-draft-"+randomUUID(),quoteId:f.draftQuoteId,acceptedRevision:1n,precondition:key()
  })).status,409,"Draft Quote revision is not a customer Order");
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,{
    ...create,orderId:"order-approved-unaccepted-"+randomUUID(),
    quoteId:f.approvedUnacceptedQuoteId,acceptedRevision:1n,precondition:key()
  })).status,409,"internal Quote approval without customer acceptance is insufficient");
  const created=await fixtureRpc(dispatch,rpc.createOrder,admin,create);
  assert.equal(created.status,200);
  assert.equal(created.body.order?.status,OrderStatus.CONFIRMED);
  assert.equal(created.body.order?.version,1n);
  assert.equal(created.body.order?.quoteId,f.acceptedQuoteId);
  assert.equal(created.body.order?.quoteRevision,1n);
  assert.equal(created.body.order?.accountId,accountId);
  assert.equal(created.body.order?.quoteAcceptance?.source,"scoped_buyer");
  assert.equal(created.body.order?.quoteAcceptance?.recordedBy,"native-buyer@example.test");
  assert.equal(created.body.order?.quoteAcceptance?.evidenceRef,f.buyerGrantId);
  const creationRequestId=created.headers.get("x-request-id");
  assert.ok(creationRequestId);
  await verifyStandardSaleLineage(f,orderId,f.acceptedQuoteId,creationRequestId);
  const orderCalculation=created.body.order?.quoteCalculation;
  const accepted=await fixtureRpc(dispatch,QuoteService.method.getQuote,admin,{quoteId:f.acceptedQuoteId,revision:1n});
  assert.equal(accepted.body.quote?.acceptance?.source,"scoped_buyer");
  assert.equal(accepted.body.quote?.acceptance?.recordedBy,"native-buyer@example.test");
  assert.deepEqual(orderCalculation?.lines[0]?.configuration,accepted.body.quote?.calculation?.lines[0]?.configuration,
    "Order exposes the complete configuration of the accepted Quote revision");
  assert.equal(orderCalculation?.lines[0]?.promotion?.sourceReference,"fixture-approved-campaign");
  assert.deepEqual(orderCalculation?.lines[0]?.promotion,accepted.body.quote?.calculation?.lines[0]?.promotion);
  assert.equal(orderCalculation?.lines[0]?.priceEntryId,accepted.body.quote?.calculation?.lines[0]?.priceEntryId);
  assert.equal(orderCalculation?.grossAmount?.minorUnits,5n);
  assert.equal(orderCalculation?.discountAmount?.minorUnits,1n);
  assert.equal(orderCalculation?.netAmount?.minorUnits,14n);
  assert.equal(orderCalculation?.chargesAmount?.minorUnits,10n);
  assert.equal(orderCalculation?.taxAmount?.minorUnits,8n);
  assert.equal(orderCalculation?.feeAmount?.minorUnits,2n);
  assert.equal(orderCalculation?.lines[0]?.chargeAmount?.minorUnits,10n);
  assert.equal(orderCalculation?.lines[0]?.totalAmount?.minorUnits,14n);
  assert.equal(orderCalculation?.lines[0]?.charges.length,2);
  assert.ok(orderCalculation?.lines[0]?.configuration?.configurationVersionId.startsWith("quote-config-v1-"));
  assert.deepEqual(orderCalculation?.lines[0]?.configuration?.selectedOptionIds,["cpu-x86","os-linux"]);
  assert.deepEqual(orderCalculation?.lines[0]?.configuration?.selectedBundleIds,["bundle-linux-x86"]);
  assert.deepEqual(orderCalculation?.lines[0]?.configuration?.selectedOptions.map(option=>option.optionId),
    ["cpu-x86","os-linux"]);
  assert.ok(orderCalculation?.lines[0]?.charges.some(charge=>
    charge.sourceReference==="tax-policy-v1"&&charge.amount?.minorUnits===8n
  ),"Order preserves governed tax source and evidence");
  assert.ok(orderCalculation?.lines[0]?.charges.some(charge=>
    charge.sourceReference==="fee-source-v1"&&charge.amount?.minorUnits===2n
  ),"Order preserves source-backed fee evidence");
  assert.equal(orderCalculation?.lines[0]?.catalogItemVersionId.startsWith("quote-iv-"),true);
  assert.equal((await fixtureRpc(dispatch,rpc.createOrder,admin,create)).body.receipt?.replayed,true,
    "same idempotency key replays the original Order");
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,{
    ...create,quoteId:"missing-quote-"+randomUUID()
  })).status,409,"idempotency replay/conflict is resolved before Sales capability lookup");
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,{
    ...create,orderId:"different-order-"+randomUUID()
  })).status,409,"idempotency key cannot be reused for a different order");
  assert.equal((await fixtureRpcError(dispatch,rpc.getOrder,tenantB,{orderId})).status,404,
    "Order is isolated to the signed tenant");
  const duplicate={...create,orderId:"order-duplicate-"+randomUUID(),precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createOrder,admin,duplicate)).status,409,
    "A new key and ID cannot create a second Order for the same accepted Quote revision");
  assert.deepEqual(await sql("SELECT order_id FROM crm_order_records WHERE tenant=? AND quote_id=? AND quote_revision=1","tenant-a",create.quoteId),[{order_id:orderId}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_order_events WHERE tenant=? AND order_id=?","tenant-a",duplicate.orderId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_order_receipts WHERE tenant=? AND key=?","tenant-a",duplicate.precondition.idempotencyKey),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",duplicate.orderId),[{n:0}]);
  const read=await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId});
  assert.equal(read.body.order?.quoteCalculation?.lines[0]?.priceBookVersionId.startsWith("quote-bv-"),true);
  assert.equal(read.body.order?.quoteCalculation?.chargesAmount?.minorUnits,10n);
  assert.equal(read.body.order?.quoteCalculation?.lines[0]?.charges.length,2,
    "full charge evidence survives Order persistence and reload");
  assert.deepEqual(read.body.order?.quoteCalculation?.lines[0]?.configuration?.selectedOptionIds,
    ["cpu-x86","os-linux"],"pinned configuration survives Order persistence and reload");
  assert.equal((await fixtureRpc(dispatch,rpc.listOrders,tenantB,{page:{pageSize:20}})).body.orders.length,0);

  const changeInput={
    orderId,reason:"Customer supplied purchase order",customerReference:"PO-2026-001",
    requestedDeliveryAt:ts(Date.now()+86_400_000),precondition:pre(1n)
  };
  const changed=await fixtureRpc(dispatch,rpc.changeOrder,admin,changeInput);
  assert.equal(changed.body.order?.version,2n);
  assert.equal(changed.body.receipt?.resourceVersion,2n);
  assert.equal(changed.body.order?.customerReference,"PO-2026-001");
  const race=await Promise.all([
    fixtureRpcRace(dispatch,rpc.changeOrder,admin,{orderId,reason:"Revision A",customerReference:"PO-A",precondition:pre(2n)}),
    fixtureRpcRace(dispatch,rpc.changeOrder,admin,{orderId,reason:"Revision B",customerReference:"PO-B",precondition:pre(2n)})
  ]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409],"concurrent changes are protected by CAS");
  const lookup=await fixtureRpc(dispatch,rpc.getOrder,admin,{orderId,receiptIdempotencyKey:changeInput.precondition.idempotencyKey});
  assert.equal(lookup.body.order?.version,3n);
  assert.equal(lookup.body.confirmedMutation?.resourceVersion,2n);
  assert.equal(lookup.body.confirmedMutation?.originalRequestId,changed.body.receipt?.requestId);
  const replay=await fixtureRpc(dispatch,rpc.changeOrder,admin,changeInput);
  assert.equal(replay.body.receipt?.replayed,true);
  assert.equal(replay.body.receipt?.originalRequestId,changed.body.receipt?.requestId);
  assert.equal(replay.body.receipt?.resourceVersion,2n);
  assert.deepEqual(replay.body.order,changed.body.order);

  const fulfillmentId="fulfillment-"+randomUUID();
  const handoffInput={orderId,operationId:fulfillmentId,precondition:pre(3n)};
  const handoff=await fixtureRpc(dispatch,rpc.requestFulfillment,admin,handoffInput);
  assert.equal(handoff.body.order?.status,OrderStatus.FULFILLMENT_PENDING);
  assert.equal(handoff.body.order?.operations.at(-1)?.operationId,fulfillmentId);
  assert.equal((await fixtureRpc(dispatch,rpc.requestFulfillment,admin,handoffInput)).body.receipt?.replayed,true,
    "fulfillment handoff is idempotent");
  const outcomeInput={orderId,operationId:fulfillmentId,outcome:OrderOperationOutcome.ACCEPTED,
    source:"manual",sourceReference:"warehouse-receipt-"+randomUUID(),occurredAt:ts(Date.now()),
    precondition:pre(4n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordFulfillmentOutcome,admin,{
    ...outcomeInput,source:"webhook",sourceReference:"provider-event-"+randomUUID(),precondition:pre(4n)
  })).status,400,"unconfigured provider sources are rejected; only manual acknowledgment is supported");
  const fulfilled=await fixtureRpc(dispatch,rpc.recordFulfillmentOutcome,admin,outcomeInput);
  assert.equal(fulfilled.body.order?.status,OrderStatus.FULFILLED);
  const fulfillmentOperation=fulfilled.body.order?.operations.at(-1);
  assert.equal(fulfillmentOperation?.outcomeReference,outcomeInput.sourceReference);
  assert.equal(fulfillmentOperation?.outcomeSource,"manual");
  assert.equal(fulfillmentOperation?.outcomeBy,"native-a@example.test");
  assert.ok(fulfillmentOperation?.outcomeAt);
  assert.ok(fulfillmentOperation?.outcomeRequestId);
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
  const cancelRequestInput={
    orderId:cancelOrderId,operationId:cancelId,reason:"Customer cancelled before dispatch",precondition:pre(1n)
  };
  const cancelRequest=await fixtureRpc(dispatch,rpc.requestCancellation,admin,cancelRequestInput);
  assert.equal(cancelRequest.body.order?.status,OrderStatus.CANCELLATION_PENDING);
  assert.equal((await fixtureRpc(dispatch,rpc.requestCancellation,admin,cancelRequestInput)).body.receipt?.replayed,true,
    "cancellation handoff is idempotent");
  const cancelOutcomeInput={
    orderId:cancelOrderId,operationId:cancelId,outcome:OrderOperationOutcome.ACCEPTED,
    source:"manual",sourceReference:"cancellation-confirmation-"+randomUUID(),
    occurredAt:ts(Date.now()),precondition:pre(2n)
  };
  const cancelOutcome=await fixtureRpc(dispatch,rpc.recordCancellationOutcome,admin,cancelOutcomeInput);
  assert.equal(cancelOutcome.body.order?.status,OrderStatus.CANCELLED);
  const cancellationOperation=cancelOutcome.body.order?.operations.at(-1);
  assert.equal(cancellationOperation?.outcomeSource,"manual");
  assert.equal(cancellationOperation?.outcomeBy,"native-a@example.test");
  assert.ok(cancellationOperation?.outcomeAt);
  assert.ok(cancellationOperation?.outcomeRequestId);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCancellationOutcome,admin,cancelOutcomeInput)).body.receipt?.replayed,true,
    "cancellation outcome retries replay the original receipt");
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
  await verifySettlement(f,orderId,cancelOrderId);
  const intentId="return-"+randomUUID();
  const intentOrder=(await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId})).body.order!;
  const request={orderId,intentId,expectedOrderVersion:intentOrder.version,kind:OrderReturnKind.REFUND,
    amount:{minorUnits:8n,currencyCode:"USD"},reason:"Internal refund request",precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderReturnIntent,viewer,request)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderReturnIntent,tenantB,request)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderReturnIntent,admin,{...request,amount:{minorUnits:8n,currencyCode:"EUR"}})).status,400);
  const beforeSettlement=(await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId})).body.settlement;
  const requested=await fixtureRpc(dispatch,rpc.requestOrderReturnIntent,admin,request);
  assert.equal(requested.body.intent?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.requestOrderReturnIntent,admin,request)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderReturnIntent,admin,{...request,reason:"Changed"})).status,409);
  const competing={...request,intentId:"return-"+randomUUID(),precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderReturnIntent,admin,competing)).status,409);
  const cancel={orderId,intentId,reason:"Withdrawn",precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelOrderReturnIntent,viewer,cancel)).status,403);
  const cancelled=await fixtureRpc(dispatch,rpc.cancelOrderReturnIntent,admin,cancel);
  assert.equal(cancelled.body.intent?.version,2n);
  assert.ok(cancelled.body.intent?.cancelledAt);
  assert.equal((await fixtureRpc(dispatch,rpc.cancelOrderReturnIntent,admin,cancel)).body.receipt?.replayed,true);
  const intentRace=await Promise.all([
    fixtureRpcRace(dispatch,rpc.requestOrderReturnIntent,admin,competing),
    fixtureRpcRace(dispatch,rpc.requestOrderReturnIntent,admin,{...competing,intentId:"return-"+randomUUID(),precondition:key()})
  ]);
  assert.deepEqual(intentRace.map(result=>result.status).sort(),[200,409]);
  assert.equal(intentRace.find(result=>result.status===200)?.body?.intent?.version,1n);
  assert.equal((await fixtureRpcError(dispatch,rpc.getOrderReturnIntent,tenantB,{intentId})).status,404);
  const recovered=await fixtureRpc(dispatch,rpc.getOrderReturnIntent,viewer,{intentId,receiptIdempotencyKey:request.precondition.idempotencyKey});
  assert.equal(recovered.body.confirmedMutation?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.listOrderReturnIntents,viewer,{orderId,page:{pageSize:10}})).body.intents.length,2);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId})).body.settlement,beforeSettlement);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId})).body.order,intentOrder);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_return_intent_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.intent_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.intent_id=?","tenant-a",intentId))[0]?.n,2);
  console.log(JSON.stringify({event:"crm.native.order-return-intent",result:"PASS",exact_amount:true,cas:true,replay:true,role_tenant:true,no_external_effect:true}));
  const linkedId=intentRace.find(result=>result.status===200)?.body?.intent?.intentId;
  assert.ok(linkedId);
  const linkedRead=async()=>(await fixtureRpc(dispatch,rpc.getOrderReturnIntent,viewer,{intentId:linkedId})).body.intent;
  assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,0n);
  assert.ok(beforeSettlement);
  const linkRequest={orderId,expectedOrderVersion:intentOrder.version,action:OrderSettlementAction.RECORD,
    source:OrderSettlementSource.BANK_STATEMENT,sourceReference:"linked-refund/"+randomUUID(),
    fact:{direction:OrderSettlementDirection.REFUND,returnIntentId:linkedId,amount:{minorUnits:3n,currencyCode:"USD"},
      occurredAt:ts(Date.now()),evidenceReference:"operator-refund-evidence"},
    reason:"Recorded partial refund evidence",precondition:pre(beforeSettlement.version)};
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,viewer,linkRequest)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,tenantB,linkRequest)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...linkRequest,fact:{...linkRequest.fact,returnIntentId:intentId}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...linkRequest,fact:{...linkRequest.fact,amount:{minorUnits:3n,currencyCode:"EUR"}}})).status,409);
  const partial=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,linkRequest);
  assert.equal(partial.body.settlement?.events.at(-1)?.fact?.returnIntentId,linkedId);
  assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,3n);
  assert.equal((await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,linkRequest)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelOrderReturnIntent,admin,{orderId,intentId:linkedId,reason:"Cannot withdraw recorded evidence",precondition:pre(1n)})).status,409);
  const secondLink={...linkRequest,sourceReference:"linked-refund/"+randomUUID(),fact:{...linkRequest.fact,amount:{minorUnits:5n,currencyCode:"USD"}},precondition:pre(beforeSettlement.version+1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...secondLink,fact:{...secondLink.fact,amount:{minorUnits:6n,currencyCode:"USD"}}})).status,409);
  await sql("CREATE TRIGGER fixture_fail_linked_refund BEFORE INSERT ON crm_audit WHEN NEW.action='orders.settlement.record' BEGIN SELECT RAISE(ABORT,'fixture linked refund audit failure'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,secondLink)).status,503);
    assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,3n);
  }finally{await sql("DROP TRIGGER fixture_fail_linked_refund");}
  const fullRace=await Promise.all([
    fixtureRpcRace(dispatch,rpc.applyOrderSettlement,admin,secondLink),
    fixtureRpcRace(dispatch,rpc.applyOrderSettlement,admin,{...secondLink,sourceReference:"linked-refund-race/"+randomUUID(),precondition:pre(beforeSettlement.version+1n)})
  ]);
  assert.deepEqual(fullRace.map(result=>result.status).sort(),[200,409]);
  const full=fullRace.find(result=>result.status===200)!;
  const fullSettlement=full.body?.settlement;
  assert.ok(fullSettlement);
  const fullReference=fullSettlement.events.at(-1)?.sourceReference;
  assert.ok(fullReference);
  assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,8n);
  const additional={...request,intentId:"return-"+randomUUID(),precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderReturnIntent,admin,additional)).status,409,"Settled amounts remain counted against refund capacity");
  const corrected=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{...secondLink,sourceReference:fullReference,action:OrderSettlementAction.CORRECT,
    fact:{...secondLink.fact,returnIntentId:undefined,amount:{minorUnits:4n,currencyCode:"USD"}},
    precondition:pre(fullSettlement.version)});
  assert.equal(corrected.body.settlement?.events.at(-1)?.fact?.returnIntentId,linkedId);
  assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,7n);
  const voidFirst=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{...linkRequest,action:OrderSettlementAction.VOID,fact:undefined,precondition:pre(corrected.body.settlement!.version)});
  assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,4n);
  await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{...secondLink,sourceReference:fullReference,action:OrderSettlementAction.VOID,fact:undefined,precondition:pre(voidFirst.body.settlement!.version)});
  assert.equal((await linkedRead())?.reconciledAmount?.minorUnits,0n);
  await fixtureRpc(dispatch,rpc.cancelOrderReturnIntent,admin,{orderId,intentId:linkedId,reason:"Withdrawn after void",precondition:pre(1n)});
  assert.ok((await linkedRead())?.cancelledAt);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId})).body.order,intentOrder);
  console.log(JSON.stringify({event:"crm.orders.refund-intent-reconciliation",result:"PASS",partial:true,full:true,correction:true,void:true,capacity:true,immutable_link:true,atomic_audit:true,no_external_effect:true}));
  await verifyLongSettlement(f,cancelOrderId);

  const financialBaseline=(await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId})).body.settlement!;
  const financialOrderBaseline=(await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId})).body.order!;
  const financialId="financial-"+randomUUID();
  const financialRequest={
    orderId,reconciliationId:financialId,expectedOrderVersion:intentOrder.version,
    direction:OrderFinancialDirection.RECEIPT,amount:{minorUnits:1n,currencyCode:"USD"},
    sourceSystem:OrderFinancialSourceSystem.ERP_EXPORT,
    invoiceReference:"INV-"+randomUUID(),paymentReference:"PAY-"+randomUUID(),
    taxReference:"TAX-"+randomUUID(),erpReference:"ERP-"+randomUUID(),precondition:key()
  };
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderFinancialReconciliation,viewer,financialRequest)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderFinancialReconciliation,tenantB,financialRequest)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderFinancialReconciliation,admin,{
    ...financialRequest,amount:{minorUnits:1n,currencyCode:"EUR"},precondition:key()
  })).status,400,"Financial intent never converts currencies implicitly");
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderFinancialReconciliation,admin,{
    ...financialRequest,expectedOrderVersion:intentOrder.version-1n,precondition:key()
  })).status,409,"Financial intent pins the exact Order version");
  const financialCreated=await fixtureRpc(dispatch,rpc.requestOrderFinancialReconciliation,admin,financialRequest);
  assert.equal(financialCreated.body.reconciliation?.status,OrderFinancialStatus.REQUESTED);
  assert.equal(financialCreated.body.reconciliation?.quoteId,intentOrder.quoteId);
  assert.equal(financialCreated.body.reconciliation?.quoteRevision,intentOrder.quoteRevision);
  assert.equal(financialCreated.body.reconciliation?.orderVersion,intentOrder.version);
  assert.equal(financialCreated.body.reconciliation?.amount?.minorUnits,1n);
  assert.equal(financialCreated.body.reconciliation?.currencyPrecision,2);
  assert.equal(financialCreated.body.reconciliation?.invoiceReference,financialRequest.invoiceReference);
  assert.equal(financialCreated.body.reconciliation?.paymentReference,financialRequest.paymentReference);
  assert.equal(financialCreated.body.reconciliation?.taxReference,financialRequest.taxReference);
  assert.equal(financialCreated.body.reconciliation?.erpReference,financialRequest.erpReference);
  assert.equal((await fixtureRpc(dispatch,rpc.requestOrderFinancialReconciliation,admin,financialRequest)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderFinancialReconciliation,admin,{
    ...financialRequest,invoiceReference:"different-invoice"
  })).status,409,"Same idempotency key cannot change invoice lineage");
  assert.equal((await fixtureRpcError(dispatch,rpc.getOrderFinancialReconciliation,tenantB,{reconciliationId:financialId})).status,404);
  const financialRead=await fixtureRpc(dispatch,rpc.getOrderFinancialReconciliation,viewer,{
    reconciliationId:financialId,receiptIdempotencyKey:financialRequest.precondition.idempotencyKey
  });
  assert.equal(financialRead.body.confirmedMutation?.resourceVersion,1n);
  assert.equal(financialRead.body.reconciliation?.events.length,1);
  assert.equal((await fixtureRpc(dispatch,rpc.listOrderFinancialReconciliations,viewer,{
    orderId,page:{pageSize:10}
  })).body.reconciliations.length,1);

  const firstObservation={
    status:OrderFinancialObservationStatus.UNKNOWN,origin:OrderFinancialEvidenceOrigin.MANUAL,
    sourceEventReference:"manual:no-response/"+randomUUID(),sourceSequence:1n,
    amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),
    evidenceReference:"bank-statement/page-1/row-1",reason:"No source response; preserve UNKNOWN"
  };
  const observeInput={reconciliationId:financialId,action:OrderFinancialAction.OBSERVE,
    observation:firstObservation,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,viewer,observeInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,tenantB,observeInput)).status,404);
  const unknown=await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,observeInput);
  assert.equal(unknown.body.reconciliation?.status,OrderFinancialStatus.UNKNOWN);
  assert.equal(unknown.body.reconciliation?.observation?.origin,OrderFinancialEvidenceOrigin.MANUAL);
  assert.equal((await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,observeInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,admin,{
    ...observeInput,observation:{...firstObservation,reason:"Changed payload under the same key"}
  })).status,409,"Same idempotency key cannot change an observation");
  assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,admin,{
    ...observeInput,action:OrderFinancialAction.CORRECT,precondition:pre(2n),
    observation:{...firstObservation,sourceSequence:2n}
  })).status,409,"Duplicate external source event is rejected even with a new CRM idempotency key");
  assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,admin,{
    ...observeInput,action:OrderFinancialAction.CORRECT,precondition:pre(2n),
    observation:{...firstObservation,sourceEventReference:"manual:out-of-order/"+randomUUID(),sourceSequence:1n}
  })).status,400,"Out-of-order source events cannot overwrite a newer observation");
  assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,admin,{
    ...observeInput,action:OrderFinancialAction.CORRECT,precondition:pre(2n),
    observation:{...firstObservation,sourceEventReference:"manual:wrong-currency/"+randomUUID(),sourceSequence:2n,
      amount:{minorUnits:1n,currencyCode:"EUR"}}
  })).status,400,"Source observation must use the exact intent currency and minor units");
  const sourceReported=await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,{
    reconciliationId:financialId,action:OrderFinancialAction.CORRECT,
    observation:{status:OrderFinancialObservationStatus.SOURCE_REPORTED,origin:OrderFinancialEvidenceOrigin.FIXTURE,
      sourceEventReference:"fixture:erp-event/"+randomUUID(),sourceSequence:2n,
      amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),
      evidenceReference:"fixture:erp-row/"+randomUUID(),reason:"Fixture reports paid; not provider verified"},
    precondition:pre(2n)
  });
  assert.equal(sourceReported.body.reconciliation?.status,OrderFinancialStatus.SOURCE_REPORTED);
  assert.notEqual(sourceReported.body.reconciliation?.status,OrderFinancialStatus.VERIFIED,
    "A fixture source report is never verified payment");
  assert.equal(sourceReported.body.reconciliation?.events.at(-1)?.observation?.origin,OrderFinancialEvidenceOrigin.FIXTURE);
  const voidedFinancial=await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,{
    reconciliationId:financialId,action:OrderFinancialAction.VOID,
    observation:{status:OrderFinancialObservationStatus.VOID,origin:OrderFinancialEvidenceOrigin.FIXTURE,
      sourceEventReference:"fixture:void/"+randomUUID(),sourceSequence:3n,
      amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),
      evidenceReference:"fixture:void-row/"+randomUUID(),reason:"Fixture reports void"},
    precondition:pre(3n)
  });
  assert.equal(voidedFinancial.body.reconciliation?.status,OrderFinancialStatus.VOID);
  const recoveredFinancial=await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,{
    reconciliationId:financialId,action:OrderFinancialAction.CORRECT,
    observation:{status:OrderFinancialObservationStatus.SOURCE_REPORTED,origin:OrderFinancialEvidenceOrigin.FIXTURE,
      sourceEventReference:"fixture:correction/"+randomUUID(),sourceSequence:4n,
      amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),
      evidenceReference:"fixture:correction-row/"+randomUUID(),reason:"Later ordered correction; still unverified"},
    precondition:pre(4n)
  });
  assert.equal(recoveredFinancial.body.reconciliation?.status,OrderFinancialStatus.SOURCE_REPORTED);
  assert.equal(recoveredFinancial.body.reconciliation?.lastSourceSequence,4n);

  // The financial request and observation are atomic with their audit rows.
  const faultFinancialId="financial-fault-"+randomUUID();
  const faultFinancialRequest={...financialRequest,reconciliationId:faultFinancialId,
    invoiceReference:"INV-FAULT-"+randomUUID(),precondition:key()};
  await sql("CREATE TRIGGER fixture_financial_request_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='orders.financial_reconciliation.request' BEGIN SELECT RAISE(ABORT,'FIXTURE_FINANCIAL_REQUEST_AUDIT_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.requestOrderFinancialReconciliation,admin,faultFinancialRequest)).status,503);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=?","tenant-a",faultFinancialId))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",faultFinancialId))[0]?.n,0);
  }finally{await sql("DROP TRIGGER fixture_financial_request_audit_abort");}
  const faultCreated=await fixtureRpc(dispatch,rpc.requestOrderFinancialReconciliation,admin,faultFinancialRequest);
  assert.equal(faultCreated.body.receipt?.resourceVersion,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.requestOrderFinancialReconciliation,admin,faultFinancialRequest)).body.receipt?.replayed,true);
  const faultObservation={
    status:OrderFinancialObservationStatus.UNKNOWN,origin:OrderFinancialEvidenceOrigin.MANUAL,
    sourceEventReference:"manual:fault-recovery/"+randomUUID(),sourceSequence:1n,
    amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),
    evidenceReference:"bank-statement/fault-recovery",reason:"Retry after atomic audit rollback"
  };
  const faultObservationInput={reconciliationId:faultFinancialId,action:OrderFinancialAction.OBSERVE,
    observation:faultObservation,precondition:pre(1n)};
  await sql("CREATE TRIGGER fixture_financial_observation_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='orders.financial_reconciliation.observe' BEGIN SELECT RAISE(ABORT,'FIXTURE_FINANCIAL_OBSERVATION_AUDIT_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.recordOrderFinancialObservation,admin,faultObservationInput)).status,503);
    assert.deepEqual(await sql("SELECT version,json_extract(state,'$.status') status FROM crm_order_financial_reconciliation_heads WHERE tenant=? AND reconciliation_id=?","tenant-a",faultFinancialId),
      [{version:1,status:"requested"}]);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=?","tenant-a",faultFinancialId))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",faultFinancialId))[0]?.n,1);
  }finally{await sql("DROP TRIGGER fixture_financial_observation_audit_abort");}
  const faultObserved=await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,faultObservationInput);
  assert.equal(faultObserved.body.reconciliation?.version,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,faultObservationInput)).body.receipt?.replayed,true);

  const financialRefundIntentId="return-financial-"+randomUUID();
  const financialRefundIntent=await fixtureRpc(dispatch,rpc.requestOrderReturnIntent,admin,{
    orderId,intentId:financialRefundIntentId,expectedOrderVersion:intentOrder.version,kind:OrderReturnKind.REFUND,
    amount:{minorUnits:1n,currencyCode:"USD"},reason:"Internal refund request for external reconciliation",precondition:key()
  });
  assert.equal(financialRefundIntent.body.intent?.version,1n);
  const refundFinancialId="financial-refund-"+randomUUID();
  const refundFinancial=await fixtureRpc(dispatch,rpc.requestOrderFinancialReconciliation,admin,{
    orderId,reconciliationId:refundFinancialId,expectedOrderVersion:intentOrder.version,
    direction:OrderFinancialDirection.REFUND,amount:{minorUnits:1n,currencyCode:"USD"},
    sourceSystem:OrderFinancialSourceSystem.PAYMENT_PROCESSOR,invoiceReference:"INV-REFUND-"+randomUUID(),
    paymentReference:"REFUND-"+randomUUID(),returnIntentId:financialRefundIntentId,precondition:key()
  });
  assert.equal(refundFinancial.body.reconciliation?.direction,OrderFinancialDirection.REFUND);
  assert.equal(refundFinancial.body.reconciliation?.returnIntentId,financialRefundIntentId);
  assert.equal((await fixtureRpc(dispatch,rpc.getOrderReturnIntent,viewer,{intentId:financialRefundIntentId})).body.intent?.reconciledAmount?.minorUnits,0n,
    "A payment/refund intent does not mutate settlement evidence or refund accounting");

  // Economics is current owner evidence, not a financial ledger. Independently
  // reconcile the per-currency cohort and pin the next-page source fingerprint.
  const eurOrderId="economics-eur-order-"+randomUUID();
  const eurOrder=(await fixtureRpc(dispatch,rpc.createOrder,admin,{
    orderId:eurOrderId,quoteId:f.economicsEurQuoteId,acceptedRevision:1n,precondition:key()
  })).body.order;
  assert.equal(eurOrder?.accountId,intentOrder.accountId);
  assert.equal(eurOrder?.quoteCalculation?.currencyCode,"EUR");
  const economicsFilter={startUnixNanos:0n,endExclusiveUnixNanos:9223372036854775807n};
  const economicsRequest={accountId:intentOrder.accountId,page:{pageSize:100},economics:economicsFilter};
  const economicsAudit=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n;
  const economics=(await fixtureRpc(dispatch,rpc.listOrders,viewer,economicsRequest)).body.economics!;
  const econAdmin=(await fixtureRpc(dispatch,rpc.listOrders,admin,economicsRequest)).body.economics!;
  assert.deepEqual({...economics,readCompletedAtUnixNanos:0n},{...econAdmin,readCompletedAtUnixNanos:0n});
  const economicOrder=economics.rows.find(row=>row.orderId===orderId)!;
  assert.equal(economicOrder.orderVersion,intentOrder.version);
  assert.equal(economicOrder.amounts?.activeOrderValueMinorUnits,intentOrder.quoteCalculation?.netAmount?.minorUnits.toString());
  assert.equal(economicOrder.amounts?.discountMinorUnits,intentOrder.quoteCalculation?.discountAmount?.minorUnits.toString());
  assert.equal(economicOrder.amounts?.confirmedReceiptMinorUnits,undefined);
  assert.equal(economicOrder.amounts?.confirmedRefundMinorUnits,undefined);
  assert.equal(economicOrder.amounts?.recognizedRevenueMinorUnits,undefined);
  assert.ok(economicOrder.financialSources.some(row=>row.resourceId===financialId));
  assert.ok(economicOrder.returnSources.some(row=>row.resourceId===financialRefundIntentId));
  const eur=economics.currencies.find(row=>row.currencyCode==="EUR");
  assert.ok(eur);
  assert.ok(economics.currencies.some(row=>row.currencyCode==="USD"));
  assert.equal(eur.orderCount,1n);
  assert.equal(eur.activeOrderValueMinorUnits,"1800");
  assert.equal(eur.discountMinorUnits,"200");
  assert.equal(eur.knownCostMinorUnits,"800");
  assert.equal(eur.knownMarginMinorUnits,"1000");
  assert.equal(eur.unknownCostOrderCount,0n);
  assert.equal(eur.confirmedReceiptMinorUnits,undefined);
  assert.equal(eur.recognizedRevenueMinorUnits,undefined);
  const eurSource=economics.rows.find(row=>row.orderId===eurOrderId);
  assert.equal(eurSource?.quoteId,f.economicsEurQuoteId);
  assert.equal(eurSource?.quoteRevision,1n);
  assert.equal(eurSource?.orderVersion,1n);
  assert.equal(eurSource?.amounts?.recordedReceiptMinorUnits,"0");
  assert.equal(eurSource?.amounts?.confirmedReceiptMinorUnits,undefined);
  for(const currency of economics.currencies){
    const same=economics.rows.filter(row=>row.amounts?.currencyCode===currency.currencyCode);
    assert.equal(BigInt(currency.activeOrderValueMinorUnits),same.reduce((sum,row)=>sum+BigInt(row.amounts!.activeOrderValueMinorUnits),0n));
    assert.equal(BigInt(currency.cancelledOrderValueMinorUnits),same.reduce((sum,row)=>sum+BigInt(row.amounts!.cancelledOrderValueMinorUnits),0n));
  }
  const firstEconomics=(await fixtureRpc(dispatch,rpc.listOrders,viewer,{...economicsRequest,page:{pageSize:1}})).body;
  if(firstEconomics.pageInfo?.nextPageToken){
    const nextEconomics=(await fixtureRpc(dispatch,rpc.listOrders,viewer,{...economicsRequest,page:{pageSize:1,pageToken:firstEconomics.pageInfo.nextPageToken},economics:{...economicsFilter,sourceFingerprint:firstEconomics.economics!.sourceFingerprint}})).body.economics!;
    assert.notEqual(nextEconomics.rows[0]?.orderId,firstEconomics.economics?.rows[0]?.orderId);
    assert.deepEqual(nextEconomics.currencies,economics.currencies);
    assert.equal((await fixtureRpcError(dispatch,rpc.listOrders,viewer,{...economicsRequest,page:{pageSize:1,pageToken:firstEconomics.pageInfo.nextPageToken},economics:{...economicsFilter,sourceFingerprint:"0".repeat(64)}})).status,409);
  }
  const economicsExportRequest={accountId:intentOrder.accountId,economics:{...economicsFilter,sourceFingerprint:economics.sourceFingerprint}};
  const economicsExport=(await fixtureRpc(dispatch,rpc.exportOrderEconomics,admin,economicsExportRequest)).body;
  assert.equal(economicsExport.sourceFingerprint,economics.sourceFingerprint);
  assert.equal(economicsExport.csvSha256Hex,(await import("node:crypto")).createHash("sha256").update(economicsExport.csv).digest("hex"));
  const economicsCsv=Buffer.from(economicsExport.csv).toString("utf8");
  assert.ok(economicsCsv.includes("order,"+orderId+",confirmed_receipt_minor_units,unknown"));
  assert.ok(economicsCsv.includes("order,"+eurOrderId+",confirmed_receipt_minor_units,unknown"));
  assert.ok(economicsCsv.includes("financial_source,"+financialId+",order_id,"+orderId));
  assert.deepEqual((await fixtureRpc(dispatch,rpc.exportOrderEconomics,admin,economicsExportRequest)).body,economicsExport);
  assert.equal((await fixtureRpcError(dispatch,rpc.exportOrderEconomics,viewer,economicsExportRequest)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.exportOrderEconomics,tenantB,economicsExportRequest)).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.exportOrderEconomics,admin,{...economicsExportRequest,economics:economicsFilter})).status,400);
  assert.equal((await fixtureRpc(dispatch,rpc.listOrders,tenantB,economicsRequest)).body.economics?.rows.length,0);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,economicsAudit);
  console.log(JSON.stringify({event:"crm.orders.economics",result:"PASS",exact_currency:true,independent_eur_usd:true,unknown_payment:true,viewer:true,tenant_ab:true,read_only:true}));

  const longFinancialId="financial-history-"+randomUUID();
  const longRequest={...financialRequest,reconciliationId:longFinancialId,
    invoiceReference:"INV-HISTORY-"+randomUUID(),precondition:key()};
  await fixtureRpc(dispatch,rpc.requestOrderFinancialReconciliation,admin,longRequest);
  for(let sequence=1n;sequence<=55n;sequence++){
    const response=await fixtureRpc(dispatch,rpc.recordOrderFinancialObservation,admin,{
      reconciliationId:longFinancialId,
      action:sequence===1n?OrderFinancialAction.OBSERVE:OrderFinancialAction.CORRECT,
      observation:{status:OrderFinancialObservationStatus.UNKNOWN,origin:OrderFinancialEvidenceOrigin.MANUAL,
        sourceEventReference:"manual:history/"+sequence,sourceSequence:sequence,
        amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),
        evidenceReference:"bank-statement/history/"+sequence,reason:"Ordered paginated history"},
      precondition:pre(sequence)
    });
    assert.equal(response.body.reconciliation?.version,sequence+1n);
    assert.ok((response.body.reconciliation?.events.length??0)<=50);
  }
  const historyPage=await fixtureRpc(dispatch,rpc.getOrderFinancialReconciliation,viewer,{reconciliationId:longFinancialId});
  assert.equal(historyPage.body.reconciliation?.events.length,50);
  assert.equal(historyPage.body.reconciliation?.version,56n);
  assert.equal(historyPage.body.reconciliation?.nextHistoryBeforeVersion,7n);
  const olderHistory=await fixtureRpc(dispatch,rpc.getOrderFinancialReconciliation,viewer,{
    reconciliationId:longFinancialId,historyBeforeVersion:historyPage.body.reconciliation!.nextHistoryBeforeVersion
  });
  assert.equal(olderHistory.body.reconciliation?.events.length,6);
  assert.equal(olderHistory.body.reconciliation?.events[0]?.version,1n);
  assert.equal(olderHistory.body.reconciliation?.events.at(-1)?.version,6n);
  const firstFinancialList=await fixtureRpc(dispatch,rpc.listOrderFinancialReconciliations,viewer,{orderId,page:{pageSize:1}});
  assert.equal(firstFinancialList.body.reconciliations.length,1);
  assert.ok(firstFinancialList.body.pageInfo?.nextPageToken);
  const nextFinancialList=await fixtureRpc(dispatch,rpc.listOrderFinancialReconciliations,viewer,{
    orderId,page:{pageSize:1,pageToken:firstFinancialList.body.pageInfo!.nextPageToken}
  });
  assert.equal(nextFinancialList.body.reconciliations.length,1);
  assert.notEqual(nextFinancialList.body.reconciliations[0]?.reconciliationId,firstFinancialList.body.reconciliations[0]?.reconciliationId);
  assert.equal((await fixtureRpc(dispatch,rpc.listOrderFinancialReconciliations,tenantB,{orderId,page:{pageSize:10}})).body.reconciliations.length,0);

  assert.deepEqual((await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId})).body.settlement,financialBaseline);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getOrder,viewer,{orderId})).body.order,financialOrderBaseline);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_financial_reconciliation_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.reconciliation_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=?","tenant-a",orderId))[0]?.n,64);
  await assert.rejects(sql("UPDATE crm_order_financial_reconciliation_events SET state='{}' WHERE tenant=? AND reconciliation_id=?","tenant-a",financialId));
  await assert.rejects(sql("DELETE FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=?","tenant-a",financialId));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native.order-financial-reconciliation",result:"PASS",exact_order_quote:true,
    invoice_payment_tax_erp_refs:true,receipt_refund_intents:true,unknown_recovery:true,fixture_ingestion:true,
    duplicate_out_of_order_correction_void:true,unverified_is_not_paid:true,no_ledger_side_effect:true,immutable_audit:true}));
  await verifyOrdersBrowser(f,cancelOrderId);
  console.log(JSON.stringify({event:"crm.native.orders",result:"PASS",quote_to_order:true,accepted_quote_snapshot:true,
    account_owner_resolution:true,versioned_changes:true,cas_race:true,fulfillment_replay:true,
    manual_fulfillment_reconciliation:true,cancellation_outcome:true,tenant_isolation:true,immutable_events:true}));
  return orderId;
}



export async function verifyOrderFinancialLineage(
  f:Pick<Fixture,"dispatch"|"sql"|"admin"|"viewer"|"tenantB">,
  contract:{id:string;orderId:string;version:number;orderVersion:number},
  document:{id:string;orderId:string;version:number;sourceVersion:number},
  otherOrderId:string
){
  const rpc=OrderService.method;
  type FinancialLineageLink={contractId?:string;contractVersion?:bigint;contractOrderVersion?:bigint;documentId?:string;documentVersion?:bigint;documentSourceVersion?:bigint};
  const create=async(orderId:string,extra:FinancialLineageLink)=>{
    const order=(await fixtureRpc(f.dispatch,rpc.getOrder,f.viewer,{orderId})).body.order!;
    const currency=order.quoteCalculation?.currencyCode;
    assert.ok(currency);
    const reconciliationId="financial-lineage-"+randomUUID();
    const request:RequestOrderFinancialReconciliationRequest={
      ...extra,
      $typeName:"crm.orders.v2.RequestOrderFinancialReconciliationRequest",
      orderId,reconciliationId,expectedOrderVersion:order.version,direction:OrderFinancialDirection.RECEIPT,
      amount:{$typeName:"crm.core.v2.ExactMoney",minorUnits:1n,currencyCode:currency},sourceSystem:OrderFinancialSourceSystem.ERP_EXPORT,
      invoiceReference:"INV-LINEAGE-"+randomUUID(),paymentReference:"",taxReference:"",erpReference:"",
      precondition:{$typeName:"crm.core.v2.MutationPrecondition",...key()}
    };
    const response=await fixtureRpc(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,request);
    assert.equal(response.body.reconciliation?.quoteId,order.quoteId);
    assert.equal(response.body.reconciliation?.quoteRevision,order.quoteRevision);
    assert.equal(response.body.reconciliation?.orderVersion,order.version);
    assert.equal(response.body.reconciliation?.status,OrderFinancialStatus.REQUESTED);
    assert.equal((await fixtureRpcError(f.dispatch,rpc.getOrderFinancialReconciliation,f.tenantB,{reconciliationId})).status,404);
    return response.body.reconciliation!;
  };
  const contractLinked=await create(contract.orderId,{
    contractId:contract.id,contractVersion:BigInt(contract.version),contractOrderVersion:BigInt(contract.orderVersion)
  });
  assert.equal(contractLinked.contractId,contract.id);
  assert.equal(contractLinked.contractVersion,BigInt(contract.version));
  assert.equal(contractLinked.contractOrderVersion,BigInt(contract.orderVersion));
  const documentLinked=await create(document.orderId,{
    documentId:document.id,documentVersion:BigInt(document.version),documentSourceVersion:BigInt(document.sourceVersion)
  });
  assert.equal(documentLinked.documentId,document.id);
  assert.equal(documentLinked.documentVersion,BigInt(document.version));
  assert.equal(documentLinked.documentSourceVersion,BigInt(document.sourceVersion));
  const otherOrder=(await fixtureRpc(f.dispatch,rpc.getOrder,f.viewer,{orderId:otherOrderId})).body.order!;
  assert.ok(otherOrder);
  const otherCurrency=otherOrder.quoteCalculation?.currencyCode;
  assert.ok(otherCurrency);
  const assertRejectedWithoutWrite=async(reconciliationId:string)=>{
    assert.equal((await fixtureRpcError(f.dispatch,rpc.getOrderFinancialReconciliation,f.viewer,{reconciliationId})).status,404);
    assert.deepEqual(await f.sql("SELECT COUNT(*) AS n FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=?","tenant-a",reconciliationId),[{n:0}]);
    assert.deepEqual(await f.sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",reconciliationId),[{n:0}]);
  };
  const crossContractId="financial-cross-contract-"+randomUUID();
  const crossOrderContract=await fixtureRpcError(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,{
    orderId:otherOrderId,reconciliationId:crossContractId,
    expectedOrderVersion:otherOrder.version,direction:OrderFinancialDirection.RECEIPT,
    amount:{minorUnits:1n,currencyCode:otherCurrency},sourceSystem:OrderFinancialSourceSystem.ERP_EXPORT,
    invoiceReference:"INV-CROSS-CONTRACT-"+randomUUID(),paymentReference:"",taxReference:"",erpReference:"",contractId:contract.id,
    contractVersion:BigInt(contract.version),contractOrderVersion:otherOrder.version,precondition:key()
  });
  assert.ok([400,409].includes(crossOrderContract.status),"A Contract from another Order cannot be attached to a financial intent");
  await assertRejectedWithoutWrite(crossContractId);
  const crossDocumentId="financial-cross-document-"+randomUUID();
  const crossOrderDocument=await fixtureRpcError(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,{
    orderId:otherOrderId,reconciliationId:crossDocumentId,
    expectedOrderVersion:otherOrder.version,direction:OrderFinancialDirection.RECEIPT,
    amount:{minorUnits:1n,currencyCode:otherCurrency},sourceSystem:OrderFinancialSourceSystem.ERP_EXPORT,
    invoiceReference:"INV-CROSS-DOCUMENT-"+randomUUID(),paymentReference:"",taxReference:"",erpReference:"",documentId:document.id,
    documentVersion:BigInt(document.version),documentSourceVersion:otherOrder.version,precondition:key()
  });
  assert.ok([400,409].includes(crossOrderDocument.status),"A payment-request document from another Order cannot be attached");
  await assertRejectedWithoutWrite(crossDocumentId);

  const refundOrder=(await fixtureRpc(f.dispatch,rpc.getOrder,f.viewer,{orderId:contract.orderId})).body.order!;
  const refundCurrency=refundOrder.quoteCalculation?.currencyCode;
  assert.ok(refundCurrency);
  assert.equal(refundCurrency,otherCurrency,"The isolated order fixtures must share a currency for cross-order lineage checks");
  assert.ok((refundOrder.quoteCalculation?.netAmount?.minorUnits??0n)>2n,"The order total must exceed the over-refund test amount");
  const createRefundIntent=async(intentId:string,minorUnits:bigint)=>{
    const created=await fixtureRpc(f.dispatch,rpc.requestOrderReturnIntent,f.admin,{
      orderId:contract.orderId,intentId,expectedOrderVersion:refundOrder.version,kind:OrderReturnKind.REFUND,
      amount:{minorUnits,currencyCode:refundCurrency},reason:"Financial reconciliation refund lineage",precondition:key()
    });
    assert.equal(created.body.intent?.intentId,intentId);
    return created.body.intent!;
  };
  const financialRefundRequest=(reconciliationId:string,orderId:string,expectedOrderVersion:bigint,
    returnIntentId:string,minorUnits:bigint,currencyCode:string)=>({
      orderId,reconciliationId,expectedOrderVersion,direction:OrderFinancialDirection.REFUND,
      amount:{minorUnits,currencyCode},sourceSystem:OrderFinancialSourceSystem.ERP_EXPORT,
      invoiceReference:"INV-REFUND-"+randomUUID(),paymentReference:"",taxReference:"",erpReference:"",
      returnIntentId,precondition:key()
    });
  const overIntentId="return-financial-over-"+randomUUID();
  await createRefundIntent(overIntentId,1n);
  const overRefundId="financial-over-refund-"+randomUUID();
  const overRefund=await fixtureRpcError(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,
    financialRefundRequest(overRefundId,contract.orderId,refundOrder.version,overIntentId,2n,refundCurrency));
  assert.equal(overRefund.status,409,"A refund reconciliation cannot exceed the remaining return-intent amount");
  await assertRejectedWithoutWrite(overRefundId);
  await fixtureRpc(f.dispatch,rpc.cancelOrderReturnIntent,f.admin,{
    orderId:contract.orderId,intentId:overIntentId,reason:"Close the negative-test refund intent",precondition:pre(1n)
  });

  const refundIntentId="return-financial-"+randomUUID();
  await createRefundIntent(refundIntentId,2n);
  const beforeRefundSettlement=(await fixtureRpc(f.dispatch,rpc.getOrderSettlement,f.viewer,{orderId:contract.orderId})).body.settlement;
  const validRefundId="financial-refund-"+randomUUID();
  const validRefund=await fixtureRpc(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,
    financialRefundRequest(validRefundId,contract.orderId,refundOrder.version,refundIntentId,1n,refundCurrency));
  assert.equal(validRefund.body.reconciliation?.direction,OrderFinancialDirection.REFUND);
  assert.equal(validRefund.body.reconciliation?.returnIntentId,refundIntentId);
  assert.deepEqual((await fixtureRpc(f.dispatch,rpc.getOrderSettlement,f.viewer,{orderId:contract.orderId})).body.settlement,
    beforeRefundSettlement,"A financial refund intent never mutates settlement balances");
  const duplicateRefundId="financial-refund-duplicate-"+randomUUID();
  const duplicateRefund=await fixtureRpcError(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,
    financialRefundRequest(duplicateRefundId,contract.orderId,refundOrder.version,refundIntentId,1n,refundCurrency));
  assert.equal(duplicateRefund.status,409,"A return intent can be linked to only one financial reconciliation");
  await assertRejectedWithoutWrite(duplicateRefundId);
  const crossRefundId="financial-cross-order-refund-"+randomUUID();
  const crossRefund=await fixtureRpcError(f.dispatch,rpc.requestOrderFinancialReconciliation,f.admin,
    financialRefundRequest(crossRefundId,otherOrderId,otherOrder.version,refundIntentId,1n,otherCurrency));
  assert.equal(crossRefund.status,409,"A refund intent from another order cannot be attached");
  await assertRejectedWithoutWrite(crossRefundId);

  console.log(JSON.stringify({event:"crm.native.order-financial-lineage",result:"PASS",
    quote_revision:true,contract_version:true,document_version:true,cross_order_contract_denied:true,
    cross_order_document_denied:true,refund_intent_lineage:true,duplicate_refund_intent_denied:true,
    over_refund_denied:true,no_settlement_side_effect:true}));
}

async function verifySettlement(f:Fixture,orderId:string,cancelOrderId:string){
  const {dispatch,sql,admin,viewer,tenantB}=f;
  const rpc=OrderService.method;
  const read=async()=> (await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId})).body.settlement;
  const initial=await read();
  assert.ok(initial);
  assert.equal(initial.version,1n);
  assert.equal(initial.orderVersion,5n);
  assert.equal(initial.orderTotal?.minorUnits,14n,"accepted Quote total already includes charges");
  assert.equal(initial.matchState,OrderSettlementMatch.UNKNOWN);
  assert.deepEqual(initial,(await fixtureRpc(dispatch,rpc.getOrderSettlement,admin,{orderId})).body.settlement);
  assert.equal((await fixtureRpcError(dispatch,rpc.getOrderSettlement,tenantB,{orderId})).status,404);
  const reference="bank/statement/"+randomUUID();
  const first={
    orderId,expectedOrderVersion:5n,source:OrderSettlementSource.BANK_STATEMENT,
    action:OrderSettlementAction.RECORD,sourceReference:reference,
    fact:{amount:{minorUnits:5n,currencyCode:"USD"},occurredAt:ts(Date.now()),evidenceReference:"statement-line-1"},
    reason:"Recorded operator evidence, no external verification",precondition:pre(1n)
  };
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,viewer,first)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,tenantB,first)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,orderId:"missing-"+randomUUID()})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,expectedOrderVersion:4n})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,source:OrderSettlementSource.UNSPECIFIED})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,sourceReference:"unknown"})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,fact:{...first.fact,amount:{minorUnits:0n,currencyCode:"USD"}}})).status,400);
  const recorded=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,first);
  assert.equal(recorded.body.settlement?.matchState,OrderSettlementMatch.UNDER);
  assert.equal(recorded.body.settlement?.recordedAmount?.minorUnits,5n);
  assert.equal(recorded.body.receipt?.resourceVersion,2n);
  assert.equal(recorded.body.settlement?.events[0]?.actor,"native-a@example.test");
  assert.equal((await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,first)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,reason:"Different payload"})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{...first,precondition:pre(2n)})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{
    ...first,orderId:cancelOrderId,expectedOrderVersion:3n,precondition:pre(1n)
  })).status,409,"same tenant source identity cannot be used for another order");
  const lookup=await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId,receiptIdempotencyKey:first.precondition.idempotencyKey});
  assert.equal(lookup.body.confirmedMutation?.originalRequestId,recorded.body.receipt?.requestId);
  assert.equal(lookup.body.confirmedMutation?.resourceVersion,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{
    orderId:cancelOrderId,receiptIdempotencyKey:first.precondition.idempotencyKey
  })).body.confirmedMutation,undefined);
  const second={...first,sourceReference:"bank/statement/"+randomUUID(),
    fact:{...first.fact,amount:{minorUnits:9n,currencyCode:"USD"}},precondition:pre(2n)};
  const race=await Promise.all([
    fixtureRpcRace(dispatch,rpc.applyOrderSettlement,admin,second),
    fixtureRpcRace(dispatch,rpc.applyOrderSettlement,admin,{...second,sourceReference:"bank/statement/"+randomUUID(),precondition:pre(2n)})
  ]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const matched=await read();
  assert.ok(matched);
  assert.equal(matched.matchState,OrderSettlementMatch.MATCHED);
  assert.equal(matched.recordedAmount?.minorUnits,14n);
  assert.equal(matched.version,3n);
  const winningReference=matched.events[1]?.sourceReference;
  assert.ok(winningReference);
  const correction={...second,sourceReference:winningReference,action:OrderSettlementAction.CORRECT,
    fact:{...second.fact,amount:{minorUnits:10n,currencyCode:"USD"}},reason:"Corrected supplied statement",precondition:pre(3n)};
  const corrected=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,correction);
  assert.equal(corrected.body.settlement?.matchState,OrderSettlementMatch.OVER);
  assert.equal(corrected.body.settlement?.recordedAmount?.minorUnits,15n);
  assert.equal(corrected.body.settlement?.events[1]?.fact?.amount?.minorUnits,9n,"old evidence retained");
  const review={orderId,expectedOrderVersion:5n,source:first.source,sourceReference:winningReference,
    action:OrderSettlementAction.REVIEW,reason:"Discrepancy explained by supplied statement",precondition:pre(4n)};
  const reviewed=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,review);
  assert.equal(reviewed.body.settlement?.recordedAmount?.minorUnits,15n);
  assert.equal(reviewed.body.settlement?.events.at(-1)?.action,OrderSettlementAction.REVIEW);
  const wrongCurrency={...first,sourceReference:"bank/statement/"+randomUUID(),
    fact:{...first.fact,amount:{minorUnits:2n,currencyCode:"EUR"}},precondition:pre(5n)};
  const mismatch=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,wrongCurrency);
  assert.equal(mismatch.body.settlement?.matchState,OrderSettlementMatch.CURRENCY_MISMATCH);
  assert.equal(mismatch.body.settlement?.recordedAmount?.minorUnits,15n,"no conversion or double counting");
  const voided=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{
    ...review,sourceReference:wrongCurrency.sourceReference,action:OrderSettlementAction.VOID,reason:"Invalid for this order",precondition:pre(6n)
  });
  assert.equal(voided.body.settlement?.matchState,OrderSettlementMatch.OVER);
  assert.equal(voided.body.settlement?.events.at(-1)?.fact?.amount?.currencyCode,"EUR");
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{
    ...wrongCurrency,precondition:pre(7n)
  })).status,409,"void never releases external identity");
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{
    ...review,sourceReference:"unknown-but-not-recorded",precondition:pre(7n)
  })).status,400);

  const before=await read();
  const beforeRows=await sql("SELECT * FROM crm_order_settlement_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId);
  const beforeAudit=await sql("SELECT * FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid","tenant-a",orderId);
  const fault={...first,sourceReference:"bank/statement/"+randomUUID(),precondition:pre(7n)};
  await sql("CREATE TRIGGER fixture_settlement_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='orders.settlement.record' BEGIN SELECT RAISE(ABORT,'FIXTURE_SETTLEMENT_AUDIT_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,fault)).status,503);
    assert.deepEqual(await read(),before);
    assert.deepEqual(await sql("SELECT * FROM crm_order_settlement_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId),beforeRows);
    assert.deepEqual(await sql("SELECT * FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid","tenant-a",orderId),beforeAudit);
    assert.equal((await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{
      orderId,receiptIdempotencyKey:fault.precondition.idempotencyKey
    })).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_settlement_audit_abort");}
  const recovered=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,fault);
  assert.equal(recovered.body.receipt?.resourceVersion,8n);
  assert.equal((await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,fault)).body.receipt?.replayed,true);
  assert.deepEqual(await read(),(await fixtureRpc(dispatch,rpc.getOrderSettlement,admin,{orderId})).body.settlement);
  assert.deepEqual(await sql("SELECT version,status FROM crm_order_records WHERE tenant=? AND order_id=?","tenant-a",orderId),[{version:5,status:"fulfilled"}]);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_receipts WHERE tenant=? AND order_id=?","tenant-a",orderId))[0]?.n,5);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_settlement_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=?","tenant-a",orderId))[0]?.n,7);
  const beforeRefund=await read();
  assert.ok(beforeRefund);
  const gross=beforeRefund.recordedAmount?.minorUnits;
  assert.ok(gross!==undefined);
  const refund={...first,sourceReference:"bank/refund/"+randomUUID(),
    fact:{...first.fact,direction:OrderSettlementDirection.REFUND,amount:{minorUnits:2n,currencyCode:"USD"}},
    precondition:pre(beforeRefund.version)};
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,viewer,refund)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,tenantB,refund)).status,404);
  const refunded=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,refund);
  assert.equal(refunded.body.settlement?.recordedAmount?.minorUnits,gross);
  assert.equal(refunded.body.settlement?.refundedAmount?.minorUnits,2n);
  assert.equal(refunded.body.settlement?.netRecordedAmount?.minorUnits,gross-2n);
  assert.equal(refunded.body.settlement?.events.at(-1)?.fact?.direction,OrderSettlementDirection.REFUND);
  assert.equal((await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,refund)).body.receipt?.replayed,true);
  const refundVersion=beforeRefund.version+1n;
  assert.equal((await fixtureRpcError(dispatch,rpc.applyOrderSettlement,admin,{
    ...refund,action:OrderSettlementAction.CORRECT,
    fact:{...refund.fact,direction:OrderSettlementDirection.RECEIPT},precondition:pre(refundVersion)
  })).status,400);
  const correctedRefund=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{
    ...refund,action:OrderSettlementAction.CORRECT,
    fact:{...refund.fact,amount:{minorUnits:3n,currencyCode:"USD"}},precondition:pre(refundVersion)
  });
  assert.equal(correctedRefund.body.settlement?.refundedAmount?.minorUnits,3n);
  assert.equal(correctedRefund.body.settlement?.netRecordedAmount?.minorUnits,gross-3n);
  const voidRefund=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{
    ...review,sourceReference:refund.sourceReference,action:OrderSettlementAction.VOID,precondition:pre(refundVersion+1n)
  });
  assert.equal(voidRefund.body.settlement?.refundedAmount?.minorUnits,0n);
  assert.equal(voidRefund.body.settlement?.netRecordedAmount?.minorUnits,gross);
  assert.equal((await read())?.netRecordedAmount?.minorUnits,gross);
  assert.deepEqual(await sql("SELECT version,status FROM crm_order_records WHERE tenant=? AND order_id=?","tenant-a",orderId),[{version:5,status:"fulfilled"}]);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_settlement_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=?","tenant-a",orderId))[0]?.n,10);
  console.log(JSON.stringify({event:"crm.native.order-refund-evidence",result:"PASS",exact_money:true,role_tenant:true,replay:true,immutable_direction:true,correction_void:true,no_payment_claim:true}));
  await assert.rejects(sql("UPDATE crm_order_settlement_events SET state='{}' WHERE tenant=? AND order_id=?","tenant-a",orderId));
  await assert.rejects(sql("DELETE FROM crm_order_settlement_events WHERE tenant=? AND order_id=?","tenant-a",orderId));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.native.order-settlement",result:"PASS",exact_money:true,role_tenant:true,
    partial_multiple:true,currency_mismatch:true,duplicate_reference:true,correction_review_void:true,
    cas_race:true,replay_receipt:true,atomic_audit_abort:true,original_order_unchanged:true}));
}

async function verifyLongSettlement(f:Fixture,orderId:string){
  const {dispatch,sql,admin,viewer}=f,rpc=OrderService.method;
  const sourceReference="bank/long/"+randomUUID();
  const first={orderId,expectedOrderVersion:3n,source:OrderSettlementSource.BANK_STATEMENT,
    action:OrderSettlementAction.RECORD,sourceReference,
    fact:{amount:{minorUnits:1n,currencyCode:"USD"},occurredAt:ts(Date.now()),evidenceReference:"statement-long"},
    reason:"Long evidence history",precondition:pre(1n)};
  const original=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,first);
  let version=2n;
  // Real typed RPCs and physical D1, not synthetic history or SQL bypass.
  for(let amount=2n;amount<=202n;amount++){
    const response=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{
      ...first,action:OrderSettlementAction.CORRECT,fact:{...first.fact,amount:{minorUnits:amount,currencyCode:"USD"}},
      precondition:pre(version)
    });
    version++;
    assert.equal(response.body.settlement?.version,version);
    assert.equal(response.body.settlement?.recordedAmount?.minorUnits,amount);
    assert.ok((response.body.settlement?.events.length??0)<=50);
  }
  assert.equal(version,203n);
  const review={orderId,expectedOrderVersion:3n,source:first.source,sourceReference,
    action:OrderSettlementAction.REVIEW,reason:"Reviewed beyond 200 events",precondition:pre(version)};
  const reviewed=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,review);
  assert.equal(reviewed.body.settlement?.version,204n);
  assert.equal(reviewed.body.settlement?.events.length,50);
  const voided=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,{
    ...review,action:OrderSettlementAction.VOID,reason:"Voided beyond 200 events",precondition:pre(204n)
  });
  assert.equal(voided.body.settlement?.version,205n);
  assert.equal(voided.body.settlement?.matchState,OrderSettlementMatch.UNKNOWN);
  assert.equal(voided.body.settlement?.recordedAmount?.minorUnits,0n);
  const replay=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,first);
  assert.equal(replay.body.receipt?.replayed,true);
  assert.deepEqual(replay.body.settlement,original.body.settlement,"historical receipt page remains exact");
  const replayPage=await fixtureRpc(dispatch,rpc.applyOrderSettlement,admin,review);
  assert.equal(replayPage.body.receipt?.replayed,true);
  assert.deepEqual(replayPage.body.settlement,reviewed.body.settlement,"full historical page and cursor remain exact");
  const latest=(await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId})).body.settlement;
  assert.ok(latest);
  assert.equal(latest.events.length,50);
  assert.deepEqual(latest,voided.body.settlement);
  let cursor=latest.nextHistoryBeforeVersion;
  const versions=latest.events.map(event=>event.version);
  while(cursor!==undefined){
    const page=(await fixtureRpc(dispatch,rpc.getOrderSettlement,viewer,{orderId,historyBeforeVersion:cursor})).body.settlement;
    assert.ok(page);
    assert.equal(page.version,205n);
    assert.ok(page.events.length>0&&page.events.length<=50);
    assert.ok(page.events.every(event=>event.version<cursor!));
    versions.unshift(...page.events.map(event=>event.version));
    cursor=page.nextHistoryBeforeVersion;
  }
  assert.deepEqual(versions,Array.from({length:204},(_,i)=>BigInt(i+2)));
  assert.equal((await fixtureRpcError(dispatch,rpc.getOrderSettlement,viewer,{orderId,historyBeforeVersion:2n})).status,400);
  const rows=await sql("SELECT COUNT(*) n,MAX(length(state)) max_state,MAX(length(event)) max_event FROM crm_order_settlement_events WHERE tenant=? AND order_id=?","tenant-a",orderId);
  assert.equal(rows[0]?.n,204);
  assert.ok(Number(rows[0]?.max_state)<1000,"receipt projection must stay constant-size");
  assert.ok(Number(rows[0]?.max_event)<2500);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_order_settlement_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=?","tenant-a",orderId))[0]?.n,204);
  assert.deepEqual(await sql("SELECT version,status FROM crm_order_records WHERE tenant=? AND order_id=?","tenant-a",orderId),[{version:3,status:"cancelled"}]);
  console.log(JSON.stringify({event:"crm.native.order-settlement-long-history",result:"PASS",events:204,
    page_size:50,correction_review_void_after_200:true,historical_receipt:true,constant_size_receipt:true,physical_audit:true}));
}

async function verifyOrdersBrowser(f:Fixture,longOrderId:string){
  const browser=await chromium.launch({headless:true});
  const orderId="order-browser-"+randomUUID();
  // The accepted fixture has 14 USD minor units total and 4 before charges.
  // Assert the visible decimal projection, not the raw integer or a UI-derived total.
  const assertListMoney=async(page:import("playwright").Page)=>{
    await page.getByText("Клиент: "+f.accountId+" · Сумма: 0.14 USD",{exact:true}).first().waitFor();
    assert.equal(await page.getByText("Клиент: "+f.accountId+" · Сумма: 14 USD",{exact:true}).count(),0);
  };
  const assertDetailMoney=async(page:import("playwright").Page)=>{
    await page.getByText("Итого: 0.14 USD",{exact:true}).waitFor();
    await page.getByText(/^Quote fixture · 1 · 0\.04 USD\s*· Catalog /).waitFor();
    assert.equal(await page.getByText("Итого: 14 USD",{exact:true}).count(),0);
  };
  const assertEconomics=async(page:import("playwright").Page,admin:boolean)=>{
    const start=page.getByLabel("Начало периода экономики UTC",{exact:true});
    const end=page.getByLabel("Конец периода экономики (не включительно) UTC",{exact:true});
    const year=new Date().getUTCFullYear();
    await start.fill(year+"-01-01");
    await end.fill((year+1)+"-01-01");
    const compare=page.getByRole("checkbox",{name:"Сравнить с предшествующим периодом той же длительности"});
    await compare.check();
    await page.getByRole("button",{name:"Рассчитать экономику",exact:true}).click();
    await page.getByRole("heading",{name:"Выбранный период",exact:true}).waitFor();
    const bookmark=await page.getByRole("link",{name:"Постоянная ссылка на фильтр экономики",exact:true}).getAttribute("href");
    assert.ok(bookmark?.includes("economics=1")&&bookmark.includes("compare=1"));
    await page.getByRole("heading",{name:"Изменения относительно предшествующего периода",exact:true}).waitFor();
    await page.getByRole("link",{name:orderId,exact:true}).waitFor();
    await page.getByText("Неизвестно / Неизвестно / Неизвестно",{exact:true}).first().waitFor();
    const exportButton=page.getByRole("button",{name:"Скачать экономику CSV",exact:true});
    if(admin){
      await exportButton.waitFor();
      const pending=page.waitForResponse(r=>r.url().endsWith("/crm.orders.v2.OrderService/ExportOrderEconomics")&&r.request().method()==="POST");
      await exportButton.click();
      const response=await pending;
      assert.equal(response.status(),200);
      assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
      await page.getByText(/^CSV: .* SHA-256/).waitFor();
    }else{
      assert.equal(await exportButton.count(),0);
    }
  };
  try{
    const adminContext=await browser.newContext({
      extraHTTPHeaders:{"cf-access-jwt-assertion":f.admin},timezoneId:"UTC"
    });
    try{
      const page=await adminContext.newPage();
      const initialList=page.waitForResponse(r=>
        r.url().endsWith("/crm.orders.v2.OrderService/ListOrders")&&r.request().method()==="POST");
      await page.goto(f.base+"/#orders");
      await page.getByRole("heading",{name:"Заказы",exact:true}).waitFor();
      const listResponse=await initialList;
      assert.equal(listResponse.status(),200);
      assert.equal(listResponse.headers()["x-crm-source-sha"],f.sourceSha);
      await page.getByRole("button",{name:"Создать из принятого Quote",exact:true}).waitFor();
      await page.getByLabel("Order ID",{exact:true}).fill(orderId);
      await page.getByLabel("Quote ID",{exact:true}).fill(f.browserQuoteId);
      await page.getByLabel("Принятая редакция Quote",{exact:true}).fill("1");
      // AR13: the original create commits, but the supervisor receives no
      // acknowledgment. Recovery must read the exact receipt, not resend.
      const createRoute="**"+fixtureRpcPath(OrderService.method.createOrder);
      const createIds:string[]=[];
      await page.route(createRoute,async route=>{
        const response=await route.fetch();
        assert.equal(response.status(),200,"Orders UI must create through the real Worker");
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        createIds.push(response.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      const createButton=page.getByRole("button",{name:"Создать из принятого Quote",exact:true});
      await createButton.click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      assert.equal(await createButton.isDisabled(),true);
      assert.equal(createIds.length,1);
      assert.ok(createIds[0]);
      await verifyStandardSaleLineage(f,orderId,f.browserQuoteId,createIds[0]);
      await f.reloadAutomationWorker();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
      // The persisted marker stays in the original tab while a supervisor
      // inspects exceptions; the Orders owner alone resolves the receipt.
      await page.goto(f.base+"/#workday?view=exceptions");
      await page.getByRole("heading",{name:"Очередь исключений руководителя",exact:true}).waitFor();
      await page.getByRole("region",{name:"Заказы с неизвестным результатом",exact:true})
        .getByRole("link",{name:"Открыть заказы и восстановить квитанцию",exact:true}).click();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      const creationConfirmed=page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено\. Версия при записи: 1\./});
      await creationConfirmed.waitFor();
      assert.equal(createIds.length,1,"Receipt-only recovery must not resend CreateOrder");
      assert.ok(createIds[0]);
      assert.ok((await creationConfirmed.innerText()).includes(createIds[0]));
      assert.deepEqual(await f.sql(
        "SELECT e.request_id,r.original_request_id,a.request_id AS audit_id FROM crm_order_events e JOIN crm_order_receipts r ON r.tenant=e.tenant AND r.key=e.idempotency_key JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=? AND e.action='create'",
        "tenant-a",orderId
      ),[{request_id:createIds[0],original_request_id:createIds[0],audit_id:createIds[0]}]);
      assert.deepEqual(await f.sql("SELECT order_id,version FROM crm_order_records WHERE tenant=? AND quote_id=? AND quote_revision=1","tenant-a",f.browserQuoteId),[{order_id:orderId,version:1}]);
      await page.unroute(createRoute);
      await verifyStandardSaleLineage(f,orderId,f.browserQuoteId,createIds[0]);
      console.log(JSON.stringify({event:"crm.browser.ar13-order-create-recovery",result:"PASS",source_sha:f.sourceSha,one_create:true,receipt_only:true,supervisor_navigation:true,original_order_event_receipt_audit:true}));
      console.log(JSON.stringify({event:"crm.wave11.standard-sale-owner-lineage",result:"PASS",source_sha:f.sourceSha,lead_deal_quote_order:true,actual_worker_reload:true,one_create:true,receipt_only:true,supervisor_navigation:true,external_effect:false}));
      const openButton=page.getByRole("button",{name:"Открыть заказ "+orderId,exact:true});
      await openButton.waitFor({timeout:30000});
      await assertListMoney(page);
      await assertEconomics(page,true);
      await openButton.click();
      await page.getByText("Принятый Quote: "+f.browserQuoteId,{exact:false}).waitFor();
      await assertDetailMoney(page);
      // Let the real Worker commit, then drop only its acknowledgement to the browser.
      const changeRoute="**"+fixtureRpcPath(OrderService.method.changeOrder);
      const committedIds:string[]=[];
      await page.route(changeRoute,async route=>{
        const response=await route.fetch();
        committedIds.push(response.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByLabel("Причина изменения",{exact:true}).fill("Подтверждена поставка");
      await page.getByLabel("Номер заказа клиента",{exact:true}).fill("PO-RECOVERY");
      await page.getByRole("button",{name:"Сохранить изменение",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      const confirmed=page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено\. Версия при записи: 2\./});
      await confirmed.waitFor();
      await page.getByText("Подтверждён · версия 2",{exact:true}).waitFor();
      await page.getByText(/Заказ клиента: PO-RECOVERY/).waitFor();
      assert.equal(committedIds.length,1,"receipt lookup must not resend ChangeOrder");
      assert.ok(committedIds[0]);
      assert.ok((await confirmed.innerText()).includes(committedIds[0]));
      assert.deepEqual(await f.sql(
        "SELECT e.request_id,r.original_request_id,a.request_id AS audit_id FROM crm_order_events e JOIN crm_order_receipts r ON r.tenant=e.tenant AND r.key=e.idempotency_key JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=? AND e.action='change'",
        "tenant-a",orderId
      ),[{request_id:committedIds[0],original_request_id:committedIds[0],audit_id:committedIds[0]}]);
      await page.unroute(changeRoute);
      await page.getByRole("button",{name:"Запросить исполнение",exact:true}).waitFor();
      const handoffPending=page.waitForResponse(r=>
        r.url().endsWith("/crm.orders.v2.OrderService/RequestFulfillment")&&r.request().method()==="POST");
      await page.getByRole("button",{name:"Запросить исполнение",exact:true}).click();
      const handoff=await handoffPending;
      assert.equal(handoff.status(),200);
      await page.getByText("Ожидает подтверждения исполнения · версия 3",{exact:true}).waitFor();
      const sourceReference="browser-warehouse-"+randomUUID();
      await page.getByLabel("Ссылка на подтверждение склада / исполнителя",{exact:true}).fill(sourceReference);
      const outcomePending=page.waitForResponse(r=>
        r.url().endsWith("/crm.orders.v2.OrderService/RecordFulfillmentOutcome")&&r.request().method()==="POST");
      await page.getByRole("button",{name:"Подтвердить исполнение",exact:true}).click();
      const outcome=await outcomePending;
      assert.equal(outcome.status(),200);
      const outcomeRequestId=outcome.headers()["x-request-id"];
      assert.ok(outcomeRequestId);
      await page.getByText("Исполнен · версия 4",{exact:true}).waitFor();
      await page.getByText(sourceReference,{exact:false}).waitFor();
      await page.getByText("Источник: manual",{exact:false}).waitFor();
      await page.getByText("Оператор: native-a@example.test",{exact:false}).waitFor();
      await page.getByText("Request: "+outcomeRequestId,{exact:false}).waitFor();
      const reloadList=page.waitForResponse(r=>
        r.url().endsWith("/crm.orders.v2.OrderService/ListOrders")&&r.request().method()==="POST");
      await page.reload();
      await page.getByRole("heading",{name:"Заказы",exact:true}).waitFor();
      await reloadList;
      await assertListMoney(page);
      const linkedDocumentsResponse=page.waitForResponse(r=>
        r.url().endsWith("/crm.documents.v2.DocumentService/ListDocuments")&&r.request().method()==="POST");
      await page.getByRole("button",{name:"Открыть заказ "+orderId,exact:true}).click();
      assert.equal((await linkedDocumentsResponse).status(),200,"Issued invoice picker must use a supported document list page size");
      await page.getByText("Исполнен · версия 4",{exact:true}).waitFor();
      await assertDetailMoney(page);
      await page.getByText(sourceReference,{exact:false}).waitFor();
      await page.getByText("Request: "+outcomeRequestId,{exact:false}).waitFor();
      await page.getByRole("heading",{name:"Внешний счёт и сверка источника",exact:true}).waitFor();
      await page.getByLabel("Договор по заказу (необязательно)",{exact:true}).waitFor();
      await page.getByLabel("Выставленный счёт по заказу (необязательно)",{exact:true}).waitFor();
      // Use the canonical exact-order route so its owner panel is mounted again after reload.
      await page.getByRole("link",{name:"Постоянная ссылка на заказ",exact:true}).click();
      await page.waitForURL(url=>new URLSearchParams(url.hash.split("?")[1]).get("orderId")===orderId);
      await page.getByRole("heading",{name:"Внешний счёт и сверка источника",exact:true}).waitFor();
      const browserInvoice="INV-BROWSER-"+randomUUID();
      await page.getByLabel("Сумма внешнего счёта в минимальных единицах валюты",{exact:true}).fill("14");
      await page.getByLabel("Внешний номер счёта",{exact:true}).fill(browserInvoice);
      const financialRoute="**"+fixtureRpcPath(OrderService.method.requestOrderFinancialReconciliation);
      const financialRequests:string[]=[];
      await page.route(financialRoute,async route=>{
        const response=await route.fetch();
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        financialRequests.push(response.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Создать намерение сверки",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      assert.equal(financialRequests.length,1,"The Worker committed exactly one financial intent before its acknowledgement was dropped");
      assert.ok(financialRequests[0]);
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Повторить исходную операцию",exact:true}).count(),0);
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено\./}).waitFor();
      await page.getByText("Запрошено · источник ещё не проверен",{exact:true}).waitFor();
      await page.getByText("Счёт: "+browserInvoice,{exact:false}).waitFor();
      assert.equal(financialRequests.length,1,"Receipt recovery must not resend RequestOrderFinancialReconciliation");
      assert.deepEqual(await f.sql(
        "SELECT COUNT(*) n FROM crm_order_financial_reconciliation_events WHERE tenant=? AND order_id=? AND action='request' AND json_extract(state,'$.invoice_reference')=?",
        "tenant-a",orderId,browserInvoice
      ),[{n:1}]);
      await page.unroute(financialRoute);
      assert.equal(await page.getByRole("button",{name:"Оплатить",exact:true}).count(),0,
        "Buyer lifecycle never charges or transfers money from the Order UI");
      await page.getByRole("button",{name:"Открыть историю",exact:true}).click();
      const browserFinancialEvent="manual:browser/"+randomUUID();
      await page.getByLabel("ID события источника",{exact:true}).fill(browserFinancialEvent);
      await page.getByLabel("Порядковый номер события",{exact:true}).fill("1");
      await page.getByLabel("Дата события источника",{exact:true}).fill(new Date().toISOString());
      await page.getByLabel("Ссылка на подтверждающий материал",{exact:true}).fill("bank-statement/browser-row-1");
      await page.getByLabel("Обоснование",{exact:true}).fill("Оператор сверил выписку; платёж не проверен CRM");
      await page.getByLabel("Состояние источника",{exact:true}).selectOption(String(OrderFinancialObservationStatus.SOURCE_REPORTED));
      const observationRoute="**"+fixtureRpcPath(OrderService.method.recordOrderFinancialObservation);
      const observationRequests:string[]=[];
      await page.route(observationRoute,async route=>{
        const response=await route.fetch();
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        observationRequests.push(response.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Сохранить наблюдение",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      assert.equal(observationRequests.length,1);
      assert.ok(observationRequests[0]);
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Повторить исходную операцию",exact:true}).count(),0);
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено\./}).waitFor();
      await page.getByText("Источник сообщил · не подтверждено CRM",{exact:true}).waitFor();
      assert.equal(await page.getByText("Подтверждено доверенным источником",{exact:true}).count(),0);
      assert.equal(observationRequests.length,1,"Receipt recovery must not resend RecordOrderFinancialObservation");
      assert.deepEqual(await f.sql(
        "SELECT COUNT(*) n FROM crm_order_financial_reconciliation_events WHERE tenant=? AND order_id=? AND action='observe' AND json_extract(state,'$.observation.source_event_reference')=?",
        "tenant-a",orderId,browserFinancialEvent
      ),[{n:1}]);
      assert.deepEqual(await f.sql(
        "SELECT COUNT(*) n FROM crm_order_financial_reconciliation_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.reconciliation_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=? AND e.action='observe' AND e.request_id=?",
        "tenant-a",orderId,observationRequests[0]
      ),[{n:1}]);
      await page.unroute(observationRoute);
      await page.getByRole("button",{name:"Открыть историю",exact:true}).click();
      await page.getByText(browserFinancialEvent,{exact:false}).waitFor();
      await page.getByText("Исполнен · версия 4",{exact:true}).waitFor();
      // A real typed write from the mobile UI, with acknowledgement loss and
      // receipt-only recovery after reload. The Order lifecycle stays intact.
      await page.setViewportSize({width:390,height:844});
      await page.getByText("Нет активных подтверждений",{exact:true}).waitFor();
      const settlementReference="bank/browser/"+randomUUID();
      await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(settlementReference);
      await page.getByLabel("Сумма в минимальных единицах валюты",{exact:true}).fill("14");
      await page.getByLabel("Валюта расчёта",{exact:true}).fill("USD");
      await page.getByLabel("Дата внешнего расчёта",{exact:true}).fill(new Date(Date.now()-1000).toISOString());
      await page.getByLabel("Идентификатор подтверждающего материала",{exact:true}).fill("statement-browser-1");
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Предоставлена выписка");
      const settlementRoute="**"+fixtureRpcPath(OrderService.method.applyOrderSettlement);
      const settlementRequests:string[]=[];
      await page.route(settlementRoute,async route=>{
        const response=await route.fetch();
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        settlementRequests.push(response.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Сохранить сверку",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено\. Версия при записи: 2\./}).waitFor();
      await page.getByText("Внутреннее совпадение сумм — не подтверждение оплаты",{exact:true}).waitFor();
      assert.equal(settlementRequests.length,1);
      assert.ok(settlementRequests[0]);
      await page.unroute(settlementRoute);
      await page.getByText(settlementReference,{exact:false}).waitFor();
      await page.getByText("Исполнен · версия 4",{exact:true}).waitFor();
      const save=async()=>{
        const pending=page.waitForResponse(r=>r.url().endsWith("/crm.orders.v2.OrderService/ApplyOrderSettlement")&&r.request().method()==="POST");
        await page.getByRole("button",{name:"Сохранить сверку",exact:true}).click();
        const response=await pending;
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
      };
      await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.CORRECT));
      await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(settlementReference);
      await page.getByLabel("Сумма в минимальных единицах валюты",{exact:true}).fill("13");
      await page.getByLabel("Валюта расчёта",{exact:true}).fill("USD");
      await page.getByLabel("Дата внешнего расчёта",{exact:true}).fill(new Date(Date.now()-1000).toISOString());
      await page.getByLabel("Идентификатор подтверждающего материала",{exact:true}).fill("statement-browser-corrected");
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Уточнена сумма");
      await save();
      await page.getByText("Зарегистрированная сумма меньше суммы заказа",{exact:true}).waitFor();
      await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.REVIEW));
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Расхождение рассмотрено");
      await save();
      await page.getByText(/v4 · Рассмотреть/).waitFor();
      await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.VOID));
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Аннулирование ошибочного подтверждения");
      await save();
      await page.getByText("Нет активных подтверждений",{exact:true}).waitFor();
      await page.getByText(/v5 · Аннулировать/).waitFor();
      await page.getByText("Исполнен · версия 4",{exact:true}).waitFor();
      assert.deepEqual((await f.sql("SELECT action FROM crm_order_settlement_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId)).map(row=>row.action),["record","correct","review","void"]);
      assert.equal((await f.sql("SELECT COUNT(*) n FROM crm_order_settlement_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=?","tenant-a",orderId))[0]?.n,4);
      // A separate refund fact is an operator record, not a financial action.
      const refundReference="browser-refund-"+randomUUID();
      await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.RECORD));
      await page.getByLabel("Направление внешнего расчёта",{exact:true}).selectOption(String(OrderSettlementDirection.REFUND));
      await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(refundReference);
      await page.getByLabel("Сумма в минимальных единицах валюты",{exact:true}).fill("2");
      await page.getByLabel("Валюта расчёта",{exact:true}).fill("USD");
      await page.getByLabel("Дата внешнего расчёта",{exact:true}).fill(new Date(Date.now()-1000).toISOString());
      await page.getByLabel("Идентификатор подтверждающего материала",{exact:true}).fill("statement-browser-refund");
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Тестовые сведения, не операция возврата");
      await save();
      await page.getByText("Зарегистрировано возвратов: 0.02 USD",{exact:true}).waitFor();
      await page.getByText("Нетто зарегистрированных сведений: -0.02 USD",{exact:true}).waitFor();
      await page.reload();
      await page.getByRole("button",{name:"Открыть заказ "+orderId,exact:true}).click();
      await page.getByText("Зарегистрировано возвратов: 0.02 USD",{exact:true}).waitFor();
      await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.VOID));
      await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(refundReference);
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Аннулирование тестового сведения");
      await save();
      await page.getByText(/v7 · Аннулировать/).waitFor();
      await page.getByText("Нет активных подтверждений",{exact:true}).waitFor();
      assert.equal((await f.sql("SELECT COUNT(*) n FROM crm_order_settlement_events e JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.order_id AND a.request_id=e.request_id WHERE e.tenant=? AND e.order_id=?","tenant-a",orderId))[0]?.n,6);
      console.log(JSON.stringify({event:"crm.browser.order-refund-evidence",result:"PASS",reload:true,net:true,void:true}));
      const intentPanel=page.getByRole("region",{name:"Намерения возврата",exact:true});
      await intentPanel.getByLabel("Сумма намерения (минимальные единицы)",{exact:true}).fill("3");
      await intentPanel.getByLabel("Причина намерения",{exact:true}).fill("Browser refund intent");
      await intentPanel.getByRole("button",{name:"Зарегистрировать намерение",exact:true}).click();
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Запрошен · Browser refund intent/).waitFor();
      await page.reload();
      await page.getByRole("button",{name:"Открыть заказ "+orderId,exact:true}).click();
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Запрошен · Browser refund intent/).waitFor();
      // Exercise the new owner-linked projection through the actual mobile
      // write path. Corrections/voids must recompute the existing intent.
      const linkedReference="browser-linked-refund-"+randomUUID();
      const linkedSecondReference="browser-linked-refund-"+randomUUID();
      await intentPanel.getByRole("button",{name:"Связать учётные сведения",exact:true}).click();
      const linkedField=page.getByLabel("Связанный запрос возврата средств (необязательно)",{exact:true});
      const selectedIntent=await linkedField.inputValue();
      assert.ok(selectedIntent);
      const recordLinked=async(reference:string,amount:string)=>{
        await intentPanel.getByRole("button",{name:"Связать учётные сведения",exact:true}).click();
        assert.equal(await linkedField.inputValue(),selectedIntent);
        await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(reference);
        await page.getByLabel("Сумма в минимальных единицах валюты",{exact:true}).fill(amount);
        await page.getByLabel("Валюта расчёта",{exact:true}).fill("USD");
        await page.getByLabel("Дата внешнего расчёта",{exact:true}).fill(new Date(Date.now()-1000).toISOString());
        await page.getByLabel("Идентификатор подтверждающего материала",{exact:true}).fill("browser-linked-evidence");
        await page.getByLabel("Обоснование сверки",{exact:true}).fill("Внутренние сведения о возврате");
        await save();
      };
      await recordLinked(linkedReference,"1");
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Частично сверено · Browser refund intent/).waitFor();
      await recordLinked(linkedSecondReference,"2");
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Полностью сверено · Browser refund intent/).waitFor();
      assert.equal(await intentPanel.getByRole("button",{name:"Связать учётные сведения",exact:true}).count(),0);
      assert.equal(await intentPanel.getByRole("button",{name:/^Отменить намерение /}).count(),0);
      await page.reload();
      await page.getByRole("button",{name:"Открыть заказ "+orderId,exact:true}).click();
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Полностью сверено · Browser refund intent/).waitFor();
      await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.CORRECT));
      await page.getByLabel("Направление внешнего расчёта",{exact:true}).selectOption(String(OrderSettlementDirection.REFUND));
      await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(linkedSecondReference);
      await page.getByLabel("Сумма в минимальных единицах валюты",{exact:true}).fill("1");
      await page.getByLabel("Валюта расчёта",{exact:true}).fill("USD");
      await page.getByLabel("Дата внешнего расчёта",{exact:true}).fill(new Date(Date.now()-1000).toISOString());
      await page.getByLabel("Идентификатор подтверждающего материала",{exact:true}).fill("browser-linked-correction");
      await page.getByLabel("Обоснование сверки",{exact:true}).fill("Коррекция учётного сведения");
      await save();
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Частично сверено · Browser refund intent/).waitFor();
      await intentPanel.getByText("Сверено: 0.02 USD · Запрос "+selectedIntent,{exact:true}).waitFor();
      for(const reference of [linkedReference,linkedSecondReference]){
        await page.getByLabel("Действие сверки",{exact:true}).selectOption(String(OrderSettlementAction.VOID));
        await page.getByLabel("Внешний идентификатор расчёта",{exact:true}).fill(reference);
        await page.getByLabel("Обоснование сверки",{exact:true}).fill("Аннулирование учётного сведения");
        await save();
        await page.getByText("Зарегистрировано возвратов: "+(reference===linkedReference?"0.01":"0.00")+" USD",{exact:true}).waitFor();
      }
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Запрошен · Browser refund intent/).waitFor();
      await intentPanel.getByLabel("Причина отмены намерения",{exact:true}).fill("Withdraw browser intent");
      await intentPanel.getByRole("button",{name:/^Отменить намерение /}).click();
      await intentPanel.getByText(/Возврат средств · 0\.03 USD · Отменён · Browser refund intent/).waitFor();
      await page.getByText("Нет активных подтверждений",{exact:true}).waitFor();
      console.log(JSON.stringify({event:"crm.browser.order-return-intent",result:"PASS",mobile:true,reload:true,linked_partial:true,linked_full:true,correction:true,void:true,cancel:true,no_external_effect:true}));
    }finally{await adminContext.close();}

    const viewerContext=await browser.newContext({
      extraHTTPHeaders:{"cf-access-jwt-assertion":f.viewer},timezoneId:"UTC"
    });
    try{
      const page=await viewerContext.newPage();
      const list=page.waitForResponse(r=>
        r.url().endsWith("/crm.orders.v2.OrderService/ListOrders")&&r.request().method()==="POST");
      await page.goto(f.base+"/#orders");
      await page.getByRole("heading",{name:"Заказы",exact:true}).waitFor();
      assert.equal((await list).status(),200);
      await page.waitForLoadState("networkidle");
      await assertListMoney(page);
      await assertEconomics(page,false);
      assert.equal(await page.getByRole("button",{name:"Создать из принятого Quote",exact:true}).count(),0,
        "Viewer must not see the Order creation action");
      await page.getByRole("button",{name:"Открыть заказ "+orderId,exact:true}).click();
      await page.getByText("Исполнен · версия 4",{exact:true}).waitFor();
      await assertDetailMoney(page);
      assert.equal(await page.getByRole("button",{name:"Запросить исполнение",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Запросить отмену",exact:true}).count(),0);
      await page.getByText(/v5 · Аннулировать/).waitFor();
      await page.getByText("Нет активных подтверждений",{exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Сохранить сверку",exact:true}).count(),0);
      assert.equal(await page.getByLabel("Действие сверки",{exact:true}).count(),0);
      // The large immutable history is navigable by a Viewer on mobile.
      await page.setViewportSize({width:390,height:844});
      await page.getByRole("button",{name:"Открыть заказ "+longOrderId,exact:true}).click();
      await page.getByText(/^v205 · Аннулировать/).waitFor();
      assert.equal(await page.getByText(/^v2 · Зарегистрировать/).count(),0);
      for(let i=0;i<4;i++){
        const response=page.waitForResponse(r=>r.url().endsWith("/crm.orders.v2.OrderService/GetOrderSettlement")&&r.request().method()==="POST");
        await page.getByRole("button",{name:"Более ранние события сверки",exact:true}).click();
        assert.equal((await response).status(),200);
      }
      await page.getByText(/^v2 · Зарегистрировать/).waitFor();
      assert.equal(await page.getByRole("button",{name:"Более ранние события сверки",exact:true}).count(),0);
      await page.getByRole("button",{name:"К последним событиям сверки",exact:true}).click();
      await page.getByText(/^v205 · Аннулировать/).waitFor();
      assert.equal(await page.getByRole("button",{name:"Сохранить сверку",exact:true}).count(),0);
      console.log(JSON.stringify({event:"crm.browser.order-settlement-history",result:"PASS",mobile:true,viewer:true,oldest_and_newest:true}));
      await page.reload();
      await page.getByRole("heading",{name:"Заказы",exact:true}).waitFor();
      await assertEconomics(page,false);
      const bookmarkLink=page.getByRole("link",{name:"Постоянная ссылка на фильтр экономики",exact:true});
      const savedHref=await bookmarkLink.getAttribute("href");
      assert.ok(savedHref);
      await bookmarkLink.click();
      await page.waitForURL(url=>url.hash===savedHref);
      await page.getByRole("heading",{name:"Изменения относительно предшествующего периода",exact:true}).waitFor();
      await page.reload();
      await page.getByRole("heading",{name:"Изменения относительно предшествующего периода",exact:true}).waitFor();
      await page.getByRole("link",{name:orderId,exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Скачать экономику CSV",exact:true}).count(),0);
      assert.equal(await page.getByRole("checkbox",{name:"Сравнить с предшествующим периодом той же длительности"}).isChecked(),true);
      console.log(JSON.stringify({event:"crm.browser.order-economics",result:"PASS",desktop:true,mobile:true,reload:true,viewer_export_hidden:true,admin_export:true,period_comparison:true,bookmark_reopened:true}));
    }finally{await viewerContext.close();}
  }finally{await browser.close();}
}
