import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import {chromium} from "playwright";
import {getDocument as readPdf} from "pdfjs-dist/legacy/build/pdf.mjs";
import type {Page} from "playwright";
import {DocumentService,DocumentKind,DocumentSourceKind,DocumentStatus,DocumentDeliveryAction,SignatureState,SignatureEvidenceOrigin} from "../../../../packages/client/gen/crm/documents/v2/document_pb.js";
import type {AutomationActionEvidence,AutomationRun} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import type {GetDocumentResponse} from "../../../../packages/client/gen/crm/documents/v2/document_pb.js";
import {AutomationActionKind,AutomationRunStatus,AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {IdentityResolutionService,UnmergeLinkKind} from "../../../../packages/client/gen/crm/identity_resolution/v2/identity_pb.js";
import {AccountService,AccountPartyRole} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {InteractionKind,InteractionService} from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
import type {MessageInitShape} from "@bufbuild/protobuf";
import {ContractService} from "../../../../packages/client/gen/crm/contracts/v2/contract_pb.js";
import {QuoteService,QuoteStatus} from "../../../../packages/client/gen/crm/sales/v2/quote_pb.js";
import {OrderService,OrderStatus} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import type {Order} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,fixtureRpcPath,collectFixturePages} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture={
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  admin:string;viewer:string;tenantB:string;buyer:string;buyerTwo:string;accountId:string;base:string;sourceSha:string;
};
const key=()=>({idempotencyKey:"documents-"+randomUUID()});
const pre=(expectedVersion:bigint)=>({...key(),expectedVersion});
const rpc=DocumentService.method;
const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");

export async function verifyDocuments(f:Fixture&{jwt:(email:string)=>string;applyAttachmentDdl:()=>Promise<void>},contractId:string,order:Order,proposalQuoteId:string){
  const {dispatch,sql,admin,viewer,tenantB,accountId}=f;
  const quote=(await fixtureRpc(dispatch,QuoteService.method.getQuote,viewer,{quoteId:proposalQuoteId})).body.quote;
  // Proposal correction needs a still-approved, current quote that can
  // actually transition to accepted. The buyer's original accepted quote
  // remains the immutable source of the order and contract below.
  assert.ok(quote&&quote.status===QuoteStatus.APPROVED);
  assert.notEqual(quote.quoteId,order.quoteId);
  const buyerSource=(await fixtureRpc(dispatch,QuoteService.method.getQuote,viewer,{quoteId:order.quoteId})).body.quote;
  assert.ok(buyerSource&&buyerSource.status===QuoteStatus.ACCEPTED);
  assert.equal(buyerSource.acceptance?.source,"scoped_buyer");
  assert.equal(buyerSource.acceptance?.recordedBy,"native-buyer@example.test");
  const contract=(await fixtureRpc(dispatch,ContractService.method.getContract,viewer,{contractId})).body.contract;
  assert.ok(contract&&!contract.termination);
  const marker="QA-DOCUMENT-"+randomUUID();
  const contentMarker="DOC-CONTENT-SEARCH-"+randomUUID();
  const issuer={name:"Synthetic supplier "+marker,address:"Test address",registration:"TEST ONLY",paymentDetails:"TEST BANK — not payable"};
  const template={templateId:"tpl-"+randomUUID(),revision:1n,kind:DocumentKind.PAYMENT_REQUEST,
    title:marker,issuer,introduction:`<p>${contentMarker}</p><script>untrusted text</script>`,footer:"Synthetic payment request"};
  const publish={template,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishDocumentTemplate,viewer,publish)).status,403);
  const published=await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,publish);
  assert.equal(published.body.template?.revision,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,publish)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.getDocumentTemplate,tenantB,{templateId:template.templateId})).status,404);
  assert.equal((await fixtureRpc(dispatch,rpc.getDocumentTemplate,viewer,{templateId:template.templateId,receiptIdempotencyKey:publish.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
  const orderSource={kind:DocumentSourceKind.ORDER,sourceId:order.orderId,sourceVersion:order.version,accountId};
  const input={documentId:"doc-"+randomUUID(),templateId:template.templateId,templateRevision:1n,source:orderSource,
    buyerDetails:{address:"Synthetic customer address",registration:"TEST"},note:"Initial note",precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,viewer,input)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,tenantB,input)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,admin,{...input,source:{...orderSource,sourceVersion:order.version+1n},precondition:key()})).status,409);
  const draft=await fixtureRpc(dispatch,rpc.createDocument,admin,input);
  assert.equal(draft.body.document?.status,DocumentStatus.DRAFT);
  assert.equal(draft.body.document?.totalMinor,order.quoteCalculation?.netAmount?.minorUnits);
  assert.equal(draft.body.document?.source?.sourceVersion,order.version);
  assert.equal(draft.body.document?.source?.accountId,accountId);
  assert.ok(draft.body.document?.lines[0]?.details.includes("Налог"));
  assert.ok(draft.body.document?.lines[0]?.details.includes("Сбор"));
  assert.ok(draft.body.document?.buyer?.name);
  assert.equal((await fixtureRpc(dispatch,rpc.createDocument,admin,input)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,admin,{...input,note:"different"})).status,409);
  const docId=input.documentId;
  assert.equal((await fixtureRpcError(dispatch,rpc.getDocument,tenantB,{documentId:docId})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.editDocumentDraft,viewer,{documentId:docId,note:"denied",precondition:pre(1n)})).status,403);

  // The actual D1 transaction must roll back state AND receipt when the
  // final audit write fails. The original intent may then be retried.
  const fault="crm_document_test_audit_"+randomUUID().replaceAll("-","");
  await sql("CREATE TRIGGER "+fault+" BEFORE INSERT ON crm_audit WHEN NEW.action='documents.document.edit' BEGIN SELECT RAISE(ABORT,'DOCUMENT_FIXTURE_AUDIT_FAILURE'); END");
  const edit={documentId:docId,note:"Updated note",precondition:pre(1n)};
  try{
    await fixtureRpcError(dispatch,rpc.editDocumentDraft,admin,edit);
    assert.equal((await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:docId})).body.document?.version,1n);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_receipts WHERE tenant=? AND key=?","tenant-a",edit.precondition.idempotencyKey))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_events WHERE tenant=? AND document_id=?","tenant-a",docId))[0]?.n,1);
  }finally{await sql("DROP TRIGGER "+fault);}
  assert.equal((await fixtureRpc(dispatch,rpc.editDocumentDraft,admin,edit)).body.document?.version,2n);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDocument,viewer,{documentId:docId,precondition:pre(2n)})).status,403);
  // Race two distinct drafts for the same full-amount payment request.
  const duplicate={...input,documentId:"doc-"+randomUUID(),precondition:key()};
  await fixtureRpc(dispatch,rpc.createDocument,admin,duplicate);
  const candidates=[{documentId:docId,precondition:pre(2n)},{documentId:duplicate.documentId,precondition:pre(1n)}];
  const race=await Promise.all(candidates.map(c=>fixtureRpcRace(dispatch,rpc.issueDocument,admin,c)));
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409],JSON.stringify(race.map(r=>r.errorBody)));
  const winner=candidates[race.findIndex(r=>r.status===200)];assert.ok(winner);
  const issued=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:winner.documentId})).body.document;
  assert.ok(issued?.number&&issued.issuedAtUnixMillis!==undefined&&issued.status===DocumentStatus.ISSUED);
  assert.equal((await fixtureRpc(dispatch,rpc.issueDocument,admin,winner)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.editDocumentDraft,admin,{documentId:winner.documentId,note:"tamper",precondition:pre(issued.version)})).status,400);
  const initialFile=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body;
  assert.equal(initialFile.sha256,hash(initialFile.content));
  assert.equal(initialFile.currentStatus,DocumentStatus.ISSUED);
  const html=new TextDecoder().decode(initialFile.content);
  assert.ok(html.includes("Счёт на оплату")&&html.includes(issued.number)&&html.includes("TEST BANK"));
  assert.ok(html.includes("Не подтверждает оплату")&&!/Оплачено|Оплата подтверждена/.test(html),
    "A Payment Request must not imply that payment has been received or verified");
  assert.ok(!html.includes(issued.note),"Internal CRM notes must never enter the buyer-visible issued artifact");
  const contentSearch=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
    discoveryQuery:contentMarker,page:{pageSize:10}
  });
  assert.deepEqual(contentSearch.body.documents.map(document=>document.documentId),[winner.documentId],
    "Issued HTML is searchable; the other draft using the same template is excluded");
  const privateNoteSearch=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
    discoveryQuery:issued.note,page:{pageSize:10}
  });
  assert.ok(!privateNoteSearch.body.documents.some(document=>document.documentId===winner.documentId),
    "Internal notes are neither issued content nor buyer-searchable content");
  assert.ok(html.includes("&lt;script&gt;untrusted text&lt;/script&gt;")&&!html.includes("<script>"));
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,tenantB,{documentId:winner.documentId,version:issued.version})).status,404);
  // C61: the immutable Interaction holds a reference and the original
  // artifact hash, never a second copy of the issued document.
  const interactions=InteractionService.method;
  const attachedId="document-interaction-"+randomUUID();
  const attachmentSelection={documentId:winner.documentId,version:issued.version};
  const attach:MessageInitShape<typeof interactions.createInteraction.input>={interactionId:attachedId,accountId,dealId:buyerSource.dealId,
    kind:InteractionKind.NOTE,text:"Issued document reference "+attachedId,occurredAt:{seconds:BigInt(Math.floor(Date.now()/1000)),nanos:0},
    documents:[attachmentSelection],precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,viewer,attach)).status,403);
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,tenantB,attach)).status,404);
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,{...attach,documents:[{...attachmentSelection,version:1n}]})).status,404);
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,{...attach,documents:[attachmentSelection,attachmentSelection]})).status,400);
  const otherAccount=(await sql("SELECT id FROM crm_account_records WHERE tenant=? AND id<>? ORDER BY id LIMIT 1","tenant-a",accountId))[0]?.id;
  assert.ok(typeof otherAccount==="string");
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,{...attach,accountId:otherAccount,dealId:""})).status,404);
  const otherDeal="c61-other-deal-"+randomUUID();
  const createdOther=(await fixtureRpc(dispatch,DealService.method.createDeal,admin,{dealId:otherDeal,name:"C61 distinct Deal",accountId,
    stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},precondition:key()})).body;
  assert.equal(createdOther.deal?.dealId,otherDeal);
  assert.notEqual(otherDeal,buyerSource.dealId);
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,{...attach,dealId:otherDeal})).status,404);
  const attachmentChoices=async(dealId:string,selectedAccount=accountId)=>(await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
    accountId:selectedAccount,attachmentDealId:dealId,discoveryQuery:winner.documentId,page:{pageSize:10}
  })).body.documents.map(d=>d.documentId);
  assert.deepEqual(await attachmentChoices(buyerSource.dealId),[winner.documentId]);
  assert.deepEqual(await attachmentChoices(""),[winner.documentId]);
  assert.deepEqual(await attachmentChoices(otherDeal),[]);
  assert.deepEqual(await attachmentChoices("",otherAccount),[]);
  assert.equal((await fixtureRpcError(dispatch,rpc.listDocuments,viewer,{attachmentDealId:"",page:{pageSize:10}})).status,400);
  // 0094 adds only the lineage view and insert guard. Exercise those exact
  // DDL statements over real existing owner rows, preserving original bytes,
  // ordinary Interaction state, receipts and audit. Only the local test DB
  // reconstructs the pre-0094 schema; no production migration is rewritten.
  const legacy={...attach,interactionId:"c61-legacy-"+randomUUID(),text:"Ordinary immutable pre-attachment interaction",documents:[],precondition:key()};
  const legacyMade=(await fixtureRpc(dispatch,interactions.createInteraction,admin,legacy)).body;
  assert.equal(legacyMade.interaction?.documents.length,0);
  const legacySnapshot=async()=>({
    interactions:await sql("SELECT * FROM crm_activity_interactions WHERE tenant=? ORDER BY id","tenant-a"),
    receipts:await sql("SELECT * FROM crm_activity_interaction_receipts WHERE tenant=? ORDER BY key","tenant-a"),
    documents:await sql("SELECT * FROM crm_document_events WHERE tenant=? ORDER BY document_id,version","tenant-a"),
    audits:await sql("SELECT * FROM crm_audit WHERE tenant_id=? AND subject_id IN (?,?) ORDER BY id","tenant-a",legacy.interactionId!,winner.documentId)
  });
  const beforeMigration=await legacySnapshot();
  assert.ok(beforeMigration.interactions.length>0&&beforeMigration.receipts.length>0&&beforeMigration.documents.length>0&&beforeMigration.audits.length>0);
  await f.applyAttachmentDdl();
  assert.deepEqual(await legacySnapshot(),beforeMigration);
  const legacyReplay=(await fixtureRpc(dispatch,interactions.createInteraction,admin,legacy)).body;
  assert.equal(legacyReplay.receipt?.replayed,true);
  assert.equal(legacyReplay.receipt?.originalRequestId,legacyMade.receipt?.requestId);
  assert.deepEqual(legacyReplay.interaction,legacyMade.interaction);
  assert.deepEqual(await attachmentChoices(buyerSource.dealId),[winner.documentId]);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,attachmentSelection)).body.sha256,initialFile.sha256);
  assert.deepEqual(await legacySnapshot(),beforeMigration);
  console.log(JSON.stringify({event:"crm.wave10.c61-populated-ddl",result:"PASS",source_sha:f.sourceSha,original_ddl:true,preexisting_owner_rows:true,unchanged_receipts:true,unchanged_artifact:true}));
  await sql("CREATE TRIGGER fixture_interaction_document_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+attachedId+"' AND NEW.action='activities.interaction.recorded' BEGIN SELECT RAISE(ABORT,'FIXTURE_INTERACTION_DOCUMENT_AUDIT_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,attach)).status,503);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_interactions WHERE tenant=? AND id=?","tenant-a",attachedId),[{n:0}]);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_interaction_receipts WHERE tenant=? AND key=?","tenant-a",attach.precondition!.idempotencyKey!),[{n:0}]);
  }finally{await sql("DROP TRIGGER fixture_interaction_document_audit_abort");}
  const attachmentMade=(await fixtureRpc(dispatch,interactions.createInteraction,admin,attach)).body;
  assert.ok(attachmentMade.receipt?.requestId);
  assert.equal(attachmentMade.receipt.resourceVersion,1n);
  assert.deepEqual(attachmentMade.interaction?.documents.map(v=>[v.documentId,v.version,v.sha256]),[[winner.documentId,issued.version,initialFile.sha256]]);
  const attachmentReplay=(await fixtureRpc(dispatch,interactions.createInteraction,admin,attach)).body;
  assert.equal(attachmentReplay.receipt?.replayed,true);
  assert.equal(attachmentReplay.receipt?.originalRequestId,attachmentMade.receipt.requestId);
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,{...attach,documents:[]})).status,409);
  const attachmentRead=(await fixtureRpc(dispatch,interactions.getInteraction,viewer,{interactionId:attachedId,receiptIdempotencyKey:attach.precondition!.idempotencyKey})).body;
  assert.deepEqual(attachmentRead.interaction,attachmentMade.interaction);
  assert.equal(attachmentRead.confirmedMutation?.originalRequestId,attachmentMade.receipt.requestId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activities.interaction.recorded'","tenant-a",attachedId),[{n:1}]);
  const linkedDownload={...attachmentSelection,interactionId:attachedId};
  const linkedFile=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,linkedDownload)).body;
  assert.deepEqual(linkedFile.content,initialFile.content);
  assert.equal(hash(linkedFile.content),initialFile.sha256);
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,tenantB,linkedDownload)).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,{...linkedDownload,version:1n})).status,404);
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,{...linkedDownload,interactionId:randomUUID()})).status,404);
  const freshAttachment=()=>({...attach,interactionId:"document-interaction-"+randomUUID(),precondition:key()});
  // The same signed employee session must lose access immediately when its
  // original membership owner revokes the permission; no cached attachment
  // link or fresh mutation can bypass this current authority check.
  const members=MemberService.method;
  const readerEmail="c61-reader-"+randomUUID()+"@example.test";
  const readerJwt=f.jwt(readerEmail);
  await fixtureRpc(dispatch,members.provisionMember,admin,{email:readerEmail,role:MemberRole.VIEWER,precondition:key()});
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,readerJwt,linkedDownload)).body.sha256,initialFile.sha256);
  await fixtureRpc(dispatch,members.updateMember,admin,{email:readerEmail,active:false,precondition:pre(1n)});
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,readerJwt,linkedDownload)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,readerJwt,attachmentSelection)).status,401);
  assert.equal((await fixtureRpcError(dispatch,interactions.getInteraction,readerJwt,{interactionId:attachedId})).status,401);
  const authorEmail="c61-author-"+randomUUID()+"@example.test";
  const authorJwt=f.jwt(authorEmail);
  await fixtureRpc(dispatch,members.provisionMember,admin,{email:authorEmail,role:MemberRole.ADMIN,precondition:key()});
  const authorDocument={...input,documentId:"doc-"+randomUUID(),precondition:key()};
  const authorDraft=(await fixtureRpc(dispatch,rpc.createDocument,authorJwt,authorDocument)).body;
  assert.equal(authorDraft.document?.source?.sourceVersion,order.version);
  assert.equal(authorDraft.receipt?.resourceVersion,1n);
  const authorIntent=freshAttachment();
  const authorMade=(await fixtureRpc(dispatch,interactions.createInteraction,authorJwt,authorIntent)).body;
  assert.equal(authorMade.receipt?.resourceVersion,1n);
  await fixtureRpc(dispatch,members.updateMember,admin,{email:authorEmail,active:false,precondition:pre(1n)});
  const deniedDocument={...authorDocument,documentId:"doc-"+randomUUID(),precondition:key()};
  const deniedCancellation={documentId:authorDocument.documentId,reason:"Revoked author",precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,authorJwt,deniedDocument)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,authorJwt,authorDocument)).status,401);
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelDocumentDraft,authorJwt,deniedCancellation)).status,401);
  assert.equal((await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:authorDocument.documentId})).body.document?.version,1n);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_document_receipts WHERE tenant=? AND key IN (?,?)","tenant-a",deniedDocument.precondition.idempotencyKey,deniedCancellation.precondition.idempotencyKey),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_document_events WHERE tenant=? AND document_id=?","tenant-a",deniedDocument.documentId),[{n:0}]);
  await fixtureRpc(dispatch,rpc.cancelDocumentDraft,admin,{documentId:authorDocument.documentId,reason:"Authorized cleanup",precondition:pre(1n)});
  const deniedIntent=freshAttachment();
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,authorJwt,deniedIntent)).status,401);
  assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,authorJwt,authorIntent)).status,401);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_interactions WHERE tenant=? AND id=?","tenant-a",deniedIntent.interactionId),[{n:0}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_interaction_receipts WHERE tenant=? AND key=?","tenant-a",deniedIntent.precondition.idempotencyKey),[{n:0}]);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,linkedDownload)).body.sha256,initialFile.sha256);
  // Actual browser creation via the server-filtered selector, followed by
  // independent Viewer reloads and hashing the downloaded file bytes.
  const attachmentBrowser=await chromium.launch({headless:true});
  try{
    const author=await attachmentBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},timezoneId:"UTC"});
    const reader=await attachmentBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},acceptDownloads:true});
    try{
      const page=await author.newPage(),readPage=await reader.newPage();
      const browserText="C61 browser attachment "+randomUUID();
      await page.goto(f.base+"/#sales/"+encodeURIComponent(buyerSource.dealId));
      const form=page.getByRole("form",{name:"Записать взаимодействие "+buyerSource.dealId,exact:true});
      await form.getByLabel("Вид взаимодействия",{exact:true}).selectOption(String(InteractionKind.NOTE));
      await form.getByLabel("Что произошло",{exact:true}).fill(browserText);
      await form.getByRole("button",{name:"Прикрепить документ",exact:true}).click();
      const picker=form.getByRole("region",{name:"Выбор выпущенного документа",exact:true});
      await picker.locator("p").filter({hasText:issued.number}).getByRole("button",{name:"Выбрать документ",exact:true}).click();
      const created=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(interactions.createInteraction)&&response.status()===200);
      await form.getByRole("button",{name:"Добавить в историю",exact:true}).click();await created;
      const ids=await sql("SELECT id FROM crm_activity_interactions WHERE tenant=? AND account_id=? AND json_extract(state,'$.text')=?","tenant-a",accountId,browserText);
      assert.equal(ids.length,1);
      const browserId=String(ids[0]?.id);
      const saved=(await fixtureRpc(dispatch,interactions.getInteraction,viewer,{interactionId:browserId})).body.interaction;
      assert.deepEqual(saved?.documents.map(v=>[v.documentId,v.version,v.sha256]),[[winner.documentId,issued.version,initialFile.sha256]]);
      for(const [route,scope] of [["#accounts/"+encodeURIComponent(accountId),accountId],["#sales/"+encodeURIComponent(buyerSource.dealId),buyerSource.dealId]]){
        await readPage.goto(f.base+"/"+route);
        const history=readPage.getByRole("region",{name:"История взаимодействий "+scope,exact:true});
        await history.getByText(browserText,{exact:true}).waitFor();
        await readPage.reload();
        const row=history.locator("ol > li").filter({hasText:browserText});
        await row.getByText(winner.documentId+" · v"+issued.version.toString()+" · SHA-256 "+initialFile.sha256,{exact:true}).waitFor();
        const download=readPage.waitForEvent("download");
        await row.getByRole("button",{name:"Скачать документ",exact:true}).click();
        const file=await download;
        const path=await file.path();assert.ok(path);
        assert.equal(file.suggestedFilename(),initialFile.filename);
        assert.equal(hash(readFileSync(path)),initialFile.sha256);
        assert.deepEqual(new Uint8Array(readFileSync(path)),initialFile.content);
      }
      // A full SHA-256 must wrap rather than widen the mobile visual viewport.
      const mobile=await attachmentBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},acceptDownloads:true,
        viewport:{width:390,height:844},deviceScaleFactor:3,isMobile:true,hasTouch:true});
      try{
        const mobilePage=await mobile.newPage();
        await mobilePage.goto(f.base+"/#sales/"+encodeURIComponent(buyerSource.dealId));
        const mobileHistory=mobilePage.getByRole("region",{name:"История взаимодействий "+buyerSource.dealId,exact:true});
        const mobileRow=mobileHistory.locator("ol > li").filter({hasText:browserText});
        const label=mobileRow.getByText(winner.documentId+" · v"+issued.version.toString()+" · SHA-256 "+initialFile.sha256,{exact:true});
        await label.waitFor();
        const fits=await label.evaluate(el=>Array.from(el.getClientRects()).every(rect=>rect.width<=390));
        assert.equal(fits,true,"attachment identifier must fit the mobile viewport without a long unbroken hash");
        const download=mobilePage.waitForEvent("download");
        await mobileRow.getByRole("button",{name:"Скачать документ",exact:true}).tap();
        const file=await download;
        const path=await file.path();assert.ok(path);
        assert.equal(file.suggestedFilename(),initialFile.filename);
        assert.equal(hash(readFileSync(path)),initialFile.sha256);
        assert.deepEqual(new Uint8Array(readFileSync(path)),initialFile.content);
      }finally{await mobile.close();}
      console.log(JSON.stringify({event:"crm.wave10.c61-browser",result:"PASS",source_sha:f.sourceSha,created_via_selector:true,account_reload:true,deal_reload:true,downloaded_bytes:true,mobile_touch_download:true}));
    }finally{await author.close();await reader.close();}
  }finally{await attachmentBrowser.close();}
  // A delivery binds the actual issued bytes, signed identity and exact version.
  const deliveryId="delivery-"+randomUUID();
  const requestDelivery={deliveryId,documentId:winner.documentId,documentVersion:issued.version,
    recipient:"native-buyer@example.test",expiresAtUnixMillis:BigInt(Date.now()+3600000),requestSignature:true,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.requestDocumentDelivery,viewer,requestDelivery)).status,403);
  await sql("CREATE TRIGGER fixture_document_delivery_request_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='documents.delivery.request' BEGIN SELECT RAISE(ABORT,'FIXTURE_DOCUMENT_DELIVERY_REQUEST_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.requestDocumentDelivery,admin,requestDelivery)).status,503);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=?","tenant-a",deliveryId))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",deliveryId))[0]?.n,0);
  }finally{await sql("DROP TRIGGER fixture_document_delivery_request_audit_abort");}
  const delivery=(await fixtureRpc(dispatch,rpc.requestDocumentDelivery,admin,requestDelivery)).body.delivery;
  assert.ok(delivery);
  assert.equal(delivery.artifactSha256,initialFile.sha256);
  assert.equal(delivery.signatureState,SignatureState.REQUESTED);
  assert.equal((await fixtureRpc(dispatch,rpc.requestDocumentDelivery,admin,requestDelivery)).body.receipt?.replayed,true);
  const secondDeliveryId="delivery-list-"+randomUUID();
  const secondDeliveryRequest={...requestDelivery,deliveryId:secondDeliveryId,
    recipient:"native-buyer-two@example.test",requestSignature:false,precondition:key()};
  await fixtureRpc(dispatch,rpc.requestDocumentDelivery,admin,secondDeliveryRequest);
  const deliveryPage1=await fixtureRpc(dispatch,rpc.listDocumentDeliveries,admin,{documentId:winner.documentId,page:{pageSize:1}});
  assert.equal(deliveryPage1.body.deliveries.length,1);
  assert.ok(deliveryPage1.body.pageInfo?.nextPageToken);
  const deliveryPage2=await fixtureRpc(dispatch,rpc.listDocumentDeliveries,admin,{
    documentId:winner.documentId,page:{pageSize:1,pageToken:deliveryPage1.body.pageInfo!.nextPageToken}
  });
  assert.equal(deliveryPage2.body.deliveries.length,1);
  assert.notEqual(deliveryPage1.body.deliveries[0]?.deliveryId,deliveryPage2.body.deliveries[0]?.deliveryId);
  assert.ok([...deliveryPage1.body.deliveries,...deliveryPage2.body.deliveries].some(value=>value.deliveryId===deliveryId));
  assert.ok([...deliveryPage1.body.deliveries,...deliveryPage2.body.deliveries].some(value=>value.deliveryId===secondDeliveryId));
  assert.equal((await fixtureRpc(dispatch,rpc.listDocumentDeliveries,tenantB,{documentId:winner.documentId,page:{pageSize:10}})).body.deliveries.length,0);
  const deliveryRead=(await fixtureRpc(dispatch,rpc.getDocumentDelivery,admin,{deliveryId,receiptIdempotencyKey:requestDelivery.precondition.idempotencyKey})).body;
  assert.equal(deliveryRead.confirmedMutation?.resourceVersion,1n);
  assert.ok((await fixtureRpc(dispatch,rpc.listDocumentDeliveries,admin,{documentId:winner.documentId})).body.deliveries.some(d=>d.deliveryId===deliveryId));
  const buyerRequest={deliveryId,documentVersion:issued.version};
  const scoped={"x-crm-document-delivery":deliveryId};
  const scopedDispatch:RpcDispatch=(path,options)=>dispatch(path,{...options,headers:{...options.headers,...scoped}});
  assert.equal((await fixtureRpcError(scopedDispatch,rpc.getBuyerDocument,tenantB,buyerRequest)).status,401);
  assert.equal((await fixtureRpc(dispatch,rpc.getBuyerDocument,f.buyer,buyerRequest,scoped)).body.artifact?.sha256,initialFile.sha256);
  const secondBuyerScoped:RpcDispatch=(path,options)=>dispatch(path,{...options,headers:{...options.headers,"x-crm-document-delivery":secondDeliveryId}});
  const secondBuyerRequest={deliveryId:secondDeliveryId,documentVersion:issued.version};
  assert.equal((await fixtureRpc(secondBuyerScoped,rpc.getBuyerDocument,f.buyerTwo,secondBuyerRequest)).body.artifact?.sha256,initialFile.sha256);
  // The signed identity and header must resolve one scoped actor before the
  // document owner runs. A mismatched recipient is deliberately rejected at
  // that boundary, just like an unrelated tenant (401, no scoped actor).
  assert.equal((await fixtureRpcError(scopedDispatch,rpc.getBuyerDocument,f.buyerTwo,buyerRequest)).status,401,
    "A different signed buyer identity in the same tenant cannot reuse another recipient's delivery");
  // A valid actor for delivery two must also be denied by the document owner
  // when the body names delivery one, rather than the header's exact scope.
  assert.equal((await fixtureRpcError(secondBuyerScoped,rpc.getBuyerDocument,f.buyerTwo,buyerRequest)).status,403,
    "A valid scoped buyer cannot substitute another delivery in the request body");
  assert.equal((await fixtureRpcError(scopedDispatch,rpc.getBuyerDocument,f.buyer,secondBuyerRequest)).status,403,
    "The first buyer cannot substitute the second buyer's delivery either");
  assert.equal((await fixtureRpcError(dispatch,rpc.getBuyerDocument,f.buyer,{...buyerRequest,documentVersion:issued.version+1n},scoped)).status,403);
  const observation={state:SignatureState.UNKNOWN,origin:SignatureEvidenceOrigin.FIXTURE,signer:requestDelivery.recipient,artifactSha256:initialFile.sha256,
    envelopeReference:"fixture:"+randomUUID(),eventReference:"signature-"+randomUUID(),sequence:1n};
  const observe={deliveryId,action:DocumentDeliveryAction.OBSERVE,observation,precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.changeDocumentDelivery,admin,{...observe,observation:{...observation,artifactSha256:"0".repeat(64)}})).status,400);
  await sql("CREATE TRIGGER fixture_document_delivery_observe_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='documents.delivery.observe' BEGIN SELECT RAISE(ABORT,'FIXTURE_DOCUMENT_DELIVERY_OBSERVE_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.changeDocumentDelivery,admin,observe)).status,503);
    assert.deepEqual(await sql("SELECT version,json_extract(state,'$.signature_state') signature_state FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=? ORDER BY version DESC LIMIT 1","tenant-a",deliveryId),
      [{version:1,signature_state:"requested"}]);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=?","tenant-a",deliveryId))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",deliveryId))[0]?.n,1);
  }finally{await sql("DROP TRIGGER fixture_document_delivery_observe_audit_abort");}
  const unknown=(await fixtureRpc(dispatch,rpc.changeDocumentDelivery,admin,observe)).body.delivery;
  assert.equal(unknown?.signatureState,SignatureState.UNKNOWN);
  assert.equal((await fixtureRpc(dispatch,rpc.changeDocumentDelivery,admin,observe)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.changeDocumentDelivery,admin,{
    ...observe,observation:{...observation,sequence:2n},precondition:pre(2n)
  })).status,409,"An external signature event cannot be re-ingested under a new CRM key");
  assert.equal((await fixtureRpcError(dispatch,rpc.changeDocumentDelivery,admin,{
    ...observe,observation:{...observation,eventReference:"signature-out-of-order-"+randomUUID(),sequence:1n},precondition:pre(2n)
  })).status,400,"Out-of-order signature events are rejected");
  assert.equal((await fixtureRpcError(dispatch,rpc.changeDocumentDelivery,admin,{
    ...observe,observation:{...observation,eventReference:"signature-wrong-signer-"+randomUUID(),signer:"attacker@example.test",sequence:2n},precondition:pre(2n)
  })).status,400,"Signature evidence must match the granted recipient");
  assert.equal((await fixtureRpcError(dispatch,rpc.changeDocumentDelivery,admin,{
    ...observe,observation:{...observation,eventReference:"signature-wrong-envelope-"+randomUUID(),envelopeReference:"fixture:other-envelope",sequence:2n},precondition:pre(2n)
  })).status,400,"Signature evidence must remain on the same envelope");
  const confirmedInput={...observe,observation:{...observation,state:SignatureState.CONFIRMED,eventReference:"signature-"+randomUUID(),sequence:2n},precondition:pre(2n)};
  const confirmed=(await fixtureRpc(dispatch,rpc.changeDocumentDelivery,admin,confirmedInput)).body.delivery;
  assert.equal(confirmed?.signatureState,SignatureState.CONFIRMED);
  assert.equal(confirmed?.observation?.origin,SignatureEvidenceOrigin.FIXTURE);
  assert.equal((await fixtureRpc(dispatch,rpc.changeDocumentDelivery,admin,confirmedInput)).body.receipt?.replayed,true);
  const buyerBrowser=await openBuyerDocumentBrowser(f,deliveryId,issued.version,initialFile.sha256,initialFile.filename,contentMarker,issued.note);
  try{
    const policyInput={documentId:winner.documentId,documentVersion:issued.version,retainUntilUnixMillis:BigInt(Date.now()+86400000),
      legalHold:true,quarantined:true,reason:"Synthetic quarantine",precondition:key()};
    const policyAuditBefore=Number((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",winner.documentId))[0]?.n);
    await sql("CREATE TRIGGER fixture_document_policy_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='documents.artifact_policy.set' BEGIN SELECT RAISE(ABORT,'FIXTURE_DOCUMENT_POLICY_ABORT'); END");
    try{
      assert.equal((await fixtureRpcError(dispatch,rpc.setDocumentArtifactPolicy,admin,policyInput)).status,503);
      assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_artifact_policy_events WHERE tenant=? AND document_id=?","tenant-a",winner.documentId))[0]?.n,0);
      assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",winner.documentId))[0]?.n),policyAuditBefore,
        "A failed policy update must preserve the document's pre-existing audit history");
    }finally{await sql("DROP TRIGGER fixture_document_policy_audit_abort");}
    const policy=(await fixtureRpc(dispatch,rpc.setDocumentArtifactPolicy,admin,policyInput)).body.policy;
    assert.ok(policy?.quarantined&&policy.legalHold);
    assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).status,404,
      "Quarantine blocks staff artifact reads as well as buyer reads");
    assert.deepEqual(await attachmentChoices(buyerSource.dealId),[]);
    assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,linkedDownload)).status,404);
    assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,freshAttachment())).status,404);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
      discoveryQuery:contentMarker,page:{pageSize:10}
    })).body.documents.map(document=>document.documentId),[],
      "Quarantined original content is not searched");
    const quarantinedDeliveryId="delivery-quarantined-"+randomUUID();
    assert.equal((await fixtureRpcError(dispatch,rpc.requestDocumentDelivery,admin,{
      ...requestDelivery,deliveryId:quarantinedDeliveryId,precondition:key()
    })).status,409,"A quarantined artifact cannot be opened for a new delivery");
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=?","tenant-a",quarantinedDeliveryId))[0]?.n,0);
    assert.equal((await fixtureRpc(dispatch,rpc.setDocumentArtifactPolicy,admin,policyInput)).body.receipt?.replayed,true);
    assert.equal((await fixtureRpc(dispatch,rpc.getDocumentArtifactPolicy,admin,{documentId:winner.documentId,receiptIdempotencyKey:policyInput.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
    assert.equal((await fixtureRpcError(dispatch,rpc.setDocumentArtifactPolicy,admin,{
      ...policyInput,retainUntilUnixMillis:BigInt(Date.now()+3600000),legalHold:false,quarantined:false,
      reason:"Cannot release a legal hold and shorten retention atomically",precondition:pre(1n)
    })).status,400,"An active legal hold cannot be released and shortened in one operation");
    assert.equal((await fixtureRpcError(scopedDispatch,rpc.getBuyerDocument,f.buyer,buyerRequest)).status,403);
    await buyerBrowser.reload(403);
    await fixtureRpc(dispatch,rpc.setDocumentArtifactPolicy,admin,{...policyInput,quarantined:false,reason:"Synthetic review",precondition:pre(1n)});
    assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body.sha256,initialFile.sha256);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
      discoveryQuery:contentMarker,page:{pageSize:10}
    })).body.documents.map(document=>document.documentId),[winner.documentId]);
    assert.equal((await fixtureRpc(dispatch,rpc.getBuyerDocument,f.buyer,buyerRequest,scoped)).body.artifact?.sha256,initialFile.sha256);
    await buyerBrowser.reload(200);
    assert.equal((await fixtureRpcError(dispatch,rpc.setDocumentArtifactPolicy,admin,{
      ...policyInput,retainUntilUnixMillis:BigInt(Date.now()+3600000),quarantined:false,
      reason:"Attempt to shorten legal-hold retention",precondition:pre(2n)
    })).status,400,"An active legal hold prevents retention from being shortened");
    // Release the hold without shortening its protected retention period;
    // only a subsequent, separate policy change may shorten the now-unheld record.
    await fixtureRpc(dispatch,rpc.setDocumentArtifactPolicy,admin,{
      ...policyInput,legalHold:false,quarantined:false,
      reason:"Legal hold released without shortening retention",precondition:pre(2n)
    });
    await fixtureRpc(dispatch,rpc.setDocumentArtifactPolicy,admin,{
      ...policyInput,retainUntilUnixMillis:BigInt(Date.now()-1000),legalHold:false,quarantined:false,
      reason:"Retention window expired after hold release",precondition:pre(3n)
    });
    assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).status,404,
      "Retention expiry blocks staff artifact reads as well as buyer reads");
    assert.deepEqual(await attachmentChoices(buyerSource.dealId),[]);
    assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,linkedDownload)).status,404);
    assert.equal((await fixtureRpcError(dispatch,interactions.createInteraction,admin,freshAttachment())).status,404);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
      discoveryQuery:contentMarker,page:{pageSize:10}
    })).body.documents.map(document=>document.documentId),[],
      "Expired original content is not searched");
    const expiredDeliveryId="delivery-expired-"+randomUUID();
    assert.equal((await fixtureRpcError(dispatch,rpc.requestDocumentDelivery,admin,{
      ...requestDelivery,deliveryId:expiredDeliveryId,precondition:key()
    })).status,409,"An expired artifact cannot be opened for a new delivery");
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=?","tenant-a",expiredDeliveryId))[0]?.n,0);
    assert.equal((await fixtureRpcError(scopedDispatch,rpc.getBuyerDocument,f.buyer,buyerRequest)).status,403);
    await buyerBrowser.reload(403);
    await fixtureRpc(dispatch,rpc.setDocumentArtifactPolicy,admin,{
      ...policyInput,retainUntilUnixMillis:BigInt(Date.now()+86400000),legalHold:false,quarantined:false,
      reason:"Retention extended after review",precondition:pre(4n)
    });
    assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body.sha256,initialFile.sha256);
    assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{
      discoveryQuery:contentMarker,page:{pageSize:10}
    })).body.documents.map(document=>document.documentId),[winner.documentId]);
    assert.equal((await fixtureRpc(dispatch,rpc.getBuyerDocument,f.buyer,buyerRequest,scoped)).body.artifact?.sha256,initialFile.sha256);
    await buyerBrowser.reload(200);
    await assert.rejects(sql("UPDATE crm_document_artifact_policy_events SET action='set' WHERE tenant=? AND document_id=?","tenant-a",winner.documentId));
    await assert.rejects(sql("DELETE FROM crm_document_artifact_policy_events WHERE tenant=? AND document_id=?","tenant-a",winner.documentId));
    await assert.rejects(sql("UPDATE crm_document_delivery_events SET action='request' WHERE tenant=? AND delivery_id=?","tenant-a",deliveryId));
    await assert.rejects(sql("DELETE FROM crm_document_delivery_events WHERE tenant=? AND delivery_id=?","tenant-a",deliveryId));
    await fixtureRpc(dispatch,rpc.changeDocumentDelivery,admin,{deliveryId,action:DocumentDeliveryAction.REVOKE,precondition:pre(3n)});
    await fixtureRpc(dispatch,rpc.changeDocumentDelivery,admin,{deliveryId:secondDeliveryId,action:DocumentDeliveryAction.REVOKE,precondition:pre(1n)});
    assert.equal((await fixtureRpcError(scopedDispatch,rpc.getBuyerDocument,f.buyer,buyerRequest)).status,403);
    await buyerBrowser.reload(403);
  }finally{await buyerBrowser.close();}
  console.log(JSON.stringify({event:"crm.document.circulation.native",result:"PASS",source_sha:f.sourceSha,exact_hash:true,wrong_subject:true,fixture_evidence:true,quarantine:true,revocation:true}));
  // A new template revision must not alter any issued byte.
  const publish2={template:{...template,revision:2n,title:marker+" v2",footer:"New footer"},precondition:pre(1n)};
  assert.equal((await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,publish2)).body.template?.revision,2n);
  const pinned=(await fixtureRpc(dispatch,rpc.getDocumentTemplate,viewer,{templateId:template.templateId,revision:1n})).body.template;
  assert.equal(pinned?.footer,template.footer);
  const latest=(await fixtureRpc(dispatch,rpc.getDocumentTemplate,viewer,{templateId:template.templateId,receiptIdempotencyKey:publish.precondition.idempotencyKey})).body;
  assert.equal(latest.template?.revision,2n);
  assert.equal(latest.confirmedMutation?.resourceVersion,1n);
  const templates=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listDocumentTemplates,viewer,{kind:DocumentKind.PAYMENT_REQUEST,page:{pageSize:1,pageToken}});
    return {items:body.templates,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.equal(templates.filter(t=>t.templateId===template.templateId).length,2);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body.sha256,initialFile.sha256);
  const voidInput={documentId:winner.documentId,reason:"Synthetic correction",precondition:pre(issued.version)};
  assert.equal((await fixtureRpcError(dispatch,rpc.voidDocument,viewer,voidInput)).status,403);
  const voided=(await fixtureRpc(dispatch,rpc.voidDocument,admin,voidInput)).body.document;
  assert.ok(voided&&voided.status===DocumentStatus.VOID);
  const historical=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body;
  assert.equal(historical.sha256,initialFile.sha256);
  assert.equal(historical.currentStatus,DocumentStatus.VOID);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,linkedDownload)).body.sha256,initialFile.sha256);
  console.log(JSON.stringify({event:"crm.wave10.c61-interaction-document",result:"PASS",source_sha:f.sourceSha,exact_hash:true,original_receipt:true,atomic_rollback:true,role_tenant:true,revoked_reader_and_author:true,quarantine:true,retention:true,historical_version:true}));
  const loser=candidates.find(c=>c.documentId!==winner.documentId);assert.ok(loser);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDocument,admin,loser)).status,409,"voided invoice requires a linked correction");
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getDocument,admin,{documentId:winner.documentId})).body.document,voided);
  const evidence=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:winner.documentId,receiptIdempotencyKey:winner.precondition.idempotencyKey})).body;
  assert.equal(evidence.document?.version,voided.version);
  assert.equal(evidence.confirmedMutation?.resourceVersion,issued.version);
  const history=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listDocumentHistory,viewer,{documentId:winner.documentId,page:{pageSize:1,pageToken}});
    return {items:body.events,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.equal(history.length,Number(voided.version));
  assert.equal(history.at(-1)?.action,"void");
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_receipts WHERE tenant=? AND resource_type='document' AND resource_id=?","tenant-a",winner.documentId))[0]?.n,Number(voided.version));
  // Document lifecycle and artifact policy are separate version streams
  // sharing the same audit subject. Require exactly one correlated audit
  // entry for each event in each stream, and no extra entries.
  const lifecycleAudit=await sql("SELECT e.version,COUNT(a.id) n FROM crm_document_events e LEFT JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.document_id AND a.request_id=e.request_id AND a.action='documents.document.'||e.action WHERE e.tenant=? AND e.document_id=? GROUP BY e.version ORDER BY e.version","tenant-a",winner.documentId);
  assert.deepEqual(lifecycleAudit,Array.from({length:Number(voided.version)},(_,i)=>({version:i+1,n:1})));
  const policyAudit=await sql("SELECT e.version,COUNT(a.id) n FROM crm_document_artifact_policy_events e LEFT JOIN crm_audit a ON a.tenant_id=e.tenant AND a.subject_id=e.document_id AND a.request_id=e.request_id AND a.action='documents.artifact_policy.set' WHERE e.tenant=? AND e.document_id=? GROUP BY e.version ORDER BY e.version","tenant-a",winner.documentId);
  assert.deepEqual(policyAudit,Array.from({length:5},(_,i)=>({version:i+1,n:1})));
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",winner.documentId))[0]?.n,Number(voided.version)+policyAudit.length);
  await assert.rejects(sql("UPDATE crm_document_events SET state='{}' WHERE tenant=? AND document_id=?","tenant-a",winner.documentId));
  await assert.rejects(sql("DELETE FROM crm_document_receipts WHERE tenant=? AND resource_id=?","tenant-a",winner.documentId));
  await assert.rejects(sql("INSERT INTO crm_document_receipts(tenant,key,digest,state,resource_type,resource_id,resource_version,original_request_id) VALUES(?,?,?,?,?,?,?,?)","tenant-a","fake-receipt-"+randomUUID(),"a".repeat(64),"{}","document","absent-document", "1","fake-request"));
  // Nullable sequence must never pass CHECK via SQL three-valued logic.
  await assert.rejects(sql("INSERT INTO crm_document_events(tenant,document_id,version,kind,status,account_id,source_id,source_version,template_id,template_revision,action,sequence,number,replaces_id,state,actor,request_id,idem_key,idem_digest,created_at_ms) SELECT tenant,document_id,version+1,kind,'issued',account_id,source_id,source_version,template_id,template_revision,'issue',NULL,'INV-00000000',replaces_id,json_set(state,'$.version',version+1,'$.status','issued','$.sequence',NULL,'$.number','INV-00000000','$.issued_at_ms',1,'$.issued_html','fake'),actor,'fake-sequence-request','fake-sequence-key',?,created_at_ms FROM crm_document_heads WHERE tenant=? AND document_id=?","a".repeat(64),"tenant-a",loser.documentId));

  // Cancellation releases an abandoned correction without issuing a number
  // or altering the voided original. All historical receipts remain.
  const abandonedId="doc-"+randomUUID();
  await fixtureRpc(dispatch,rpc.createDocument,admin,{...input,documentId:abandonedId,replacesDocumentId:winner.documentId,precondition:key()});
  const staleDiscovery=(await fixtureRpc(dispatch,rpc.listDocuments,viewer,{discoveryQuery:abandonedId})).body.documents[0];
  assert.ok(staleDiscovery&&staleDiscovery.documentId===abandonedId&&staleDiscovery.version===1n);
  const replacementAttempt={...input,documentId:"doc-"+randomUUID(),replacesDocumentId:winner.documentId,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,admin,replacementAttempt)).status,409);
  const cancel={documentId:abandonedId,reason:"Abandoned correction",precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelDocumentDraft,viewer,cancel)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelDocumentDraft,tenantB,cancel)).status,404);
  const cancelled=(await fixtureRpc(dispatch,rpc.cancelDocumentDraft,admin,cancel)).body.document;
  assert.equal(cancelled?.status,DocumentStatus.CANCELLED);
  assert.equal(cancelled?.number,undefined);
  assert.equal(cancelled?.cancelReason,cancel.reason);
  const linked=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{replacesDocumentId:winner.documentId,status:DocumentStatus.CANCELLED,page:{pageSize:10}});
  assert.deepEqual(linked.body.documents.map(d=>d.documentId),[abandonedId]);
  assert.equal((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{replacesDocumentId:winner.documentId,excludeCancelled:true,page:{pageSize:1}})).body.documents.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.cancelDocumentDraft,admin,cancel)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.cancelDocumentDraft,admin,{...cancel,reason:"Changed retry"})).status,409);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_document_events WHERE tenant=? AND document_id=?","tenant-a",abandonedId))[0]?.n,2);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDocument,admin,{documentId:abandonedId,precondition:pre(2n)})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.downloadDocument,viewer,{documentId:abandonedId,version:2n})).status,400);
  const second=(await fixtureRpc(dispatch,rpc.createDocument,admin,replacementAttempt)).body.document;
  assert.equal(second?.replacesDocumentId,winner.documentId);
  await fixtureRpc(dispatch,rpc.cancelDocumentDraft,admin,{documentId:replacementAttempt.documentId,reason:"Leave source for browser proof",precondition:pre(1n)});
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body.sha256,initialFile.sha256);

  const archive={template:{...template,revision:3n,archived:true},precondition:pre(2n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishDocumentTemplate,viewer,archive)).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,archive)).body.template?.archived,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,admin,{...input,documentId:"doc-"+randomUUID(),precondition:key()})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.editDocumentDraft,admin,{documentId:loser.documentId,note:"Archived template",precondition:pre(loser.precondition.expectedVersion)})).status,409);
  const latestTemplates=await fixtureRpc(dispatch,rpc.listDocumentTemplates,viewer,{kind:DocumentKind.PAYMENT_REQUEST,latestOnly:true,page:{pageSize:10}});
  assert.equal(latestTemplates.body.templates.find(t=>t.templateId===template.templateId)?.archived,true);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:winner.documentId,version:issued.version})).body.sha256,initialFile.sha256);
  const branding={logoPngBase64:"iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAAFklEQVR4nGMU9yphIAUwkaR6VAORAABR+ADl/Zjm2AAAAABJRU5ErkJggg==",accentColor:"174a74"};
  const restore={template:{...template,...branding,revision:4n,compactLayout:true},precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.publishDocumentTemplate,admin,{...restore,template:{...restore.template,logoPngBase64:"data:image/svg+xml,<svg/>"},precondition:pre(3n)})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.publishDocumentTemplate,admin,{...restore,template:{...restore.template,accentColor:"red;"},precondition:pre(3n)})).status,400);
  const restored=(await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,restore)).body.template;
  assert.ok(restored&&!restored.archived);
  assert.equal(restored.logoPngBase64,branding.logoPngBase64);
  assert.equal(restored.accentColor,branding.accentColor);
  const filtered=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{accountId,numberQuery:issued.number.toLowerCase(),newestFirst:true,issuedFromUnixMillis:issued.issuedAtUnixMillis,issuedUntilUnixMillis:issued.issuedAtUnixMillis+1n,page:{pageSize:1}});
  assert.equal(filtered.body.documents.length,1);
  assert.equal(filtered.body.documents[0]?.documentId,winner.documentId);
  // Discovery uses the document owner, not a filtered browser page or a mirror.
  const discoveryAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const discoveryReceipts=await sql("SELECT COUNT(*) n FROM crm_document_receipts WHERE tenant=?","tenant-a");
  const discoveryPages=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{discoveryQuery:marker.toLowerCase(),page:{pageSize:1,pageToken}});
    return {items:body.documents,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.ok(discoveryPages.length>1);
  assert.deepEqual(discoveryPages.map(d=>d.documentId),discoveryPages.map(d=>d.documentId).sort());
  assert.equal(new Set(discoveryPages.map(d=>d.documentId)).size,discoveryPages.length);
  assert.ok(discoveryPages.some(d=>d.documentId===abandonedId&&d.status===DocumentStatus.CANCELLED&&d.version===2n));
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,admin,{discoveryQuery:marker.toLowerCase(),page:{pageSize:25}})).body.documents,discoveryPages);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{discoveryQuery:abandonedId,status:DocumentStatus.CANCELLED})).body.documents.map(d=>d.documentId),[abandonedId]);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{discoveryQuery:issued.number})).body.documents.map(d=>d.documentId),[winner.documentId]);
  assert.equal((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{numberQuery:abandonedId})).body.documents.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.listDocuments,tenantB,{discoveryQuery:marker})).body.documents.length,0);
  for(const char of ["x","я","😀"]){
    assert.equal((await fixtureRpc(dispatch,rpc.listDocuments,viewer,{discoveryQuery:char.repeat(200)})).body.documents.length,0);
    assert.equal((await fixtureRpcError(dispatch,rpc.listDocuments,viewer,{discoveryQuery:char.repeat(201)})).status,400);
  }
  for(const discoveryQuery of ["bad\nquery","bad\u0085query"]){
    assert.equal((await fixtureRpcError(dispatch,rpc.listDocuments,viewer,{discoveryQuery})).status,400);
  }
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"),discoveryAudit);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_document_receipts WHERE tenant=?","tenant-a"),discoveryReceipts);

  const addendumTemplates=await fixtureRpc(dispatch,rpc.listDocumentTemplates,viewer,{kind:DocumentKind.CONTRACT_ADDENDUM,latestOnly:true,page:{pageSize:10}});
  const addendumTemplate=addendumTemplates.body.templates[0];assert.ok(addendumTemplate);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,admin,{documentId:"doc-"+randomUUID(),templateId:addendumTemplate.templateId,templateRevision:addendumTemplate.revision,source:{kind:DocumentSourceKind.CONTRACT,sourceId:contract.contractId,sourceVersion:contract.version,accountId},precondition:key()})).status,409);

  const cases=[
    {kind:DocumentKind.PROPOSAL,source:{kind:DocumentSourceKind.QUOTE,sourceId:quote.quoteId,sourceVersion:quote.version,accountId}},
    {kind:DocumentKind.ORDER,source:orderSource},
    {kind:DocumentKind.CONTRACT,source:{kind:DocumentSourceKind.CONTRACT,sourceId:contract.contractId,sourceVersion:contract.version,accountId}},
    {kind:DocumentKind.FULFILLMENT_ACT,source:orderSource},
  ];
  const issuedIds:string[]=[];
  const printContent=Array.from({length:85},(_,i)=>"Строка для проверки печати "+String(i+1)).join("\n");
  let staleContractDraft: string|undefined;
  for(const item of cases){
    const t={...template,templateId:"tpl-"+randomUUID(),kind:item.kind,title:marker+" "+String(item.kind),
      ...(item.kind===DocumentKind.FULFILLMENT_ACT?{...branding,introduction:printContent}:{})};
    await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,{template:t,precondition:key()});
    if(item.kind===DocumentKind.FULFILLMENT_ACT){
      const orders=await fixtureRpc(dispatch,OrderService.method.listOrders,viewer,{status:OrderStatus.CANCELLED,page:{pageSize:20}});
      const rejected=orders.body.orders.find(o=>o.accountId===accountId);
      assert.ok(rejected);
      assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,admin,{documentId:"doc-"+randomUUID(),templateId:t.templateId,templateRevision:1n,source:{...orderSource,sourceId:rejected.orderId,sourceVersion:rejected.version},precondition:key()})).status,409);
    }
    const documentId="doc-"+randomUUID();
    const internalNote=item.kind===DocumentKind.FULFILLMENT_ACT?"INTERNAL-ONLY-NOTE-"+randomUUID():"";
    await fixtureRpc(dispatch,rpc.createDocument,admin,{documentId,templateId:t.templateId,templateRevision:1n,source:item.source,...(item.kind===DocumentKind.FULFILLMENT_ACT?{note:internalNote}:{}),precondition:key()});
    issuedIds.push(documentId);
    if(item.kind===DocumentKind.CONTRACT){
      staleContractDraft="doc-"+randomUUID();
      await fixtureRpc(dispatch,rpc.createDocument,admin,{documentId:staleContractDraft,templateId:t.templateId,templateRevision:1n,source:item.source,precondition:key()});
    }
  }
  const simultaneous=await Promise.all(issuedIds.map(documentId=>fixtureRpcRace(dispatch,rpc.issueDocument,admin,{documentId,precondition:pre(1n)})));
  assert.ok(simultaneous.some(r=>r.status===200));
  for(let i=0;i<simultaneous.length;i++){
    const result=simultaneous[i],documentId=issuedIds[i];assert.ok(result&&documentId);
    if(result.status!==200){
      assert.equal(result.status,409);
      await fixtureRpc(dispatch,rpc.issueDocument,admin,{documentId,precondition:pre(1n)});
    }
    const current=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId})).body.document;
    assert.ok(current?.number&&current.status===DocumentStatus.ISSUED);
    assert.equal(current.totalMinor,current.template?.kind===DocumentKind.PROPOSAL?quote.calculation?.netAmount?.minorUnits:order.quoteCalculation?.netAmount?.minorUnits);
    const downloaded=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId,version:current.version})).body;
    assert.equal(downloaded.sha256,hash(downloaded.content));
    if(current.template?.kind===DocumentKind.FULFILLMENT_ACT){
      assert.ok(current.number.startsWith("ACT-"));
      assert.ok(current.sourceTerms.includes("Исполнение зарегистрировано в CRM оператором"));
      assert.ok(current.sourceTerms.includes("Источник (указан оператором)"));
      assert.ok(current.sourceTerms.includes("CRM не проверяет внешний источник"));
      const actHtml=Buffer.from(downloaded.content).toString("utf8");
      assert.ok(actHtml.includes("Не подтверждает внешнюю проверку"));
      assert.ok(!actHtml.includes(current.note),"Internal CRM notes must not enter a buyer-visible Fulfillment Act");
      const browser=await chromium.launch({headless:true});
      try{
        const page=await browser.newPage();
        await page.setContent(Buffer.from(downloaded.content).toString("utf8"));
        const image=page.getByRole("img",{name:"Логотип поставщика",exact:true});
        await image.waitFor();
        assert.equal(await image.evaluate(element=>(element as HTMLImageElement).naturalWidth),16);
        assert.equal(await page.locator("h1").evaluate(element=>getComputedStyle(element).color),"rgb(23, 74, 116)");
        const pdf=await page.pdf({preferCSSPageSize:true,printBackground:true});
        assert.equal(pdf.subarray(0,5).toString(),"%PDF-");
        assert.ok((pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)??[]).length>1);
      }finally{await browser.close();}
    }
  }
  // Reuse the subsequent Subscription fixture's real source termination,
  // rather than altering the contract twice or breaking its time intervals.
  const contractDocId=issuedIds[2];assert.ok(contractDocId&&staleContractDraft);
  const contractDoc=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:contractDocId})).body.document;assert.ok(contractDoc);
  const contractOriginal=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:contractDocId,version:contractDoc.version})).body;
  const list=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{accountId,kind:DocumentKind.PAYMENT_REQUEST,page:{pageSize:1,pageToken}});
    return {items:body.documents,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.equal(list.filter(d=>d.source?.sourceId===order.orderId).length,5);
  assert.equal(list.filter(d=>d.status===DocumentStatus.CANCELLED).length,3);
  assert.ok(list.some(d=>d.documentId===authorDocument.documentId&&d.version===2n&&d.status===DocumentStatus.CANCELLED));
  const sorted=await collectFixturePages(async pageToken=>{
    const {body}=await fixtureRpc(dispatch,rpc.listDocuments,viewer,{accountId,newestFirst:true,page:{pageSize:1,pageToken}});
    return {items:body.documents,nextPageToken:body.pageInfo?.nextPageToken};
  });
  assert.equal(new Set(sorted.map(d=>d.documentId)).size,sorted.length);
  assert.ok(sorted.every((d,i)=>i===0||(sorted[i-1]?.issuedAtUnixMillis??0n)>=(d.issuedAtUnixMillis??0n)));
  assert.equal((await fixtureRpc(dispatch,rpc.listDocuments,tenantB,{page:{pageSize:10}})).body.documents.length,0);
  assert.equal((await fixtureRpc(dispatch,rpc.listDocumentTemplates,tenantB,{page:{pageSize:10}})).body.templates.length,0);

  // A real source transition after creating a correction must not strand it.
  const proposalId=issuedIds[0];assert.ok(proposalId);
  const oldProposal=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:proposalId})).body.document;
  assert.ok(oldProposal?.template&&oldProposal.source);
  const oldProposalFile=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:proposalId,version:oldProposal.version})).body;
  // Capture preexisting commercial links and exercise the real planned
  // document correction while a governed canonical edge is active.
  const ir=IdentityResolutionService.method;
  const originalAccount=(await fixtureRpc(dispatch,AccountService.method.getAccount,viewer,{accountId})).body.account;
  const primaryId=originalAccount?.parties.find(member=>member.role===AccountPartyRole.PRIMARY)?.partyId;
  assert.ok(primaryId&&originalAccount);
  const primary=(await fixtureRpc(dispatch,PartyService.method.getParty,viewer,{partyId:primaryId})).body.party;
  assert.ok(primary);
  const aliasId="doc-review-party-"+randomUUID(),mergeId="doc-review-merge-"+randomUUID();
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId:aliasId,kind:primary.kind,
    displayName:"Independent document review fixture",precondition:key()});
  const originalDeal=(await fixtureRpc(dispatch,DealService.method.getDeal,viewer,{dealId:order.dealId})).body.deal;
  const originalOrder=(await fixtureRpc(dispatch,OrderService.method.getOrder,viewer,{orderId:order.orderId})).body.order;
  const originalContract=(await fixtureRpc(dispatch,ContractService.method.getContract,viewer,{contractId})).body.contract;
  assert.ok(originalDeal&&originalOrder&&originalContract?.asOf);
  // GetContract projects effective state at asOf; compare the complete
  // contract at the same owner-confirmed instant before and after unmerge.
  const contractAsOf=originalContract.asOf;
  await fixtureRpc(dispatch,ir.mergeParty,admin,{operationId:mergeId,sourcePartyId:aliasId,survivorPartyId:primaryId,
    sourcePartyVersion:1n,survivorPartyVersion:primary.version,reason:"manual_identity_review",precondition:key()});
  const originalMerge=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId:mergeId})).body;
  assert.equal(originalMerge.originalReferenceSnapshot?.scopeVersion,2);
  for(const kind of ["account_deal","account_order","account_contract","account_document"]){
    assert.ok(originalMerge.originalReferenceSnapshot?.references.some(row=>row.partyId===primaryId&&row.resourceKind===kind&&row.referenceCount>0n),kind);
  }
  assert.equal(originalMerge.linkReview?.links.length,0);
  await fixtureRpc(dispatch,rpc.voidDocument,admin,{documentId:proposalId,reason:"Synthetic source revision correction",precondition:pre(oldProposal.version)});
  const correctionId="doc-"+randomUUID();
  await fixtureRpc(dispatch,rpc.createDocument,admin,{documentId:correctionId,templateId:oldProposal.template.templateId,templateRevision:oldProposal.template.revision,source:oldProposal.source,replacesDocumentId:proposalId,precondition:key()});
  const now=Date.now();
  const accepted=(await fixtureRpc(dispatch,QuoteService.method.recordCustomerAcceptance,admin,{quoteId:quote.quoteId,source:"email",evidenceRef:"synthetic-"+randomUUID(),occurredAt:{seconds:BigInt(Math.floor(now/1000)),nanos:(now%1000)*1000000},precondition:pre(quote.version)})).body.quote;
  assert.ok(accepted&&accepted.version>quote.version);
  assert.deepEqual((await fixtureRpc(dispatch,QuoteService.method.getQuote,viewer,{quoteId:order.quoteId})).body.quote,buyerSource,
    "The independent proposal correction must not mutate the accepted buyer source");
  assert.equal((await fixtureRpcError(dispatch,rpc.issueDocument,admin,{documentId:correctionId,precondition:pre(1n)})).status,409);
  const revision={...oldProposal.template,revision:oldProposal.template.revision+1n,footer:"Updated proposal footer"};
  await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,{template:revision,precondition:pre(oldProposal.template.revision)});
  const refresh={documentId:correctionId,note:"Reviewed updated source",sourceVersion:accepted.version,templateId:revision.templateId,templateRevision:revision.revision,buyerDetails:{address:"Corrected address",registration:"Corrected registration"},precondition:pre(1n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.editDocumentDraft,viewer,refresh)).status,403);
  const refreshed=(await fixtureRpc(dispatch,rpc.editDocumentDraft,admin,refresh)).body.document;
  assert.ok(refreshed&&refreshed.version===2n&&refreshed.source?.sourceVersion===accepted.version);
  assert.equal(refreshed.template?.revision,revision.revision);
  assert.equal(refreshed.buyer?.address,"Corrected address");
  assert.equal((await fixtureRpc(dispatch,rpc.editDocumentDraft,admin,refresh)).body.receipt?.replayed,true);
  const priorDraft=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:correctionId,version:1n})).body.document;
  assert.equal(priorDraft?.source?.sourceVersion,quote.version);
  const corrected=(await fixtureRpc(dispatch,rpc.issueDocument,admin,{documentId:correctionId,precondition:pre(2n)})).body.document;
  assert.ok(corrected?.number&&corrected.status===DocumentStatus.ISSUED);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:proposalId,version:oldProposal.version})).body.sha256,oldProposalFile.sha256);
  const review=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId:mergeId})).body.linkReview;
  assert.ok(review?.complete&&!review.committed);
  for(const documentId of [proposalId,correctionId]){
    assert.ok(review.links.some(row=>row.kind===UnmergeLinkKind.ACCOUNT_DOCUMENT&&row.resourceId===documentId&&row.accountId===accountId&&row.partyId===primaryId));
  }
  const correctedFile=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:correctionId,version:corrected.version})).body;
  const beforeUndoAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a");
  const remediationBrowser=await chromium.launch({headless:true});
  try{
    const mobile=await remediationBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":admin},viewport:{width:390,height:844},isMobile:true});
    try{
      const page=await mobile.newPage();
      const route=f.base+"/#review?partyId="+encodeURIComponent(aliasId);
      await page.goto(route);
      const start=page.getByRole("button",{name:"Отменить объединение",exact:true});
      await start.waitFor();await start.click();
      const region=page.getByRole("region",{name:"Проверка новых исходных связей"});
      await region.getByRole("link",{name:"Документ "+correctionId,exact:true}).waitFor();
      const confirm=page.getByRole("button",{name:"Подтвердить разъединение",exact:true});
      assert.equal(await confirm.isDisabled(),true);
      await page.reload();await start.waitFor();await start.click();
      await region.getByRole("link",{name:"Документ "+correctionId,exact:true}).waitFor();
      assert.equal(await confirm.isDisabled(),true);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
      await region.getByLabel("Я проверил все перечисленные связи; сохранить исходную принадлежность записей.").check();
      const pending=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(ir.unmergeParty)&&response.request().method()==="POST");
      await confirm.click();assert.equal((await pending).status(),200);
      await page.getByText(/^Отменено:/).waitFor();
      await page.reload();await page.getByText(/^Отменено:/).waitFor();
      await page.getByRole("button",{name:"Снимок исходных ссылок",exact:true}).click();
      await page.getByRole("heading",{name:"Сохранённые связи при отмене объединения",exact:true}).waitFor();
      await page.getByRole("link",{name:"Документ "+correctionId,exact:true}).waitFor();
    }finally{await mobile.close();}
  }finally{await remediationBrowser.close();}
  const finalMerge=(await fixtureRpc(dispatch,ir.getMergeOperation,viewer,{operationId:mergeId})).body;
  assert.equal(finalMerge.operation?.active,false);
  assert.equal(finalMerge.linkReview?.committed,true);
  assert.deepEqual(finalMerge.linkReview?.links,review.links);
  assert.deepEqual(finalMerge.originalReferenceSnapshot,originalMerge.originalReferenceSnapshot);
  assert.deepEqual((await fixtureRpc(dispatch,AccountService.method.getAccount,viewer,{accountId})).body.account,originalAccount);
  assert.deepEqual((await fixtureRpc(dispatch,DealService.method.getDeal,viewer,{dealId:order.dealId})).body.deal,originalDeal);
  assert.deepEqual((await fixtureRpc(dispatch,OrderService.method.getOrder,viewer,{orderId:order.orderId})).body.order,originalOrder);
  assert.deepEqual((await fixtureRpc(dispatch,ContractService.method.getContract,viewer,{contractId,asOf:contractAsOf})).body.contract,originalContract);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:proposalId,version:oldProposal.version})).body.sha256,oldProposalFile.sha256);
  assert.equal((await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:correctionId,version:corrected.version})).body.sha256,correctedFile.sha256);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,Number(beforeUndoAudit[0]?.n)+1);
  console.log(JSON.stringify({event:"crm.native-w10c-commercial-unmerge",result:"PASS",old_document_bytes:true,new_document_bytes:true,
    account_deal_order_contract_unchanged:true,original_review_snapshot:true,mobile_confirmation_reload:true,one_unmerge_audit:true}));
  const actId=issuedIds[3];assert.ok(actId);
  await browserAcceptance(f,order,winner.documentId,template.title,actId);
  const discoveryBrowser=await chromium.launch({headless:true});
  try{
    const mobile=await discoveryBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":viewer},viewport:{width:390,height:844},isMobile:true});
    try{
      const page=await mobile.newPage();
      await page.goto(f.base+"/#search?"+new URLSearchParams({query:abandonedId}));
      const region=page.getByRole("region",{name:"Найденные документы"});
      const hit=region.getByRole("link",{name:marker,exact:true});
      await hit.waitFor();
      assert.ok((await region.innerText()).includes("Отменён"));
      assert.equal(await region.getByText("Synthetic customer address",{exact:true}).count(),0);
      await page.getByLabel("Источник поиска",{exact:true}).selectOption("documents");
      await hit.waitFor();
      await page.getByRole("region",{name:"Найденные статьи"}).waitFor({state:"hidden"});
      await hit.click();
      await page.getByRole("heading",{name:"Карточка документа "+abandonedId,exact:true}).waitFor();
      await page.reload();await page.getByRole("heading",{name:"Карточка документа "+abandonedId,exact:true}).waitFor();
      await page.goBack();await hit.waitFor();
      const previous="#documents?"+new URLSearchParams({documentId:staleDiscovery.documentId,version:String(staleDiscovery.version)});
      await page.goto(f.base+"/"+previous);
      await page.getByText("Текущий статус: Отменён · версия 2",{exact:true}).waitFor();
      await page.getByText("Черновик · версия 1 · Историческая версия",{exact:true}).waitFor();
      const other=await discoveryBrowser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":tenantB}});
      try{
        const denied=await other.newPage();await denied.goto(f.base+"/"+previous);
        await denied.getByRole("button",{name:"Повторить чтение",exact:true}).waitFor();
        assert.equal(await denied.getByRole("heading",{name:"Карточка документа "+abandonedId,exact:true}).count(),0);
      }finally{await other.close();}
    }finally{await mobile.close();}
  }finally{await discoveryBrowser.close();}
  const numbers=await sql("SELECT sequence,number FROM crm_document_events WHERE tenant=? AND action='issue' ORDER BY sequence","tenant-a");
  assert.equal(new Set(numbers.map(n=>n.number)).size,numbers.length);
  assert.deepEqual(numbers.map(n=>n.sequence),numbers.map((_,i)=>i+1));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.search-discovery.documents",result:"PASS",source_sha:f.sourceSha,
    number_id_title:true,deterministic_keyset:true,tenant_ab:true,viewer_admin_parity:true,
    unicode_bounds:true,no_read_audit_receipt:true,mobile_filter_open_back_reload:true,
    historical_version_current_cancellation:true}));
  console.log(JSON.stringify({event:"crm.documents.native",result:"PASS",source_sha:f.sourceSha,five_source_documents:true,template_history:true,atomic_audit_fault:true,number_race:true,receipt_recovery:true,viewer_and_tenant:true,immutable_html:true,browser_download:true,draft_cancellation:true,archive_restore:true,number_date_search:true,multipage_browser_pdf:true,direct_pdf_text_parity:true,template_preview:true}));
  return {contractId,sourceVersion:contract.version,contractDocId,documentVersion:contractDoc.version,sha256:contractOriginal.sha256,staleContractDraft,legacyPaymentDocumentId:winner.documentId};
}

async function openBuyerDocumentBrowser(
  f:Fixture,deliveryId:string,documentVersion:bigint,sha256:string,filename:string,contentMarker:string,internalNote:string
):Promise<{reload:(status:number)=>Promise<void>;close:()=>Promise<void>}>{
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({
      extraHTTPHeaders:{"cf-access-jwt-assertion":f.buyer},timezoneId:"UTC",viewport:{width:390,height:844}
    });
    const page=await context.newPage();
    const route=f.base+"#buyer-document/"+encodeURIComponent(deliveryId)+"/"+documentVersion.toString();
    const waitRead=()=>page.waitForResponse(response=>
      response.url().endsWith(fixtureRpcPath(DocumentService.method.getBuyerDocument))&&response.request().method()==="POST");
    const initial=waitRead();
    await page.goto(route);
    const response=await initial;
    assert.equal(response.status(),200);
    assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
    await page.getByRole("heading",{name:"Коммерческий документ",exact:true}).waitFor();
    await page.getByText("SHA-256: "+sha256,{exact:true}).waitFor();
    await page.getByText("Тестовое свидетельство, не реальная подпись.",{exact:true}).waitFor();
    const preview=await page.frameLocator('iframe[title="Предпросмотр документа"]').locator("body").innerText();
    assert.ok(preview.includes(contentMarker));
    assert.ok(!preview.includes(internalNote));
    const pendingRead=waitRead();
    const pendingDownload=page.waitForEvent("download");
    await page.getByRole("button",{name:"Скачать оригинал HTML",exact:true}).click();
    assert.equal((await pendingRead).status(),200);
    const download=await pendingDownload;
    assert.equal(download.suggestedFilename(),filename);
    const reload=async(status:number)=>{
      const pending=waitRead();
      await page.reload();
      const result=await pending;
      assert.equal(result.status(),status);
      if(status===200){
        assert.equal(result.headers()["x-crm-source-sha"],f.sourceSha);
        await page.getByText("SHA-256: "+sha256,{exact:true}).waitFor();
      }else{
        assert.equal(await page.getByText("SHA-256: "+sha256,{exact:true}).count(),0);
      }
    };
    return {reload,close:async()=>{await context.close();await browser.close();}};
  }catch(error){await browser.close();throw error;}
}

export async function verifyDocumentAddendum(f:Fixture,contractId:string){
  const {dispatch,admin,viewer,tenantB}=f;
  const contract=(await fixtureRpc(dispatch,ContractService.method.getContract,viewer,{contractId})).body.contract;
  assert.ok(contract?.execution&&contract.revisions.length>=2&&contract.source?.accountId);
  const template={templateId:"tpl-"+randomUUID(),revision:1n,kind:DocumentKind.CONTRACT_ADDENDUM,
    title:"QA additional agreement",issuer:{name:"Synthetic supplier"},introduction:"Recorded amendment"};
  await fixtureRpc(dispatch,rpc.publishDocumentTemplate,admin,{template,precondition:key()});
  const documentId="doc-"+randomUUID();
  const input={documentId,templateId:template.templateId,templateRevision:1n,
    source:{kind:DocumentSourceKind.CONTRACT,sourceId:contractId,sourceVersion:contract.version,accountId:contract.source.accountId},precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,viewer,input)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.createDocument,tenantB,input)).status,404);
  const draft=(await fixtureRpc(dispatch,rpc.createDocument,admin,input)).body.document;
  assert.ok(draft&&draft.sourceTerms.includes("Предыдущие условия"));
  assert.ok(draft.sourceTerms.includes(contract.revisions.at(-1)?.terms?.terms??"missing terms"));
  const issued=(await fixtureRpc(dispatch,rpc.issueDocument,admin,{documentId,precondition:pre(1n)})).body.document;
  assert.ok(issued&&issued.number?.startsWith("ADD-"));
  const file=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId,version:issued.version})).body;
  assert.ok(Buffer.from(file.content).toString("utf8").includes("не подтверждает подписание"));
  return {documentId,version:issued.version,sha256:file.sha256};
}

export async function verifyDocumentSourceChange(f:Fixture,proof:Awaited<ReturnType<typeof verifyDocuments>>){
  const current=(await fixtureRpc(f.dispatch,ContractService.method.getContract,f.viewer,{contractId:proof.contractId})).body.contract;
  assert.ok(current?.termination&&current.version>proof.sourceVersion);
  assert.equal((await fixtureRpcError(f.dispatch,rpc.issueDocument,f.admin,{documentId:proof.staleContractDraft,precondition:pre(1n)})).status,409);
  const stale=(await fixtureRpc(f.dispatch,rpc.getDocument,f.viewer,{documentId:proof.staleContractDraft})).body.document;
  assert.equal(stale?.version,1n);
  assert.equal(stale?.status,DocumentStatus.DRAFT);
  const cancelled=(await fixtureRpc(f.dispatch,rpc.cancelDocumentDraft,f.admin,{documentId:proof.staleContractDraft,reason:"Terminated source",precondition:pre(1n)})).body.document;
  assert.equal(cancelled?.status,DocumentStatus.CANCELLED);
  const preserved=(await fixtureRpc(f.dispatch,rpc.downloadDocument,f.viewer,{documentId:proof.contractDocId,version:proof.documentVersion})).body;
  assert.equal(preserved.sha256,proof.sha256);
  console.log(JSON.stringify({event:"crm.documents.source-change",result:"PASS",source_sha:f.sourceSha,stale_draft_rejected:true,issued_bytes_preserved:true}));
}

// Independently parse the actual application download, not Chromium's print output.
async function assertDirectPdf(page:Page,expectedText:string[],multipage=false){
  const pending=page.waitForEvent("download");
  await page.getByRole("button",{name:"Скачать PDF",exact:true}).click();
  const downloaded=await pending;
  assert.ok(downloaded.suggestedFilename().endsWith(".pdf"));
  const path=await downloaded.path();assert.ok(path);
  const bytes=readFileSync(path);
  assert.equal(bytes.subarray(0,5).toString(),"%PDF-");
  const loading=readPdf({data:Uint8Array.from(bytes),useSystemFonts:false});
  try{
    const pdf=await loading.promise;
    if(multipage)assert.ok(pdf.numPages>1,"direct PDF should span multiple pages");
    const fragments:string[]=[];
    for(let i=1;i<=pdf.numPages;i++){
      const text=await (await pdf.getPage(i)).getTextContent();
      for(const item of text.items)if("str" in item)fragments.push(item.str);
    }
    const normalized=(value:string)=>value.normalize("NFC").replace(/\s+/gu,"");
    const actual=normalized(fragments.join(""));
    for(const value of expectedText)if(normalized(value))assert.ok(actual.includes(normalized(value)),"PDF text differs: "+value.slice(0,100));
  }finally{await loading.destroy();}
}

async function browserAcceptance(f:Fixture,order:Order,voidedId:string,templateTitle:string,actId:string){
  const browser=await chromium.launch({headless:true});
  const route=f.base+"/#documents?"+new URLSearchParams({accountId:f.accountId,sourceKind:"order",sourceId:order.orderId}).toString();
  let replacementId="";
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.admin},timezoneId:"UTC",acceptDownloads:true});
    try{
      const page=await context.newPage();
      await page.goto(route);
      await page.getByRole("heading",{name:"Документы",exact:true}).waitFor();
      await page.getByRole("button",{name:"Новый шаблон",exact:true}).click();
      await page.getByLabel("Название шаблона",{exact:true}).fill("Тест предпросмотра");
      await page.getByLabel("Наименование поставщика",{exact:true}).fill("Поставщик предпросмотра");
      const sample=page.getByRole("region",{name:"Образец оформления документа"});
      await sample.getByText("Тест предпросмотра · Черновик",{exact:true}).waitFor();
      await sample.getByText("Поставщик предпросмотра",{exact:true}).waitFor();
      await page.getByRole("form",{name:"Шаблон документа"}).getByRole("button",{name:"Отмена",exact:true}).click();
      const picker=page.getByRole("combobox",{name:"Выбор источника документа",exact:true});
      await picker.waitFor();
      assert.equal(await picker.inputValue(),order.orderId);
      await page.getByRole("button",{name:"Открыть документ "+voidedId,exact:true}).click();
      await page.getByRole("button",{name:"Создать исправление",exact:true}).click();
      await page.getByText("Исправляет аннулированный документ "+voidedId,{exact:true}).waitFor();
      const response=page.waitForResponse(r=>r.url().endsWith(fixtureRpcPath(rpc.createDocument))&&r.request().method()==="POST");
      await page.getByRole("button",{name:"Создать черновик документа",exact:true}).click();
      const created=await response;
      assert.equal(created.status(),200);
      assert.equal(created.headers()["x-crm-source-sha"],f.sourceSha);
      const rows=await f.sql("SELECT document_id FROM crm_document_heads WHERE tenant=? AND replaces_id=? AND status<>'cancelled'","tenant-a",voidedId);
      assert.equal(rows.length,1);
      replacementId=String(rows[0]?.document_id??"");assert.ok(replacementId);
      await page.getByRole("heading",{name:"Карточка документа "+replacementId,exact:true}).waitFor();
      await page.getByLabel("Изменить внутреннее примечание",{exact:true}).fill("Unsaved browser revision");
      assert.equal(await page.getByRole("button",{name:"Выпустить документ",exact:true}).isEnabled(),false);
      assert.equal(await page.getByRole("button",{name:"Подготовить документ к скачиванию",exact:true}).isEnabled(),false);
      await page.getByLabel("Изменить внутреннее примечание",{exact:true}).fill("Initial note");
      // Restore the exact persisted note, which may have been edited in the race.
      const savedNote=(await fixtureRpc(f.dispatch,rpc.getDocument,f.viewer,{documentId:replacementId})).body.document?.note??"";
      await page.getByLabel("Изменить внутреннее примечание",{exact:true}).fill(savedNote);
      const issuePath="**"+fixtureRpcPath(rpc.issueDocument);
      const requests:string[]=[];
      await page.route(issuePath,async intercepted=>{
        const reply=await intercepted.fetch();
        assert.equal(reply.status(),200);
        requests.push(reply.headers()["x-request-id"]??"");
        await intercepted.abort("failed");
      });
      await page.getByRole("button",{name:"Выпустить документ",exact:true}).click();
      await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
      page.once("dialog",dialog=>void dialog.accept());
      await page.reload();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByRole("heading",{name:/Сохранено ранее\. Подтверждение найдено/}).waitFor();
      assert.equal(requests.length,1);
      assert.ok(requests[0]);
      await page.unroute(issuePath);
      await page.getByRole("button",{name:"Подготовить документ к скачиванию",exact:true}).click();
      const link=page.getByRole("link",{name:"Скачать HTML",exact:true});
      await link.waitFor();
      const pending=page.waitForEvent("download");
      await link.click();
      const download=await pending;
      const path=await download.path();assert.ok(path);
      const bytes=readFileSync(path);
      assert.ok(bytes.toString("utf8").includes(templateTitle));
      const original=(await f.sql("SELECT version FROM crm_document_heads WHERE tenant=? AND document_id=?","tenant-a",replacementId))[0];
      assert.ok(typeof original?.version==="number");
      const expected=(await fixtureRpc(f.dispatch,rpc.downloadDocument,f.viewer,{documentId:replacementId,version:BigInt(original.version)})).body;
      assert.equal(hash(bytes),expected.sha256);
      const printLink=page.getByRole("link",{name:"Открыть для печати / PDF",exact:true});
      await printLink.waitFor();
      const popupEvent=context.waitForEvent("page");
      await printLink.click();
      const printable=await popupEvent;
      await printable.getByRole("heading",{name:"Счёт на оплату",exact:true}).waitFor();
      const pdf=await printable.pdf({preferCSSPageSize:true,printBackground:true});
      assert.equal(pdf.subarray(0,5).toString(),"%PDF-");
      assert.ok(pdf.length>1000);
      const expectedText=await printable.locator("body > h1, body > h2, body > p, table th, table td").allTextContents();
      await printable.close();
      await assertDirectPdf(page,expectedText);
      const act=(await fixtureRpc(f.dispatch,rpc.getDocument,f.viewer,{documentId:actId})).body.document;
      assert.ok(act?.number);
      const actOriginal=(await fixtureRpc(f.dispatch,rpc.downloadDocument,f.viewer,{documentId:actId,version:act.version})).body;
      await page.getByRole("button",{name:"Открыть документ "+actId,exact:true}).click();
      // Opening a different document is asynchronous. Do not prepare the previously selected invoice.
      await page.getByRole("heading",{name:"Карточка документа "+act.number,exact:true}).waitFor();
      await page.getByRole("button",{name:"Подготовить документ к скачиванию",exact:true}).click();
      await page.getByText("SHA-256: "+actOriginal.sha256,{exact:true}).waitFor();
      await page.getByRole("button",{name:"Скачать PDF",exact:true}).waitFor();
      await assertDirectPdf(page,["Акт исполнения заказа","Строка для проверки печати 1","Строка для проверки печати 85","Итого:"],true);
    }finally{await context.close();}
    const viewer=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.viewer},timezoneId:"UTC"});
    try{
      const page=await viewer.newPage();
      await page.goto(route);
      await page.getByRole("button",{name:"Открыть документ "+replacementId,exact:true}).click();
      await page.getByRole("button",{name:"Подготовить документ к скачиванию",exact:true}).waitFor();
      assert.equal(await page.getByRole("button",{name:"Новый шаблон",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Создать черновик документа",exact:true}).count(),0);
      assert.equal(await page.getByRole("button",{name:"Аннулировать документ",exact:true}).count(),0);
      await page.getByRole("button",{name:"Подготовить документ к скачиванию",exact:true}).click();
      await page.getByRole("link",{name:"Скачать HTML",exact:true}).waitFor();
      await assertDirectPdf(page,["Счёт на оплату",templateTitle]);
    }finally{await viewer.close();}
  }finally{await browser.close();}
}

export async function verifyDocumentWorkflow({dispatch,sql,admin,viewer,tenantB,sourceSha,runScheduled}:Pick<Fixture,"dispatch"|"sql"|"admin"|"viewer"|"tenantB"|"sourceSha">&{runScheduled:(offsetMs?:number)=>Promise<void>},documentId:string){
  const automation=AutomationService.method;
  const source=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId})).body.document;
  assert.ok(source?.template&&source.source);
  const target={accountId:source.source.accountId,templateId:source.template.templateId,
    templateRevision:source.template.revision,sourceId:source.source.sourceId,sourceVersion:source.source.sourceVersion};
  const rule={ruleId:"workflow-document-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,
    omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
    scheduleAccountId:target.accountId,scheduleStartMillis:BigInt(Date.now()+120000),scheduleIntervalSeconds:0n,
    draftActions:[{kind:AutomationActionKind.CREATE_DOCUMENT,key:"document",subject:"",dependsOn:[],createDocument:target}]};
  const count=()=>sql("SELECT COUNT(*) n FROM crm_document_events WHERE tenant=? AND actor='service:crm-automation'","tenant-a");
  const before=await count();
  assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...rule,precondition:key()})).status,403);
  const stale={...rule,draftActions:[{...rule.draftActions[0]!,createDocument:{...target,sourceVersion:target.sourceVersion+1n}}]};
  assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...stale,precondition:key()})).status>=400);
  const published=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:key()})).body.rule;
  assert.equal(published?.draftActions[0]?.createDocument?.sourceVersion,target.sourceVersion);
  const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:rule.ruleId,version:1n,scheduleOccurrenceMillis:rule.scheduleStartMillis})).body;
  assert.equal(preview.hypotheticalEffects.length,1);
  assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.documents.v2.DocumentService/CreateDocument");
  assert.deepEqual(await count(),before);
  await runScheduled(180001);await runScheduled(180001);
  const run=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:rule.ruleId,page:{pageSize:10}})).body.runs[0];
  assert.equal(run?.status,AutomationRunStatus.COMMITTED);
  const effect=run?.actionEvidence[0];
  assert.ok(effect?.confirmedRequestId);
  assert.equal(effect.kind,AutomationActionKind.CREATE_DOCUMENT);
  assert.equal(effect.resourceId,effect.taskId);
  const result=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:effect.resourceId,receiptIdempotencyKey:effect.taskId})).body;
  assert.equal(result.document?.status,DocumentStatus.DRAFT);
  assert.equal(result.document?.version,1n);
  assert.equal(result.document?.template?.revision,target.templateRevision);
  assert.equal(result.document?.source?.sourceVersion,target.sourceVersion);
  assert.equal(result.confirmedMutation?.originalRequestId,effect.confirmedRequestId);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_document_events WHERE tenant=? AND document_id=? AND actor='service:crm-automation' AND request_id=?","tenant-a",effect.resourceId,effect.confirmedRequestId),[{n:1}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",effect.resourceId),[{n:0}]);
  assert.equal((await fixtureRpcError(dispatch,rpc.getDocument,tenantB,{documentId:effect.resourceId})).status,404);
  const after=await count();
  await runScheduled(180001);
  assert.deepEqual(await count(),after);
  await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:pre(1n)});
  // P223/P227: the same original document operation participates in the
  // existing graph between two ordinary Task owner operations.
  const mixedRule={...rule,ruleId:"workflow-document-graph-"+randomUUID(),scheduleStartMillis:BigInt(Date.now()+120000),dueAfterSeconds:3600n,
    draftActions:[
      {kind:AutomationActionKind.CREATE_TASK,key:"review",subject:"Review generated document",dependsOn:["document"],dueAfterSeconds:3600n},
      {kind:AutomationActionKind.CREATE_DOCUMENT,key:"document",subject:"",dependsOn:["prepare"],createDocument:target},
      {kind:AutomationActionKind.CREATE_TASK,key:"prepare",subject:"Prepare document context",dependsOn:[],dueAfterSeconds:3600n},
    ]};
  const mixedBefore=await count();
  const mixedPublished=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...mixedRule,precondition:key()})).body.rule;
  assert.deepEqual(mixedPublished?.draftActions.map(node=>node.key),["prepare","document","review"]);
  const mixedPreview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:mixedRule.ruleId,version:1n,scheduleOccurrenceMillis:mixedRule.scheduleStartMillis})).body;
  assert.equal(mixedPreview.hypotheticalEffects.length,3);
  const [prepare,document,review]=mixedPreview.hypotheticalEffects;
  assert.ok(prepare&&document&&review);
  assert.equal(document.capabilityMethod,"crm.documents.v2.DocumentService/CreateDocument");
  assert.deepEqual(await count(),mixedBefore);
  const taskCount=(id:string)=>sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",id);
  const documentEvents=()=>sql("SELECT version,request_id,idem_key FROM crm_document_events WHERE tenant=? AND document_id=? ORDER BY version","tenant-a",document.resourceId);
  assert.deepEqual(await taskCount(prepare.taskId),[{n:0}]);
  assert.deepEqual(await taskCount(review.taskId),[{n:0}]);
  assert.deepEqual(await documentEvents(),[]);
  const readMixed=async():Promise<AutomationRun|undefined>=>(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:mixedRule.ruleId,page:{pageSize:10}})).body.runs[0];
  // Lose confirmation after the Documents owner commits: the successor
  // must not be admitted merely because an unconfirmed receipt exists.
  await sql("CREATE TRIGGER fixture_fail_document_graph_confirmation BEFORE INSERT ON crm_activity_automation_action_confirmations WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs r ON r.tenant=i.tenant AND r.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number AND i.action_kind='create_document' AND r.rule_id='"+mixedRule.ruleId+"') BEGIN SELECT RAISE(ABORT,'fixture document graph confirmation unavailable'); END");
  let originalDocumentRequest="";
  try{
    await runScheduled(180001);
    const pending=await readMixed();
    assert.equal(pending?.status,AutomationRunStatus.PENDING);
    assert.ok(pending?.actionEvidence[0]?.confirmedRequestId);
    assert.equal(pending?.actionEvidence[1]?.receiptObserved,true);
    assert.equal(pending?.actionEvidence[1]?.confirmedRequestId,"");
    assert.equal(pending?.actionEvidence[2]?.attemptCount,0n);
    assert.deepEqual(await sql("SELECT lease_until_unix_millis FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?","tenant-a",mixedRule.ruleId),[{lease_until_unix_millis:0}]);
    assert.deepEqual(await taskCount(prepare.taskId),[{n:1}]);
    assert.deepEqual(await taskCount(review.taskId),[{n:0}]);
    const originalRows=await documentEvents();
    assert.equal(originalRows.length,1);
    originalDocumentRequest=String(originalRows[0]!.request_id);
    assert.equal(originalRows[0]?.idem_key,document.taskId);
  }finally{await sql("DROP TRIGGER fixture_fail_document_graph_confirmation");}
  await runScheduled(180001);await runScheduled(180001);
  const mixedRun=await readMixed();
  assert.equal(mixedRun?.status,AutomationRunStatus.COMMITTED);
  assert.deepEqual(mixedRun?.actionEvidence.map(node=>node.taskId),[prepare.taskId,document.taskId,review.taskId]);
  assert.deepEqual(mixedRun?.actionEvidence.map(node=>node.dependsOnTaskIds),[[],[prepare.taskId],[document.taskId]]);
  assert.equal(mixedRun?.actionEvidence[1]?.confirmedRequestId,originalDocumentRequest);
  assert.ok(mixedRun?.actionEvidence[2]?.confirmedRequestId);
  const mixedDocument=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:document.resourceId,receiptIdempotencyKey:document.taskId})).body;
  assert.equal(mixedDocument.confirmedMutation?.originalRequestId,originalDocumentRequest);
  assert.equal(mixedDocument.document?.status,DocumentStatus.DRAFT);
  assert.deepEqual(await taskCount(document.taskId),[{n:0}]);
  assert.deepEqual(await taskCount(review.taskId),[{n:1}]);
  const mixedHistory=await documentEvents();
  await runScheduled(180001);
  assert.deepEqual(await documentEvents(),mixedHistory);
  assert.deepEqual(await taskCount(prepare.taskId),[{n:1}]);
  assert.deepEqual(await taskCount(review.taskId),[{n:1}]);
  await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...mixedRule,enabled:false,precondition:pre(1n)});
  console.log(JSON.stringify({event:"crm.wave10.p223-p227-document-graph",result:"PASS",source_sha:sourceSha,typed_owner_chain:true,simulation_no_write:true,missing_confirmation_blocks_successor:true,original_document_receipt:true,no_duplicate_effects:true}));
  type Target={accountId:string;documentId:string;documentVersion:bigint;originalReceiptKey:string;reason:string};
  async function mutate(kind:AutomationActionKind,changeDocument:Target,status:DocumentStatus,method:string):Promise<AutomationActionEvidence>{
    const lifecycleRule={...rule,ruleId:"workflow-document-lifecycle-"+randomUUID(),scheduleAccountId:changeDocument.accountId,
      scheduleStartMillis:BigInt(Date.now()+120000),draftActions:[{kind,key:"change-document",subject:"",dependsOn:[],changeDocument}]};
    const history=()=>sql("SELECT version,action,request_id,idem_key,actor,state FROM crm_document_events WHERE tenant=? AND document_id=? ORDER BY version","tenant-a",changeDocument.documentId);
    const original=await history();
    const wrong={...lifecycleRule,draftActions:[{...lifecycleRule.draftActions[0]!,changeDocument:{...changeDocument,originalReceiptKey:"missing-"+randomUUID()}}]};
    assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...lifecycleRule,precondition:key()})).status,403);
    assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...wrong,precondition:key()})).status>=400);
    const staleRevision={...lifecycleRule,draftActions:[{...lifecycleRule.draftActions[0]!,changeDocument:{...changeDocument,documentVersion:changeDocument.documentVersion+1n}}]};
    assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...staleRevision,precondition:key()})).status>=400);
    // Keep cancellation/void standalone coverage and exercise issuance in
    // the same typed graph as an ordinary follow-up, after its owner receipt.
    const composed=kind===AutomationActionKind.ISSUE_DOCUMENT;
    const publishedRule=composed?{...lifecycleRule,dueAfterSeconds:3600n,draftActions:[
      {kind:AutomationActionKind.CREATE_TASK,key:"review-issued",subject:"Review issued commercial document",dependsOn:["change-document"],dueAfterSeconds:3600n},
      ...lifecycleRule.draftActions,
    ]}:lifecycleRule;
    const duplicate={...lifecycleRule,draftActions:[
      ...lifecycleRule.draftActions,{...lifecycleRule.draftActions[0]!,key:"duplicate",dependsOn:["change-document"]},
    ]};
    assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...duplicate,precondition:key()})).status>=400);
    const saved=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...publishedRule,precondition:key()})).body.rule;
    assert.equal(saved?.draftActions[0]?.changeDocument?.originalReceiptKey,changeDocument.originalReceiptKey);
    const plan=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:lifecycleRule.ruleId,version:1n,scheduleOccurrenceMillis:lifecycleRule.scheduleStartMillis})).body;
    assert.equal(plan.hypotheticalEffects.length,composed?2:1);
    assert.equal(plan.hypotheticalEffects[0]?.capabilityMethod,"crm.documents.v2.DocumentService/"+method);
    assert.equal(plan.hypotheticalEffects[0]?.expectedResourceVersion,changeDocument.documentVersion);
    assert.deepEqual(await history(),original);
    const successor=plan.hypotheticalEffects[1];
    if(successor){
      assert.deepEqual(successor.dependsOnTaskIds,[plan.hypotheticalEffects[0]!.taskId]);
      assert.deepEqual(await taskCount(successor.taskId),[{n:0}]);
    }
    await runScheduled(180001);await runScheduled(180001);
    const completed:AutomationRun|undefined=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:lifecycleRule.ruleId,page:{pageSize:10}})).body.runs[0];
    assert.equal(completed?.status,AutomationRunStatus.COMMITTED,JSON.stringify(completed,(_key,value)=>typeof value==="bigint"?value.toString():value));
    const action=completed?.actionEvidence[0];
    assert.ok(action?.confirmedRequestId);
    assert.equal(action.kind,kind);
    assert.equal(action.resourceId,changeDocument.documentId);
    assert.notEqual(action.taskId,action.resourceId);
    assert.equal(action.changeDocument?.originalReceiptKey,changeDocument.originalReceiptKey);
    const confirmed:GetDocumentResponse=(await fixtureRpc(dispatch,rpc.getDocument,viewer,{documentId:action.resourceId,receiptIdempotencyKey:action.taskId})).body;
    assert.equal(confirmed.document?.status,status);
    assert.equal(confirmed.document?.version,changeDocument.documentVersion+1n);
    assert.equal(confirmed.confirmedMutation?.originalRequestId,action.confirmedRequestId);
    assert.equal(confirmed.confirmedMutation?.resourceVersion,changeDocument.documentVersion+1n);
    const changed=await history();
    assert.equal(changed.length,original.length+1);
    assert.equal(changed.at(-1)?.actor,"service:crm-automation");
    assert.equal(changed.at(-1)?.idem_key,action.taskId);
    assert.equal(changed.at(-1)?.request_id,action.confirmedRequestId);
    assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",action.taskId),[{n:0}]);
    await runScheduled(180001);
    assert.deepEqual(await history(),changed);
    if(successor){
      assert.equal(completed?.actionEvidence[1]?.taskId,successor.taskId);
      assert.ok(completed?.actionEvidence[1]?.confirmedRequestId);
      assert.deepEqual(await taskCount(successor.taskId),[{n:1}]);
    }
    await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...publishedRule,enabled:false,precondition:pre(1n)});
    return action;
  }
  await mutate(AutomationActionKind.CANCEL_DOCUMENT_DRAFT,{accountId:target.accountId,documentId:effect.resourceId,
    documentVersion:1n,originalReceiptKey:effect.taskId,reason:"Compensate exact Workflow creation"},DocumentStatus.CANCELLED,"CancelDocumentDraft");
  // Use another current original Order source that has no issued/void Order
  // document. Do not void the payment document used by financial-lineage tests.
  const available=(await sql("SELECT c.source_id,CAST(c.source_version AS TEXT) source_version,c.account_id,t.template_id,CAST(t.revision AS TEXT) template_revision FROM crm_document_current_sources c JOIN crm_account_records a ON a.tenant=c.tenant AND a.id=c.account_id JOIN crm_document_templates t ON t.tenant=c.tenant AND t.kind='order' WHERE c.tenant=? AND c.source_kind='order' AND json_extract(a.state,'$.status')='active' AND t.revision=(SELECT MAX(x.revision) FROM crm_document_templates x WHERE x.tenant=t.tenant AND x.template_id=t.template_id) AND COALESCE(json_extract(t.state,'$.archived'),0)=0 AND NOT EXISTS(SELECT 1 FROM crm_document_heads d WHERE d.tenant=c.tenant AND d.kind='order' AND d.source_id=c.source_id AND d.status IN ('issued','void')) ORDER BY c.source_id,t.template_id LIMIT 1","tenant-a"))[0];
  assert.ok(available,"native Order fixture for Workflow issuance");
  const issueDraftId="workflow-issue-"+randomUUID(),issueDraftKey=key();
  const issueDraft=(await fixtureRpc(dispatch,rpc.createDocument,admin,{documentId:issueDraftId,templateId:String(available.template_id),
    templateRevision:BigInt(String(available.template_revision)),source:{kind:DocumentSourceKind.ORDER,sourceId:String(available.source_id),
      sourceVersion:BigInt(String(available.source_version)),accountId:String(available.account_id)},precondition:issueDraftKey})).body;
  assert.equal(issueDraft.document?.version,1n);
  const issueTarget={accountId:String(available.account_id),documentId:issueDraftId,documentVersion:1n,originalReceiptKey:issueDraftKey.idempotencyKey,reason:""};
  const issuedEffect=await mutate(AutomationActionKind.ISSUE_DOCUMENT,issueTarget,DocumentStatus.ISSUED,"IssueDocument");
  const issuedFile=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:issueDraftId,version:2n})).body;
  assert.match(issuedFile.sha256,/^[0-9a-f]{64}$/);
  await mutate(AutomationActionKind.VOID_DOCUMENT,{...issueTarget,documentVersion:2n,originalReceiptKey:issuedEffect.taskId,
    reason:"Compensate exact Workflow issuance"},DocumentStatus.VOID,"VoidDocument");
  const historical=(await fixtureRpc(dispatch,rpc.downloadDocument,viewer,{documentId:issueDraftId,version:2n})).body;
  assert.equal(historical.sha256,issuedFile.sha256);
  console.log(JSON.stringify({event:"crm.wave10.p229-p248-document-compensation",result:"PASS",source_sha:sourceSha,issue:true,cancel:true,void:true,exact_original_receipt:true,stale_denied:true,immutable_issued_artifact:true,no_task_proxy:true,repeat_scheduler_no_duplicate:true,issue_with_dependent_task:true,duplicate_document_mutation_denied:true}));
  console.log(JSON.stringify({event:"crm.wave10.p223-document-workflow",result:"PASS",source_sha:sourceSha,original_document_owner:true,pinned_source_and_template:true,simulation_no_write:true,original_receipt:true,no_task_proxy:true,repeat_scheduler_no_duplicate:true}));
}
