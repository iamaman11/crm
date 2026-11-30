import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {CatalogService,CatalogItemKind,CatalogLifecycle} from "../../../../packages/client/gen/crm/catalog/v2/catalog_pb.js";
import {QuoteService,QuoteStatus} from "../../../../packages/client/gen/crm/sales/v2/quote_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture = {
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string; reviewer:string; viewer:string; tenantB:string; dealId:string; accountId:string; base:string; sourceSha:string;
};
const key=()=>({idempotencyKey:"quote-"+randomUUID()});
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1000000});
const pre=(expectedVersion:bigint)=>({...key(),expectedVersion});

// reviewer MUST be a second signed human Admin in the same fixture tenant.
// No production identity, permission changes or remote D1.
export async function verifySalesQuotes(f:Fixture) {
  const {dispatch,sql,admin,reviewer,viewer,tenantB,dealId}=f;
  assert.notEqual(admin,reviewer);
  const catalog=CatalogService.method,rpc=QuoteService.method;
  const itemId="quote-item-"+randomUUID(),itemVersion="quote-iv-"+randomUUID();
  const bookId="quote-book-"+randomUUID(),bookVersion="quote-bv-"+randomUUID();
  const item={itemId,versionId:itemVersion,kind:CatalogItemKind.PRODUCT,
    sku:"QUOTE-"+randomUUID().slice(0,8),name:"Quote fixture",unit:"each",lifecycle:CatalogLifecycle.ACTIVE};
  assert.equal((await fixtureRpc(dispatch,catalog.createCatalogItem,admin,{...item,precondition:key()})).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.publishCatalogItem,admin,{itemId,versionId:itemVersion,precondition:pre(1n)})).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.createPriceBook,admin,{priceBookId:bookId,versionId:bookVersion,name:"Quote fixture",precondition:key()})).status,200);
  const entryId="quote-entry-"+randomUUID();
  assert.equal((await fixtureRpc(dispatch,catalog.addPriceEntry,admin,{
    priceEntryId:entryId,priceBookId:bookId,priceBookVersionId:bookVersion,
    catalogItemId:itemId,catalogItemVersionId:itemVersion,unitAmount:{minorUnits:5n,currencyCode:"USD"},
    quantityMin:"1",customerAccountId:f.accountId,effectiveFrom:ts(Date.now()-3600000),precondition:pre(1n)
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.publishPriceBook,admin,{priceBookId:bookId,versionId:bookVersion,precondition:pre(1n)})).status,200);
  const quoteId="quote-"+randomUUID();
  const draft={priceBookId:bookId,priceBookVersionId:bookVersion,currencyCode:"USD",expiresAt:ts(Date.now()+86400000),
    lines:[{catalogItemId:itemId,catalogItemVersionId:itemVersion,quantity:"1",discountBps:1000}]};
  const create={quoteId,dealId,draft,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createQuote,viewer,create)).status,403);
  const made=await fixtureRpc(dispatch,rpc.createQuote,admin,create);
  assert.equal(made.status,200);
  const calc=made.body.quote?.calculation;
  assert.equal(calc?.grossAmount?.minorUnits,5n);
  assert.equal(calc?.discountAmount?.minorUnits,1n);
  assert.equal(calc?.netAmount?.minorUnits,4n);
  assert.equal(calc?.currencyPrecision,2);
  assert.equal(calc?.reviewRequired,true);
  assert.equal(calc?.lines[0]?.priceEntryId,entryId);
  assert.equal(calc?.lines[0]?.catalogItemVersionId,itemVersion);
  assert.equal(calc?.lines[0]?.priceBookVersionId,bookVersion);
  assert.equal((await fixtureRpc(dispatch,rpc.createQuote,admin,create)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createQuote,admin,{...create,draft:{...draft,lines:[{...draft.lines[0],discountBps:0}]}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.getQuote,tenantB,{quoteId})).status,404);
  const read=await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId});
  assert.equal(read.body.canMutate,false);
  assert.equal(read.body.quote?.actions?.revise,false);
  const submit=await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId,precondition:pre(1n)});
  assert.equal(submit.body.quote?.status,QuoteStatus.SUBMITTED);
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,admin,{quoteId,precondition:pre(2n)})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,viewer,{quoteId,precondition:pre(2n)})).status,403);
  const approved=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId,precondition:pre(2n)});
  assert.equal(approved.body.quote?.status,QuoteStatus.APPROVED);
  assert.equal(approved.body.quote?.acceptance,undefined);
  const acceptance={quoteId,source:"email",evidenceRef:"message-"+randomUUID(),occurredAt:ts(Date.now()),precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCustomerAcceptance,admin,{...acceptance,occurredAt:ts(Date.now()-60000)})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCustomerAcceptance,admin,{...acceptance,evidenceRef:""})).status,400);
  const accepted=await fixtureRpc(dispatch,rpc.recordCustomerAcceptance,admin,acceptance);
  assert.equal(accepted.body.quote?.status,QuoteStatus.ACCEPTED);
  assert.equal(accepted.body.quote?.acceptance?.evidenceRef,acceptance.evidenceRef);
  assert.equal((await fixtureRpc(dispatch,rpc.recordCustomerAcceptance,admin,acceptance)).body.receipt?.replayed,true);
  // Two concurrent requests from the independent reviewer race to approve the same submitted version. Exactly one
  // transition and audit must commit; the losing request must observe the CAS conflict.
  const approvalRaceId="quote-approval-race-"+randomUUID();
  const approvalRaceClone=await fixtureRpc(dispatch,rpc.cloneQuote,admin,{
    quoteId:approvalRaceId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()
  });
  assert.equal(approvalRaceClone.body.quote?.status,QuoteStatus.DRAFT);
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:approvalRaceId,precondition:pre(1n)});
  const approvalRace=await Promise.all([
    fixtureRpcRace(dispatch,rpc.approveQuote,reviewer,{quoteId:approvalRaceId,precondition:pre(2n)}),
    fixtureRpcRace(dispatch,rpc.approveQuote,reviewer,{quoteId:approvalRaceId,precondition:pre(2n)})
  ]);
  assert.deepEqual(approvalRace.map(result=>result.status).sort(),[200,409]);
  const approvalWinner=approvalRace.find(result=>result.status===200);
  const approvalLoser=approvalRace.find(result=>result.status===409);
  assert.ok(approvalWinner);
  assert.ok(approvalLoser?.errorBody);
  assert.equal(approvalWinner.body?.quote?.status,QuoteStatus.APPROVED);
  const approvalRequestId=approvalWinner.headers.get("x-request-id");
  assert.ok(approvalRequestId);
  const approvalEvents=await sql(
    "SELECT version,action,status,actor,request_id FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? ORDER BY version",
    "tenant-a",approvalRaceId
  );
  assert.deepEqual(approvalEvents.map(row=>row.action),["clone","submit","approve"]);
  assert.deepEqual(approvalEvents.map(row=>row.status),["draft","submitted","approved"]);
  assert.equal(approvalEvents[2]?.request_id,approvalRequestId);
  const approvalAudit=await sql(
    "SELECT count(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?",
    "tenant-a",approvalRaceId
  );
  assert.equal(Number(approvalAudit[0]?.n),3);
  const races=await Promise.all([
    fixtureRpcRace(dispatch,rpc.reviseQuote,admin,{quoteId,draft,precondition:pre(4n)}),
    fixtureRpcRace(dispatch,rpc.reviseQuote,reviewer,{quoteId,draft,precondition:pre(4n)})
  ]);
  assert.deepEqual(races.map(x=>x.status).sort(),[200,409]);
  const old=await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId,revision:1n});
  assert.equal(old.body.quote?.status,QuoteStatus.ACCEPTED);
  assert.deepEqual(old.body.quote?.calculation,calc);
  const compare=await fixtureRpc(dispatch,rpc.compareQuoteRevisions,viewer,{quoteId,beforeRevision:1n,afterRevision:2n});
  assert.equal(compare.body.before?.revision,1n);
  assert.equal(compare.body.after?.revision,2n);
  assert.equal(compare.body.netDelta?.minorUnits,0n);
  const cloneId="quote-copy-"+randomUUID();
  const clone=await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:cloneId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  assert.equal(clone.body.quote?.status,QuoteStatus.DRAFT);
  assert.deepEqual(clone.body.quote?.calculation,calc);
  assert.equal(clone.body.quote?.sourceRevision,1n);
  const rows=await sql("SELECT version,status,snapshot FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? ORDER BY version","tenant-a",quoteId);
  assert.deepEqual(rows.map(x=>x.status),["draft","submitted","approved","accepted","draft"]);
  assert.equal(rows[0]?.snapshot,rows[3]?.snapshot);
  const audit=await sql("SELECT count(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",quoteId);
  assert.equal(Number(audit[0]?.n),5);
  const history=await fixtureRpc(dispatch,rpc.listQuoteHistory,viewer,{quoteId,page:{pageSize:20}});
  assert.equal(history.body.events.length,5);
  assert.equal((await fixtureRpc(dispatch,rpc.listQuotes,viewer,{dealId})).body.quotes.some(q=>q.quoteId===quoteId),true);
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:cloneId,precondition:pre(1n)});
  assert.equal((await fixtureRpcError(dispatch,rpc.rejectQuote,reviewer,{quoteId:cloneId,reason:" ",precondition:pre(2n)})).status,400);
  assert.equal((await fixtureRpc(dispatch,rpc.rejectQuote,reviewer,{quoteId:cloneId,reason:"Fixture rejection",precondition:pre(2n)})).body.quote?.status,QuoteStatus.REJECTED);
  const expiringId="quote-expiring-"+randomUUID();
  const expires=Date.now()+3000;
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:expiringId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:ts(expires),precondition:key()});
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,expires-Date.now()+100)));
  assert.equal((await fixtureRpc(dispatch,rpc.expireQuote,admin,{quoteId:expiringId,precondition:pre(1n)})).body.quote?.status,QuoteStatus.EXPIRED);
  await verifyBrowserWrites(f,{bookVersion,itemVersion});

  // Reserve two independent accepted Quote snapshots before publishing a newer
  // Catalog version. Their later Order conversions must retain the accepted
  // historical prices rather than being blocked by post-acceptance Catalog edits.
  const cancellationQuoteId="quote-order-cancel-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{
    quoteId:cancellationQuoteId,sourceQuoteId:quoteId,sourceRevision:1n,
    expiresAt:draft.expiresAt,precondition:key()
  });
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:cancellationQuoteId,precondition:pre(1n)});
  const cancellationApproval=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{
    quoteId:cancellationQuoteId,precondition:pre(2n)
  });
  assert.equal(cancellationApproval.body.quote?.status,QuoteStatus.APPROVED);
  const cancellationAcceptance=await fixtureRpc(dispatch,rpc.recordCustomerAcceptance,admin,{
    quoteId:cancellationQuoteId,source:"email",evidenceRef:"orders-cancel-evidence-"+randomUUID(),
    occurredAt:ts(Date.now()),precondition:pre(3n)
  });
  assert.equal(cancellationAcceptance.body.quote?.status,QuoteStatus.ACCEPTED);

  const browserQuoteId="quote-order-browser-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{
    quoteId:browserQuoteId,sourceQuoteId:quoteId,sourceRevision:1n,
    expiresAt:draft.expiresAt,precondition:key()
  });
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:browserQuoteId,precondition:pre(1n)});
  const browserApproval=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{
    quoteId:browserQuoteId,precondition:pre(2n)
  });
  assert.equal(browserApproval.body.quote?.status,QuoteStatus.APPROVED);
  const browserAcceptance=await fixtureRpc(dispatch,rpc.recordCustomerAcceptance,admin,{
    quoteId:browserQuoteId,source:"email",evidenceRef:"orders-browser-evidence-"+randomUUID(),
    occurredAt:ts(Date.now()),precondition:pre(3n)
  });
  assert.equal(browserAcceptance.body.quote?.status,QuoteStatus.ACCEPTED);

  // A newer catalog item version must invalidate approval of a submitted old revision.
  const staleId="quote-stale-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:staleId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:staleId,precondition:pre(1n)});
  const nextItemVersion="quote-iv-"+randomUUID();
  await fixtureRpc(dispatch,catalog.updateCatalogItem,admin,{...item,versionId:nextItemVersion,name:"Quote fixture changed",precondition:pre(1n)});
  await fixtureRpc(dispatch,catalog.publishCatalogItem,admin,{itemId,versionId:nextItemVersion,precondition:pre(2n)});
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,reviewer,{quoteId:staleId,precondition:pre(2n)})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:staleId})).body.quote?.status,QuoteStatus.SUBMITTED);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId,revision:1n})).body.quote?.calculation,calc);
  await verifyBrowser(f,quoteId);
  return {acceptedQuoteId:quoteId,draftQuoteId:quoteId,approvedUnacceptedQuoteId:approvalRaceId,cancellationQuoteId,browserQuoteId};
}

async function verifyBrowser(f:Fixture,quoteId:string) {
  const browser=await chromium.launch({headless:true});
  try {
    for (const [token,writable] of [[f.admin,true],[f.viewer,false]] as const) {
      const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":token},timezoneId:"UTC"});
      try {
        const page=await context.newPage();
        const list=page.waitForResponse(r=>r.url().endsWith("/crm.sales.v2.QuoteService/ListQuotes")&&r.request().method()==="POST");
        await page.goto(f.base+"/#sales/"+encodeURIComponent(f.dealId));
        const response=await list;
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        const section=page.getByRole("region",{name:"Коммерческие предложения"});
        await section.getByRole("heading",{name:"Коммерческие предложения",exact:true}).waitFor();
        await section.getByRole("button",{name:new RegExp(quoteId)}).click();
        await section.getByRole("heading",{name:"История предложения",exact:true}).waitFor();
        assert.equal(await section.getByRole("button",{name:"Создать предложение",exact:true}).count(),writable?1:0);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}

async function verifyBrowserWrites(f:Fixture, catalog:{bookVersion:string;itemVersion:string}) {
  const browser=await chromium.launch({headless:true});
  const route=f.base+"/#sales/"+encodeURIComponent(f.dealId);
  const open=async(token:string)=>{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":token},timezoneId:"UTC"});
    const page=await context.newPage();
    await page.goto(route);
    const section=page.getByRole("region",{name:"Коммерческие предложения"});
    await section.getByRole("heading",{name:"Коммерческие предложения",exact:true}).waitFor();
    return {context,page,section};
  };
  const clickRpc=async(page:import("playwright").Page,button:import("playwright").Locator,method:string)=>{
    const pending=page.waitForResponse(r=>r.url().endsWith("/crm.sales.v2.QuoteService/"+method)&&r.request().method()==="POST");
    await button.click();
    const response=await pending;
    assert.equal(response.status(),200,method+" must commit through the real Worker");
    assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
    const requestId=response.headers()["x-request-id"];
    assert.ok(requestId);
    return requestId;
  };
  try {
    const author=await open(f.admin);
    let quoteId:string;
    let createRequest:string;
    let submitRequest:string;
    try {
      await author.section.getByRole("button",{name:"Создать предложение",exact:true}).click();
      await author.section.getByLabel("Версия прайс-листа",{exact:true}).selectOption(catalog.bookVersion);
      await author.section.getByLabel("Позиция каталога 1",{exact:true}).selectOption(catalog.itemVersion);
      await author.section.getByLabel("Количество 1",{exact:true}).fill("1");
      await author.section.getByLabel("Скидка bps 1",{exact:true}).fill("1000");
      await author.section.getByLabel("Срок действия предложения",{exact:true}).fill(new Date(Date.now()+86400000).toISOString().slice(0,16));
      createRequest=await clickRpc(author.page,author.section.getByRole("button",{name:"Сохранить предложение",exact:true}),"CreateQuote");
      const created=(await f.sql("SELECT quote_id,status FROM crm_sales_quote_events WHERE tenant=? AND request_id=?","tenant-a",createRequest))[0];
      assert.equal(created?.status,"draft");
      quoteId=String(created?.quote_id??"");
      assert.ok(quoteId);
      await author.section.getByRole("heading",{name:"Предложение "+quoteId,exact:true}).waitFor();
      submitRequest=await clickRpc(author.page,author.section.getByRole("button",{name:"Отправить на согласование",exact:true}),"SubmitQuote");
      await author.section.getByRole("button",{name:new RegExp(quoteId+" · На согласовании")}).waitFor();
      assert.equal(await author.section.getByRole("button",{name:"Согласовать",exact:true}).count(),0);
    } finally {await author.context.close();}
    const reviewer=await open(f.reviewer);
    let approveRequest:string;
    try {
      await reviewer.section.getByRole("button",{name:new RegExp(quoteId)}).click();
      approveRequest=await clickRpc(reviewer.page,reviewer.section.getByRole("button",{name:"Согласовать",exact:true}),"ApproveQuote");
      await reviewer.section.getByRole("button",{name:new RegExp(quoteId+" · Внутренне согласовано")}).waitFor();
      assert.equal((await f.sql("SELECT status,actor,acceptance_evidence FROM crm_sales_quote_events WHERE tenant=? AND request_id=?","tenant-a",approveRequest))[0]?.acceptance_evidence,null);
    } finally {await reviewer.context.close();}
    const recorder=await open(f.admin);
    let acceptRequest:string;
    const evidenceRef="browser-evidence-"+randomUUID();
    try {
      await recorder.section.getByRole("button",{name:new RegExp(quoteId)}).click();
      await recorder.section.getByLabel("Источник доказательства",{exact:true}).fill("email");
      await recorder.section.getByLabel("Неизменяемая ссылка на доказательство",{exact:true}).fill(evidenceRef);
      await recorder.section.getByLabel("Время принятия клиентом",{exact:true}).fill(new Date().toISOString().slice(0,23));
      acceptRequest=await clickRpc(recorder.page,recorder.section.getByRole("button",{name:"Зафиксировать принятие клиентом",exact:true}),"RecordCustomerAcceptance");
      await recorder.section.getByRole("button",{name:new RegExp(quoteId+" · Принято клиентом")}).waitFor();
    } finally {await recorder.context.close();}
    const rows=await f.sql("SELECT status,actor,request_id,idem_key,acceptance_evidence FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? ORDER BY version","tenant-a",quoteId);
    assert.deepEqual(rows.map(row=>row.status),["draft","submitted","approved","accepted"]);
    assert.deepEqual(rows.map(row=>row.request_id),[createRequest,submitRequest,approveRequest,acceptRequest]);
    assert.equal(rows[2]?.actor,"native-quote-reviewer@example.test");
    assert.equal(new Set(rows.map(row=>row.idem_key)).size,4);
    assert.equal(JSON.parse(String(rows[3]?.acceptance_evidence)).evidence_ref,evidenceRef);
    const audits=await f.sql("SELECT request_id FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid","tenant-a",quoteId);
    assert.deepEqual(audits.map(row=>row.request_id),rows.map(row=>row.request_id));
    const viewer=await open(f.viewer);
    try {
      await viewer.section.getByRole("button",{name:new RegExp(quoteId)}).click();
      await viewer.section.getByText(evidenceRef,{exact:false}).first().waitFor();
      await viewer.page.reload();
      await viewer.section.getByRole("button",{name:new RegExp(quoteId+" · Принято клиентом")}).click();
      await viewer.section.getByText(evidenceRef,{exact:false}).first().waitFor();
      for(const label of ["Создать предложение","Создать редакцию","Согласовать","Зафиксировать принятие клиентом"]){
        assert.equal(await viewer.section.getByRole("button",{name:label,exact:true}).count(),0);
      }
    } finally {await viewer.context.close();}
    console.log(JSON.stringify({event:"crm.native.sales-quote-browser",result:"PASS",quote_id:quoteId,source_sha:f.sourceSha,request_ids:rows.map(row=>row.request_id),physical_d1:true}));
  } finally {await browser.close();}
}
