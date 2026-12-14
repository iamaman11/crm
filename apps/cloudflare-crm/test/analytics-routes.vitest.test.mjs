import {test} from "vitest";
import assert from "node:assert/strict";
import {CaseStatus,CasePriority} from "@ultimate-crm/client/cloudflare";
import {parseRoute,orderEconomicsHref,serviceReportHref} from "../web/src/routes.ts";
const route=hash=>parseRoute(hash,[1,2]);
test("economics bookmark has only bounded date criteria and scoped account",()=>{
  const selection={start:"2026-01-01",end:"2027-01-01",compare:true};
  const link=orderEconomicsHref("account-1",selection);
  assert.deepEqual(route(link),{kind:"section",screen:"orders",partyId:"",accountId:"account-1",economicsSelection:selection});
  for(const suffix of ["&start=2025-01-01","&orderId=x","&sourceFingerprint=x","&tenant=other","&pageToken=x"])assert.equal(route(link+suffix).kind,"not-found");
  assert.equal(route(orderEconomicsHref("",{...selection,start:"2026-02-30"})).kind,"not-found");
  assert.equal(route(orderEconomicsHref("",{...selection,end:selection.start})).kind,"not-found");
});
test("service bookmark round trips typed filter criteria without data or authority",()=>{
  const selection={from:"2026-11-01T00:00",to:"2026-12-01T00:00",queue:"queue-1",status:String(CaseStatus.OPEN),priority:String(CasePriority.URGENT),assignee:"user@example.test",compare:true};
  const link=serviceReportHref("party-1","account-1",selection);
  assert.deepEqual(route(link),{kind:"section",screen:"service",partyId:"party-1",accountId:"account-1",serviceReportSelection:selection});
  for(const suffix of ["&report=1","&caseId=x","&role=admin","&cursor=x"])assert.equal(route(link+suffix).kind,"not-found");
  assert.equal(route(serviceReportHref("","",{...selection,status:"99"})).kind,"not-found");
  assert.equal(route(serviceReportHref("","",{...selection,from:"2026-11-31T00:00"})).kind,"not-found");
});
