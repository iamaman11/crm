import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {verifySubscriptions} from "./subscriptions.mts";
import {verifyDocuments,verifyDocumentAddendum,verifyDocumentSourceChange} from "./documents.mts";
import {DocumentService} from "../../../../packages/client/gen/crm/documents/v2/document_pb.js";
import {chromium} from "playwright";
import {ContractService,ContractState} from "../../../../packages/client/gen/crm/contracts/v2/contract_pb.js";
import {OrderService,OrderStatus} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,fixtureRpcPath,collectFixturePages} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;accountId:string;base:string;sourceSha:string;
};
const key=()=>({idempotencyKey:"contracts-"+randomUUID()});
const pre=(expectedVersion:bigint)=>({...key(),expectedVersion});
const ts=(ms:number)=>({seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1_000_000});

export async function verifyContracts(f:Fixture,proposalQuoteId:string){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const rpc=ContractService.method;
  const orders=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,OrderService.method.listOrders,viewer,{page:{pageSize:20,pageToken}});
    return {items:body.orders,nextPageToken:body.pageInfo?.nextPageToken};
  },20);
  const eligible=orders.filter(order=>order.status===OrderStatus.FULFILLED&&order.accountId===accountId);
  const source=eligible[0],browserSource=eligible[1];
  const cancelled=orders.find(order=>order.status===OrderStatus.CANCELLED&&order.accountId===accountId);
  assert.ok(source&&browserSource&&cancelled,"existing accepted Orders fixture is required");
  const contractId="contract-"+randomUUID();
  const start=Date.now()+60_000,end=start+86_400_000,amendAt=start+3_600_000,stop=start+7_200_000;
  const terms={effectiveFrom:ts(start),expiresAt:ts(end),terms:"Initial terms",obligations:["Delivery"],renewalReference:"renewal-1"};
  const input={contractId,orderId:source.orderId,orderVersion:source.version,accountId,terms,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,viewer,input)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,tenantB,input)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,orderVersion:1n,precondition:key()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,orderId:cancelled.orderId,orderVersion:cancelled.version,precondition:key()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,accountId:"wrong-account",precondition:key()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,orderId:"missing-"+randomUUID(),precondition:key()})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,terms:{...terms,expiresAt:terms.effectiveFrom},precondition:key()})).status,400);
  const created=await fixtureRpc(dispatch,rpc.createContract,admin,input);
  assert.equal(created.body.contract?.effectiveState,ContractState.DRAFT);
  assert.equal(created.body.contract?.version,1n);
  assert.equal(created.body.contract?.source?.orderVersion,source.version);
  assert.equal(created.body.contract?.source?.quoteId,source.quoteId);
  assert.equal(created.body.contract?.source?.quoteRevision,source.quoteRevision);
  assert.equal(created.body.contract?.source?.netMinor,source.quoteCalculation?.netAmount?.minorUnits);
  assert.equal(created.body.contract?.source?.currencyPrecision,source.quoteCalculation?.currencyPrecision);
  assert.equal(created.body.contract?.source?.lines[0]?.quantity,source.quoteCalculation?.lines[0]?.quantity);
  assert.equal((await fixtureRpc(dispatch,rpc.createContract,admin,input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,contractId:"another-"+randomUUID(),precondition:key()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.createContract,admin,{...input,terms:{...terms,terms:"different"}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.getContract,tenantB,{contractId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.listContracts,tenantB,{page:{pageSize:20}})).body.contracts.length,0);
  const execute={contractId,manualOrExternalReference:"manual-record-"+randomUUID(),precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.executeContract,viewer,execute)).status,403);
  const executed=await fixtureRpc(dispatch,rpc.executeContract,admin,execute);
  assert.equal(executed.body.contract?.version,2n);
  assert.equal(executed.body.contract?.execution?.manualOrExternalReference,execute.manualOrExternalReference);
  assert.equal((await fixtureRpc(dispatch,rpc.getContract,viewer,{contractId,asOf:ts(start)})).body.contract?.effectiveState,ContractState.ACTIVE);
  assert.equal((await fixtureRpc(dispatch,rpc.getContract,viewer,{contractId,asOf:ts(end)})).body.contract?.effectiveState,ContractState.EXPIRED);
  const invalidAmend={contractId,terms:{...terms,effectiveFrom:ts(start)},reason:"overlap",precondition:pre(2n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.amendContract,admin,invalidAmend)).status,409);
  const candidates=["A","B"].map(label=>({contractId,terms:{...terms,effectiveFrom:ts(amendAt),terms:"Amended "+label,renewalReference:"renewal-"+label},reason:"Amend "+label,precondition:pre(2n)}));
  const race=await Promise.all(candidates.map(candidate=>fixtureRpcRace(dispatch,rpc.amendContract,admin,candidate)));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  const winner=candidates[race.findIndex(r=>r.status===200)];
  assert.ok(winner);
  const before=await fixtureRpc(dispatch,rpc.getContract,viewer,{contractId,asOf:ts(amendAt-1)});
  const after=await fixtureRpc(dispatch,rpc.getContract,viewer,{contractId,asOf:ts(amendAt)});
  assert.equal(before.body.contract?.effectiveRevision,1n);
  assert.equal(after.body.contract?.effectiveRevision,3n);
  assert.equal(after.body.contract?.revisions[0]?.terms?.terms,"Initial terms");
  assert.equal(after.body.contract?.revisions[1]?.terms?.terms,winner.terms.terms);
  const addendum=await verifyDocumentAddendum(f,contractId);
  const terminate={contractId,effectiveAt:ts(stop),reason:"Contract ending",precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.terminateContract,viewer,terminate)).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.terminateContract,admin,terminate)).body.contract?.version,4n);
  assert.equal((await fixtureRpc(dispatch,rpc.getContract,viewer,{contractId,asOf:ts(stop-1)})).body.contract?.effectiveState,ContractState.ACTIVE);
  assert.equal((await fixtureRpc(dispatch,rpc.getContract,viewer,{contractId,asOf:ts(stop)})).body.contract?.effectiveState,ContractState.TERMINATED);
  assert.equal((await fixtureRpc(dispatch,DocumentService.method.downloadDocument,viewer,{documentId:addendum.documentId,version:addendum.version})).body.sha256,addendum.sha256);
  const replay=await fixtureRpc(dispatch,rpc.amendContract,admin,winner);
  assert.equal(replay.body.receipt?.replayed,true);
  assert.equal(replay.body.contract?.version,3n,"replay must return own snapshot, not mutable latest");
  const evidence=await fixtureRpc(dispatch,rpc.getContract,admin,{contractId,receiptIdempotencyKey:winner.precondition.idempotencyKey});
  assert.equal(evidence.body.contract?.version,4n);
  assert.equal(evidence.body.confirmedMutation?.resourceVersion,3n);
  const history=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listContractHistory,viewer,{contractId,page:{pageSize:1,pageToken}});
    return {items:body.events,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.deepEqual(history.map(e=>e.contract?.version),[1n,2n,3n,4n]);
  assert.deepEqual(history.map(e=>e.action),["create","execute","amend","terminate"]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_contract_events WHERE tenant=? AND contract_id=?","tenant-a",contractId),[{n:4}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_contract_receipts WHERE tenant=? AND contract_id=?","tenant-a",contractId),[{n:4}]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",contractId),[{n:4}]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  await assert.rejects(sql("UPDATE crm_contract_events SET action='create' WHERE tenant=? AND contract_id=?","tenant-a",contractId));
  await assert.rejects(sql("DELETE FROM crm_contract_receipts WHERE tenant=? AND contract_id=?","tenant-a",contractId));
  const subscriptionContractId=await verifyBrowser(f,browserSource.orderId,browserSource.version);
  const documentProof=await verifyDocuments(f,subscriptionContractId,browserSource,proposalQuoteId);
  await verifySubscriptions(f,subscriptionContractId);
  await verifyDocumentSourceChange(f,documentProof);
  console.log(JSON.stringify({event:"crm.contracts.native",result:"PASS",source_sha:f.sourceSha,versions:4,receipt_and_audit:true,as_of:true,concurrency:true,tenant_and_role:true,browser_reload:true}));
  return contractId;
}

async function verifyBrowser(f:Fixture,orderId:string,orderVersion:bigint){
  const browser=await chromium.launch({headless:true});
  const id="contract-browser-"+randomUUID();
  const local=(ms:number)=>new Date(ms).toISOString().slice(0,16);
  try{
    const admin=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.admin},timezoneId:"UTC"});
    try{
      const page=await admin.newPage();
      await page.goto(f.base+"/#contracts");
      await page.getByRole("heading",{name:"Договоры",exact:true}).waitFor();
      await page.getByLabel("Contract ID",{exact:true}).fill(id);
      await page.getByLabel("Order ID",{exact:true}).fill(orderId);
      await page.getByLabel("Версия заказа",{exact:true}).fill(orderVersion.toString());
      await page.getByLabel("Account ID",{exact:true}).fill(f.accountId);
      await page.getByLabel("Начало действия",{exact:true}).fill(local(Date.now()-3_600_000));
      await page.getByLabel("Истечение (не включительно)",{exact:true}).fill(local(Date.now()+86_400_000));
      await page.getByLabel("Условия",{exact:true}).fill("Browser terms");
      const response=page.waitForResponse(r=>r.url().endsWith(fixtureRpcPath(ContractService.method.createContract))&&r.request().method()==="POST");
      await page.getByRole("button",{name:"Создать договор",exact:true}).click();
      const committed=await response;
      assert.equal(committed.status(),200);
      assert.equal(committed.headers()["x-crm-source-sha"],f.sourceSha);
      await page.getByRole("heading",{name:"Договор "+id,exact:true}).waitFor();
      await page.getByLabel("Ссылка на подтверждение исполнения",{exact:true}).fill("manual-browser-evidence");
      const executePath="**"+fixtureRpcPath(ContractService.method.executeContract);
      const requests:string[]=[];
      await page.route(executePath,async route=>{
        const reply=await route.fetch();
        assert.equal(reply.status(),200);
        requests.push(reply.headers()["x-request-id"]??"");
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Записать исполнение",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено/}).waitFor();
      await page.getByText(/manual-browser-evidence/).waitFor();
      assert.equal(requests.length,1,"recovery may not resend execution");
      assert.ok(requests[0]);
      await page.unroute(executePath);
      await page.reload();
      await page.getByRole("button",{name:"Открыть договор "+id,exact:true}).click();
      await page.getByText(/manual-browser-evidence/).waitFor();
      await page.getByText("Итого: 0.14 USD",{exact:false}).waitFor();
    }finally{await admin.close();}
    const viewer=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.viewer},timezoneId:"UTC"});
    try{
      const page=await viewer.newPage();
      await page.goto(f.base+"/#contracts");
      await page.getByRole("button",{name:"Открыть договор "+id,exact:true}).click();
      await page.getByText(/manual-browser-evidence/).waitFor();
      assert.equal(await page.getByRole("button",{name:"Создать договор",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Сохранить поправку",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Расторгнуть договор",exact:true}).count(),0);
    }finally{await viewer.close();}
  }finally{await browser.close();}
  return id;
}
