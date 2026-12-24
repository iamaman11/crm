import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {DealService,SalesReportDeliveryOutcome as Outcome,SalesReportDeliveryExclusionReason as Reason} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {MemberService,MemberRole} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;stale:string;inactive:string;tenantB:string;
  runScheduled:(input:{cron:string;scheduledTime:Date})=>Promise<{outcome:string;noRetry:boolean}>;
};
const pre=(expectedVersion?:bigint)=>({idempotencyKey:"report-delivery-"+randomUUID(),...(expectedVersion===undefined?{}:{expectedVersion})});

export async function verifyScheduledReportDelivery({dispatch,sql,admin,viewer,stale,inactive,tenantB,runScheduled}:Fixture){
  const sales=DealService.method,member=MemberService.method;
  const revoked=(await sql("SELECT id,report_id,CAST(due_at AS TEXT) due_at FROM crm_sales_report_delivery_intents WHERE tenant=? AND id LIKE 'delivery-revoked-%'","tenant-a"))[0];
  assert.ok(typeof revoked?.id==="string"&&typeof revoked.report_id==="string"&&typeof revoked.due_at==="string");
  const shared=(await sql("SELECT id FROM crm_sales_performance_reports WHERE tenant=? AND COALESCE(json_extract(state,'$.admin_only'),0)=0 AND json_extract(state,'$.recipient_email') IS NULL AND COALESCE(json_array_length(state,'$.recipients'),0)=0 ORDER BY id LIMIT 1","tenant-a"))[0];
  assert.ok(typeof shared?.id==="string");
  const reportId=shared.id, dueAtUnixNanos=BigInt(revoked.due_at);
  const viewerMember=(await fixtureRpc(dispatch,member.getMyMembership,viewer,{})).body.member;
  const staleMember=(await fixtureRpc(dispatch,member.getMyMembership,stale,{})).body.member;
  const inactiveMember=(await fixtureRpc(dispatch,member.getMyMembership,inactive,{})).body.member;
  assert.ok(viewerMember&&staleMember&&inactiveMember);
  const positive={deliveryId:"delivery-positive-"+randomUUID(),reportId,recipient:{email:viewerMember.email,memberVersion:viewerMember.version},dueAtUnixNanos,precondition:pre()};
  const staleIntent={...positive,deliveryId:"delivery-stale-"+randomUUID(),recipient:{email:staleMember.email,memberVersion:staleMember.version},precondition:pre()};
  const inactiveIntent={...positive,deliveryId:"delivery-inactive-"+randomUUID(),recipient:{email:inactiveMember.email,memberVersion:inactiveMember.version},precondition:pre()};
  assert.equal((await fixtureRpcError(dispatch,sales.scheduleSalesReportDelivery,admin,{...positive,dueAtUnixNanos:1n,precondition:pre()})).status,400);
  assert.equal((await fixtureRpcError(dispatch,sales.scheduleSalesReportDelivery,tenantB,positive)).status,409);
  const created=(await fixtureRpc(dispatch,sales.scheduleSalesReportDelivery,admin,positive)).body;
  assert.equal(created.delivery?.outcome,Outcome.PENDING);
  await fixtureRpc(dispatch,sales.scheduleSalesReportDelivery,admin,staleIntent);
  await fixtureRpc(dispatch,sales.scheduleSalesReportDelivery,admin,inactiveIntent);
  await fixtureRpc(dispatch,member.updateMember,admin,{email:staleMember.email,role:MemberRole.ADMIN,precondition:pre(staleMember.version)});
  await fixtureRpc(dispatch,member.updateMember,admin,{email:inactiveMember.email,active:false,precondition:pre(inactiveMember.version)});
  assert.equal((await fixtureRpc(dispatch,sales.listSalesReportDeliveries,viewer,{reportId})).body.deliveries.length,0);
  const state=async()=>await sql("SELECT i.id,COALESCE(o.outcome,'pending') outcome FROM crm_sales_report_delivery_intents i LEFT JOIN crm_sales_report_delivery_outcomes o ON o.tenant=i.tenant AND o.delivery_id=i.id WHERE i.tenant=? AND i.id IN (?,?,?,?) ORDER BY i.id","tenant-a",positive.deliveryId,staleIntent.deliveryId,inactiveIntent.deliveryId,revoked.id as string);
  assert.ok((await state()).every(row=>row.outcome==="pending"));
  const tick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Number(dueAtUnixNanos/1000000n)+1)})).outcome,"ok");
  // A failure in the same D1 statement must roll back terminal rows and audit.
  await sql("CREATE TRIGGER fixture_fail_report_delivery BEFORE INSERT ON crm_audit WHEN NEW.action LIKE 'sales.report_delivery.%' AND NEW.action<>'sales.report_delivery.schedule' BEGIN SELECT RAISE(ABORT,'fixture delivery rollback'); END");
  try{
    await tick();
    assert.ok((await state()).every(row=>row.outcome==="pending"));
  }finally{await sql("DROP TRIGGER fixture_fail_report_delivery");}
  await tick();await tick();
  const outcome=new Map((await state()).map(row=>[row.id,row.outcome]));
  assert.equal(outcome.get(positive.deliveryId),"released");
  assert.equal(outcome.get(staleIntent.deliveryId),"excluded");
  assert.equal(outcome.get(inactiveIntent.deliveryId),"excluded");
  assert.equal(outcome.get(revoked.id),"excluded");
  const revokedResult=(await fixtureRpc(dispatch,sales.listSalesReportDeliveries,admin,{reportId:revoked.report_id})).body.deliveries.find(row=>row.deliveryId===revoked.id);
  assert.equal(revokedResult?.outcome,Outcome.EXCLUDED);
  assert.equal(revokedResult?.exclusionReason,Reason.REVOKED);
  const adminHistory=(await fixtureRpc(dispatch,sales.listSalesReportDeliveries,admin,{reportId})).body.deliveries;
  assert.equal(adminHistory.find(row=>row.deliveryId===staleIntent.deliveryId)?.exclusionReason,Reason.MEMBERSHIP_CHANGED);
  assert.equal(adminHistory.find(row=>row.deliveryId===inactiveIntent.deliveryId)?.exclusionReason,Reason.MEMBERSHIP_INACTIVE);
  assert.equal(adminHistory.find(row=>row.deliveryId===positive.deliveryId)?.exclusionReason,Reason.UNSPECIFIED);
  const received=(await fixtureRpc(dispatch,sales.listSalesReportDeliveries,viewer,{reportId})).body.deliveries;
  assert.deepEqual(received.map(row=>row.deliveryId),[positive.deliveryId]);
  assert.equal(received[0]?.outcome,Outcome.RELEASED);
  assert.equal(received[0]?.exclusionReason,Reason.UNSPECIFIED);
  const inbox=(await fixtureRpc(dispatch,sales.listSalesReportDeliveries,viewer,{page:{pageSize:1}})).body;
  assert.deepEqual(inbox.deliveries.map(row=>row.deliveryId),[positive.deliveryId]);
  assert.equal(inbox.pageInfo?.nextPageToken??"","");
  assert.equal((await fixtureRpc(dispatch,sales.listSalesReportDeliveries,admin,{})).body.deliveries.some(row=>row.deliveryId===positive.deliveryId),false);
  assert.equal((await fixtureRpc(dispatch,sales.listSalesReportDeliveries,stale,{})).body.deliveries.some(row=>row.deliveryId===staleIntent.deliveryId),false);
  assert.equal((await fixtureRpcError(dispatch,sales.listSalesReportDeliveries,inactive,{page:{pageSize:1}})).status,401);
  assert.equal((await fixtureRpc(dispatch,sales.listSalesReportDeliveries,tenantB,{})).body.deliveries.length,0);
  assert.equal((await fixtureRpcError(dispatch,sales.listSalesReportDeliveries,admin,{receiptIdempotencyKey:positive.precondition.idempotencyKey})).status,400);
  assert.equal((await fixtureRpc(dispatch,sales.scheduleSalesReportDelivery,admin,positive)).body.receipt?.replayed,true);
  for(const id of [positive.deliveryId,staleIntent.deliveryId,inactiveIntent.deliveryId,revoked.id]){
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action IN ('sales.report_delivery.released','sales.report_delivery.excluded')","tenant-a",id))[0]?.n,1);
  }
  await assert.rejects(sql("UPDATE crm_sales_report_delivery_outcomes SET outcome='excluded' WHERE tenant=? AND delivery_id=?","tenant-a",positive.deliveryId));
  const audit=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n;
  await fixtureRpc(dispatch,sales.listSalesReportDeliveries,viewer,{reportId,page:{pageSize:1}});
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,audit);
  // C238/P458: obtain a real source reference from an already saved shared
  // report; a cached report must never substitute for the live Deal owner.
  const source=(await sql("SELECT r.id report_id,f.deal_id FROM crm_sales_performance_reports r JOIN crm_sales_performance_forecast_sources f ON f.tenant=r.tenant AND f.report_id=r.id JOIN crm_sales_deal_records d ON d.tenant=f.tenant AND d.id=f.deal_id WHERE r.tenant=? AND COALESCE(json_extract(r.state,'$.admin_only'),0)=0 AND json_extract(r.state,'$.recipient_email') IS NULL AND COALESCE(json_array_length(r.state,'$.recipients'),0)=0 AND f.deal_id=(SELECT MIN(fs0.deal_id) FROM crm_sales_performance_forecast_sources fs0 WHERE fs0.tenant=r.tenant AND fs0.report_id=r.id) ORDER BY r.id LIMIT 1","tenant-a"))[0];
  assert.ok(typeof source?.report_id==="string"&&typeof source.deal_id==="string");
  const sourceRead={reportId:source.report_id,pageSize:1};
  const frozen=(await fixtureRpc(dispatch,sales.getSalesPerformanceReport,viewer,sourceRead)).body;
  const cached=frozen.forecastSources[0];
  assert.equal(cached?.dealId,source.deal_id);
  assert.ok(cached);
  const target={dealId:cached.dealId};
  const original=(await fixtureRpc(dispatch,sales.getDeal,viewer,target)).body;
  assert.equal(original.deal?.dealId,target.dealId);
  assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,admin,target)).body.deal,original.deal);
  assert.equal((await fixtureRpcError(dispatch,sales.getDeal,tenantB,target)).status,404);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,audit);
  // Preserve the previous two independent 50-row batches per tick, without
  // counting the audit trigger as a delivery. Exercise the original typed owner.
  const batchPrefix="delivery-batch-"+randomUUID()+"-";
  const minimumDue=BigInt(Date.now()+600_000)*1_000_000n;
  const batchDue=dueAtUnixNanos>minimumDue?dueAtUnixNanos:minimumDue;
  const batchIds=Array.from({length:101},(_,index)=>batchPrefix+String(index).padStart(3,"0"));
  for(const deliveryId of batchIds){
    const scheduled=(await fixtureRpc(dispatch,sales.scheduleSalesReportDelivery,admin,{
      ...positive,deliveryId,dueAtUnixNanos:batchDue,precondition:pre(),
    })).body;
    assert.equal(scheduled.delivery?.outcome,Outcome.PENDING);
  }
  // D1 limits LIKE patterns; compare the exact prefix instead.
  const batchState=async()=>{
    const rows=await sql("SELECT i.id,COALESCE(o.outcome,'pending') outcome FROM crm_sales_report_delivery_intents i LEFT JOIN crm_sales_report_delivery_outcomes o ON o.tenant=i.tenant AND o.delivery_id=i.id WHERE i.tenant=? AND substr(i.id,1,?)=? ORDER BY i.id","tenant-a",batchPrefix.length,batchPrefix);
    assert.deepEqual(rows.map(row=>row.id),batchIds);
    return rows;
  };
  const batchTick=async()=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Number(batchDue/1_000_000n)+1)})).outcome,"ok");
  assert.deepEqual((await batchState()).map(row=>row.outcome),Array(101).fill("pending"));
  await batchTick();
  assert.deepEqual((await batchState()).map(row=>row.outcome),[...Array(100).fill("released"),"pending"]);
  await batchTick();
  assert.deepEqual((await batchState()).map(row=>row.outcome),Array(101).fill("released"));
  const batchAudit=async()=>await sql("SELECT subject_id,COUNT(*) n FROM crm_audit WHERE tenant_id=? AND substr(subject_id,1,?)=? AND action IN ('sales.report_delivery.released','sales.report_delivery.excluded') GROUP BY subject_id ORDER BY subject_id","tenant-a",batchPrefix.length,batchPrefix);
  assert.deepEqual(await batchAudit(),batchIds.map(subject_id=>({subject_id,n:1})));
  await batchTick();
  assert.deepEqual((await batchState()).map(row=>row.outcome),Array(101).fill("released"));
  assert.deepEqual(await batchAudit(),batchIds.map(subject_id=>({subject_id,n:1})));
  console.log(JSON.stringify({event:"crm.wave11.report-delivery-bounded-dispatch",result:"PASS",intents:101,first_tick:100,second_tick:1,third_tick:0,terminal_audit_once:true}));
  await fixtureRpc(dispatch,member.updateMember,admin,{email:viewerMember.email,active:false,precondition:pre(viewerMember.version)});
  const afterRevoke=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n;
  assert.equal((await fixtureRpcError(dispatch,sales.listSalesReportDeliveries,viewer,{reportId})).status,401);
  assert.equal((await fixtureRpcError(dispatch,sales.getSalesPerformanceReport,viewer,sourceRead)).status,401);
  assert.equal((await fixtureRpcError(dispatch,sales.getDeal,viewer,target)).status,401);
  const retained=(await fixtureRpc(dispatch,sales.getSalesPerformanceReport,admin,sourceRead)).body;
  assert.deepEqual(retained.report,frozen.report);
  assert.deepEqual(retained.forecastSources,frozen.forecastSources);
  assert.deepEqual((await fixtureRpc(dispatch,sales.getDeal,admin,target)).body.deal,original.deal);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,afterRevoke);
  console.log(JSON.stringify({event:"crm.wave10.live-source-drilldown",result:"PASS",cached_source:true,current_membership:true,cross_tenant_denial:true,admin_source_unchanged:true,no_read_audit:true}));
  console.log(JSON.stringify({event:"crm.wave10.report-delivery",result:"PASS",revoked_before_release:true,membership_version_and_active_recheck:true,atomic_rollback:true,replay:true,read_only:true,tenant_isolation:true}));
}
