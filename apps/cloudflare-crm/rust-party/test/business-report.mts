import assert from "node:assert/strict";
import {DealService,BusinessReportField as Field,BusinessReportOwner as Owner,BusinessReportCoverage as Coverage} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {OrderService} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {ProjectService} from "../../../../packages/client/gen/crm/projects/v2/project_pb.js";
import {CustomerSuccessService} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;sql:(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;accountId:string;
};
export async function verifyBusinessReport({dispatch,sql,admin,viewer,tenantB,accountId}:Fixture){
  const end=BigInt(Math.floor(Date.now()/1000)),start=end-366n*86400n;
  const fields=[Field.PROJECT_ACTIVE,Field.ORDER_VALUE,Field.ORDER_RECOGNIZED_REVENUE,Field.SERVICE_BACKLOG,Field.RETENTION_KNOWN_PERCENT];
  const selection={accountId,startUnixSeconds:start,endExclusiveUnixSeconds:end,fields};
  const method=DealService.method.getBusinessReport;
  const before=(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n;
  const result=(await fixtureRpc(dispatch,method,admin,selection)).body;
  const other=(await fixtureRpc(dispatch,method,viewer,selection)).body;
  assert.deepEqual(result.selection?.fields,fields);
  assert.deepEqual(other.metrics,result.metrics);
  assert.deepEqual(other.sources.map(s=>[s.owner,s.coverage]),result.sources.map(s=>[s.owner,s.coverage]));
  assert.equal(result.metrics[0]?.field,Field.PROJECT_ACTIVE);
  const projects=(await fixtureRpc(dispatch,ProjectService.method.getProjectPortfolio,viewer,{accountId})).body;
  assert.equal(result.metrics[0]?.exactValue,projects.activeCount.toString());
  const orders=(await fixtureRpc(dispatch,OrderService.method.listOrders,viewer,{accountId,page:{pageSize:1},economics:{startUnixNanos:start*1000000000n,endExclusiveUnixNanos:end*1000000000n}})).body.economics;
  assert.ok(orders);
  assert.deepEqual(result.metrics.filter(m=>m.field===Field.ORDER_VALUE).map(m=>[m.currencyCode,m.exactValue]),orders.currencies.map(c=>[c.currencyCode,c.activeOrderValueMinorUnits]));
  assert.deepEqual(result.metrics.filter(m=>m.field===Field.ORDER_RECOGNIZED_REVENUE).map(m=>[m.currencyCode,m.exactValue]),orders.currencies.map(c=>[c.currencyCode,c.recognizedRevenueMinorUnits]));
  assert.equal(result.sources.find(s=>s.owner===Owner.ORDERS)?.sourceFingerprint,orders.sourceFingerprint);
  const service=(await fixtureRpc(dispatch,CaseService.method.getServiceReport,viewer,{accountId,fromUnixSeconds:start,toUnixSeconds:end,page:{pageSize:100}})).body;
  assert.equal(result.metrics.find(m=>m.field===Field.SERVICE_BACKLOG)?.exactValue,service.completeScope?service.summary?.backlog.toString():undefined);
  assert.equal(result.sources.find(s=>s.owner===Owner.RETENTION)?.coverage,Coverage.UNSUPPORTED_SCOPE);
  assert.equal(result.metrics.find(m=>m.field===Field.RETENTION_KNOWN_PERCENT)?.exactValue,undefined);
  const retentionSelection={startUnixSeconds:start,endExclusiveUnixSeconds:end,fields:[Field.RETENTION_KNOWN_PERCENT]};
  const retention=(await fixtureRpc(dispatch,CustomerSuccessService.method.getRetentionPortfolio,viewer,{periodStart:{seconds:start,nanos:0},periodEndExclusive:{seconds:end,nanos:0}})).body;
  const retentionResult=(await fixtureRpc(dispatch,method,viewer,retentionSelection)).body;
  assert.equal(retentionResult.sources.length,1);
  assert.equal(retentionResult.sources[0]?.coverage,retention.complete?Coverage.COMPLETE:Coverage.INCOMPLETE);
  assert.equal(retentionResult.metrics[0]?.exactValue,retention.complete?retention.knownOutcomeRetentionPercent?.toString():undefined);
  assert.equal((await fixtureRpcError(dispatch,method,tenantB,selection)).status,404);
  assert.equal((await fixtureRpcError(dispatch,method,viewer,{...selection,fields:[]})).status,400);
  assert.equal((await fixtureRpcError(dispatch,method,viewer,{...selection,fields:[Field.PROJECT_ACTIVE,Field.PROJECT_ACTIVE]})).status,400);
  assert.equal((await fixtureRpcError(dispatch,method,viewer,{...selection,fields:[Field.UNSPECIFIED]})).status,400);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,before);
  console.log(JSON.stringify({event:"crm.wave10.business-report",result:"PASS",owner_parity:true,viewer_parity:true,unknown_values:true,tenant_isolation:true,read_only:true}));
}
