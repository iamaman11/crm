// Real Chromium -> built React -> generated Connect client -> signed native Worker -> D1.
import {chromium} from "playwright";
import type {APIResponse, BrowserContext, Dialog, Locator, Page, Request, Response, Route} from "playwright";
import type {WorkerHandle} from "wrangler";
import type {BrowserFailurePhase, BrowserSql} from "./browser-boundaries.mts";
import {number, record, records, string} from "../../scripts/json-boundary.mts";
import {expect} from "playwright/test";
import assert from "node:assert/strict";
import {fromBinary} from "@bufbuild/protobuf";
import {mkdirSync,writeFileSync} from "node:fs";
import {resolve} from "node:path";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {installUiDiagnostics,assertUiPanel} from "./ui-diagnostics.mts";
import {captureBrowserRpcEvidence} from "./rpc-browser-evidence.mts";
import {browserFirstId,matchesRpcPath,reportBrowserFailure,withBrowserCleanup} from "./browser-boundaries.mts";
import {browserRecovery} from "./browser-recovery.mts";
import {verifyBrowserMobile} from "./browser-mobile.mts";
import {verifyBrowserEmail} from "./browser-email.mts";
import {verifyBrowserExternalCalendar} from "./browser-external-calendar.mts";
import {verifyBrowserWebChat} from "./browser-web-chat.mts";
import {verifyBrowserPhoneChannels} from "./browser-phone-channels.mts";
import {verifyBrowserCommunicationPreferences} from "./browser-communication-preferences.mts";
import {verifyBrowserAutomation} from "./browser-automation.mts";
import {verifyBrowserServiceCases,verifyBrowserServiceCasesViewer} from "./service-cases.mts";
import {verifyBrowserServiceSla,verifyBrowserServiceSlaViewer} from "./service-sla.mts";
import {verifyBrowserServiceDepth,verifyBrowserServiceDepthViewer} from "./service-depth.mts";
import {verifyBrowserServiceAnalytics,verifyBrowserServiceAnalyticsViewer} from "./service-analytics.mts";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {PartyRelationshipService} from "../../../../packages/client/gen/crm/party_relationships/v2/relationship_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {TaskPriority,TaskService} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {AutomationMigrationProfileSchema,AutomationService} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {fromJsonString,toJsonString} from "@bufbuild/protobuf";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {DomainErrorDetailSchema, MutationCommitOutcome} from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import {decodeFixtureDetail, decodeFixtureRpcOutput, encodeFixtureRpcInput, fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import {Customer360Service} from "../../../../packages/client/gen/crm/customer_360/v2/customer_360_pb.js";
import {CustomerSuccessService} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {DataQualityService} from "../../../../packages/client/gen/crm/data_quality/v2/quality_pb.js";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {LeadService} from "../../../../packages/client/gen/crm/sales/v2/lead_pb.js";
import {EnrichmentConfigurationService} from "../../../../packages/client/gen/crm/customer_enrichment/v2/config_pb.js";
import {IdentityResolutionService} from "../../../../packages/client/gen/crm/identity_resolution/v2/identity_pb.js";
import {InteractionService} from "../../../../packages/client/gen/crm/activities/v2/interaction_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {PartyCsvService} from "../../../../packages/client/gen/crm/customer_data_operations/v2/party_csv_pb.js";
import {CustomerDataExportService,CustomerDataOperationsService} from "../../../../packages/client/gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
import {PrivacyCaseService} from "../../../../packages/client/gen/crm/customer_privacy/v2/case_pb.js";

type RpcMethod = Parameters<typeof fixtureRpcPath>[0];
type BrowserOptions = {
 base: string; admin: string; viewer: string; tenantB: string; sql: BrowserSql; sourceSha: string;
 runScheduled: WorkerHandle["scheduled"];
 adminIdentity: string; adminHeaders?: Record<string,string>; viewerHeaders?: Record<string,string>;
 tenantBHeaders?: Record<string,string>; tenantA?: string; features?: string[];
 foreignAccount?: {id:string;name:string}; forecastReviewer?:string;
 beforeViewer?: () => Promise<() => Promise<void>>; directory?: string;
};
type Recovery = {kind: "replay" | "lookup"; original_request_id: string; subsequent_request_id: string};
type OwnerRecovery = Recovery & {owner: string; kind: "lookup"};

export async function typedBrowser({base,admin,viewer,tenantB,sql,sourceSha,runScheduled,adminIdentity,
 adminHeaders={"cf-access-jwt-assertion":admin},
 viewerHeaders={"cf-access-jwt-assertion":viewer},
 tenantBHeaders={"cf-access-jwt-assertion":tenantB},tenantA="tenant-a",
 features=["native-ci"],foreignAccount,forecastReviewer,beforeViewer=async()=>async()=>{},
 directory=fileURLToPath(new URL("../../e2e-evidence-native/",import.meta.url))}: BrowserOptions) {
 const tenantSql=tenantA.replaceAll("'","''");
 assert.ok(adminIdentity,"Expected signed actor is required for browser audit assertions");
 const startedAt=Date.now();
 const {requests,recordResponse,flushHeaderReads,assertSource}=captureBrowserRpcEvidence();
 const writes: {path: string; request_id: string; audit: Awaited<ReturnType<BrowserSql>>}[]=[];
 const recovery: Recovery[]=[],ownerRecovery: OwnerRecovery[]=[];
 const syntheticPrivateProbes: {kind: string; request_id: string | undefined; value: string}[]=[];
 const pageErrors: string[]=[],steps: string[]=[];
 let lastCheckpointAt=startedAt;
 const checkpoint=(label: string)=>{
   const now=Date.now();
   steps.push(label);
   // Same evidence for local workerd and live Chromium: timings and scenario
   // labels only, never credentials, fixture payloads, tenant IDs or D1 data.
   console.log(JSON.stringify({event:"crm.browser-checkpoint",label,
     span_ms:now-lastCheckpointAt,elapsed_ms:now-startedAt}));
   lastCheckpointAt=now;
 };
 let restoreViewer=async()=>{};
 let closeBrowser=async()=>{};
 let phase: BrowserFailurePhase="browser-setup";
 let primaryFailure: Error|undefined;
 const watch=(context: BrowserContext)=>{
   context.on("page",p=>p.on("pageerror",error=>pageErrors.push(error.message)));
   context.on("response",recordResponse);
 };
 try {
 mkdirSync(directory,{recursive:true});
 const browser=await chromium.launch({headless:true});
 closeBrowser=()=>browser.close();
 const context=await browser.newContext({extraHTTPHeaders:adminHeaders,timezoneId:"UTC",locale:"en-US"});
 watch(context);
 const page=await context.newPage();
 await installUiDiagnostics(page);
 // Read the original signed workspace policy, not the browser locale or an
 // assumed default. A published version can intentionally override a browser.
 const datePolicy=async(target:Page)=>{
   const method=MemberService.method.getWorkspaceSettings;
   const reply=await target.request.post(base+fixtureRpcPath(method),{headers:{"content-type":"application/proto","connect-protocol-version":"1"},
     data:Buffer.from(encodeFixtureRpcInput(method,{}))});
   assert.equal(reply.status(),200);
   const settings=decodeFixtureRpcOutput(method,new Uint8Array(await reply.body())).settings;
   assert.ok(settings?.values);
   await expect(target.locator("[data-workspace-date-version]")).toHaveAttribute("data-workspace-date-version",settings.version.toString());
   return {locale:settings.version>0n?settings.values.formatLocale:undefined,timezone:settings.values.displayTimezone||"UTC"};
 };
 // Only browser document/assets, never authenticated response bodies or headers.
 // After a protected D1 migration, Workers.dev can briefly serve its own HTML
 // 404 before the static asset route has propagated to every edge.
 const shellResponses: {kind: string; path: string; status: number; fromWorker: boolean}[]=[];
 page.on("response",response=>{
   const kind=response.request().resourceType();
   if(!["document","script","stylesheet"].includes(kind))return;
   const url=new URL(response.url());
   if(url.origin!==new URL(base).origin)return;
   const headers=response.headers();
   shellResponses.push({kind,path:url.pathname,status:response.status(),
     fromWorker:Boolean(headers["x-crm-runtime"])});
   if(shellResponses.length>40)shellResponses.shift();
 });
 let firstBrowserNavigation=true;
 const navigate=async(hash: string,title: string)=>{
   phase="navigation";
   const first=firstBrowserNavigation;
   const limit=first?6:1;
   for(let attempt=0;attempt<limit;attempt++){
     const offset=shellResponses.length;
     // Mount the document once, then navigate through the real SPA hash router.
     // Repeated page.goto() re-downloaded the shell and assets for every module.
     if(first)await page.goto(base+"/#"+hash);else
       await page.evaluate(next=>{window.location.hash="#"+next;return null;},hash);
     try {
       await page.getByRole("heading",{name:string(title),exact:true})
         .waitFor({timeout:first?8000:30000});
       firstBrowserNavigation=false;
       phase="scenario";
       return;
     }catch(error){
       const shell=shellResponses.slice(offset);
       const edgeOnly404=shell.some(x=>x.status===404&&!x.fromWorker);
       if(first&&edgeOnly404&&attempt+1<limit){
         await new Promise(resolve=>setTimeout(resolve,1500));
         continue;
       }
       throw error;
     }
   }
 };
 // Read-only SPA reloads have the same independent Workers.dev edge-asset
 // propagation hazard as first navigation. Retry *only* observed edge-owned
 // HTML/JS/CSS 404; never re-run a mutation, retry a Worker error, or conceal
 // failed React rendering behind a generic long timeout.
 const reloadDocument=async()=>{
   phase="reload";
   for(let attempt=1;attempt<=5;attempt++){
     const offset=shellResponses.length;
     const response=await page.reload();
     const shell=shellResponses.slice(offset);
     // The navigation response is authoritative even if Chromium did not
     // dispatch a separate "response" event to the shell observer.
     if(response) {
       const doc={kind:"document",path:new URL(response.url()).pathname,
         status:response.status(),fromWorker:Boolean(response.headers()["x-crm-runtime"])};
       if(!shell.some(item=>item.kind==="document"&&item.path===doc.path&&
         item.status===doc.status))shell.unshift(doc);
     }
     const invalid=shell.filter(item=>item.status>=400&&
       (item.status!==404||item.fromWorker));
     if(invalid.length)
       throw Error("CRM_BROWSER_RELOAD_HTTP_FAILED");
     if(!shell.some(item=>item.status===404&&!item.fromWorker)){
       // A 200 document without a mounted React shell is an application
       // failure, not an edge 404. Fail early with bounded safe diagnostics.
       await page.locator(".crm-skip-link").waitFor({state:"attached",timeout:10000});
       if(attempt>1)checkpoint("Read-only SPA edge 404 recovered after "+attempt+" document requests");
       phase="scenario";
       return response;
     }
     if(attempt===5)
       throw Error("CRM_BROWSER_RELOAD_EDGE_404_EXHAUSTED");
     await new Promise(resolve=>setTimeout(resolve,1500));
   }
 };
 const search=async(label: string,value: string,method: RpcMethod)=>{
   const input=page.getByLabel(label,{exact:true});
   await input.fill(value);
   const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
   await input.press("Enter");
   const response=await pending;
   assert.equal(response.status(),200);
   assert.equal((await response.headers())["x-crm-source-sha"],sourceSha);
 };
 const assertMutation=async(response: APIResponse | Response,method: string,{replay=false}: {replay?: boolean}={})=>{
   const headers=await response.headers();
   const requestId=string(headers["x-request-id"]);
   assert.equal(response.status(),200,method+" request_id="+(requestId??"missing"));
   assert.match(requestId??"",/^[a-f0-9-]{36}$/i);
   const audit=await sql("SELECT action,subject_id,actor FROM crm_audit WHERE tenant_id=? AND request_id=?",tenantA,requestId);
   if(replay)assert.equal(audit.length,0,"Replay must not append audit");
   else {
     assert.ok(audit.length>0,method+" must commit audit for the browser request");
     if(["CreateParty","UpdateParty","ApplyPartyImport"].includes(method)){
       for(const row of audit)assert.equal(row.actor,adminIdentity,method+" must preserve the signed actor in D1");
     }
     writes.push({path:new URL(response.url()).pathname,request_id:requestId,audit});
   }
 };
 const mutation=async(button: Locator,method: RpcMethod,options?: {replay?: boolean})=>{
   const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
   await button.click();const response=await pending;
   await assertMutation(response,method.name,options);
   await page.getByRole("heading",{name:/^Сохранено/}).last().waitFor();
 };
 // One tenant-scoped D1 read proves the original audit and the absence
 // of any follow-up audit. Keep both exact-count checks for every owner.
 const {assertAuditRecovery,reloadAfterPending,recoverOwnerWrite}=browserRecovery({
   page,sql,tenantA,recordResponse,assertMutation,reloadDocument,checkpoint,ownerRecovery
 });
 // Pickers show one bounded page of options; randomly generated IDs
 // need not be on the first page. Use real UI pagination, not sleeps.
 const selectPagedPicker=async(scope: Page | Locator,label: string,id: string,kind="party")=>{
  const select=scope.getByLabel(label,{exact:true});
  const picker=select.locator("xpath=../.."); // SelectField div -> picker div
  const nextLabel=kind==="contact"?"Другие контакты":kind==="party"?"Другие участники":"Другие клиенты";
  const method=kind==="contact"?ContactPointService.method.listContactPoints:kind==="party"?PartyService.method.listParties:AccountService.method.listAccounts;
  for(let pageNumber=0;pageNumber<30;pageNumber++){
   await picker.locator("option").nth(1).waitFor({state:"attached"});
   await picker.getByRole("status").waitFor({state:"hidden"});
   if(await select.locator(`option[value="${id}"]`).count()){
    await select.selectOption(id);
    // A controlled React select settles after its change handler renders.
    // Assert the committed value, not the same-tick DOM observation.
    await expect(select,label+" must select the requested record").toHaveValue(id);
    return;
   }
   const next=picker.getByRole("button",{name:nextLabel,exact:true});
   assert.equal(await next.count(),1,
     label+" has no further page containing "+id+" (page "+pageNumber+")");
   const pending=page.waitForResponse(response=>
     matchesRpcPath(response,fixtureRpcPath(method))&&response.request().method()==="POST");
   await next.click();
   assert.equal((await pending).status(),200,label+" pagination RPC failed");
   await picker.getByRole("status").waitFor({state:"hidden"});
  }
  throw Error(label+" lookup exceeded 30 pages for "+id);
 };
 // Browser contract: UI/typed Connect proves visible business state;
 // D1 is read directly only for generated IDs and independent persistence,
 // audit, receipt, rollback or no-write invariants not proven by the UI.
 const firstId=browserFirstId(sql,tenantA);
 const pendingMarker=async(key: string)=>record(await page.evaluate(key=>{
   const value=sessionStorage.getItem(key);
   return value===null?null:JSON.parse(value);
 },key));
 const runId=Date.now().toString();
 let partyId: string,accountId: string;
 let browserServiceCase: {caseId:string;subject:string}|undefined;
   phase="scenario";
   await navigate("parties","Люди и организации");
   // Use only synthetic markers; signed browser sends a real Cookie and a
   // single request header into the original Rust Worker, never real secrets.
   const privateCookie="crm-s3-cookie-"+runId;
   const privateHeader="crm-s3-header-"+runId;
   const privateAuthorization="Bearer crm-s3-authorization-"+runId;
   const privateJwt="eyJhbGciOiJub25lIn0.eyJzdWIiOiJjcm0tc3ludGhldGljIn0.signature-"+runId;
   const privateQuery="crm-s3-query-"+runId;
   await context.addCookies([{name:"crm_s3_test_cookie",value:privateCookie,url:base}]);
   let privateHeaderRequests=0;
   const privateRoute=async (route: Route)=>{
     const headers=await route.request().headers();
     assert.ok((headers.cookie??"").includes("crm_s3_test_cookie="+privateCookie),
       "Synthetic test cookie must be present in the real signed request");
     privateHeaderRequests++;
     const url=new URL(route.request().url());
     url.searchParams.set("crm_s3_test",privateQuery);
     await route.continue({url:url.toString(),headers:{
       ...headers,"x-crm-s3-test-probe":privateHeader,
       authorization:privateAuthorization,"x-crm-s3-test-jwt":privateJwt
     }});
   };
   const createPartyRoute="**"+fixtureRpcPath(PartyService.method.createParty);
   await page.route(createPartyRoute,privateRoute);
   await page.setViewportSize({width:1280,height:720});
   const createPartyButton=page.getByRole("button",{name:"Создать участника",exact:true});
   const createPartyPanel=page.getByRole("dialog",{name:"Новый участник",exact:true});
   const desktopPartyAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await createPartyButton.focus();
   await page.keyboard.press("Enter");
   await expect(createPartyPanel).toBeVisible();
   const closePartyPanel=createPartyPanel.getByRole("button",{name:"Закрыть панель",exact:true});
   const partyNameField=createPartyPanel.getByRole("textbox",{name:"Имя или название",exact:true});
   const partyKindField=createPartyPanel.getByRole("combobox",{name:"Тип",exact:true});
   const savePartyButton=createPartyPanel.getByRole("button",{name:"Сохранить участника",exact:true});
   const cancelPartyButton=createPartyPanel.getByRole("button",{name:"Отмена",exact:true});
   await expect(closePartyPanel).toBeFocused();
   for(const target of [partyNameField,partyKindField,savePartyButton,cancelPartyButton]){
     await page.keyboard.press("Tab");await expect(target).toBeFocused();
   }
   await page.keyboard.press("Shift+Tab");await expect(savePartyButton).toBeFocused();
   await page.keyboard.press("Tab");await expect(cancelPartyButton).toBeFocused();
   await page.keyboard.press("Enter");
   await expect(createPartyPanel).toHaveCount(0);await expect(createPartyButton).toBeFocused();
   await page.keyboard.press("Enter");await expect(createPartyPanel).toBeVisible();
   await page.keyboard.press("Escape");await expect(createPartyPanel).toHaveCount(0);
   await expect(createPartyButton).toBeFocused();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),desktopPartyAudit);
   assert.equal(privateHeaderRequests,0,"cancel and Escape must never create a Party");
   await page.keyboard.press("Enter");
   await expect(createPartyPanel).toBeVisible();
   await partyNameField.fill("Browser Party "+runId);
   await expect(savePartyButton).toBeInViewport();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),"desktop Party page must not overflow horizontally");
   await mutation(page.getByRole("button",{name:"Сохранить участника",exact:true}),PartyService.method.createParty);
   await page.unroute(createPartyRoute,privateRoute);
   assert.equal(privateHeaderRequests,1,
     "Synthetic header must accompany exactly one real signed mutation");
   await context.clearCookies({name:"crm_s3_test_cookie"});
   const firstMutationId=writes.at(-1)?.request_id;
   syntheticPrivateProbes.push(
     {kind:"party-name",request_id:firstMutationId,value:"Browser Party "+runId},
     {kind:"cookie",request_id:firstMutationId,value:privateCookie},
     {kind:"header",request_id:firstMutationId,value:privateHeader},
     {kind:"authorization",request_id:firstMutationId,value:privateAuthorization},
     {kind:"jwt",request_id:firstMutationId,value:privateJwt},
     {kind:"query-string",request_id:firstMutationId,value:privateQuery});
   partyId=await firstId("crm_party_records","display_name","Browser Party "+runId);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"' AND subject_id='"+partyId+"'"))[0]).n,1);
   await expect(page.getByRole("heading",{name:"Browser Party "+runId,exact:true})).toBeVisible();
   checkpoint("W10C C397/C398/P493/P495 desktop Party named dialog, keyboard tab order, cancel/Escape focus return, visible committed result");
   await reloadDocument();
   const skipLink=page.locator(".crm-skip-link");
   assert.equal(await skipLink.getAttribute("href"),"#main-content");
   await skipLink.focus();
   assert.equal(await page.evaluate(()=>document.activeElement?.classList.contains("crm-skip-link")),true);
   await page.keyboard.press("Enter");
   assert.equal(await page.evaluate(()=>document.activeElement?.id),"main-content",
     "skip-link must focus main without changing the typed route");
   assert.equal(new URL(await page.url()).hash,"#parties");
   const partyHeading=page.getByRole("heading",{name:"Browser Party "+runId,exact:true});
   // Workers.dev route can transiently return its OWN HTML 404 on an
   // independently reloaded read-only Connect ListParties POST. Recover via
   // the shipped UI Retry control ONLY after proving the response did not
   // originate from the Rust Worker. Never retry a mutation, 409 or 401/403.
   let edgeReadRecoveries=0;
   for(let attempt=0;attempt<5;attempt++){
     try {await partyHeading.waitFor({timeout:8000});break;}
     catch(error){
       const notice=page.getByRole("heading",{name:"Ошибка сервиса. HTTP 404",exact:true});
       if(!await notice.isVisible())throw error;
       await flushHeaderReads();
       const last=[...requests].reverse().find(entry=>entry.path===fixtureRpcPath(PartyService.method.listParties));
       if(last?.status!==404||last.source_sha||last.runtime)
         throw Error("ListParties failed inside CRM; no edge-only recovery allowed: "+
           JSON.stringify(last));
       const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyService.method.listParties))&&
         r.request().method()==="POST");
       await page.getByRole("button",{name:"Повторить чтение",exact:true}).click();
       const response=await pending;
       const headers=await response.headers();
       if(response.status()===200)
         assert.equal(headers["x-crm-source-sha"],sourceSha,
           "Recovered read must come from the exact native Worker");
       else {
         assert.equal(response.status(),404,"Retry cannot bypass a Worker read error");
         assert.equal(headers["x-crm-source-sha"],undefined,
           "Worker-owned 404 must fail rather than retry");
       }
       edgeReadRecoveries++;
     }
   }
   await partyHeading.waitFor({timeout:10000});
   if(edgeReadRecoveries)checkpoint("Cloudflare edge-only read 404 recovered through typed UI Retry");
   const partyCard=page.locator("section").filter({has:partyHeading});
   const partyEdit=partyCard.getByRole("button",{name:"Редактировать",exact:true});
   await partyEdit.click();
   await page.getByRole("heading",{name:"Изменить участника",exact:true}).waitFor();
   assert.equal(await page.getByRole("dialog").count(),1);
   const scrollAtOpen=await page.evaluate(()=>window.scrollY);
   const editorPanel=page.getByRole("dialog");
   const editorPanelId=await editorPanel.getAttribute("aria-labelledby");
   assert.ok(editorPanelId,"The native Party dialog must have a stable React useId identity");
   await page.keyboard.press("Escape");
   await assertUiPanel({page,panel:editorPanel,panelId:editorPanelId,title:"Изменить участника",
     expected:"closed",scenario:"party-edit-escape",evidenceDirectory:directory});
   assert.equal(await page.evaluate(()=>window.scrollY),scrollAtOpen,"closing a record must keep list scroll");
   await expect(partyEdit).toBeFocused();
   await partyEdit.click();
   await page.getByRole("heading",{name:"Изменить участника",exact:true}).waitFor();
   assert.equal(await page.getByRole("dialog").count(),1);
   await page.getByLabel("Имя или название",{exact:true}).fill("Browser Updated "+runId);
   await mutation(page.getByRole("button",{name:"Сохранить участника",exact:true}),PartyService.method.updateParty);
   checkpoint("Party create/edit/reload and D1 version/audit");
   // S5a: original Party commit happens, its HTTP acknowledgement is lost,
   // and a fresh React instance MUST use GetParty + typed D1 receipt, not
   // blindly POST another CreateParty with a newly generated key.
   await page.getByRole("button",{name:"Создать участника",exact:true}).click();
   const s5aPartyName="S5a Recovery "+runId;
   await page.getByLabel("Тип",{exact:true}).selectOption("1");
   await page.getByLabel("Имя или название",{exact:true}).fill(s5aPartyName);
   const s5aRoute=createPartyRoute;
   let s5aOriginalRequestId, s5aCreateCalls=0;
   const loseS5aAcknowledgement=async (route: Route)=>{
     s5aCreateCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"CreateParty");
     s5aOriginalRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   };
   await page.route(s5aRoute,loseS5aAcknowledgement);
   await page.getByRole("button",{name:"Сохранить участника",exact:true}).click();
   await page.getByRole("dialog").getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   const s5aPartyId=await firstId("crm_party_records","display_name",s5aPartyName);
   const s5aMarker=await pendingMarker("crm.party.pending.v1");
   assert.deepEqual(Object.keys(s5aMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(s5aMarker.resourceId,s5aPartyId);
   assert.equal(s5aMarker.expectedVersion,"0");
   await expect(page.getByRole("button",{name:"Сохранить участника",exact:true})).toBeDisabled();
   const acceptS5aReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptS5aReload);
   try {await reloadDocument();} finally {page.off("dialog",acceptS5aReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Создать участника",exact:true})).toBeDisabled();
   const s5aGetRoute="**"+fixtureRpcPath(PartyService.method.getParty);
   const failS5aRead=(route: Route)=>route.abort("failed");
   await page.route(s5aGetRoute,failS5aRead);
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   await expect(page.getByRole("button",{name:"Проверить результат записи",exact:true})).toBeEnabled();
   assert.deepEqual(await pendingMarker("crm.party.pending.v1"),s5aMarker);
   await page.unroute(s5aGetRoute,failS5aRead);
   const s5aProofRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyService.method.getParty))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const s5aChecked=await s5aProofRead;
   assert.equal(s5aChecked.status(),200);
   const s5aReadRequestId=string((await s5aChecked.headers())["x-request-id"]);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(string(s5aOriginalRequestId));
   assert.equal(s5aCreateCalls,1,"Recovery must not retry the original Party mutation after reload");
   await assertAuditRecovery(string(s5aOriginalRequestId),s5aReadRequestId,"parties.create","party");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.party.pending.v1")),null);
   ownerRecovery.push({owner:"party",kind:"lookup",original_request_id:string(s5aOriginalRequestId),
     subsequent_request_id:s5aReadRequestId});
   await page.unroute(s5aRoute,loseS5aAcknowledgement);
   checkpoint("S5a lost Party acknowledgment: opaque reload marker, signed GetParty receipt, no second commit");

   await page.getByRole("button",{name:"Создать участника",exact:true}).click();
   await page.getByLabel("Имя или название",{exact:true}).fill("Browser Other "+runId);
   await mutation(page.getByRole("button",{name:"Сохранить участника",exact:true}),PartyService.method.createParty);
   const otherPartyId=await firstId("crm_party_records","display_name","Browser Other "+runId);
   const searchAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await search("Поиск участников","Browser Updated "+runId,PartyService.method.listParties);
   await page.getByRole("heading",{name:"Browser Updated "+runId,exact:true}).waitFor();
   assert.equal(await page.getByRole("heading",{name:"Browser Other "+runId,exact:true}).count(),0);
   await search("Поиск участников","missing-search-"+runId,PartyService.method.listParties);
   await page.getByText("Участники не найдены.",{exact:true}).waitFor();
   await search("Поиск участников",partyId,PartyService.method.listParties);
   await page.getByRole("heading",{name:"Browser Updated "+runId,exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,searchAuditBefore);
   // Party -> Account is one existing CreateAccount command, not a second submit owner.
   const accountFromParty=async()=>{
     await page.locator("section").filter({has:page.getByRole("heading",
       {name:"Browser Updated "+runId,exact:true})})
       .getByRole("button",{name:"Создать клиента",exact:true}).click();
     await page.getByRole("heading",{name:"Новый клиент",exact:true}).waitFor();
     assert.equal(new URL(await page.url()).hash,"#accounts/new?partyId="+partyId);
     await expect(page.getByLabel("Название клиента",{exact:true})).toHaveValue("Browser Updated "+runId);
     await expect(page.getByLabel("Основной участник",{exact:true})).toHaveValue(partyId);
   };
   const partyAccountAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await accountFromParty();
   await page.getByLabel("Название клиента",{exact:true}).fill("Not saved "+runId);
   page.once("dialog",(dialog: Dialog)=>void dialog.dismiss());
   await page.getByRole("button",{name:"К участнику",exact:true}).click();
   assert.equal(new URL(await page.url()).hash,"#accounts/new?partyId="+partyId,
     "cancelled discard must keep the unsaved Account form");
   assert.equal(await page.getByLabel("Название клиента",{exact:true}).inputValue(),"Not saved "+runId);
   page.once("dialog",(dialog: Dialog)=>void dialog.accept());
   await page.getByRole("button",{name:"К участнику",exact:true}).click();
   await expect(page).toHaveURL(/#parties\?partyId=/);
   await page.getByRole("heading",{name:"Browser Updated "+runId,exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     partyAccountAuditBefore,"Cancel/Back must not create an Account");
   await accountFromParty();
   await page.getByLabel("Название клиента",{exact:true}).fill("Browser Party Account "+runId);
   await recoverOwnerWrite({
     owner:"account",method:AccountService.method.createAccount,
     readMethod:AccountService.method.getAccount,storageKey:"crm.account.create.pending.v1",
     auditAction:"accounts.create",heading:"Новый клиент",
     trigger:()=>page.getByRole("button",{name:"Сохранить клиента",exact:true}).click()
   });
   const linkedAccountId=await firstId("crm_account_records","name","Browser Party Account "+runId);
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   assert.equal(new URL(await page.url()).hash,"#accounts/"+linkedAccountId,
     "accepted CreateAccount must replace draft URL with a permalink");
   checkpoint("Party -> shared CreateAccount: selected Party, dirty Cancel/Back and permalink");
   const identityReadAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   const primaryPartyLink=page.getByText("Основной участник: Browser Updated "+runId,{exact:true})
     .getByRole("link",{name:"Browser Updated "+runId,exact:true});
   await expect(primaryPartyLink).toHaveAttribute("href","#parties?partyId="+encodeURIComponent(partyId));
   await primaryPartyLink.click();
   const organizationCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Updated "+runId,exact:true})});
   await organizationCard.getByText("Организация · версия 2",{exact:true}).waitFor();
   await organizationCard.getByText("ID: "+partyId,{exact:true}).waitFor();
   await reloadDocument();
   await organizationCard.getByText("Организация · версия 2",{exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   await expect(page).toHaveURL(base+"/#accounts/"+linkedAccountId);
   await navigate("parties?partyId="+encodeURIComponent(s5aPartyId),"Люди и организации");
   const personCard=page.locator("section").filter({has:page.getByRole("heading",{name:s5aPartyName,exact:true})});
   await personCard.getByText("Человек · версия 1",{exact:true}).waitFor();
   await personCard.getByText("ID: "+s5aPartyId,{exact:true}).waitFor();
   await reloadDocument();
   await personCard.getByText("Человек · версия 1",{exact:true}).waitFor();
   await personCard.getByText("ID: "+s5aPartyId,{exact:true}).waitFor();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),identityReadAudit);
   checkpoint("W10C C32/C33 original Organization from Account and original Person permalink, reload and zero read audit");
   await navigate("relationships","Связи");
   await page.getByRole("button",{name:"Создать связь",exact:true}).click();
   await selectPagedPicker(page,"Первый участник",partyId);
   await selectPagedPicker(page,"Второй участник",otherPartyId);
   await page.getByLabel("Код отношения",{exact:true}).fill("browser_relation_"+runId);
   await recoverOwnerWrite({
     owner:"relationship",method:PartyRelationshipService.method.createPartyRelationship,
     readMethod:PartyRelationshipService.method.getPartyRelationship,storageKey:"crm.relationship.pending.v1",
     auditAction:"party_relationships.create",heading:"Связи",
     trigger:()=>page.getByRole("button",{name:"Сохранить связь",exact:true}).click()
   });
   await page.locator("section").filter({has:page.getByRole("heading",{name:"browser_relation_"+runId,exact:true})})
     .getByRole("button",{name:"Редактировать связь",exact:true}).click();
   await page.getByRole("heading",{name:"Изменить связь",exact:true}).waitFor();
   await page.getByLabel("Статус",{exact:true}).selectOption("2");
   await mutation(page.getByRole("button",{name:"Сохранить связь",exact:true}),PartyRelationshipService.method.updatePartyRelationship);
   const relationship=record((await sql("SELECT version,json_extract(state,'$.status') AS status FROM crm_party_relationship_records WHERE tenant='"+tenantSql+"' AND from_party='"+partyId+"' AND to_party='"+otherPartyId+"'"))[0]);
   assert.equal(relationship.version,2);assert.equal(relationship.status,"inactive");
   checkpoint("Relationship create/edit through original owner with D1 version/status");
   const relationFilterAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   // Other Parties can have active relationships in this tenant.
   // Filter the *specific* updated record; do not demand an empty global list.
   const relationHeading=page.getByRole("heading",{name:"browser_relation_"+runId,exact:true});
   const activeRelationRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyRelationshipService.method.listPartyRelationships))&&
     r.request().method()==="POST");
   await page.getByLabel("Статус связей",{exact:true}).selectOption("1");
   assert.equal((await activeRelationRead).status(),200);
   await relationHeading.waitFor({state:"hidden"});
   const inactiveRelationRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyRelationshipService.method.listPartyRelationships))&&
     r.request().method()==="POST");
   await page.getByLabel("Статус связей",{exact:true}).selectOption("2");
   assert.equal((await inactiveRelationRead).status(),200);
   await relationHeading.waitFor();
   await page.getByLabel("Статус связей",{exact:true}).selectOption("");
   await page.getByRole("heading",{name:"browser_relation_"+runId,exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     relationFilterAuditBefore,"Relationship list filtering never writes audit");
   const relationshipListPath="**"+fixtureRpcPath(PartyRelationshipService.method.listPartyRelationships);
   await page.route(relationshipListPath,route=>route.abort("failed"));
   await page.getByRole("button",{name:"Обновить связи",exact:true}).click();
   await expect(relationHeading).toHaveCount(0);
   await expect(page.getByText("Связей пока нет.",{exact:true})).toHaveCount(0);
   await expect(page.getByRole("button",{name:"Создать связь",exact:true})).toBeDisabled();
   await page.unroute(relationshipListPath);
   await page.getByRole("button",{name:"Обновить связи",exact:true}).click();
   await expect(relationHeading).toBeVisible();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n,relationFilterAuditBefore);
   checkpoint("M1-05 real status-filtered Relationship list preserves Party and D1 audit");
   // S-M1-A: the relationship must show authorized names, and its Party
   // permalink must load GetParty directly, not search the text index by ID.
   const namedRelationship=page.locator("section").filter({has:page.getByRole("heading",
     {name:"browser_relation_"+runId,exact:true})});
   await namedRelationship.getByRole("link",{name:"Browser Updated "+runId,exact:true}).waitFor();
   const linkedParty=namedRelationship.getByRole("link",{name:"Browser Other "+runId,exact:true});
   await linkedParty.waitFor();
   const directPartyRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyService.method.getParty))&&
     r.request().method()==="POST");
   await linkedParty.click();
   assert.equal((await directPartyRead).status(),200);
   assert.equal(new URL(await page.url()).hash,"#parties?partyId="+encodeURIComponent(otherPartyId));
   await page.getByRole("heading",{name:"Browser Other "+runId,exact:true}).waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Browser Other "+runId,exact:true}).waitFor();
   const customer360=page.locator("section").filter({has:page.getByRole("heading",{name:"Customer 360 — исходные данные",exact:true})});
   await customer360.getByRole("link",{name:"browser_relation_"+runId,exact:true}).waitFor();
   await expect(customer360.getByRole("heading",{name:"Контакты",exact:true})).toBeVisible();
   await expect(customer360.getByRole("heading",{name:"Согласия и предпочтения",exact:true})).toBeVisible();
   const partyNavigationAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await customer360.getByRole("link",{name:"Проверить фактическое разрешение в Consent",exact:true}).click();
   await expect(page.getByLabel("Фильтр по участнику",{exact:true})).toHaveValue(otherPartyId);
   await reloadDocument();
   await expect(page.getByLabel("Фильтр по участнику",{exact:true})).toHaveValue(otherPartyId);
   await page.getByRole("link",{name:"К карточке участника",exact:true}).click();
   await customer360.getByRole("link",{name:"Задания обогащения участника",exact:true}).click();
   await expect(page.getByLabel("Участник задания",{exact:true})).toHaveValue(otherPartyId);
   await reloadDocument();
   await expect(page.getByLabel("Участник задания",{exact:true})).toHaveValue(otherPartyId);
   await page.getByRole("link",{name:"К карточке участника",exact:true}).click();
   await customer360.getByRole("link",{name:"Сохранение данных и ограничения коммуникаций",exact:true}).click();
   await expect(page.getByLabel("Участник для сохранения",{exact:true})).toHaveValue(otherPartyId);
   await expect(page.getByLabel("Участник для ограничения",{exact:true})).toHaveValue(otherPartyId);
   await reloadDocument();
   await expect(page.getByLabel("Участник для сохранения",{exact:true})).toHaveValue(otherPartyId);
   await expect(page.getByLabel("Участник для ограничения",{exact:true})).toHaveValue(otherPartyId);
   await expect(page.getByLabel("Подтверждённый субъект обращения",{exact:true})).toHaveValue(otherPartyId);
   await page.getByRole("link",{name:"К карточке участника",exact:true}).click();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),partyNavigationAudit);
   checkpoint("W8 Customer 360 original owner Party permalink reload, subject-scoped relationship, consent, enrichment and privacy source navigation");
   await page.getByRole("link",{name:"К списку участников",exact:true}).click();
   await page.getByRole("heading",{name:"Люди и организации",exact:true}).waitFor();
   checkpoint("S-M1-A relationship names and direct Party Get permalink/reload");
   await navigate("accounts","Клиенты");
   await page.getByRole("button",{name:"Создать клиента",exact:true}).click();
   await page.getByLabel("Название клиента",{exact:true}).fill("Browser Account "+runId);
   await search("Поиск: Основной участник",partyId,PartyService.method.listParties);
   // HTTP completion precedes React query commit. Assert the exact filtered
   // option entered the DOM before the generic paged picker checks cursors.
   // A bad server result still fails (the expected option never appears).
   await page.getByLabel("Основной участник",{exact:true})
     .locator(`option[value="${partyId}"]`).waitFor({state:"attached"});
   await selectPagedPicker(page,"Основной участник",partyId);
   await mutation(page.getByRole("button",{name:"Сохранить клиента",exact:true}),AccountService.method.createAccount);
   accountId=await firstId("crm_account_records","name","Browser Account "+runId);
   await page.getByRole("heading",{name:"Browser Account "+runId,exact:true}).waitFor();
   await search("Поиск клиентов",accountId,AccountService.method.listAccounts);
   await page.getByRole("heading",{name:"Browser Account "+runId,exact:true}).waitFor();
   const accountCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Account "+runId,level:2,exact:true})});
   const overviewResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(Customer360Service.method.getAccountOverview)));
   await accountCard.getByRole("button",{name:"Открыть карточку",exact:true}).click();
   assert.equal((await overviewResponse).status(),200);
   await page.getByText("Основной участник: Browser Updated "+runId,{exact:true}).waitFor();
   assert.equal(await accountCard.getByRole("region",{name:"Browser Account "+runId}).count(),1,"overview is inline");
   await accountCard.getByRole("button",{name:"Свернуть",exact:true}).click();
   assert.equal(await accountCard.getByRole("region",{name:"Browser Account "+runId}).count(),0);
   await accountCard.getByRole("button",{name:"Редактировать",exact:true}).click();
   await page.getByLabel("Статус",{exact:true}).waitFor();
   assert.equal(await page.getByRole("dialog").count(),0,"edit stays inline");
   await page.getByLabel("Статус",{exact:true}).selectOption("2");
   await mutation(page.getByRole("button",{name:"Сохранить клиента",exact:true}),AccountService.method.updateAccount);
   await page.getByLabel("Статус клиента",{exact:true}).selectOption("1");
   // Assert the navigation commit itself: list disappearance can also be a pending refresh.
   await expect(page).toHaveURL(/(?:\\?|&)status=1(?:&|$)/);
   await expect(page.locator('[data-crm-route-kind="accounts"]')).toHaveAttribute("data-crm-account-status","1");
   await accountCard.waitFor({state:"detached"});
   await page.getByLabel("Статус клиента",{exact:true}).selectOption("2");
   await expect(page).toHaveURL(/(?:\\?|&)status=2(?:&|$)/);
   await expect(page.locator('[data-crm-route-kind="accounts"]')).toHaveAttribute("data-crm-account-status","2");
   await accountCard.waitFor();
   const listHash=new URL(await page.url()).hash;
   // Make the small isolated list scrollable to verify a nonzero real scroll position.
   await page.evaluate(()=>{document.documentElement.style.minHeight="2200px";window.scrollTo(0,150);});
   const accountScrollAtOpen=await page.evaluate(()=>window.scrollY);
   assert.ok(accountScrollAtOpen>=100,"the scroll restoration test must not be a zero-scroll no-op");
   const pageLink=accountCard.getByRole("link",{name:"Полная страница",exact:true});
   await pageLink.click();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   assert.equal(new URL(await page.url()).hash,"#accounts/"+encodeURIComponent(accountId));
   await page.goBack();
   await page.getByRole("heading",{name:"Клиенты",exact:true}).waitFor();
   const recordedScroll=await page.evaluate(()=>window.history.state?.crmAccountScroll);
   assert.ok(recordedScroll>=100,"open must record a nonzero list scroll state");
   await expect.poll(()=>page.evaluate(()=>window.scrollY)).toBe(recordedScroll);
   await pageLink.click();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   await page.getByRole("button",{name:"Редактировать",exact:true}).click();
   await page.getByLabel("Название клиента",{exact:true}).fill("Unsaved "+runId);
   page.once("dialog",(dialog: Dialog)=>void dialog.dismiss());
   await page.getByRole("button",{name:"К списку клиентов",exact:true}).click();
   assert.equal(new URL(await page.url()).hash,"#accounts/"+encodeURIComponent(accountId),"discard refusal must retain the page");
   assert.equal(await page.getByLabel("Название клиента",{exact:true}).inputValue(),"Unsaved "+runId);
   await page.getByLabel("Название клиента",{exact:true}).fill("Browser Account "+runId);

   await page.getByLabel("Статус",{exact:true}).selectOption("1");
   await mutation(page.getByRole("button",{name:"Сохранить клиента",exact:true}),AccountService.method.updateAccount);
   await page.getByRole("button",{name:"К списку клиентов",exact:true}).click();
   await page.getByRole("heading",{name:"Клиенты",exact:true}).waitFor();
   assert.equal(new URL(await page.url()).hash,listHash,"Back must restore search, status and cursor");
   // Hash navigation and React reconciliation are asynchronous: assert the settled
   // control value, not a transient value in the first paint after popstate.
   await expect(page.locator('[data-crm-route-kind="accounts"]')).toHaveAttribute("data-crm-account-status","2");
   await expect(page.getByLabel("Статус клиента",{exact:true})).toHaveValue("2",{timeout:10000});
   await expect(page.getByLabel("Поиск клиентов",{exact:true})).toHaveValue(accountId,{timeout:10000});
   await reloadDocument();
   await expect(page.locator('[data-crm-route-kind="accounts"]')).toHaveAttribute("data-crm-account-status","2");
   await expect(page.getByLabel("Статус клиента",{exact:true})).toHaveValue("2",{timeout:10000});
   await expect(page.getByLabel("Поиск клиентов",{exact:true})).toHaveValue(accountId,{timeout:10000});
   await page.getByLabel("Статус клиента",{exact:true}).selectOption("1");
   await page.getByRole("heading",{name:"Browser Account "+runId,exact:true}).waitFor();
   checkpoint("Account one editor: inline, full-page, reload, mutation, Back and filter restoration");
   await page.goto(base+"/#accounts?status=999");
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   checkpoint("Account URL filter rejects unknown generated enum values");
   checkpoint("Account create and Customer360 read");
   checkpoint("Party/Account literal search by name and ID, empty result and read-only D1");
   // Customer Success is a React projection of the generated Rust Connect owner.
   // Completion evidence must be a real completed Activities Task on this Account.
   const successEvidenceTaskName="Browser Success evidence "+runId;
   await navigate("tasks","Задачи");
   await page.getByRole("button",{name:"Новая задача",exact:true}).click();
   await page.getByLabel("Тема задачи",{exact:true}).fill(successEvidenceTaskName);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   await mutation(page.getByRole("button",{name:"Создать задачу",exact:true}),TaskService.method.createTask);
   const successEvidenceTaskId=await firstId("crm_activity_task_records","subject",successEvidenceTaskName);
   const successEvidenceTaskCard=page.locator("section").filter({
     has:page.getByRole("heading",{name:successEvidenceTaskName,exact:true})
   });
   await mutation(successEvidenceTaskCard.getByRole("button",{name:"Выполнить задачу",exact:true}),TaskService.method.completeTask);
   await successEvidenceTaskCard.getByText(/Выполнена/).waitFor();
   const evidenceTaskState=record((await sql(
     "SELECT version,json_extract(state,'$.status') AS status FROM crm_activity_task_records WHERE tenant=? AND account_id=? AND id=?",
     tenantA,accountId,successEvidenceTaskId,
   ))[0]);
   assert.equal(evidenceTaskState.status,"completed");
   assert.equal(evidenceTaskState.version,2);

   const successPlanName="Browser Success "+runId;
   const successMilestoneTitle="Browser onboarding "+runId;
   await navigate("customer-success?accountId="+encodeURIComponent(accountId),"Успех клиента");
   await page.getByLabel("Название",{exact:true}).fill(successPlanName);
   await page.getByLabel("Ответственный identity",{exact:true}).fill(adminIdentity);
   await page.getByLabel("Желаемый результат",{exact:true}).fill("Complete onboarding and confirm measurable adoption");
   await page.getByLabel("Дата продления (UTC)",{exact:true}).fill("2030-06-01");
   await page.getByLabel("Этап продления",{exact:true}).selectOption({label:"Проверка"});
   await page.getByLabel("Явно заданный риск продления",{exact:true}).selectOption({label:"Нет известного риска"});
   await page.getByLabel("Следующее действие по продлению",{exact:true}).fill("Confirm the renewal decision with the customer");
   await mutation(page.getByRole("button",{name:"Создать план",exact:true}),CustomerSuccessService.method.createSuccessPlan);
   const successPlanId=await firstId("crm_customer_success_plans","name",successPlanName);
   await page.getByRole("heading",{name:"План успеха",exact:true}).waitFor();
   await page.getByLabel("Статус плана",{exact:true}).selectOption({label:"Активен"});
   await mutation(page.getByRole("button",{name:"Сохранить план",exact:true}),CustomerSuccessService.method.updateSuccessPlan);
   await page.getByLabel("Название контрольного этапа",{exact:true}).fill(successMilestoneTitle);
   await expect(page.getByLabel("Ответственный",{exact:true})).toHaveCount(1);
   await page.getByLabel("Ответственный",{exact:true}).fill(adminIdentity);
   await mutation(page.getByRole("button",{name:"Добавить этап",exact:true}),CustomerSuccessService.method.createOnboardingMilestone);
   const successMilestoneId=await firstId("crm_customer_success_milestones","title",successMilestoneTitle);
   await page.getByRole("button",{name:"Начать",exact:true}).waitFor();
   await mutation(page.getByRole("button",{name:"Начать",exact:true}),CustomerSuccessService.method.updateOnboardingMilestone);
   await page.getByLabel("Завершённая задача Activities — подтверждение",{exact:true}).selectOption(successEvidenceTaskId);
   await mutation(page.getByRole("button",{name:"Завершить с доказательством",exact:true}),CustomerSuccessService.method.updateOnboardingMilestone);
   const savedMilestone=record((await sql(
     "SELECT plan_id,title,version,status,completion_evidence,state FROM crm_customer_success_milestones WHERE tenant=? AND id=?",
     tenantA,successMilestoneId,
   ))[0]);
   assert.equal(savedMilestone.plan_id,successPlanId,"milestone must remain attached to the selected plan");
   assert.equal(savedMilestone.title,successMilestoneTitle,"persisted milestone title must be stable");
   assert.ok(String(savedMilestone.state).includes(successMilestoneTitle),
     "serialized milestone snapshot must retain the title used by the typed list owner");
   assert.equal(savedMilestone.status,"completed");
   assert.equal(savedMilestone.version,3);
   const completionEvidence=String(savedMilestone.completion_evidence);
   assert.equal(completionEvidence,`activities.task:${successEvidenceTaskId}@v${evidenceTaskState.version}`);
   assert.equal(number(record((await sql(
     "SELECT COUNT(*) AS n FROM crm_customer_success_events WHERE tenant=? AND plan_id=?",
     tenantA,successPlanId,
   ))[0]).n),5,"plan activation and milestone history must be immutable and versioned");

   const tasksBeforeHealth=number((await sql("SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=? AND account_id=?",tenantA,accountId))[0]?.n);
   await mutation(page.getByRole("button",{name:"Обновить Health Score",exact:true}),CustomerSuccessService.method.refreshHealth);
   const tasksAfterHealth=number((await sql("SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=? AND account_id=?",tenantA,accountId))[0]?.n);
   assert.equal(tasksAfterHealth,tasksBeforeHealth,"health refresh must never create Activities Tasks");
   const snapshots=await sql("SELECT id FROM crm_customer_success_health_snapshots WHERE tenant=? AND account_id=? AND plan_id=?",tenantA,accountId,successPlanId);
   assert.equal(snapshots.length,1,"browser health refresh must persist one immutable D1 snapshot");
   const renewal=record((await sql(
     "SELECT renewal_date_epoch_days,renewal_stage,renewal_risk FROM crm_customer_success_plans WHERE tenant=? AND id=?",
     tenantA,successPlanId,
   ))[0]);
   assert.equal(renewal.renewal_date_epoch_days,Math.floor(Date.parse("2030-06-01T00:00:00Z")/86_400_000));
   assert.equal(renewal.renewal_stage,"review");
   assert.equal(renewal.renewal_risk,"none");

   const renewalSnapshotId=String(snapshots[0]?.id);
   const renewalEditor=page.locator(".crm-renewal-editor");
   await renewalEditor.getByLabel("Тип сигнала",{exact:true}).selectOption({label:"Health snapshot"});
   await renewalEditor.getByLabel("ID источника (для Risk: playbookId:snapshotId)",{exact:true}).fill(renewalSnapshotId);
   await renewalEditor.getByLabel("Версия источника",{exact:true}).fill("1");
   await mutation(renewalEditor.getByRole("button",{name:"Создать координацию",exact:true}),
     CustomerSuccessService.method.createRenewalCoordination);
   const renewalRecordId=await firstId("crm_customer_success_renewal_records","source_id",renewalSnapshotId);
   const renewalRow=record((await sql(
     "SELECT id,plan_id,account_id,source_kind,source_version,decision,linked_deal_id,version FROM crm_customer_success_renewal_records WHERE tenant=? AND id=?",
     tenantA,renewalRecordId,
   ))[0]);
   assert.equal(renewalRow.plan_id,successPlanId);
   assert.equal(renewalRow.account_id,accountId);
   assert.equal(renewalRow.source_kind,"health_snapshot");
   assert.equal(renewalRow.source_version,1);
   assert.equal(renewalRow.decision,"open");
   assert.equal(renewalRow.linked_deal_id,null);
   assert.equal(renewalRow.version,1);
   assert.equal(number(record((await sql(
     "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=?",
     tenantA,renewalRecordId,
   ))[0]).n),1);
   assert.equal(number(record((await sql(
     "SELECT COUNT(*) AS n FROM crm_customer_success_renewal_receipts WHERE tenant=? AND resource_id=?",
     tenantA,renewalRecordId,
   ))[0]).n),1);
   await reloadDocument();
   await page.getByRole("heading",{name:"Успех клиента",exact:true}).waitFor();
   await expect(page.locator(".crm-renewal-detail")).toContainText(renewalSnapshotId);
   await page.getByLabel("Связь с Sales Deal",{exact:true}).selectOption({label:"Без связи"});
   await expect(page.locator(".crm-renewal-detail")).toContainText(renewalSnapshotId);
   await page.getByLabel("Связь с Sales Deal",{exact:true}).selectOption({label:"Связанные"});
   await expect(page.getByText("В очереди пока нет записей.",{exact:true})).toBeVisible();
   await page.getByLabel("Связь с Sales Deal",{exact:true}).selectOption({label:"Все"});
   await expect(page.locator(".crm-renewal-detail")).toContainText(renewalSnapshotId);
   const renewalReadAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
   await navigate("customer-success?accountId="+encodeURIComponent(accountId)+"&renewalId="+encodeURIComponent(renewalRecordId),"Успех клиента");
   await expect(page.locator(".crm-renewal-detail")).toContainText(renewalSnapshotId);
   await reloadDocument();
   await expect(page.locator(".crm-renewal-detail")).toContainText(renewalSnapshotId);
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),renewalReadAudit);
   checkpoint("W10C exact renewal source route and reload, zero read mutations");
   checkpoint("Customer Success renewal coordination create, link filter and reload readback");
   const successReceipts=await sql(
     "SELECT resource_kind,version FROM crm_customer_success_receipts r WHERE r.tenant=? AND ("+
     "(r.resource_kind='plan' AND r.resource_id=?) OR "+
     "(r.resource_kind='milestone' AND r.resource_id=?) OR "+
     "(r.resource_kind='health_snapshot' AND r.resource_id IN "+
     "(SELECT id FROM crm_customer_success_health_snapshots WHERE tenant=? AND account_id=? AND plan_id=?))) "+
     "ORDER BY resource_kind,version",
     tenantA,successPlanId,successMilestoneId,tenantA,accountId,successPlanId,
   );
   assert.deepEqual(successReceipts.map(row=>[String(row.resource_kind),Number(row.version)]),[
     ["health_snapshot",1],["milestone",1],["milestone",2],["milestone",3],["plan",1],["plan",2],
   ],"all six plan, milestone and health commits must have exact version receipts");
   const successAuditRows=await sql(
     "SELECT action,actor FROM crm_audit WHERE tenant_id=? AND action LIKE 'customer_success.%' AND subject_id IN (?,?,?) ORDER BY action",
     tenantA,successPlanId,successMilestoneId,String(snapshots[0]?.id),
   );
   assert.deepEqual(successAuditRows.map(row=>String(row.action)),[
     "customer_success.health.refresh","customer_success.milestone.create",
     "customer_success.milestone.update","customer_success.milestone.update",
     "customer_success.plan.create","customer_success.plan.update",
   ],"each of the six plan, milestone and health commits must be audited");
   assert.ok(successAuditRows.every(row=>row.actor===adminIdentity),"Customer Success audit actor must be the authenticated operator");
   await page.getByRole("heading",{name:"Customer Health Score",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Renewal Readiness",exact:true}).waitFor();
   await page.getByRole("heading",{name:"История плана и контрольных этапов",exact:true}).waitFor();
   await page.getByText(/Контрольная точка · update · версия 3/).waitFor();
   // Observe the actual Rust Connect read after a full document reload. The
   // binary payload check is intentionally limited to this synthetic fixture
   // title; it distinguishes an owner/D1 read defect from a React projection
   // defect without storing response bodies or customer data in CI artifacts.
   const milestoneListRead=page.waitForResponse(response=>
     matchesRpcPath(response,fixtureRpcPath(CustomerSuccessService.method.listOnboardingMilestones))&&
     response.request().method()==="POST");
   await reloadDocument();
   await expect(page.getByLabel("Название",{exact:true})).toHaveValue(successPlanName,{timeout:10000});
   const milestoneListResponse=await milestoneListRead;
   assert.equal(milestoneListResponse.status(),200);
   // The milestone history is loaded asynchronously after the milestone list.
   // Wait for its latest event before asserting uniqueness in the onboarding card;
   // otherwise the global page can temporarily contain only one matching row.
   await expect(page.getByText(/Контрольная точка · update · версия 3/))
     .toBeVisible({timeout:10000});
   const milestoneListPayload=await milestoneListResponse.body();
   const ownerReturnedMilestone=milestoneListPayload.includes(Buffer.from(successMilestoneTitle));
   const ownerReturnedEvidence=milestoneListPayload.includes(Buffer.from(completionEvidence));
   console.log(JSON.stringify({event:"crm.customer-success.reload-readback",
     owner_http_status:milestoneListResponse.status(),owner_returned_milestone:ownerReturnedMilestone,
     owner_returned_evidence:ownerReturnedEvidence}));
   assert.ok(ownerReturnedMilestone,
     "reloaded ListOnboardingMilestones response must include the persisted milestone title");
   assert.ok(ownerReturnedEvidence,
     "reloaded ListOnboardingMilestones response must include the persisted Activities evidence");
   const onboardingSection=page.locator("section").filter({
     has:page.getByRole("heading",{name:"Онбординг и контрольные этапы",exact:true}),
   });
   const milestoneRow=onboardingSection.locator(".crm-record-row").filter({hasText:successMilestoneTitle});
   await expect(milestoneRow).toHaveCount(1,{timeout:10000});
   const milestoneVisibility=await milestoneRow.evaluate(element=>{
     const chain:Array<{tag:string;className:string;hidden:boolean;inert:boolean;ariaHidden:string;
       display:string;visibility:string;contentVisibility:string;opacity:string;transform:string;
       clipPath:string;checkVisibility:boolean;clientRects:number;width:number;height:number}>=[];
     let node:HTMLElement|null=element as HTMLElement;
     while(node&&chain.length<8){
       const style=getComputedStyle(node),rect=node.getBoundingClientRect();
       chain.push({tag:node.tagName,className:typeof node.className==="string"?node.className:"",
         hidden:node.hasAttribute("hidden"),inert:node.hasAttribute("inert"),
         ariaHidden:node.getAttribute("aria-hidden")??"",display:style.display,
         visibility:style.visibility,contentVisibility:style.contentVisibility,
         opacity:style.opacity,transform:style.transform,clipPath:style.clipPath,
         checkVisibility:node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}),
         clientRects:node.getClientRects().length,
         width:Math.round(rect.width),height:Math.round(rect.height)});
       node=node.parentElement;
     }
     return chain;
   });
   const milestoneLocatorCount=await milestoneRow.count();
   let playwrightVisible:boolean|null=null;
   let visibilityError:string|undefined;
   try {playwrightVisible=await milestoneRow.isVisible();}
   catch(error){visibilityError=error instanceof Error?error.name:"UnknownError";}
   const browserConnected=page.context().browser()?.isConnected()??false;
   console.log(JSON.stringify({event:"crm.customer-success.milestone-visibility",
     page_errors:pageErrors.length,page_closed:page.isClosed(),browser_connected:browserConnected,
     locator_count:milestoneLocatorCount,playwright_visible:playwrightVisible,
     visibility_error:visibilityError,chain:milestoneVisibility}));
   assert.equal(page.isClosed(),false,"Customer Success browser page must remain open after reload");
   assert.equal(browserConnected,true,"Customer Success Chromium process must remain connected");
   assert.equal(visibilityError,undefined,"Playwright must be able to inspect the reloaded milestone");
   assert.equal(milestoneLocatorCount,1,"reloaded milestone projection must remain unique");
   assert.equal(playwrightVisible,true,"reloaded milestone projection must be visible to Chromium");
   await expect(page.getByText("Подтверждение: "+completionEvidence,{exact:true})).toBeVisible({timeout:10000});
   await expect(page.getByRole("heading",{name:"Customer Health Score",exact:true})).toBeVisible();
   await expect(page.getByRole("heading",{name:"Renewal Readiness",exact:true})).toBeVisible();
   await page.getByLabel("Задача",{exact:true}).fill("Browser CS follow-up "+runId);
   await page.getByLabel("Описание",{exact:true}).fill("Explicit follow-up requested by the operator");
   await page.getByLabel("Срок",{exact:true}).last().fill("2030-06-01T12:00");
   await mutation(page.getByRole("button",{name:"Создать follow-up Task",exact:true}),CustomerSuccessService.method.createFollowUpTask);
   const tasksAfterExplicit=number((await sql("SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=? AND account_id=?",tenantA,accountId))[0]?.n);
   assert.equal(tasksAfterExplicit,tasksBeforeHealth+1,"only the explicit follow-up command may add one Activities Task");
   checkpoint("Customer Success plan, onboarding, verified evidence, health, renewal and explicit Activities follow-up");

   const reviewAgenda="Browser business review "+runId;
   const riskTitle="Browser risk playbook "+runId;
   await page.setViewportSize({width:390,height:844});
   const stakeholderSection=page.locator("section").filter({has:page.getByRole("heading",{name:"Карта участников клиента",exact:true})});
   await selectPagedPicker(page,"Участник карты",partyId);
   await page.getByLabel("Роль участника карты",{exact:true}).selectOption({label:"Куратор клиента"});
   await mutation(page.getByRole("button",{name:"Добавить участника карты",exact:true}),CustomerSuccessService.method.saveStakeholderMap);
   const mappedParty=stakeholderSection.locator(".crm-record-row").filter({has:page.getByRole("link",{name:"Browser Updated "+runId,exact:true})});
   await expect(mappedParty.first()).toBeVisible();
   await expect(stakeholderSection.getByText(/Отсутствующие роли:.*Принимает решения/)).toBeVisible();
   await page.getByLabel("Дата встречи",{exact:true}).fill("2030-06-01T10:00");
   await selectPagedPicker(page,"Участник встречи",partyId);
   await page.getByRole("button",{name:"Добавить участника встречи",exact:true}).click();
   await expect(page.getByRole("list",{name:"Участники встречи"}).getByRole("listitem")).toHaveCount(1);
   await page.getByLabel("Повестка",{exact:true}).fill(reviewAgenda);
   await page.getByLabel("Результаты встречи",{exact:true}).fill("Progress confirmed");
   await page.getByLabel("Решения встречи",{exact:true}).fill("Continue rollout");
   await page.getByLabel("Риски встречи",{exact:true}).fill("Renewal risk");
   await page.getByLabel("Следующее действие встречи",{exact:true}).fill("Confirm next milestone");
   await page.getByLabel("Задача после встречи",{exact:true}).selectOption(successEvidenceTaskId);
   await page.getByRole("button",{name:"Добавить задачу встречи",exact:true}).click();
   const selectedReviewTasks=page.getByRole("list",{name:"Задачи встречи"});
   await expect(selectedReviewTasks.getByRole("link",{name:successEvidenceTaskName,exact:true})).toBeVisible();
   await page.getByRole("button",{name:"Исключить задачу",exact:true}).click();
   await expect(selectedReviewTasks.getByRole("listitem")).toHaveCount(0);
   await page.getByLabel("Задача после встречи",{exact:true}).selectOption(successEvidenceTaskId);
   await page.getByRole("button",{name:"Добавить задачу встречи",exact:true}).click();
   await mutation(page.getByRole("button",{name:"Сохранить обзор",exact:true}),CustomerSuccessService.method.saveCustomerReview);
   const reviewSection=page.locator("section").filter({has:page.getByRole("heading",{name:"Обзоры и план контактов",exact:true})});
   const reviewRow=reviewSection.locator(".crm-record-row").filter({hasText:reviewAgenda}).first();
   await expect(reviewRow).toBeVisible();
   await expect(reviewRow.getByRole("link",{name:"Browser Updated "+runId,exact:true})).toBeVisible();
   await expect(reviewRow.getByRole("link",{name:successEvidenceTaskName,exact:true})).toBeVisible();
   const reviewAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n;
   await reviewRow.getByRole("link",{name:successEvidenceTaskName,exact:true}).click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.goBack();
   await expect(reviewRow.getByRole("link",{name:successEvidenceTaskName,exact:true})).toBeVisible();
   await reloadDocument();
   await expect(reviewRow.getByRole("link",{name:successEvidenceTaskName,exact:true})).toBeVisible();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n,reviewAudit);
   await page.setViewportSize({width:1280,height:720});
   await page.getByLabel("Название Risk Playbook",{exact:true}).fill(riskTitle);
   await page.getByLabel("Порог Health Score",{exact:true}).fill("100");
   await page.getByLabel("Название задачи риска",{exact:true}).fill("Browser risk follow-up "+runId);
   await page.getByLabel("Описание задачи риска",{exact:true}).fill("Owner-approved action");
   await mutation(page.getByRole("button",{name:"Утвердить Risk Playbook",exact:true}),CustomerSuccessService.method.saveRiskPlaybook);
   const savedPlaybook=record((await sql("SELECT id,version FROM crm_customer_success_review_versions WHERE tenant=? AND account_id=? AND kind='risk_playbook' AND json_extract(state,'$.title')=?",tenantA,accountId,riskTitle))[0]);
   const riskPlaybookSelection=String(savedPlaybook.id)+"@"+String(savedPlaybook.version);
   await page.getByLabel("Версия Risk Playbook",{exact:true}).selectOption(riskPlaybookSelection);
   const riskSnapshot=String(snapshots[0]?.id);
   await page.getByLabel("Health snapshot для оценки",{exact:true}).selectOption(riskSnapshot);
   await mutation(page.getByRole("button",{name:"Выполнить Risk Playbook",exact:true}),CustomerSuccessService.method.evaluateRiskPlaybook);
   const riskEvaluation=record((await sql("SELECT decision,task_id,task_version FROM crm_customer_success_risk_evaluations WHERE tenant=? AND account_id=? AND playbook_id=? AND snapshot_id=?",tenantA,accountId,String(savedPlaybook.id),riskSnapshot))[0]);
   const riskTaskCount=number((await sql("SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=? AND account_id=?",tenantA,accountId))[0]?.n);
   assert.ok(["threshold_crossed","already_at_risk","insufficient_data"].includes(String(riskEvaluation.decision)));
   if(riskEvaluation.decision==="threshold_crossed"){
     assert.equal(riskEvaluation.task_version,1);
     assert.equal(riskTaskCount,tasksAfterExplicit+1);
   }else assert.equal(riskTaskCount,tasksAfterExplicit);
   await mutation(page.getByRole("button",{name:"Выполнить Risk Playbook",exact:true}),CustomerSuccessService.method.evaluateRiskPlaybook,{replay:true});
   assert.equal(number((await sql("SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=? AND account_id=?",tenantA,accountId))[0]?.n),riskTaskCount);
   await reloadDocument();
   await expect(reviewSection.locator(".crm-record-row").filter({hasText:reviewAgenda}).first()).toBeVisible({timeout:10000});
   await expect(mappedParty.first()).toBeVisible({timeout:10000});
   const riskSection=page.locator("section").filter({has:page.getByRole("heading",{name:"Risk Playbooks",exact:true})});
   await expect(riskSection.locator(".crm-record-row").filter({hasText:riskSnapshot}).first()).toBeVisible({timeout:10000});
   checkpoint("W10C Customer Success named mobile participants/tasks, uncovered role, owner link Back/reload without writes, review/risk evidence and no duplicate tasks");

   await navigate("contacts","Контакты");
   await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
   await selectPagedPicker(page,"Участник",partyId);
   await page.getByLabel("Значение контакта",{exact:true}).fill("browser-"+runId+"@example.org");
   await recoverOwnerWrite({
     owner:"contact-point",method:ContactPointService.method.createContactPoint,
     readMethod:ContactPointService.method.getContactPoint,storageKey:"crm.contact.pending.v1",
     auditAction:"contact_points.create",heading:"Контакты",
     trigger:()=>page.getByRole("button",{name:"Сохранить контакт",exact:true}).click()
   });
   syntheticPrivateProbes.push({kind:"contact-email",request_id:writes.at(-1)?.request_id,
     value:"browser-"+runId+"@example.org"});
   const browserSalesContactId=await firstId("crm_contact_point_records","normalized_value",
     "browser-"+runId+"@example.org");
   await page.locator("section").filter({has:page.getByRole("heading",{name:"browser-"+runId+"@example.org",exact:true})})
     .getByRole("button",{name:"Редактировать контакт",exact:true}).click();
   await page.getByRole("heading",{name:"Изменить контакт",exact:true}).waitFor();
   await page.getByLabel("Предпочтительный",{exact:true}).check();
   await mutation(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.updateContactPoint);
   // Filter by the known user-facing name, never by copying the Party ID.
   await search("Поиск: Фильтр по участнику","Browser Updated "+runId,PartyService.method.listParties);
   await page.getByLabel("Фильтр по участнику",{exact:true})
     .locator('option[value="'+partyId+'"]').waitFor({state:"attached"});
   await page.getByLabel("Фильтр по участнику",{exact:true}).selectOption(partyId);
   await page.getByRole("heading",{name:"browser-"+runId+"@example.org",exact:true}).waitFor();
   const contactCard=page.locator("section").filter({has:page.getByRole("heading",
     {name:"browser-"+runId+"@example.org",exact:true})});
   await contactCard.getByRole("link",{name:"Browser Updated "+runId,exact:true}).waitFor();
   checkpoint("S-M1-A named Contact filter and authorized Party link");
   // Use the owner-tested fictional NANP 555-0102 fixture, not the UK drama range.
   const privatePhone="+12025550102";
   await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
   await selectPagedPicker(page,"Участник",partyId);
   await page.getByLabel("Тип контакта",{exact:true}).selectOption("2");
   await page.getByLabel("Значение контакта",{exact:true}).fill(privatePhone);
   await mutation(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.createContactPoint);
   syntheticPrivateProbes.push({kind:"contact-phone",request_id:writes.at(-1)?.request_id,value:privatePhone});
   const contactFilterAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await page.getByLabel("Способ связи",{exact:true}).selectOption("2");
   await page.getByRole("heading",{name:privatePhone,exact:true}).waitFor();
   await page.getByRole("heading",{name:"browser-"+runId+"@example.org",exact:true})
     .waitFor({state:"hidden"});
   await page.getByLabel("Статус контактов",{exact:true}).selectOption("2");
   await page.getByText("Контактов пока нет.",{exact:true}).waitFor();
   await page.getByLabel("Статус контактов",{exact:true}).selectOption("1");
   await page.getByRole("heading",{name:privatePhone,exact:true}).waitFor();
   await page.getByLabel("Способ связи",{exact:true}).selectOption("");
   await page.getByRole("heading",{name:"browser-"+runId+"@example.org",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     contactFilterAuditBefore,"Contact filter requests must not write audit");
   checkpoint("M1-04 typed Contact kind+status filters before page limit, Party scope unchanged");
   // M1-06: Account360 must link straight to the exact owned ContactPoint
   // and either end of a Relationship, never to a 25-row list page where
   // the record may not be visible. Direct Get checks both tenant and Party.
   const linkedRelationshipRows=await sql("SELECT id FROM crm_party_relationship_records "+
     "WHERE tenant='"+tenantSql+"' AND from_party='"+partyId+"' AND to_party='"+otherPartyId+"'");
   assert.equal(linkedRelationshipRows.length,1);
   const linkedRelationshipId=string(linkedRelationshipRows[0]?.id);
   const overviewNavigationAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await navigate("accounts/"+accountId,"Карточка клиента");
   const emailFromAccount=page.getByRole("link",{name:"browser-"+runId+"@example.org",exact:true});
   await emailFromAccount.waitFor();
   assert.equal(await emailFromAccount.getAttribute("href"),
     "#contacts?partyId="+partyId+"&contactPointId="+browserSalesContactId);
   const contactFromOverviewRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(ContactPointService.method.getContactPoint))&&
     r.request().method()==="POST");
   await emailFromAccount.click();
   assert.equal((await contactFromOverviewRead).status(),200);
   await page.getByRole("heading",{name:"Карточка контакта",exact:true}).waitFor();
   await page.getByText("ID контакта: "+browserSalesContactId,{exact:true}).waitFor();
   assert.equal(new URL(await page.url()).hash,
     "#contacts?partyId="+partyId+"&contactPointId="+browserSalesContactId);
   await reloadDocument();
   await page.getByRole("heading",{name:"Карточка контакта",exact:true}).waitFor();
   await page.getByText("ID контакта: "+browserSalesContactId,{exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   const relationshipFromAccount=page.getByRole("link",{name:"browser_relation_"+runId,exact:true});
   await relationshipFromAccount.waitFor();
   assert.equal(await relationshipFromAccount.getAttribute("href"),
     "#relationships?partyId="+partyId+"&relationshipId="+linkedRelationshipId);
   const relationshipFromOverviewRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyRelationshipService.method.getPartyRelationship))&&
     r.request().method()==="POST");
   await relationshipFromAccount.click();
   assert.equal((await relationshipFromOverviewRead).status(),200);
   await page.getByRole("heading",{name:"Карточка связи",exact:true}).waitFor();
   await page.getByRole("heading",{name:"browser_relation_"+runId,exact:true}).waitFor();
   await page.getByText(/Неактивна · с/).waitFor();
   assert.equal(new URL(await page.url()).hash,
     "#relationships?partyId="+partyId+"&relationshipId="+linkedRelationshipId);
   await reloadDocument();
   await page.getByRole("heading",{name:"Карточка связи",exact:true}).waitFor();
   await page.getByRole("heading",{name:"browser_relation_"+runId,exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   checkpoint("M1-06 Account360 direct Contact/Relationship Get, exact named links, reload and Back");
   // A real contact for another Party (or a real relation between other
   // Parties) must never be rendered as belonging to the scoped Party.
   const wrongPartyContactRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(ContactPointService.method.getContactPoint))&&
     r.request().method()==="POST");
   await navigate("contacts?partyId="+otherPartyId+"&contactPointId="+browserSalesContactId,
     "Карточка контакта");
   assert.equal((await wrongPartyContactRead).status(),200,
     "same-tenant Contact Get succeeds but the unrelated Party must not render it");
   await page.getByRole("heading",{name:/Контакт не принадлежит выбранному участнику/}).waitFor();
   await expect(page.getByRole("heading",{name:"browser-"+runId+"@example.org",exact:true}))
     .toHaveCount(0);
   const wrongPartyRelationshipRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyRelationshipService.method.getPartyRelationship))&&
     r.request().method()==="POST");
   await navigate("relationships?partyId="+accountId+"&relationshipId="+linkedRelationshipId,
     "Карточка связи");
   assert.equal((await wrongPartyRelationshipRead).status(),200,
     "same-tenant Relationship Get succeeds but the unrelated Party must not render it");
   await page.getByRole("heading",{name:/Связь не относится к выбранному участнику/}).waitFor();
   await expect(page.getByRole("heading",{name:"browser_relation_"+runId,exact:true}))
     .toHaveCount(0);
   await navigate("contacts?partyId="+partyId+"&contactPointId=bad%2Fid","Страница не найдена");
   await navigate("relationships?partyId="+partyId+"&relationshipId="+linkedRelationshipId+
     "&relationshipId="+linkedRelationshipId,"Страница не найдена");
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     overviewNavigationAudit,"Account360 and focused Get navigation may never write audit");
   checkpoint("M1-06 wrong-party, malformed and duplicate routes fail closed, no write");
   if(features.includes("native-ci")){
     // W10C contextual onboarding: start at Workday and enter the real Task owner.
     const onboardingReadAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n;
     await navigate("workday","Рабочий день");
     await page.getByText("Как начать работу",{exact:true}).click();
     const workdayGuide=page.getByRole("region",{name:"Первые шаги в CRM"});
     await workdayGuide.getByRole("link",{name:"Импортировать клиентские данные",exact:true}).waitFor();
     await workdayGuide.getByRole("link",{name:"Создать первую задачу",exact:true}).click();
     await page.getByRole("heading",{name:"Задачи",exact:true}).waitFor();
     assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n,onboardingReadAudit,
       "Contextual help and navigation are read-only");
   }else await navigate("tasks","Задачи");
   await page.getByRole("button",{name:"Новая задача",exact:true}).click();
   await page.getByLabel("Тема задачи",{exact:true}).fill("Browser Task "+runId);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   const lifecycleDue="2030-06-03T12:00:00";
   await page.getByLabel("Срок",{exact:true}).fill(lifecycleDue);
   await recoverOwnerWrite({
     owner:"task",method:TaskService.method.createTask,
     readMethod:TaskService.method.getTask,storageKey:"crm.task.pending.v1",
     auditAction:"activity_tasks.create",heading:"Задачи",
     trigger:()=>page.getByRole("button",{name:"Создать задачу",exact:true}).click()
   });
   syntheticPrivateProbes.push({kind:"task-subject",request_id:writes.at(-1)?.request_id,
     value:"Browser Task "+runId});
   const taskId=await firstId("crm_activity_task_records","subject","Browser Task "+runId);
   const taskCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Task "+runId,exact:true})});
   const guideTaskAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",tenantA,taskId))[0]).n;
   assert.equal(guideTaskAudit,1);
   await taskCard.getByRole("link",{name:"Открыть карточку задачи",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Задачи",exact:true}).waitFor();
   await taskCard.getByRole("link",{name:"Открыть карточку задачи",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='activity_tasks.create'",tenantA,taskId))[0]).n,guideTaskAudit);
   // M1-08: signed React uses the existing original Task owner to set,
   // reschedule and no-op an existing Task reminder (not a second scheduler).
   await taskCard.getByRole("button",{name:"Назначить напоминание",exact:true}).click();
   await page.getByRole("heading",{name:"Напоминание задачи",exact:true}).waitFor();
   await page.getByLabel("Время напоминания",{exact:true}).fill("2030-06-01T12:00");
   await mutation(page.getByRole("button",{name:"Сохранить напоминание",exact:true}),TaskService.method.scheduleReminder);
   assert.equal(record((await sql("SELECT version FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+taskId+"'"))[0]).version,2);
   const scheduledAudits=async()=>record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+
     "' AND subject_id='"+taskId+"' AND action='activity_tasks.reminder_scheduled'"))[0]).n;
   assert.equal(await scheduledAudits(),1,"one real schedule receipt and audit");
   await taskCard.getByRole("button",{name:"Изменить напоминание",exact:true}).click();
   await page.getByLabel("Время напоминания",{exact:true}).fill("2030-06-02T12:00");
   await mutation(page.getByRole("button",{name:"Сохранить напоминание",exact:true}),TaskService.method.scheduleReminder);
   assert.equal(record((await sql("SELECT version FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+taskId+"'"))[0]).version,3);
   assert.equal(await scheduledAudits(),2,"rescheduling writes exactly one new audit");
   await taskCard.getByRole("button",{name:"Изменить напоминание",exact:true}).click();
   await page.getByLabel("Время напоминания",{exact:true}).fill("2030-06-02T12:00");
   await page.getByRole("button",{name:"Сохранить напоминание",exact:true}).click();
   await page.getByRole("heading",{name:/Изменений не было/}).waitFor();
   assert.equal(record((await sql("SELECT version FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+taskId+"'"))[0]).version,3);
   assert.equal(await scheduledAudits(),2,"same-time no-op has no D1 audit or receipt");
   await reloadDocument();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   const lifecycleRead=async()=>{
     const method=TaskService.method.getTask;
     const reply=await page.request.post(base+fixtureRpcPath(method),{headers:{"content-type":"application/proto","connect-protocol-version":"1"},
       data:Buffer.from(encodeFixtureRpcInput(method,{taskId}))});
     assert.equal(reply.status(),200);
     const response=decodeFixtureRpcOutput(method,new Uint8Array(await reply.body()));
     assert.ok(response.task&&response.task.taskId===taskId);
     return {...response.task,lastCompletedReminderAt:response.lastCompletedReminderAt};
   };
   const lifecycleDateText=async(seconds:bigint,nanos:number)=>{
     const policy=await datePolicy(page);
     return page.evaluate(value=>new Date(Number(value.seconds)*1000+Math.floor(value.nanos/1000000))
       .toLocaleString(value.locale,{timeZone:value.timezone}),{seconds:seconds.toString(),nanos,...policy});
   };
   const beforeDone=await lifecycleRead();
   assert.equal(beforeDone.status,1);
   assert.equal(beforeDone.version,3n);
   assert.equal(beforeDone.dueAt?.seconds,BigInt(Date.parse(lifecycleDue+"Z")/1000));
   assert.equal(beforeDone.dueAt?.nanos,0);
   assert.equal(beforeDone.reminderAt?.seconds,BigInt(Date.parse("2030-06-02T12:00:00Z")/1000));
   assert.equal(beforeDone.reminderAt?.nanos,0);
   assert.equal(beforeDone.lastCompletedReminderAt,undefined);
   assert.ok(beforeDone.dueAt&&beforeDone.reminderAt);
   const lifecycleDueText=await lifecycleDateText(beforeDone.dueAt.seconds,beforeDone.dueAt.nanos);
   const lifecycleReminderText=await lifecycleDateText(beforeDone.reminderAt.seconds,beforeDone.reminderAt.nanos);
   await taskCard.getByText("Напоминание: "+lifecycleReminderText,{exact:true}).waitFor();
   await taskCard.getByText("Срок: "+lifecycleDueText+" · Открыта",{exact:true}).waitFor();
   checkpoint("M1-08 original Task ScheduleReminder set/reschedule/no-op/reload and D1 audit");
   await mutation(taskCard.getByRole("button",{name:"Выполнить задачу",exact:true}),TaskService.method.completeTask);
   assert.equal(record((await sql("SELECT json_extract(state,'$.status') AS status FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+taskId+"'"))[0]).status,"completed");
   const completedLifecycleAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await taskCard.getByRole("link",{name:"Открыть карточку задачи",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await reloadDocument();
   const afterDone=await lifecycleRead();
   assert.equal(afterDone.version,4n);
   assert.equal(afterDone.status,2);
   assert.deepEqual(afterDone.dueAt,beforeDone.dueAt);
   assert.equal(afterDone.reminderAt,undefined);
   assert.deepEqual(afterDone.lastCompletedReminderAt,beforeDone.reminderAt);
   assert.ok(afterDone.completedAt&&afterDone.completedAt.seconds>0n);
   await taskCard.getByText("Срок: "+lifecycleDueText+" · Выполнена",{exact:true}).waitFor();
   await taskCard.getByText("Напоминание: — · Активное напоминание сброшено",{exact:true}).waitFor();
   await taskCard.getByText("Последнее назначенное напоминание: "+lifecycleReminderText,{exact:true}).waitFor();
   await taskCard.getByText("Завершена: "+await lifecycleDateText(afterDone.completedAt.seconds,afterDone.completedAt.nanos),{exact:true}).waitFor();
   await expect(taskCard.getByRole("button",{name:"Выполнить задачу",exact:true})).toHaveCount(0);
   await page.goBack();
   await page.getByRole("heading",{name:"Задачи",exact:true}).waitFor();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),completedLifecycleAudit);
   checkpoint("W10C F03-01 exact original last reminder and deadline after completion and reload; active reminder cleared");
   await search("Поиск: Фильтр по клиенту","Browser Account "+runId,AccountService.method.listAccounts);
   await page.getByLabel("Фильтр по клиенту",{exact:true})
     .locator('option[value="'+accountId+'"]').waitFor({state:"attached"});
   await page.getByLabel("Фильтр по клиенту",{exact:true}).selectOption(accountId);
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   const taskAccount=page.locator("section").filter({has:page.getByRole("heading",
     {name:"Browser Task "+runId,exact:true})});
   await taskAccount.getByRole("link",{name:"Browser Account "+runId,exact:true}).waitFor();
   checkpoint("S-M1-A named Task Account filter and detail link");
   await page.getByRole("button",{name:"Новая задача",exact:true}).click();
   await page.getByLabel("Тема задачи",{exact:true}).fill("Browser Urgent "+runId);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   await page.getByLabel("Приоритет",{exact:true}).selectOption("4");
   await mutation(page.getByRole("button",{name:"Создать задачу",exact:true}),TaskService.method.createTask);
   const urgentId=await firstId("crm_activity_task_records","subject","Browser Urgent "+runId);
   const beforeTaskFilters=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   // Find a real Task by subject without manually paging through opaque IDs.
   await page.getByLabel("Поиск задач",{exact:true}).fill("Browser Urgent "+runId);
   await page.getByRole("button",{name:"Найти задачу по названию",exact:true}).click();
   assert.ok(new URL(page.url()).hash.includes("search="),"Task search owns the native URL");
   await page.getByRole("heading",{name:"Browser Urgent "+runId,exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor({state:"hidden"});
   await reloadDocument();
   await page.getByRole("heading",{name:"Browser Urgent "+runId,exact:true}).waitFor();
   await page.getByRole("button",{name:"Сбросить поиск задач",exact:true}).click();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   const filterTasks=async(label: string,value: string)=>{
     const response=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(TaskService.method.listTasks))&&r.request().method()==="POST");
     await page.getByLabel(label,{exact:true}).selectOption(value);
     assert.equal((await response).status(),200);
   };
   await filterTasks("Приоритет задач","4");
   await page.getByRole("heading",{name:"Browser Urgent "+runId,exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor({state:"hidden"});
   await filterTasks("Статус задачи","2");
   await page.getByText("Задач пока нет.",{exact:true}).waitFor();
   await filterTasks("Приоритет задач","2");
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Urgent "+runId,exact:true}).waitFor({state:"hidden"});
   const rowAccountReads=[];
   const trackAccountRead=(request: Request)=>{
     if(new URL(request.url()).pathname===fixtureRpcPath(AccountService.method.getAccount))rowAccountReads.push(request.url());
   };
   page.on("request",trackAccountRead);
   await filterTasks("Статус задачи","");
   await filterTasks("Приоритет задач","");
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Urgent "+runId,exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,beforeTaskFilters);
   await expect(taskCard.locator('a[href="#accounts/'+accountId+'"]')).toHaveText(/.+/);
   page.off("request",trackAccountRead);
   assert.equal(rowAccountReads.length,0,"rendered task lists must use the account labels from ListTasks");
   // Real React -> generated Connect UpdateTask -> D1 and audit -> reload.
   const urgentCard=page.locator("section").filter({has:page.getByRole("heading",
     {name:"Browser Urgent "+runId,exact:true})});
   await urgentCard.getByRole("button",{name:"Редактировать задачу",exact:true}).click();
   await page.getByRole("heading",{name:"Изменить задачу",exact:true}).waitFor();
   await page.getByLabel("Тема задачи: изменение",{exact:true}).fill("Browser Edited Urgent "+runId);
   await page.getByLabel("Описание задачи: изменение",{exact:true}).fill("Edited from UI");
   await page.getByLabel("Приоритет: изменение",{exact:true}).selectOption("3");
   await mutation(page.getByRole("button",{name:"Сохранить изменения задачи",exact:true}),TaskService.method.updateTask);
   const savedEdit=record((await sql("SELECT version,json_extract(state,'$.subject') AS subject,json_extract(state,'$.priority') AS priority FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+urgentId+"'"))[0]);
   assert.equal(savedEdit.version,2);
   assert.equal(savedEdit.subject,"Browser Edited Urgent "+runId);
   assert.equal(savedEdit.priority,"high");
   assert.deepEqual((await sql("SELECT action FROM crm_audit WHERE tenant_id='"+tenantSql+"' AND subject_id='"+urgentId+"' ORDER BY rowid")).map(x=>x.action),
     ["activity_tasks.create","activity_tasks.update"]);
   await reloadDocument();
   await page.getByRole("heading",{name:"Browser Edited Urgent "+runId,exact:true}).waitFor();
   await filterTasks("Приоритет задач","4");
   await page.getByText("Задач пока нет.",{exact:true}).waitFor();
   await filterTasks("Приоритет задач","3");
   await page.getByRole("heading",{name:"Browser Edited Urgent "+runId,exact:true}).waitFor();
   await filterTasks("Приоритет задач","");
   checkpoint("Task UpdateTask via React, D1 audit action, priority filter and reload");
   // An actual salesperson must find and resolve overdue work without paging
   // across technical Task IDs; all reads use the existing signed owner.
   await page.getByRole("button",{name:"Новая задача",exact:true}).click();
   await page.getByLabel("Тема задачи",{exact:true}).fill("Browser Overdue "+runId);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   await page.getByLabel("Срок",{exact:true}).fill("2020-01-01T12:00");
   await mutation(page.getByRole("button",{name:"Создать задачу",exact:true}),TaskService.method.createTask);
   await firstId("crm_activity_task_records","subject","Browser Overdue "+runId);
   const overdueCard=page.locator("section").filter({has:page.getByRole("heading",{
     name:"Browser Overdue "+runId,exact:true})});
   await overdueCard.getByText("Просрочена",{exact:true}).waitFor();
   const overdueReadAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await page.getByLabel("Только просроченные задачи",{exact:true}).check();
   assert.equal(new URL(page.url()).hash,"#tasks?accountId="+accountId+"&overdue=1");
   await page.getByRole("heading",{name:"Browser Overdue "+runId,exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Edited Urgent "+runId,exact:true}).waitFor({state:"hidden"});
   await reloadDocument();
   await expect(page.getByLabel("Только просроченные задачи",{exact:true})).toBeChecked();
   await overdueCard.getByRole("link",{name:"Открыть карточку задачи",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Overdue "+runId,exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Browser Overdue "+runId,exact:true}).waitFor();
   assert.equal(new URL(page.url()).hash,"#tasks?accountId="+accountId+"&overdue=1");
   await navigate("tasks?accountId=missing-account&overdue=1","Задачи");
   await page.getByText("Просроченных задач нет.",{exact:true}).waitFor();
   await navigate("tasks?accountId="+accountId+"&overdue=1","Задачи");
   await page.getByRole("heading",{name:"Browser Overdue "+runId,exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     overdueReadAudit,"Overdue filtering, card navigation and reload are read-only");
   await navigate("tasks?overdue=1&overdue=1","Страница не найдена");
   await navigate("tasks?overdue=invalid","Страница не найдена");
   await navigate("tasks?overdue=1","Задачи");
   await mutation(overdueCard.getByRole("button",{name:"Выполнить задачу",exact:true}),TaskService.method.completeTask);
   // Other overdue tasks (including the native fixture) must remain visible:
   // completion removes ONLY this task, not the entire overdue list.
   await page.getByRole("heading",{name:"Browser Overdue "+runId,exact:true}).waitFor({state:"hidden"});
   await page.getByLabel("Только просроченные задачи",{exact:true}).uncheck();
   await page.getByRole("heading",{name:"Browser Edited Urgent "+runId,exact:true}).waitFor();
   checkpoint("Task due-date triage: overdue-only owner filter/URL/reload/back/complete, no read audit");
   checkpoint("Contact and Task create/complete; priority/status filters preserve records and audit");
   await navigate("sales","Сделки");
   await page.getByRole("button",{name:"Создать воронку",exact:true}).click();
   await page.getByLabel("Название воронки",{exact:true}).fill("Browser Pipeline "+runId);
   const pipelineCreateRoute="**"+fixtureRpcPath(DealService.method.createPipeline);
   let pipelineCreateCalls=0,originalPipelineCreateRequestId;
   await page.route(pipelineCreateRoute,async (route: Route)=>{
     pipelineCreateCalls++;
     const committed=await route.fetch();
     recordResponse(committed);await assertMutation(committed,"CreatePipeline");
     originalPipelineCreateRequestId=string((await committed.headers())["x-request-id"]);
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Сохранить воронку",exact:true}).click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   const pipelineMarker=await pendingMarker("crm.sales.pipeline.pending.v1");
   assert.deepEqual(Object.keys(pipelineMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(pipelineMarker.expectedVersion,"0");
   assert.match(string(pipelineMarker.key),/^[a-f0-9-]{36}$/i);
   await reloadAfterPending();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   const pipelineLookup=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getPipeline))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const pipelineLookupResponse=await pipelineLookup;
   assert.equal(pipelineLookupResponse.status(),200);
   const pipelineLookupRequestId=string((await pipelineLookupResponse.headers())["x-request-id"]);
   assert.match(pipelineLookupRequestId??"",/^[a-f0-9-]{36}$/i);
   const newPipelineId=await firstId("crm_sales_pipeline_records","name","Browser Pipeline "+runId);
   assert.equal(pipelineMarker.resourceId,newPipelineId);
   assert.equal(pipelineCreateCalls,1,"Reload recovery must not re-execute CreatePipeline");
   assert.ok(originalPipelineCreateRequestId);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(originalPipelineCreateRequestId);
   await assertAuditRecovery(originalPipelineCreateRequestId,pipelineLookupRequestId,"sales_pipeline.create","sales-pipeline");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.sales.pipeline.pending.v1")),null);
   ownerRecovery.push({owner:"sales-pipeline",kind:"lookup",
     original_request_id:originalPipelineCreateRequestId,subsequent_request_id:pipelineLookupRequestId});
   await page.unroute(pipelineCreateRoute);
   await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(newPipelineId);
   assert.ok(new URL(page.url()).hash.includes("pipelineId="+newPipelineId),
     "confirmed pipeline selection must have a native URL");
   await reloadDocument();
   await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(newPipelineId);
   await expect(page.getByRole("region",{name:"Kanban — этапы и сделки"})).toBeVisible();
   checkpoint("S5 pipeline lost acknowledgement: opaque marker, immutable receipt lookup, one D1 audit");
   const recordedPipelines=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"' AND subject_id='"+newPipelineId+"' AND action='sales_pipeline.create'");
   assert.equal(record(recordedPipelines[0]).n,1);
   // The test owns its pipeline end-to-end; old test Deals are discarded in 0012.
   const pipelineState=record((await sql("SELECT state FROM crm_sales_pipeline_records WHERE tenant='"+tenantSql+"' AND id='"+newPipelineId+"'"))[0]).state;
   const ownStageIds=records(record(JSON.parse(string(pipelineState))).stages).map(stage=>string(stage.stage_id));
   assert.equal(ownStageIds.length,2,"new user-managed pipeline must have two stages");
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
   await page.getByRole("button",{name:"Новая сделка",exact:true}).click();
   await page.getByLabel("Название сделки",{exact:true}).fill("Browser Deal "+runId);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   const dealContact=page.getByLabel("Основной контакт сделки",{exact:true});
   const preferredEmailOption=dealContact.locator('option[value="'+browserSalesContactId+'"]');
   await preferredEmailOption.waitFor({state:"attached"});
   await expect(preferredEmailOption).toContainText("Email · предпочтительный");
   await expect(preferredEmailOption).not.toContainText(browserSalesContactId);
   await dealContact.selectOption(browserSalesContactId);
   await page.getByLabel("Ожидаемая дата закрытия",{exact:true}).fill("2030-05-21");
   await page.getByLabel("Сумма",{exact:true}).fill("90071992547409.93");
   await page.getByLabel("Источник вероятности",{exact:true}).selectOption("1");
   await page.getByLabel("Категория прогноза",{exact:true}).selectOption("3");
   await page.getByLabel("Вероятность, %",{exact:true}).fill("37.45");
   await page.getByLabel("Название сделки",{exact:true}).fill("   ");
   const invalidCreate=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.createDeal))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Сохранить сделку",exact:true}).click();
   assert.equal((await invalidCreate).status(),400);
   await expect(page.getByRole("dialog").getByText("Название сделки: Проверьте значение.",{exact:true})).toBeVisible();
   await page.getByLabel("Название сделки",{exact:true}).fill("Browser Deal "+runId);
   await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.createDeal);
   const dealId=await firstId("crm_sales_deal_records","name","Browser Deal "+runId);
   assert.ok(dealId);
   const saleCreatedR72=record((await sql("SELECT json_extract(state,'$.primary_contact.resource_id') AS contact_id, "+
     "json_extract(state,'$.expected_close_date.year') AS year, "+
     "json_extract(state,'$.expected_close_date.month') AS month, "+
     "json_extract(state,'$.expected_close_date.day') AS day "+
     "FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.deepEqual(saleCreatedR72,{contact_id:browserSalesContactId,year:2030,month:5,day:21});
   await page.getByText("90071992547409.93 USD · 37.45%",{exact:true}).waitFor();
   // Manual board selection survives the real full Deal route and Back.
   const boardAuditBefore=number(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n);
   await page.locator('a[href="#sales/'+dealId+'"]').first().click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   const detailsFromBoard=page.getByRole("region",{name:"Подробности сделки "+dealId});
   await expect(detailsFromBoard.getByRole("link",{name:"Browser Account "+runId,exact:true}))
     .toHaveAttribute("href","#accounts/"+accountId);
   // SK-05: the actual user records fact-time interactions from the Deal,
   // sees both in chronological order after reload and an Account-only note.
   const dealHistory=detailsFromBoard.getByRole("region",
     {name:"История взаимодействий "+dealId});
   const saveInteraction=async(panel: Locator,kind: number,when: string,body: string)=>{
     await panel.getByLabel("Вид взаимодействия",{exact:true}).selectOption(String(kind));
     await panel.getByLabel("Время события",{exact:true}).fill(when);
     await panel.getByLabel("Что произошло",{exact:true}).fill(body);
     await mutation(panel.getByRole("button",{name:"Добавить в историю",exact:true}),
       InteractionService.method.createInteraction);
     await panel.getByText(body,{exact:true}).waitFor();
   };
   const laterCall="Browser SK05 call "+runId;
   const earlierMeeting="Browser SK05 meeting "+runId;
   const accountNote="Browser SK05 note "+runId;
   await saveInteraction(dealHistory,1,"2026-05-19T12:30",laterCall);
   await saveInteraction(dealHistory,2,"2026-05-18T11:00",earlierMeeting);
   await reloadDocument();
   const dealReloadHistory=page.getByRole("region",
     {name:"История взаимодействий "+dealId});
   await dealReloadHistory.getByText(laterCall,{exact:true}).waitFor();
   await dealReloadHistory.getByText(earlierMeeting,{exact:true}).waitFor();
   const dealText=await dealReloadHistory.locator("ol li").allTextContents();
   assert.ok(dealText[0]?.includes(laterCall)&&dealText[1]?.includes(earlierMeeting),
     "SK05 must sort by fact time, not insertion order");
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_activity_interactions WHERE tenant=? AND deal_id=?",
     tenantA,dealId))[0]).n,2);
   await navigate("accounts/"+accountId,"Карточка клиента");
   const accountTimeline=page.getByRole("region",{name:"История взаимодействий "+accountId});
   await accountTimeline.getByText(laterCall,{exact:true}).waitFor();
   await accountTimeline.getByText(earlierMeeting,{exact:true}).waitFor();
   await saveInteraction(accountTimeline,3,"2026-05-17T10:00",accountNote);
   await reloadDocument();
   const accountReload=page.getByRole("region",{name:"История взаимодействий "+accountId});
   for(const text of [laterCall,earlierMeeting,accountNote])
     await accountReload.getByText(text,{exact:true}).waitFor();
   const accountRows=await accountReload.locator("ol li").allTextContents();
   assert.ok(accountRows[0]?.includes(laterCall)&&accountRows[1]?.includes(earlierMeeting)&&
     accountRows[2]?.includes(accountNote),"Account history must contain deal events and own note");
   const partyTimelineAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await navigate("parties?partyId="+encodeURIComponent(partyId),"Люди и организации");
   const partyAccount=customer360.locator("p").filter({has:page.getByRole("link",{name:"Browser Account "+runId,exact:true})});
   await expect(partyAccount).toContainText("Основной участник");
   await partyAccount.getByRole("button",{name:"История клиента",exact:true}).click();
   const partyTimeline=customer360.getByRole("region",{name:"История выбранного клиента",exact:true});
   await partyTimeline.getByText(laterCall,{exact:true}).waitFor();
   await partyTimeline.getByText(earlierMeeting,{exact:true}).waitFor();
   await partyTimeline.getByText(accountNote,{exact:true}).waitFor();
   await expect(partyTimeline.getByRole("region",{name:"Междоменная история клиента",exact:true})).toBeVisible();
   const partyTimelineRows=await partyTimeline.getByRole("list",{name:"Записи взаимодействий",exact:true}).getByRole("listitem").allTextContents();
   assert.ok(partyTimelineRows[0]?.includes(laterCall)&&partyTimelineRows[1]?.includes(earlierMeeting)&&partyTimelineRows[2]?.includes(accountNote));
   await expect(partyTimeline.getByRole("link",{name:"Связанная сделка",exact:true}).first()).toHaveAttribute("href","#sales/"+dealId);
   assert.ok(partyTimelineRows.every(row=>row.includes("Автор:")&&row.includes("записано:")));
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),partyTimelineAudit);
   const receipts=await sql("SELECT count(*) AS n FROM crm_activity_interaction_receipts WHERE tenant=?",
     tenantA);
   assert.ok(number(receipts[0]?.n)>=3,"each UI write has an original immutable owner receipt");
   await navigate("sales/"+dealId,"Карточка сделки");
   const dealAfterAccountNote=page.getByRole("region",
     {name:"История взаимодействий "+dealId});
   await dealAfterAccountNote.getByText(laterCall,{exact:true}).waitFor();
   assert.equal(await dealAfterAccountNote.getByText(accountNote,{exact:true}).count(),0,
     "Account-only note must not be misattributed to Deal");
   const sk05BackAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   assert.equal(sk05BackAuditBefore,boardAuditBefore+3,
     "three SK-05 interactions must have exactly three new audit records");
   checkpoint("SK-05 React Account+Deal typed interaction history, authored facts, reload, ordering and D1 receipts");
   if(features.includes("native-ci")){
     const beforeLocale=await sql("SELECT state,version FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,dealId);
     const beforeLocaleAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
     const localeContext=await browser.newContext({extraHTTPHeaders:adminHeaders,timezoneId:"UTC",locale:"pl-PL",viewport:{width:390,height:844}});
     try{
       const localized=await localeContext.newPage();
       await localized.goto(base+"/#sales/"+dealId);
       await localized.getByText("Сумма: 90071992547409,93 USD · вероятность: 37,45%",{exact:true}).waitFor();
       const localizedHistory=localized.getByRole("region",{name:"История взаимодействий "+dealId});
       const row=localizedHistory.getByRole("listitem").filter({hasText:laterCall});
       const date=Date.parse("2026-05-19T12:30:00Z");
       const closeDate=new Date("2030-05-21T00:00:00Z");
       const policy=await datePolicy(localized);
       const originalPolicy=await datePolicy(page);
       assert.deepEqual(policy,originalPolicy);
       const polishDate=new Date(date).toLocaleString(policy.locale??"pl-PL",{timeZone:policy.timezone});
       const originalDate=new Date(date).toLocaleString(policy.locale??"en-US",{timeZone:policy.timezone});
       await expect(row).toContainText(polishDate);
       await localized.reload();
       assert.deepEqual(await datePolicy(localized),policy);
       await localized.getByText("Сумма: 90071992547409,93 USD · вероятность: 37,45%",{exact:true}).waitFor();
       await expect(row).toContainText(polishDate);
       const originalRow=dealAfterAccountNote.getByRole("listitem").filter({hasText:laterCall});
       await expect(originalRow).toContainText(originalDate);
       await page.getByText("Сумма: 90071992547409.93 USD · вероятность: 37.45%",{exact:true}).waitFor();
       const closingText=(browserLocale:string)=>"Ожидаемое закрытие: "+closeDate.toLocaleDateString(policy.locale??browserLocale,{timeZone:"UTC",calendar:"gregory"});
       await localized.getByText(closingText("pl-PL"),{exact:true}).waitFor();
       await page.getByText(closingText("en-US"),{exact:true}).waitFor();
       assert.deepEqual(await sql("SELECT state,version FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,dealId),beforeLocale);
       assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),beforeLocaleAudit);
     }finally{await localeContext.close();}
     checkpoint("W10C locale-aware date, exact amount and percent in en-US/pl-PL native Chromium, unchanged source and audit");
   }
   const dealContactLink=detailsFromBoard.getByRole("link",{
     name:"browser-"+runId+"@example.org",exact:true
   });
   await expect(dealContactLink).toHaveAttribute("href",
     "#contacts?partyId="+partyId+"&contactPointId="+browserSalesContactId);
   const exactContactRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(ContactPointService.method.getContactPoint))&&
     r.request().method()==="POST");
   await dealContactLink.click();
   assert.equal((await exactContactRead).status(),200);
   await page.getByRole("heading",{name:"Карточка контакта",exact:true}).waitFor();
   await page.getByText("ID контакта: "+browserSalesContactId,{exact:true}).waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Карточка контакта",exact:true}).waitFor();
   await page.getByText("ID контакта: "+browserSalesContactId,{exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   await detailsFromBoard.getByRole("link",{
     name:"browser-"+runId+"@example.org",exact:true
   }).waitFor();
   // SK-05 and Customer 360 add Account -> Party -> Deal history entries
   // after the original board. Back restores every visited route.
   await page.goBack();
   await page.getByRole("heading",{name:"Люди и организации",exact:true}).waitFor();
   assert.equal(new URL(page.url()).hash,"#parties?partyId="+encodeURIComponent(partyId));
   await expect(partyAccount).toContainText("Основной участник");
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка клиента",exact:true}).waitFor();
   assert.equal(new URL(page.url()).hash,"#accounts/"+accountId);
   await accountReload.getByText(accountNote,{exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   assert.equal(new URL(page.url()).hash,"#sales/"+dealId);
   await dealAfterAccountNote.getByText(laterCall,{exact:true}).waitFor();
   await page.goBack();
   await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(newPipelineId);
   await page.getByRole("region",{name:"Kanban — этапы и сделки"}).getByRole(
     "heading",{name:/Первичный контакт · 1/}).waitFor();
   const initialStageRequests: Request[]=[];
   const countInitialStageRead=(request: Request)=>{
     if(request.method()==="POST"&&new URL(request.url()).pathname===fixtureRpcPath(DealService.method.listStageDeals))
       initialStageRequests.push(request);
   };
   page.on("request",countInitialStageRead);
   try {
     await reloadDocument();
     await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(newPipelineId);
     // This populated stage heading is rendered only after the complete board
     // Promise.all resolves. Counting requests (not only responses) also catches
     // duplicate reads that the query hook has already aborted.
     await page.getByRole("region",{name:"Kanban — этапы и сделки"}).getByRole(
       "heading",{name:/Первичный контакт · 1/}).waitFor();
     assert.equal(initialStageRequests.length,ownStageIds.length,
       "unchanged empty cursor reset must not restart the initial stage queries");
   }finally{
     page.off("request",countInitialStageRead);
   }
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     sk05BackAuditBefore,"manual board navigation must not write D1 audit");
   checkpoint("M2-01 native board and M2-02 exact Deal Contact direct Get survive reload/Back without read-audit");
   const leadTotals=page.getByRole("group",{name:"Итоги этапа Первичный контакт"});
   await leadTotals.getByText("90071992547409.93 USD · сделок с суммой: 1",
     {exact:true}).waitFor();
   const wholePipelineMetrics=page.getByRole("region",{name:"Аналитика воронки"});
   await wholePipelineMetrics.getByText(/^Всего сделок: 1 · срез по UTC: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).waitFor();
   const metricStage=wholePipelineMetrics.getByRole("group",{name:"Первичный контакт · Открытые"});
   await metricStage.getByText("Открытые: 1 сделок",{exact:true}).waitFor();
   const operationalPanel=metricStage.getByRole("group",{name:"Операционные показатели"});
   await operationalPanel.getByText("позднее 1",{exact:false}).waitFor();
   await operationalPanel.getByText("дата не указана 0",{exact:false}).waitFor();
   await operationalPanel.getByText("подтверждённая история у 1",{exact:false}).waitFor();
   await metricStage.getByText(
     "90071992547409.93 USD · взвешено: 33731961209005.018785 USD · сделок с суммой: 1",
     {exact:true}).waitFor();
   const forecast=page.getByRole("region",{name:"Прогноз продаж"}).getByRole("group",{name:"Обязательство",exact:true});
   await forecast.getByText("Сделок: 1 · по этапу: 0 · вручную: 1",{exact:true}).waitFor();
   await forecast.getByText("90071992547409.93 USD · взвешено: 33731961209005.018785 USD · сделок с суммой: 1",{exact:true}).waitFor();
   await page.getByLabel("Начало периода",{exact:true}).fill("2000-01-01");
   await page.getByLabel("Конец периода",{exact:true}).fill("2000-01-01");
   await page.getByRole("button",{name:"Применить период",exact:true}).click();
   await page.getByRole("region",{name:"Прогноз продаж",exact:true}).getByText(/2000-01-01 — 2000-01-01/).waitFor();
   await forecast.getByText("Сделок: 0 · по этапу: 0 · вручную: 0",{exact:true}).waitFor();
   await page.getByRole("region",{name:"Фактическая конверсия",exact:true}).getByText(/знаменатель: 0/).waitFor();
   await page.getByLabel("Начало периода",{exact:true}).fill("2030-05-21");
   await page.getByLabel("Конец периода",{exact:true}).fill("2030-05-21");
   await page.getByRole("button",{name:"Применить период",exact:true}).click();
   await page.getByRole("region",{name:"Прогноз продаж",exact:true}).getByText(/2030-05-21 — 2030-05-21/).waitFor();
   await forecast.getByText("Сделок: 1 · по этапу: 0 · вручную: 1",{exact:true}).waitFor();
   await page.getByRole("button",{name:"Без ограничения по сроку",exact:true}).click();
   await page.getByRole("region",{name:"Прогноз продаж",exact:true}).getByText(/без ограничения по сроку/).waitFor();
   await forecast.getByText("Сделок: 1 · по этапу: 0 · вручную: 1",{exact:true}).waitFor();
   checkpoint("R7.3 full-pipeline exact weighted multi-currency read model, React, D1");
   // R7.3 saved views through REAL React -> generated Connect -> Rust domain
   // -> D1 audit/receipt. Reload must not lose a named shared filter.
   const savedViewName="Browser Saved View "+runId;
   await page.getByLabel("Статус сделки",{exact:true}).selectOption("1");
   await page.getByRole("button",{name:"Сохранить как новое",exact:true}).click();
   await page.getByLabel("Название представления",{exact:true}).fill(savedViewName);
   const createViewRoute="**"+fixtureRpcPath(DealService.method.createSalesView);
   let createViewCalls=0,originalViewCreateRequestId;
   await page.route(createViewRoute,async (route: Route)=>{
     createViewCalls++;
     const committed=await route.fetch();
     recordResponse(committed);await assertMutation(committed,"CreateSalesView");
     originalViewCreateRequestId=string((await committed.headers())["x-request-id"]);
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Сохранить новое представление",exact:true}).click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   const viewMarker=await pendingMarker("crm.sales.view.pending.v1");
   assert.deepEqual(Object.keys(viewMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(viewMarker.expectedVersion,"0");
   assert.match(string(viewMarker.key),/^[a-f0-9-]{36}$/i);
   await reloadAfterPending();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   const viewLookup=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getSalesView))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const viewLookupResponse=await viewLookup;
   assert.equal(viewLookupResponse.status(),200);
   const viewLookupRequestId=string((await viewLookupResponse.headers())["x-request-id"]);
   assert.match(viewLookupRequestId??"",/^[a-f0-9-]{36}$/i);
   const viewId=await firstId("crm_sales_saved_view_records","name",savedViewName);
   assert.equal(viewMarker.resourceId,viewId);
   assert.equal(createViewCalls,1,"Reload recovery must not re-execute CreateSalesView");
   assert.ok(originalViewCreateRequestId);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(originalViewCreateRequestId);
   await assertAuditRecovery(originalViewCreateRequestId,viewLookupRequestId,"sales_view.create","sales-view");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.sales.view.pending.v1")),null);
   ownerRecovery.push({owner:"sales-view",kind:"lookup",
     original_request_id:originalViewCreateRequestId,subsequent_request_id:viewLookupRequestId});
   await page.unroute(createViewRoute);
   await expect(page.getByLabel("Сохранённое представление",{exact:true})).toHaveValue(viewId);
   assert.ok(new URL(page.url()).hash.includes("viewId="+viewId),
     "Committed saved view must become a typed native deep link");
   await expect(page.getByLabel("Статус сделки",{exact:true})).toHaveValue("1");
   checkpoint("S5 saved-view lost acknowledgement: opaque marker, immutable receipt lookup, one D1 audit");
   const createdView=record(JSON.parse(string(record((await sql("SELECT state FROM crm_sales_saved_view_records "+
     "WHERE tenant='"+tenantSql+"' AND id='"+viewId+"'"))[0]).state)));
   assert.equal(createdView.pipeline_id,newPipelineId);
   assert.equal(createdView.status,"open");
   assert.equal(createdView.version,1);
   await reloadDocument();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   const viewPicker=page.getByLabel("Сохранённое представление",{exact:true});
   await viewPicker.locator('option[value="'+viewId+'"]').waitFor({state:"attached"});
   // No manual reselect after reload: restore from the native URL.
   await expect(viewPicker).toHaveValue(viewId);
   assert.ok(new URL(page.url()).hash.includes("viewId="+viewId));
   // Views and pipelines are independent asynchronous reads on reload.
   // Wait for the controlled React selection AND its catalog option, not a
   // same-tick inputValue before the ListPipelines response is rendered.
   await expect(viewPicker).toHaveValue(viewId);
   const selectedPipeline=page.getByLabel("Воронка продаж",{exact:true});
   await expect(selectedPipeline.locator('option[value="'+newPipelineId+'"]').first()).toBeAttached();
   await expect(selectedPipeline).toHaveValue(newPipelineId);
   await expect(page.getByLabel("Статус сделки",{exact:true})).toHaveValue("1");
   // Native Deal → Back and search preserve the named view, not just its D1 row.
   await page.locator('a[href="#sales/'+dealId+'"]').first().click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   await page.goBack();
   await expect(page.getByLabel("Сохранённое представление",{exact:true})).toHaveValue(viewId);
   await expect(page.getByLabel("Статус сделки",{exact:true})).toHaveValue("1");
   await page.getByLabel("Найти сделку",{exact:true}).fill("Browser Deal "+runId);
   await page.getByRole("button",{name:"Найти сделку по названию",exact:true}).click();
   assert.ok(new URL(page.url()).hash.includes("viewId="+viewId));
   assert.ok(new URL(page.url()).hash.includes("search="));
   await expect(page.getByLabel("Сохранённое представление",{exact:true})).toHaveValue(viewId);
   await page.getByRole("button",{name:"Сбросить поиск сделок",exact:true}).click();
   await expect(page.getByLabel("Сохранённое представление",{exact:true})).toHaveValue(viewId);
   assert.ok(!new URL(page.url()).hash.includes("search="));
   await page.getByRole("region",{name:"Аналитика воронки"})
     .getByText(/^Всего сделок: 1 · срез по UTC:/).waitFor();
   // Hold an obsolete read to prove no previous-key data is displayed.
   const metricsRoute="**"+fixtureRpcPath(DealService.method.getPipelineMetrics);
   let startedOldMetrics: () => void,releaseOldMetrics: (() => void) | undefined;
   const oldMetricsStarted=new Promise<void>(resolve=>{startedOldMetrics=resolve;});
   const oldMetricsGate=new Promise<void>(resolve=>{releaseOldMetrics=resolve;});
   let oldMetricsRequest: Request | undefined;
   const blockOldMetrics=async (route: Route)=>{
     if(!oldMetricsRequest){
       oldMetricsRequest=route.request();startedOldMetrics();await oldMetricsGate;
     }
     try{await route.continue();}
     catch(error){if(!/Route is already handled!/.test(String(error)))throw error;}
   };
   await page.route(metricsRoute,blockOldMetrics);
   const statusFilter=page.getByLabel("Статус сделки",{exact:true});
   try {
     await statusFilter.selectOption("2");
     await oldMetricsStarted;
     await expect(page.getByRole("region",{name:"Аналитика воронки"})
       .getByText(/^Всего сделок: 1 · срез по UTC:/)).toHaveCount(0);
     const superseded=page.waitForEvent("requestfailed",{predicate:req=>req===oldMetricsRequest,timeout:15000});
     await statusFilter.selectOption("1");
     assert.ok((await superseded).failure(),"obsolete request must be cancelled");
     await page.getByRole("region",{name:"Аналитика воронки"})
       .getByText(/^Всего сделок: 1 · срез по UTC:/).waitFor();
   } finally {
     assert.ok(releaseOldMetrics);
     releaseOldMetrics();
     await page.unroute(metricsRoute,blockOldMetrics);
   }
   checkpoint("S1 read: old key hidden, obsolete request cancelled, latest key rendered");
   // Save the changed selected filters under the same stable view ID.
   await statusFilter.selectOption("2");
   await page.getByLabel("Название представления",{exact:true})
     .fill("Browser Won View "+runId);
   const updateViewRoute="**"+fixtureRpcPath(DealService.method.updateSalesView);
   let updateViewCalls=0,originalViewUpdateRequestId;
   await page.route(updateViewRoute,async (route: Route)=>{
     updateViewCalls++;
     const committed=await route.fetch();
     recordResponse(committed);await assertMutation(committed,"UpdateSalesView");
     originalViewUpdateRequestId=string((await committed.headers())["x-request-id"]);
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Обновить представление",exact:true}).click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   const viewUpdateMarker=await pendingMarker("crm.sales.view.pending.v1");
   assert.equal(viewUpdateMarker.resourceId,viewId);
   assert.equal(viewUpdateMarker.expectedVersion,"1");
   await reloadAfterPending();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   const viewUpdateLookup=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getSalesView))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const viewUpdateLookupResponse=await viewUpdateLookup;
   assert.equal(viewUpdateLookupResponse.status(),200);
   const viewUpdateLookupRequestId=string((await viewUpdateLookupResponse.headers())["x-request-id"]);
   assert.equal(updateViewCalls,1,"Reload recovery must not re-execute UpdateSalesView");
   assert.ok(originalViewUpdateRequestId);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(originalViewUpdateRequestId);
   await assertAuditRecovery(originalViewUpdateRequestId,viewUpdateLookupRequestId,"sales_view.update","sales-view-update");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.sales.view.pending.v1")),null);
   await page.unroute(updateViewRoute);
   await expect(page.getByLabel("Сохранённое представление",{exact:true})).toHaveValue(viewId);
   await expect(page.getByLabel("Статус сделки",{exact:true})).toHaveValue("2");
   const updatedView=record(JSON.parse(string(record((await sql("SELECT state FROM crm_sales_saved_view_records "+
     "WHERE tenant='"+tenantSql+"' AND id='"+viewId+"'"))[0]).state)));
   assert.equal(updatedView.version,2);
   assert.equal(updatedView.status,"won");
   assert.equal(updatedView.name,"Browser Won View "+runId);
   // Delay the actual projection refresh after the committed archive.
   // A receipt must not announce UI completion while the old URL is active.
   const viewsSection=page.getByRole("region",{name:"Сохранённые представления"});
   const listViewsRoute="**"+fixtureRpcPath(DealService.method.listSalesViews);
   let releaseArchiveRead=()=>{};
   const archiveReadGate=new Promise<void>(resolve=>{releaseArchiveRead=resolve;});
   const blockArchiveRead=async (route: Route)=>{await archiveReadGate;await route.continue();};
   await page.route(listViewsRoute,blockArchiveRead);
   try {
     const archived=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.updateSalesView))&&r.request().method()==="POST");
     await viewsSection.getByRole("button",{name:"Архивировать представление",exact:true}).click();
     await assertMutation(await archived,"UpdateSalesView");
     await expect(viewsSection.getByRole("status")).toHaveCount(1);
     await expect(viewsSection.getByRole("heading",{name:/^Сохранено/}),
       "Receipt alone must not announce completed UI refresh").toHaveCount(0);
     releaseArchiveRead();
     await expect(viewsSection.getByRole("heading",{name:/^Сохранено/})).toBeVisible();
     await expect(page).not.toHaveURL(/[?&]viewId=/);
   }finally{
     releaseArchiveRead();
     await page.unroute(listViewsRoute,blockArchiveRead);
   }
   const viewsAfterArchive=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.listSalesViews))&&r.request().method()==="POST");
   await reloadDocument();
   assert.equal((await viewsAfterArchive).status(),200);
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await expect(viewsSection.getByRole("status")).toHaveCount(0);
   await expect(viewsSection.getByLabel("Сохранённое представление",{exact:true})
     .locator('option[value="'+viewId+'"]'),
     "Archived view must remain audited but not appear as selectable").toHaveCount(0);
   assert.ok(!new URL(page.url()).hash.includes("viewId="),
     "Archiving a view must drop its native route selection");
   await page.goto(base+"/#sales?viewId="+viewId+"&viewId="+viewId);
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   await page.goto(base+"/#sales?viewId="+encodeURIComponent("wrong/id"));
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   await page.goto(base+"/#sales?viewId="+viewId);
   await page.getByText("Сохранённое представление недоступно.",{exact:false}).waitFor();
   await page.goto(base+"/#sales");
   assert.deepEqual((await sql("SELECT action FROM crm_audit WHERE tenant_id='"+tenantSql+
     "' AND subject_id='"+viewId+"' ORDER BY rowid")).map(x=>x.action),
     ["sales_view.create","sales_view.update","sales_view.update"]);
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
   await page.getByLabel("Статус сделки",{exact:true}).selectOption("");
   await page.getByText("90071992547409.93 USD · 37.45%",{exact:true}).waitFor();
   checkpoint("R7.3 saved view create, reload/apply, update, archive and D1 audit");
   const dealCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Deal "+runId,exact:true})}).last();
   await dealCard.getByRole("button",{name:"Раскрыть карточку",exact:true}).click();
   const closePolicy=await datePolicy(page);
   const expectedCloseText=new Date("2030-05-21T00:00:00Z").toLocaleDateString(closePolicy.locale??"en-US",{timeZone:"UTC",calendar:"gregory"});
   await page.getByRole("region",{name:"Подробности сделки "+dealId}).getByText(
     "Ожидаемое закрытие: "+expectedCloseText,{exact:true}).waitFor();
   await page.getByRole("button",{name:"Свернуть",exact:true}).last().click();
   // Force the exact LIVE race: GetDeal has loaded but ContactPoint choices
   // have not. A pending read must never turn an unchanged association
   // into a missing FormData field or silently Clear the selected contact.
   let releaseContactRead=()=>{};
   const pendingContactRead=new Promise<void>(resolve=>{releaseContactRead=resolve;});
   let blockedContactRead=false;
   const blockContactRead=async (route: Route)=>{
     if(!blockedContactRead) {
       blockedContactRead=true;
       await pendingContactRead;
     }
     try {
       await route.continue();
     } catch(error) {
       // Successful Deal update unmounts the editor and cancels its
       // pending ContactPoint lookup. Playwright has already handled that
       // specific route; unrelated errors must still fail the test.
       if(!/Route is already handled!/.test(String(error)))throw error;
     }
   };
   await page.route("**"+fixtureRpcPath(AccountService.method.getAccount),blockContactRead);
   await dealCard.getByRole("button",{name:"Изменить сделку",exact:true}).click();
   // GetDeal completes asynchronously and replaces the create form. Editing the
   // old field before this heading appears would lose the entered value.
   await page.getByRole("heading",{name:"Изменить сделку",exact:true}).waitFor();
   assert.equal(await page.getByLabel("Вероятность, %",{exact:true}).inputValue(),"37.45");
   await expect(page.getByLabel("Основной контакт сделки",{exact:true})).toBeDisabled();
   assert.equal(blockedContactRead,true,"Account/Contact read must still be pending during edit");
   await page.getByLabel("Вероятность, %",{exact:true}).fill("38.5");
   await page.getByLabel("Ожидаемая дата закрытия",{exact:true}).fill("2030-06-01");
   assert.equal(await page.getByLabel("Вероятность, %",{exact:true}).inputValue(),"38.5");
   await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.updateDeal);
   releaseContactRead();
   await page.unroute("**"+fixtureRpcPath(AccountService.method.getAccount),blockContactRead);
   const savedDeal=record((await sql("SELECT version,json_extract(state,'$.probability_basis_points') AS probability FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.equal(savedDeal.version,2);assert.equal(savedDeal.probability,3850);
   const expectedAfterUpdate=record((await sql("SELECT json_extract(state,'$.expected_close_date.day') AS day, "+
     "json_extract(state,'$.primary_contact.resource_id') AS contact_id "+
     "FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.equal(expectedAfterUpdate.day,1);
   assert.equal(expectedAfterUpdate.contact_id,browserSalesContactId,
     "async Account/Contact lookup must not erase unchanged Deal primary contact");
   checkpoint("R7.2 contact/date via real React, GetDeal/detail and original D1");
   await page.getByText("90071992547409.93 USD · 38.50%",{exact:true}).waitFor();
   // Keyboard/select fallback remains the original mutation form; verify
   // it opens and can be cancelled without a write before testing native DnD.
   const keyboardStageButton=dealCard.getByRole("button",{name:"Изменить этап",exact:true});
   const keyboardStageRead=page.waitForResponse(response=>
     matchesRpcPath(response,fixtureRpcPath(DealService.method.getDeal))&&response.request().method()==="POST");
   await keyboardStageButton.press("Enter");
   const stageReadResponse=await keyboardStageRead;
   assert.equal(stageReadResponse.status(),200,
     "Keyboard fallback must load the current Deal from its original owner");
   await page.getByRole("heading",{name:"Этап сделки: Browser Deal "+runId,exact:true}).waitFor();
   await page.getByLabel("Следующий этап",{exact:true}).selectOption(string(ownStageIds[1]));
   await page.getByRole("button",{name:"Отмена",exact:true}).last().click();
   assert.equal(record((await sql("SELECT version FROM crm_sales_deal_records WHERE tenant='"+
     tenantSql+"' AND id='"+dealId+"'"))[0]).version,2,
     "Keyboard fallback cancellation must not mutate a Deal");

   // HTML5 DnD uses the always visible, sticky drop target on long
   // columns. The board itself is one keyboard-focusable scroll region.
   const kanban=page.getByRole("region",{name:"Kanban — этапы и сделки"});
   await expect(kanban).toHaveAttribute("tabindex","0");
   const dragHandle=dealCard.getByText("Перетащить",{exact:true});
   const targetDrop=page.getByRole("group",{name:"Зона переноса в этап Квалификация"});
   await expect(targetDrop).toBeVisible();
   await dragHandle.dragTo(targetDrop);
   await page.getByRole("heading",{name:"Этап сделки: Browser Deal "+runId,exact:true}).waitFor();
   assert.equal(await page.getByLabel("Следующий этап",{exact:true}).inputValue(),
     ownStageIds[1],"Native DnD must preselect the dropped stage");
   // A real Deal+Task atomic commit with a lost HTTP acknowledgement.
   // Retry must preserve the exact binary payload, not merely its key.
   const advanceRoute="**"+fixtureRpcPath(DealService.method.advanceStage);
   let committedIntent: Buffer | undefined;
   let originalAdvanceRequestId: string | undefined;
   await page.route(advanceRoute,async (route: Route)=>{
     const payload=route.request().postDataBuffer();
     assert.ok(payload,"AdvanceStage must send a binary request");
     if(committedIntent){
       assert.deepEqual(payload,committedIntent,"retry must preserve the exact original intent");
       await route.continue();return;
     }
     committedIntent=payload;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"AdvanceStage");
     originalAdvanceRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Сохранить этап",exact:true}).click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(page.getByLabel("Следующий этап",{exact:true})).toBeDisabled();
   await expect(page.getByRole("button",{name:"Сохранить этап",exact:true})).toBeDisabled();
   await page.keyboard.press("Escape");
   await expect(page.getByRole("dialog")).toBeVisible();
   const beforePendingNavigation=page.url();
   // Simulate a native hash navigation while the modal owns input.
   await page.evaluate(()=>{window.location.hash="#accounts";});
   await expect(page).toHaveURL(beforePendingNavigation);
   await expect(page.getByRole("dialog")).toBeVisible();
   await expect(page.getByRole("button",{name:"Повторить исходную операцию",exact:true})).toBeVisible();
   // The rejected hash entry remains in native history. Forward must restore
   // the same accepted entry, too, not merely repair the first hash change.
   assert.equal(await page.evaluate(()=>window.navigation.canGoForward),true);
   const attemptedForward=await page.evaluate(()=>new Promise(resolve=>{
     window.addEventListener("popstate",()=>resolve(location.hash),{once:true});
     history.forward();
   }));
   assert.equal(attemptedForward,"#accounts");
   await expect(page).toHaveURL(beforePendingNavigation);
   await expect(page.getByRole("dialog")).toBeVisible();
   const retryAdvance=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.advanceStage))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Повторить исходную операцию",exact:true}).click();
   const retryAdvanceResponse=await retryAdvance;
   await assertMutation(retryAdvanceResponse,"AdvanceStage",{replay:true});
   const retryAdvanceRequestId=string((await retryAdvanceResponse.headers())["x-request-id"]);
   assert.match(retryAdvanceRequestId??"",/^[a-f0-9-]{36}$/i);
   assert.notEqual(retryAdvanceRequestId,originalAdvanceRequestId);
   recovery.push({kind:"replay",original_request_id:string(originalAdvanceRequestId),
     subsequent_request_id:retryAdvanceRequestId});
   await page.getByRole("heading",{name:/Сохранено ранее/}).waitFor();
   assert.ok(originalAdvanceRequestId);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE request_id='"+originalAdvanceRequestId+"' AND action='sales_deals.advance'"))[0]).n,1);
   await page.unroute(advanceRoute);
   checkpoint("S1 lost Deal acknowledgement: locked editor, exact binary retry, original audit");
   await page.getByRole("group",{name:"Итоги этапа Квалификация"})
     .getByText("90071992547409.93 USD · сделок с суммой: 1",
       {exact:true}).waitFor();
   await leadTotals.getByText("Суммы не указаны",{exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_sales_link_delivery_records WHERE tenant='"+tenantSql+"' AND deal_id='"+dealId+"'"))[0]).n,1);
   // Closing is independent of stage movement: retain the real stage and do
   // not create a fictitious terminal stage or a second follow-up Task.
   const actualStage=record((await sql("SELECT json_extract(state,'$.stage.stage_id') AS stage FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]).stage;
   assert.equal(actualStage,ownStageIds[1],"Confirmed DnD must persist the exact target stage ID");
   const movedDealCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Deal "+runId,exact:true})}).last();
   await movedDealCard.getByRole("button",{name:"Завершить сделку",exact:true}).click();
   await page.getByRole("heading",{name:"Завершить сделку: Browser Deal "+runId,exact:true}).waitFor();
   await expect(page.getByText(/^Код причины без пробелов:/)).toBeVisible();
   await page.getByLabel("Причина закрытия",{exact:true}).fill("contract-signed");
   await expect(page.getByRole("region",{name:"Предварительная коммерческая атрибуция"})).toBeVisible();
   await expect(page.getByRole("region",{name:"Предварительная коммерческая атрибуция"}).getByText(/^Сотрудник:/)).toBeVisible();
   // A different real write loses its response and the page is reloaded.
   // Only opaque identifiers survive; lookup must not issue CloseDeal again.
   const closeRoute="**"+fixtureRpcPath(DealService.method.closeDeal);
   let closeCalls=0, originalCloseRequestId;
   await page.route(closeRoute,async (route: Route)=>{
     closeCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"CloseDeal");
     originalCloseRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Завершить сделку",exact:true}).last().click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   const mark=await pendingMarker("crm.deal.pending.v1");
   assert.deepEqual(Object.keys(mark).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(mark.resourceId,dealId);
   assert.equal(mark.expectedVersion,"3");
   assert.match(string(mark.key),/^[a-f0-9-]{36}$/i);
   const acceptReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptReload);
   try{await reloadDocument();}finally{page.off("dialog",acceptReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
   await expect(page.getByRole("button",{name:"Новая сделка",exact:true})).toBeDisabled();
   // A failed read cannot clear the marker or start another write.
   const getDealRoute="**"+fixtureRpcPath(DealService.method.getDeal);
   const failLookup=(route: Route)=>route.abort("failed");
   await page.route(getDealRoute,failLookup);
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   await expect(page.getByRole("button",{name:"Проверить результат записи",exact:true})).toBeEnabled();
   assert.deepEqual(await pendingMarker("crm.deal.pending.v1"),mark);
   assert.equal(closeCalls,1);
   await expect(page.getByRole("button",{name:"Новая сделка",exact:true})).toBeDisabled();
   await page.unroute(getDealRoute,failLookup);
   const lookupResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getDeal))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const checked=await lookupResponse;
   assert.equal(checked.status(),200);
   const checkId=string((await checked.headers())["x-request-id"]);
   assert.match(checkId??"",/^[a-f0-9-]{36}$/i);
   assert.ok(originalCloseRequestId);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(originalCloseRequestId);
   assert.equal(closeCalls,1,"Reload recovery must not re-execute a write");
   await assertAuditRecovery(originalCloseRequestId,checkId,"sales_deals.close","deal-close");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.deal.pending.v1")),null);
   recovery.push({kind:"lookup",original_request_id:originalCloseRequestId,
     subsequent_request_id:checkId});
   await page.unroute(closeRoute);
   checkpoint("S1 reload: opaque marker, read original receipt, no second CloseDeal");
   const terminal=record((await sql("SELECT version,json_extract(state,'$.status') AS status,json_extract(state,'$.stage.stage_id') AS stage FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.deepEqual(terminal,{version:4,status:"won",stage:actualStage});
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_sales_link_delivery_records WHERE tenant='"+tenantSql+"' AND deal_id='"+dealId+"'"))[0]).n,2);
   await movedDealCard.getByText("Выиграна · версия 4",{exact:true}).waitFor();
   assert.equal(await movedDealCard.getByRole("button",{name:"Изменить сделку",exact:true}).count(),0);
   checkpoint("CloseDeal: Won at unchanged stage, terminal read-only, D1 linked receipt");
   // The same visible editor may reorder stages already used by closed Deals.
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   await page.getByRole("button",{name:"Выше",exact:true}).last().click();
   const updatePipelineRoute="**"+fixtureRpcPath(DealService.method.updatePipeline);
   let updatePipelineCalls=0,originalPipelineUpdateRequestId;
   await page.route(updatePipelineRoute,async (route: Route)=>{
     updatePipelineCalls++;
     const committed=await route.fetch();
     recordResponse(committed);await assertMutation(committed,"UpdatePipeline");
     originalPipelineUpdateRequestId=string((await committed.headers())["x-request-id"]);
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Сохранить воронку",exact:true}).click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   const pipelineUpdateMarker=await pendingMarker("crm.sales.pipeline.pending.v1");
   assert.equal(pipelineUpdateMarker.resourceId,newPipelineId);
   assert.equal(pipelineUpdateMarker.expectedVersion,"1");
   await reloadAfterPending();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   const pipelineUpdateLookup=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getPipeline))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const pipelineUpdateLookupResponse=await pipelineUpdateLookup;
   assert.equal(pipelineUpdateLookupResponse.status(),200);
   const pipelineUpdateLookupRequestId=string((await pipelineUpdateLookupResponse.headers())["x-request-id"]);
   assert.equal(updatePipelineCalls,1,"Reload recovery must not re-execute UpdatePipeline");
   assert.ok(originalPipelineUpdateRequestId);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(originalPipelineUpdateRequestId);
   await assertAuditRecovery(originalPipelineUpdateRequestId,pipelineUpdateLookupRequestId,"sales_pipeline.update","sales-pipeline-update");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.sales.pipeline.pending.v1")),null);
   await page.unroute(updatePipelineRoute);
   const newCatalog=record(JSON.parse(string(record((await sql("SELECT state FROM crm_sales_pipeline_records WHERE tenant='"+
     tenantSql+"' AND id='"+newPipelineId+"'"))[0]).state)));
   assert.deepEqual(records(newCatalog.stages).map(stage=>string(stage.stage_id)),[ownStageIds[1],ownStageIds[0]]);
   const rebased=record((await sql("SELECT version,json_extract(state,'$.stage.ordinal') AS rank "+
     "FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.deepEqual(rebased,{version:4,rank:1},
     "Occupied reorder must not increment Deal versions");
   await page.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
   checkpoint("Occupied stage reorder in real React keeps Deal version and stable ID");
   const currentCatalog=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getPipeline))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   assert.equal((await currentCatalog).status(),200,
     "Editor must read latest authoritative Pipeline version after reorder");
   await page.getByLabel("Архивировать воронку",{exact:true}).check();
   await mutation(page.getByRole("button",{name:"Сохранить воронку",exact:true}),DealService.method.updatePipeline);
   await expect(page.getByRole("button",{name:"Новая сделка",exact:true})).toBeDisabled();
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   await page.getByLabel("Архивировать воронку",{exact:true}).uncheck();
   await mutation(page.getByRole("button",{name:"Сохранить воронку",exact:true}),DealService.method.updatePipeline);
   await expect(page.getByRole("button",{name:"Новая сделка",exact:true})).toBeEnabled();
   checkpoint("Pipeline archive and restore using real React, Connect and audit");
   // Actual full Deal route: typed append-only history, linked Task and
   // explicit ReopenDeal. No second editor or client-side history inference.
   await page.goto(base+"/#sales/"+encodeURIComponent(dealId));
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
   const namedDetails=page.getByRole("region",{name:"Подробности сделки "+dealId});
   const namedHistory=page.getByRole("region",{name:"История сделки "+dealId});
   await namedDetails.getByText("Воронка: Browser Pipeline "+runId+" · этап: Квалификация",{exact:true}).waitFor();
   await namedHistory.getByText("Этап: Первичный контакт → Квалификация",{exact:true}).waitFor();
   await namedHistory.getByText(/Названия этапов показаны по текущему справочнику/).waitFor();
   const auditBeforeNamedRead=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await reloadDocument();
   await namedDetails.getByText("Воронка: Browser Pipeline "+runId+" · этап: Квалификация",{exact:true}).waitFor();
   await namedHistory.getByText("Этап: Первичный контакт → Квалификация",{exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     auditBeforeNamedRead,"Named stage catalog/history rendering must never create audit writes");
   checkpoint("M2-01 original immutable stage IDs shown as named pipeline/stage in full Deal and history after reload");
   await page.getByText("Сделка завершена",{exact:true}).waitFor();
   await page.getByText("contract-signed",{exact:false}).first().waitFor();
   await page.getByText("Связанная задача:",{exact:false}).first().waitFor();
   const linkedTask=page.locator('section[aria-label^="История сделки"] a[href^="#tasks?"]').first();
   const linkedTaskHref=await linkedTask.getAttribute("href");
   assert.ok(linkedTaskHref?.includes("&taskId=delivery-"),"History must link the exact Task, not merely the Account task list");
   const linkedTaskId=new URLSearchParams(string(linkedTaskHref).slice("#tasks?".length)).get("taskId");
   assert.ok(linkedTaskId);
   await linkedTask.click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.getByText("ID: "+linkedTaskId,{exact:false}).waitFor();
   await page.getByRole("heading",{name:"Follow up deal after stage change",exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   checkpoint("R7.2 linked Task opens exact original GetTask through typed route, then Back");

   await page.getByRole("button",{name:"Открыть повторно",exact:true}).last().click();
   await page.getByRole("heading",{name:"Повторно открыть сделку: Browser Deal "+runId,exact:true}).waitFor();
   await expect(page.getByText(/^Код причины без пробелов:/)).toBeVisible();
   await page.getByLabel("Причина повторного открытия",{exact:true}).fill("reconsidered");
   await mutation(page.getByRole("button",{name:"Открыть повторно",exact:true}).last(),DealService.method.reopenDeal);
   await page.getByText("Сделка повторно открыта",{exact:true}).waitFor();
   const reopened=record((await sql("SELECT version,json_extract(state,'$.status') AS status,"+
     "json_extract(state,'$.close_outcome') AS close_outcome FROM crm_sales_deal_records "+
     "WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.equal(reopened.version,5);
   assert.equal(reopened.status,"open");
   assert.equal(reopened.close_outcome,null);
   assert.deepEqual((await sql("SELECT action FROM crm_sales_deal_events "+
     "WHERE tenant='"+tenantSql+"' AND deal_id='"+dealId+"' ORDER BY deal_version DESC LIMIT 2"))
     .map(r=>r.action),["reopened","closed"]);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_sales_link_delivery_records "+
     "WHERE tenant='"+tenantSql+"' AND deal_id='"+dealId+"'"))[0]).n,2);
   checkpoint("R7.2 CloseDeal→immutable history→ReopenDeal→D1 and linked Task");
   await page.goto(base+"/#sales");
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();

   // The live tenant may have ZERO seeded pipelines. Create the second
   // pipeline through React; never depend on CI-only pipeline.enterprise.
   await page.getByRole("button",{name:"Создать воронку",exact:true}).click();
   await page.getByLabel("Название воронки",{exact:true}).fill("Browser Alternate Pipeline "+runId);
   const exitStageRule=()=>page.getByRole("group",{name:"Условия выхода",exact:true}).first()
     .getByRole("checkbox",{name:"Сумма сделки",exact:true});
   const skipStageRule=()=>page.getByRole("checkbox",{name:"Разрешать пропуск последующих этапов",exact:true}).first();
   await exitStageRule().check();
   await skipStageRule().uncheck();
   await page.getByLabel("Целевое время этапа 1 (сек.)",{exact:true}).fill("3600");
   await page.getByLabel("SLA этапа 1 (сек.)",{exact:true}).fill("7200");
   await page.getByRole("button",{name:"Добавить пункт этапа 1",exact:true}).click();
   await page.getByLabel("Пункт 1 этапа 1",{exact:true}).fill("Confirm budget");
   await mutation(page.getByRole("button",{name:"Сохранить воронку",exact:true}),DealService.method.createPipeline);
   const alternatePipelineId=await firstId("crm_sales_pipeline_records","name",
     "Browser Alternate Pipeline "+runId);
   assert.ok(alternatePipelineId,"Second pipeline must be persisted");
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(alternatePipelineId);
   await reloadDocument();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(alternatePipelineId);
   await page.setViewportSize({width:390,height:844});
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   await expect(exitStageRule()).toBeChecked();
   await expect(skipStageRule()).not.toBeChecked();
   await expect(page.getByLabel("Целевое время этапа 1 (сек.)",{exact:true})).toHaveValue("3600");
   await expect(page.getByLabel("SLA этапа 1 (сек.)",{exact:true})).toHaveValue("7200");
   await expect(page.getByLabel("Пункт 1 этапа 1",{exact:true})).toHaveValue("Confirm budget");
   const stageRuleViewport=await page.evaluate(()=>({
     viewport:document.documentElement.clientWidth,document:document.documentElement.scrollWidth
   }));
   assert.ok(stageRuleViewport.document<=stageRuleViewport.viewport+1,JSON.stringify(stageRuleViewport));
   await page.getByRole("button",{name:"Отмена",exact:true}).last().click();
   await page.setViewportSize({width:1280,height:720});
   checkpoint("Versioned stage criteria saved and restored on mobile after document reload");
   await page.getByRole("button",{name:"Копировать воронку",exact:true}).click();
   await page.getByRole("heading",{name:"Копирование воронки",exact:true}).waitFor();
   await page.getByLabel("Название воронки",{exact:true}).fill("Browser Cloned Pipeline "+runId);
   await mutation(page.getByRole("button",{name:"Сохранить воронку",exact:true}),DealService.method.createPipeline);
   const clonedPipelineId=await firstId("crm_sales_pipeline_records","name","Browser Cloned Pipeline "+runId);
   assert.ok(clonedPipelineId);
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(clonedPipelineId);
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   await expect(exitStageRule()).toBeChecked();
   await expect(skipStageRule()).not.toBeChecked();
   await expect(page.getByLabel("SLA этапа 1 (сек.)",{exact:true})).toHaveValue("7200");
   await expect(page.getByLabel("Пункт 1 этапа 1",{exact:true})).toHaveValue("Confirm budget");
   await page.getByLabel("Название этапа 1",{exact:true}).fill("Independent stage");
   await mutation(page.getByRole("button",{name:"Сохранить воронку",exact:true}),DealService.method.updatePipeline);
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(alternatePipelineId);
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   await expect(page.getByLabel("Название этапа 1",{exact:true})).toHaveValue("Первичный контакт");
   await page.getByRole("button",{name:"Отмена",exact:true}).last().click();
   checkpoint("Exact-source pipeline clone and independent edits through original owner");
   await page.getByRole("button",{name:"Новая сделка",exact:true}).click();
   await page.getByLabel("Название сделки",{exact:true}).fill("Browser Alternate Deal "+runId);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   await page.getByLabel("Сумма",{exact:true}).fill("100.00");
   await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.createDeal);
   await page.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true}).waitFor();
   const alternateDealCard=page.locator("section").filter({
     has:page.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true})
   }).last();
   const ownerCatalogPaths=[MemberService.method.listMembers,MemberService.method.listTeams].map(fixtureRpcPath);
   const ownerCatalogRequests: string[]=[];
   const trackOwnerCatalog=(request: Request)=>{
     const path=new URL(request.url()).pathname;
     if(request.method()==="POST"&&ownerCatalogPaths.includes(path))ownerCatalogRequests.push(path);
   };
   page.on("request",trackOwnerCatalog);
   try {
     await alternateDealCard.getByRole("button",{name:"Раскрыть карточку",exact:true}).click();
     await alternateDealCard.getByText(
       "Воронка: Browser Alternate Pipeline "+runId+" · этап: Первичный контакт",
       {exact:true}).last().waitFor();
     assert.deepEqual(ownerCatalogRequests,[],"Opening inline Deal details must reuse the Sales owner catalog");
   }finally{
     page.off("request",trackOwnerCatalog);
   }
   checkpoint("M2-01 inline Deal name matches stage catalog, no second pipeline or event read owner");
   checkpoint("Second pipeline Deal under same Account persisted in D1");
   // M2 sales lookup: find a Deal across pipelines even when a Kanban board
   // is selected. The name search must not change the board or metrics.
   const metricsBeforeSearch=await page.getByRole("region",{name:"Аналитика воронки"})
     .innerText();
   assert.ok(new URL(page.url()).hash.includes("pipelineId="+alternatePipelineId));
   await page.getByLabel("Найти сделку",{exact:true}).fill("Browser Deal "+runId);
   await page.getByRole("button",{name:"Найти сделку по названию",exact:true}).click();
   assert.ok(new URL(page.url()).hash.includes("pipelineId="+alternatePipelineId),
     "Deal search must not drop the manual Kanban selection");
   const searchResults=page.getByRole("region",{name:"Результаты поиска сделок"});
   await searchResults.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
   await expect(searchResults.getByRole("heading",{name:"Browser Alternate Deal "+runId,
     exact:true})).toHaveCount(0);
   assert.equal(await page.getByRole("region",{name:"Аналитика воронки"}).innerText(),
     metricsBeforeSearch,"search must not mutate the selected Kanban metrics");
   const movedDealLink=searchResults.getByRole("link",{name:"Полная страница",exact:true});
   await expect(movedDealLink).toHaveAttribute("href","#sales/"+dealId);
   const stageListSnapshot=record((await sql("SELECT version,json_extract(state,'$.stage.stage_id') AS stage "+
     "FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]);
   assert.deepEqual(stageListSnapshot,{version:5,stage:actualStage});
   const stageListAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   page.on("request",trackOwnerCatalog);
   try {
      await movedDealLink.click();
      await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
      await page.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
      assert.equal(new URL(page.url()).hash,"#sales/"+dealId);
      await namedDetails.getByText("Воронка: Browser Pipeline "+runId+" · этап: Квалификация",{exact:true}).waitFor();
      await namedHistory.getByText("Этап: Первичный контакт → Квалификация",{exact:true}).waitFor();
      assert.deepEqual(ownerCatalogRequests,[],
        "Opening the full Deal route must retain the mounted Sales owner catalog");
      await page.goBack();
      await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
      assert.deepEqual(ownerCatalogRequests,[],
        "Returning from the full Deal route must not reload the Sales owner catalog");
   }finally{
      page.off("request",trackOwnerCatalog);
   }
   await expect(page.getByLabel("Найти сделку",{exact:true})).toHaveValue("Browser Deal "+runId);
   await searchResults.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await expect(page.getByLabel("Найти сделку",{exact:true})).toHaveValue("Browser Deal "+runId);
   await searchResults.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
   await page.getByLabel("Найти сделку",{exact:true}).fill("No matching Deal "+runId);
   await page.getByRole("button",{name:"Найти сделку по названию",exact:true}).click();
   assert.deepEqual(record((await sql("SELECT version,json_extract(state,'$.stage.stage_id') AS stage "+
     "FROM crm_sales_deal_records WHERE tenant='"+tenantSql+"' AND id='"+dealId+"'"))[0]),stageListSnapshot);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     stageListAudit,"List/detail/Back/reload must not mutate the moved Deal or audit");
   checkpoint("W10C C62/P314 confirmed DnD target, same Deal from list, persisted stage/history, Back/reload and zero read audit");
   await searchResults.getByText("Сделки по запросу не найдены.",{exact:true}).waitFor();
   await page.getByRole("button",{name:"Сбросить поиск сделок",exact:true}).click();
   await expect(searchResults).toHaveCount(0);
   checkpoint("M2 Deal search across pipelines, full page→Back without owner catalog refetch, no-results and reset");
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(alternatePipelineId);
   await page.getByRole("button",{name:"Настроить воронку",exact:true}).click();
   await page.getByRole("button",{name:"Удалить этап",exact:true}).first().click();
   await page.getByLabel("Новый этап для Первичный контакт",{exact:true}).selectOption({label:"Квалификация"});
   await page.getByLabel("Причина миграции Первичный контакт",{exact:true}).fill("catalog.reconfigured");
   await mutation(page.getByRole("button",{name:"Сохранить воронку",exact:true}),DealService.method.updatePipeline);
   await reloadDocument();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption(alternatePipelineId);
   const migratedCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true})}).last();
   await migratedCard.getByRole("button",{name:"Раскрыть карточку",exact:true}).click();
   await migratedCard.getByText("Воронка: Browser Alternate Pipeline "+runId+" · этап: Квалификация",{exact:true}).last().waitFor();
   await migratedCard.getByText("Причина: catalog.reconfigured",{exact:true}).waitFor();
   checkpoint("Approved occupied-stage catalog migration preserves Deal and immutable reason after reload");

   // L-08: original typed Party/Account/Deal tenant reads, not a search index.
   const unifiedAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await navigate("search","Поиск по CRM");
   await page.getByLabel("Поиск по CRM",{exact:true}).fill(runId);
   await page.getByRole("button",{name:"Найти",exact:true}).click();
   assert.equal(new URL(page.url()).hash,"#search?query="+encodeURIComponent(runId));
   const foundParties=page.getByRole("region",{name:"Найденные участники"});
   const foundAccounts=page.getByRole("region",{name:"Найденные клиенты"});
   const foundDeals=page.getByRole("region",{name:"Найденные сделки"});
   const foundTasks=page.getByRole("region",{name:"Найденные задачи"});
   await foundParties.getByRole("link",{name:"Browser Updated "+runId,exact:true}).waitFor();
   await foundAccounts.getByRole("link",{name:"Browser Account "+runId,exact:true}).waitFor();
   await foundDeals.getByRole("link",{name:"Browser Deal "+runId,exact:true}).waitFor();
   await foundTasks.getByRole("link",{name:"Browser Task "+runId,exact:true}).waitFor();
   // An unavailable Party owner is an explicit error, not an empty result or
   // a reason to suppress successful Account, Deal and Task owner reads.
   const unavailablePartySearch="**"+fixtureRpcPath(PartyService.method.listParties);
   await page.route(unavailablePartySearch,(route: Route)=>route.abort("failed"));
   try {
     await reloadDocument();
     await foundParties.getByRole("button",{name:"Повторить чтение",exact:true}).waitFor();
     await expect(foundParties.getByRole("link",{name:"Browser Updated "+runId,exact:true})).toHaveCount(0);
     await expect(foundParties.getByText("Участники не найдены.",{exact:true})).toHaveCount(0);
     await foundAccounts.getByRole("link",{name:"Browser Account "+runId,exact:true}).waitFor();
     await foundDeals.getByRole("link",{name:"Browser Deal "+runId,exact:true}).waitFor();
     await foundTasks.getByRole("link",{name:"Browser Task "+runId,exact:true}).waitFor();
   } finally {
     await page.unroute(unavailablePartySearch);
   }
   await foundParties.getByRole("button",{name:"Повторить чтение",exact:true}).click();
   await foundParties.getByRole("link",{name:"Browser Updated "+runId,exact:true}).waitFor();
   await foundTasks.getByRole("link",{name:"Browser Task "+runId,exact:true}).click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Task "+runId,exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Поиск по CRM",exact:true}).waitFor();
   await foundDeals.getByRole("link",{name:"Browser Deal "+runId,exact:true}).click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Поиск по CRM",exact:true}).waitFor();
   await expect(page.getByLabel("Поиск по CRM",{exact:true})).toHaveValue(runId);
   await foundAccounts.getByRole("link",{name:"Browser Account "+runId,exact:true}).waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Поиск по CRM",exact:true}).waitFor();
   await foundParties.getByRole("link",{name:"Browser Updated "+runId,exact:true}).waitFor();
   await page.getByLabel("Поиск по CRM",{exact:true}).fill("missing-unified-"+runId);
   await page.getByRole("button",{name:"Найти",exact:true}).click();
   await foundParties.getByText("Участники не найдены.",{exact:true}).waitFor();
   await foundAccounts.getByText("Клиенты не найдены.",{exact:true}).waitFor();
   await foundDeals.getByText("Сделки не найдены.",{exact:true}).waitFor();
   await foundTasks.getByText("Задачи не найдены.",{exact:true}).waitFor();
   await page.goto(base+"/#search?query=a&query=b");
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   await page.goto(base+"/#search?query="+("x".repeat(201)));
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     unifiedAuditBefore,"L-08 search, reload, links and malformed URLs must not write audit");
   // The compact navigation uses the same governed original owners and the
   // same History owner. Browser preferences persist references, not payloads.
   let adminNavigationPreferences:Record<string,string>={};
   if(!adminIdentity.startsWith("service:")){
     await page.goto(base+"/#search?query="+encodeURIComponent(runId));
     await page.getByRole("heading",{name:"Поиск по CRM",exact:true}).waitFor();
     await expect(page.getByRole("button",{name:"Быстрый переход",exact:true})).toHaveAttribute("aria-keyshortcuts","Control+k Meta+k");
     await page.keyboard.press("Control+k");
     const palette=page.getByRole("dialog",{name:"Быстрый переход",exact:true});
     const input=palette.getByLabel("Запрос быстрого поиска",{exact:true});
     await input.fill("Browser Task "+runId);
     await input.press("Enter");
     const found=palette.getByRole("region",{name:"Результаты быстрого поиска",exact:true});
     const taskName="Browser Task "+runId;
     await expect(found.getByRole("link",{name:taskName,exact:true})).toBeVisible();
     const pin=found.getByRole("button",{name:"В избранное: "+taskName,exact:true});
     await expect(pin).toHaveAttribute("aria-pressed","false");
     await pin.click();
     const unpin=found.getByRole("button",{name:"Убрать из избранного: "+taskName,exact:true});
     await expect(unpin).toBeVisible();
     await expect(unpin).toHaveAttribute("aria-pressed","true");
     const taskLink=found.getByRole("link",{name:taskName,exact:true});
     await taskLink.focus();await page.keyboard.press("Enter");
     await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
     await page.getByRole("heading",{name:taskName,exact:true}).waitFor();
     await page.goBack();
     await page.getByRole("heading",{name:"Поиск по CRM",exact:true}).waitFor();
     await expect(page.getByLabel("Поиск по CRM",{exact:true})).toHaveValue(runId);
     await reloadDocument();
     await page.getByRole("button",{name:"Быстрый переход",exact:true}).click();
     const favorite=palette.getByRole("region",{name:"Избранное",exact:true});
     await expect(favorite.getByRole("link",{name:taskName,exact:true})).toBeVisible();
     const popular=palette.getByRole("region",{name:"Популярные в вашем поиске",exact:true});
     await expect(popular.getByRole("link",{name:taskName,exact:true})).toBeVisible();
     await expect(palette.getByRole("region",{name:"Недавние записи",exact:true}).getByRole("link",{name:taskName,exact:true})).toHaveCount(0);
     await page.keyboard.press("Escape");
     await expect(palette).toHaveCount(0);
     adminNavigationPreferences=await page.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([key])=>key.startsWith("crm.navigation.v1."))));
     assert.ok(Object.keys(adminNavigationPreferences).length>0);
     assert.ok(!JSON.stringify(adminNavigationPreferences).includes(taskName),"No business label may be persisted in bookmarks");
     assert.ok(!JSON.stringify(adminNavigationPreferences).includes("Browser Account "+runId));
     // An injected inaccessible coordinate cannot supply a title or a link.
     // Use an actual foreign account if supplied by the signed tenant fixture.
     await page.evaluate(({id,title})=>{
       const key=Object.keys(localStorage).find(key=>key.startsWith("crm.navigation.v1."));
       if(!key)throw Error("Missing navigation preferences");
       const state=JSON.parse(localStorage.getItem(key)??"{}");
       state.recent=[{kind:"accounts",id,title},...(Array.isArray(state.recent)?state.recent:[])];
       state.popular=[{ref:{kind:"accounts",id,title},count:100},...(Array.isArray(state.popular)?state.popular:[])];
       localStorage.setItem(key,JSON.stringify(state));
     },{id:foreignAccount?.id??"navigation-unavailable-"+runId,title:"Untrusted cached account label"});
     await reloadDocument();
     await page.getByRole("button",{name:"Быстрый переход",exact:true}).click();
     await expect(palette.getByText(/^Некоторые сохранённые ссылки не подтверждены/)).toBeVisible();
     await expect(palette.getByText("Untrusted cached account label",{exact:true})).toHaveCount(0);
     await expect(popular.getByRole("link",{name:taskName,exact:true})).toBeVisible();
     if(foreignAccount)await expect(popular.getByRole("link",{name:foreignAccount.name,exact:true})).toHaveCount(0);
     if(foreignAccount)await expect(palette.getByRole("link",{name:foreignAccount.name,exact:true})).toHaveCount(0);
     await expect(favorite.getByRole("link",{name:taskName,exact:true})).toBeVisible();
     await page.keyboard.press("Escape");
     assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
       unifiedAuditBefore,"Navigation, original readback and browser bookmarks must not mutate D1");
     checkpoint("W10C C276/C277/C278/C295/P501 keyboard navigation, Back/reload, browser favorites and personal popular search choices, no cached labels, unavailable owner coordinates hidden");
   }
   await page.goto(base+"/#sales");
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   checkpoint("L-08 bounded four-owner Party/Account/Deal/Task discovery, native URL/Back/reload, empty/malformed, zero read audit");
   // Full-page Deal URL and inline expansion share the same original GetDeal
   // read component. The preceding search/back route can reset the selected
   // pipeline, so target the actual Deal card, not whichever link is last.
   const alternateCardAfterSearch=page.locator("section").filter({
     has:page.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true})
   }).last();
   await alternateCardAfterSearch.getByRole("link",{name:"Полная страница",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   assert.equal((await page.evaluate(()=>location.hash)).startsWith("#sales/"),true);
   await page.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   checkpoint("R7.2 addressable full Deal card via shared GetDeal and Back");
   await page.getByLabel("Воронка продаж",{exact:true}).selectOption("");
   assert.ok(!new URL(page.url()).hash.includes("pipelineId="),
     "All-pipelines overview must clear the manual URL selection");
   await page.goto(base+"/#sales?pipelineId="+alternatePipelineId);
   await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(alternatePipelineId);
   await page.goto(base+"/#sales?pipelineId="+alternatePipelineId+"&pipelineId="+alternatePipelineId);
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   await page.goto(base+"/#sales?pipelineId="+alternatePipelineId+"&viewId=ambiguous-view");
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   await page.goto(base+"/#sales?pipelineId=bad%2Fid");
   await page.getByRole("heading",{name:"Страница не найдена",exact:true}).waitFor();
   await page.goto(base+"/#sales?pipelineId=nonexistent-manual-board");
   await page.getByText("Воронка по ссылке недоступна.",{exact:false}).waitFor();
   await page.goto(base+"/#sales");
   checkpoint("M2-01 manual board deep link, clear selection, fail-closed URLs");
   await navigate("accounts","Клиенты");
   await page.locator("section").filter({has:page.getByRole("heading",{name:"Browser Account "+runId,level:2,exact:true})})
     .getByRole("button",{name:"Открыть карточку",exact:true}).click();
   await page.getByText("Основной участник: Browser Updated "+runId,{exact:true}).waitFor();
   const customer360Deal=page.getByRole("listitem").filter({
     has:page.getByRole("link",{name:"Browser Deal "+runId,exact:true})
   });
   await customer360Deal.getByText(
     "Воронка: Browser Pipeline "+runId+" · этап: Квалификация",{exact:false}
   ).waitFor();
   const customer360Task=page.getByRole("listitem").filter({
     has:page.getByRole("link",{name:"Browser Edited Urgent "+runId,exact:true})
   });
   await customer360Task.getByText(/Открыта/).waitFor();
   const customer360Audit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await navigate("accounts/"+accountId,"Карточка клиента");
   await customer360Deal.getByText("Воронка: Browser Pipeline "+runId+" · этап: Квалификация",{exact:false}).waitFor();
   await reloadDocument();
   await customer360Deal.getByText("Воронка: Browser Pipeline "+runId+" · этап: Квалификация",{exact:false}).waitFor();
   await customer360Task.getByText(/Открыта/).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     customer360Audit,"Customer360 stage names and Task status reads must not write audit");
   checkpoint("N-03 Customer360 Deal names from original archived-capable Sales catalog, open Task status, reload and no read audit");
   checkpoint("Exact bigint Deal and atomic Sales–Activities flow visible in Account");
   await navigate("review","Качество и совпадения");
   const quality=page.locator("section").filter({has:page.getByRole("heading",{name:"Проверить имя",exact:true})});
   await selectPagedPicker(quality,"Участник",partyId);
   const qualityResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DataQualityService.method.evaluatePartyName)));
   await quality.getByRole("button",{name:"Проверить качество",exact:true}).click();
   assert.equal((await qualityResponse).status(),200);
   await page.getByText("Не пройдено: 0",{exact:true}).waitFor();
   const compare=page.locator("section").filter({has:page.getByRole("heading",{name:"Сравнить участников",exact:true})});
   await selectPagedPicker(compare,"Первый участник",partyId);
   await selectPagedPicker(compare,"Второй участник",otherPartyId);
   const compared=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(IdentityResolutionService.method.compareParties)));
   await compare.getByRole("button",{name:"Сравнить",exact:true}).click();
   assert.equal((await compared).status(),200);
   await compare.getByText(/разные записи; личность не подтверждена/).waitFor();
   // N-05: exercise the already typed original candidate read -> same-pair
   // comparison, without registration, identity confirmation or any merge.
   await navigate("contacts","Контакты");
   await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
   await selectPagedPicker(page,"Участник",otherPartyId);
   await page.getByLabel("Значение контакта",{exact:true}).fill("browser-"+runId+"@example.org");
   await mutation(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.createContactPoint);
   const candidateReadAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   const candidateCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Совпадающие email",exact:true})});
   const candidateRow=candidateCard.getByRole("listitem").filter({
     has:page.getByRole("link",{name:"Browser Other "+runId,exact:true})
   }).filter({has:page.getByRole("link",{name:"Browser Updated "+runId,exact:true})});
   // The original owner returns one 25-pair page ordered by Party IDs.
   // Random fixture IDs do not guarantee that this pair is on page one.
   // Follow actual rendered pagination and validate each typed owner response.
   const findCandidatePair=async(open:()=>Promise<unknown>)=>{
     const method=IdentityResolutionService.method.findSharedEmailCandidates;
     const waitPage=()=>page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
     const seen=new Set<string>();
     let pending=waitPage();
     await open();
     for(let pageNumber=1;;pageNumber++){
       const response=await pending;
       assert.equal(response.status(),200,"Shared email candidate read");
       const result=decodeFixtureRpcOutput(method,new Uint8Array(await response.body()));
       const found=result.candidates.some(c=>
         (c.firstParty?.partyId===partyId&&c.secondParty?.partyId===otherPartyId)||
         (c.firstParty?.partyId===otherPartyId&&c.secondParty?.partyId===partyId));
       const token=result.pageInfo?.nextPageToken??"";
       console.log(JSON.stringify({event:"crm.browser.shared-email-candidate-page",page:pageNumber,
         candidate_count:result.candidates.length,has_next:!!token,exact_pair_found:found}));
       await candidateCard.getByRole("status").waitFor({state:"hidden"});
       if(found){
         await expect(candidateRow).toHaveCount(1);
         await candidateRow.getByRole("link",{name:"Browser Updated "+runId,exact:true}).waitFor();
         return;
       }
       assert.ok(token,"Exact shared-email pair absent after exhausting owner pages");
       assert.ok(!seen.has(token),"Shared email candidate cursor repeated");
       seen.add(token);
       pending=waitPage();
       await candidateCard.getByRole("button",{name:"Следующая страница",exact:true}).click();
     }
   };
   await findCandidatePair(()=>navigate("review","Качество и совпадения"));
   await candidateRow.getByText(/есть неподтверждённые контакты/).waitFor();
   const candidateCompare=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(IdentityResolutionService.method.compareParties)));
   await candidateRow.getByRole("button",{name:"Сравнить пару",exact:true}).click();
   assert.equal((await candidateCompare).status(),200);
   await candidateRow.getByText(/разные записи; личность не подтверждена/).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     candidateReadAudit,"Candidate discovery and comparison must never write audit");
   await candidateRow.getByRole("link",{name:"Browser Other "+runId,exact:true}).first().click();
   assert.equal(new URL(await page.url()).hash,"#parties?partyId="+encodeURIComponent(otherPartyId));
   await page.getByRole("heading",{name:"Browser Other "+runId,exact:true}).waitFor();
   await findCandidatePair(()=>page.goBack());
   await candidateRow.getByRole("button",{name:"Сравнить пару",exact:true}).waitFor();
   await findCandidatePair(reloadDocument);
   await candidateRow.getByRole("button",{name:"Сравнить пару",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     candidateReadAudit,"Navigating candidate Party and returning/reloading must remain read-only");
   checkpoint("N-05 original shared-email candidate -> direct typed CompareParties -> unconfirmed verdict, Party links/reload, zero read audit");

   // L-03: user-visible explicit identity confirmation, original Rust
   // merge/unmerge lineage, and no destructive owner reference changes.
   const l03Tables=["crm_account_records","crm_contact_point_records",
     "crm_party_relationship_records","crm_sales_deal_records",
     "crm_activity_task_records","crm_consent_records"];
   const l03Before=await Promise.all(l03Tables.map(async table=>
     record((await sql("SELECT COUNT(*) AS n FROM "+table+" WHERE tenant='"+tenantSql+"'"))[0]).n));
   const l03AuditBefore=number(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n);
   await candidateRow.getByRole("button",{name:"Сравнить пару",exact:true}).click();
   const canonicalCard=page.locator("section").filter({
     has:page.getByRole("heading",{name:"Каноническая запись и история объединений",exact:true})
   });
   await canonicalCard.getByLabel("Запись-дубликат (неосновная)",{exact:true}).selectOption(otherPartyId);
   await expect(canonicalCard.getByRole("button",{name:"Подтвердить объединение",exact:true})).toBeDisabled();
   await canonicalCard.getByLabel(/Я вручную проверил личность/).check();
   await mutation(canonicalCard.getByRole("button",{name:"Подтвердить объединение",exact:true}),IdentityResolutionService.method.mergeParty);
   const l03Merge=record((await sql("SELECT id,source_party,survivor_party,version,status "+
     "FROM crm_identity_merge_records WHERE tenant='"+tenantSql+"' AND source_party='"+otherPartyId+"' "+
     "AND survivor_party='"+partyId+"' ORDER BY rowid DESC LIMIT 1"))[0]);
   assert.ok(l03Merge);
   assert.equal(l03Merge.version,1);
   assert.equal(l03Merge.status,"active");
   await canonicalCard.getByText(/выбор оператора \(правило v1\)/).waitFor();
   await candidateRow.getByText(/Оператор связал записи каноническим решением/).waitFor();
   await navigate("parties?partyId="+encodeURIComponent(otherPartyId),"Люди и организации");
   await page.getByRole("link",{name:"Открыть каноническую запись",exact:true}).waitFor();
   await page.getByRole("heading",{name:"Browser Other "+runId,exact:true}).waitFor();
   await navigate("review?partyId="+encodeURIComponent(otherPartyId),"Качество и совпадения");
   await canonicalCard.getByRole("button",{name:"Отменить объединение",exact:true}).waitFor();
   await mutation(canonicalCard.getByRole("button",{name:"Отменить объединение",exact:true}),IdentityResolutionService.method.unmergeParty);
   const l03Unmerged=record((await sql("SELECT version,status FROM crm_identity_merge_records "+
     "WHERE tenant='"+tenantSql+"' AND id='"+l03Merge.id+"'"))[0]);
   assert.deepEqual(l03Unmerged,{version:2,status:"unmerged"});
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     l03AuditBefore+2,"Merge+Unmerge must write exactly 2 audits");
   const l03After=await Promise.all(l03Tables.map(async table=>
     record((await sql("SELECT COUNT(*) AS n FROM "+table+" WHERE tenant='"+tenantSql+"'"))[0]).n));
   assert.deepEqual(l03After,l03Before,"Lineage cannot lose downstream references");
   await reloadDocument();
   await canonicalCard.getByText(/Отменено:/).waitFor();
   await canonicalCard.getByText(/выбор оператора \(правило v1\)/).waitFor();
   await navigate("parties?partyId="+encodeURIComponent(otherPartyId),"Люди и организации");
   await page.getByRole("heading",{name:"Browser Other "+runId,exact:true}).waitFor();
   await expect(page.getByRole("link",{name:"Открыть каноническую запись",exact:true})).toHaveCount(0);
   checkpoint("L-03 original typed domain reversible canonical Merge/Unmerge, explicit identity decision, exact D1 audit/refs/reload");
   // N-04: the original quality read and Party update are already present.
   // Exercise only the missing user journey: exact Party -> edit -> exact review.
   await navigate("parties?partyId="+encodeURIComponent(otherPartyId),"Люди и организации");
   await page.getByRole("button",{name:"Редактировать",exact:true}).click();
   await page.getByLabel("Имя или название",{exact:true}).fill("A");
   await mutation(page.getByRole("button",{name:"Сохранить участника",exact:true}),PartyService.method.updateParty);
   const qualityAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await page.getByRole("link",{name:"Повторно проверить качество",exact:true}).click();
   assert.equal(new URL(await page.url()).hash,"#review?partyId="+encodeURIComponent(otherPartyId));
   await reloadDocument();
   const badQuality=page.locator("section").filter({has:page.getByRole("heading",{name:"Проверить имя",exact:true})});
   await expect(badQuality.getByLabel("Участник",{exact:true})).toHaveValue(otherPartyId);
   await expect(badQuality.getByLabel("Участник",{exact:true})).toBeEnabled();
   const badQualityRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DataQualityService.method.evaluatePartyName)));
   await badQuality.getByRole("button",{name:"Проверить качество",exact:true}).click();
   assert.equal((await badQualityRead).status(),200);
   await badQuality.getByText("Не пройдено: 1",{exact:true}).waitFor();
   await badQuality.getByRole("link",{name:"Открыть карточку и исправить",exact:true}).click();
   assert.equal(new URL(await page.url()).hash,"#parties?partyId="+encodeURIComponent(otherPartyId));
   await page.getByRole("heading",{name:"A",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     qualityAuditBefore,"Data Quality reads and deep links must not write audit");
   await page.getByRole("button",{name:"Редактировать",exact:true}).click();
   await page.getByLabel("Имя или название",{exact:true}).fill("Browser Other "+runId);
   await mutation(page.getByRole("button",{name:"Сохранить участника",exact:true}),PartyService.method.updateParty);
   const repairedAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await page.getByRole("link",{name:"Повторно проверить качество",exact:true}).click();
   assert.equal(new URL(await page.url()).hash,"#review?partyId="+encodeURIComponent(otherPartyId));
   const goodQuality=page.locator("section").filter({has:page.getByRole("heading",{name:"Проверить имя",exact:true})});
   await expect(goodQuality.getByLabel("Участник",{exact:true})).toHaveValue(otherPartyId);
   await expect(goodQuality.getByLabel("Участник",{exact:true})).toBeEnabled();
   await goodQuality.getByRole("button",{name:"Проверить качество",exact:true}).click();
   await goodQuality.getByText("Не пройдено: 0",{exact:true}).waitFor();
   await expect(goodQuality.getByRole("link",{name:"Открыть карточку и исправить",exact:true})).toHaveCount(0);
   await reloadDocument();
   await expect(goodQuality.getByLabel("Участник",{exact:true})).toHaveValue(otherPartyId);
   await expect(goodQuality.getByLabel("Участник",{exact:true})).toBeEnabled();
   await goodQuality.getByRole("button",{name:"Проверить качество",exact:true}).click();
   await goodQuality.getByText("Не пройдено: 0",{exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     repairedAudit,"Repeated evaluation and reload must remain read-only");
   checkpoint("N-04 existing DataQuality + typed Party repair + exact review URL/reload, no read audit");
   // C34: Social is a distinct contact category, not identity verification.
   await navigate("contacts","Контакты");
   await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
   await selectPagedPicker(page,"Участник",otherPartyId);
   await page.getByLabel("Тип контакта",{exact:true}).selectOption("6");
   const browserSocial="https://example.test/profile-"+runId;
   await page.getByLabel("Значение контакта",{exact:true}).fill(browserSocial);
   await page.getByLabel("Предпочтительный",{exact:true}).check();
   await mutation(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.createContactPoint);
   const socialAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await navigate("parties?partyId="+encodeURIComponent(otherPartyId),"Люди и организации");
   const socialLink=page.getByRole("link",{name:browserSocial,exact:true});
   await socialLink.waitFor();
   await expect(socialLink.locator("..")).toContainText("Профиль соцсети · Не подтверждён");
   await page.getByRole("button",{name:"Оценки и замечания",exact:true}).click();
   await page.getByText("Профили соцсетей: Не подтверждено. Записано 1, действующих 1, подтверждено 0.",{exact:true}).waitFor();
   await reloadDocument();
   await page.getByText("Профили соцсетей: Не подтверждено. Записано 1, действующих 1, подтверждено 0.",{exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     socialAudit,"Social coverage and reload must remain read-only");
   checkpoint("W8 distinct Social contact, original Party 360 and quality readback/reload without verification or audit writes");
   // N-06 human and service-agent proofs are separate original Rust paths.
   // An enrolled service: identity is NOT an email and must not be self-attested
   // as a human. The dev test agent verifies a distinct valid test Email.
   const consentEmail=adminIdentity.startsWith("service:")
     ?"browser-consent-"+runId+"@example.org":adminIdentity;
   await navigate("contacts","Контакты");
   await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
   await selectPagedPicker(page,"Участник",partyId);
   await page.getByLabel("Значение контакта",{exact:true}).fill(consentEmail);
   await mutation(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.createContactPoint);
   const verifiedContactRows=await sql("SELECT id FROM crm_contact_point_records "+
     "WHERE tenant='"+tenantSql+"' AND party_id='"+partyId+"' AND json_extract(state,'$.normalized_value')='"+
     consentEmail.replaceAll("'","''")+"'");
   assert.equal(verifiedContactRows.length,1,"verified owner email is scoped to the selected Party");
   const consentVerifiedContactId=string(verifiedContactRows[0]?.id);
   await selectPagedPicker(page,"Фильтр по участнику",partyId);
   const consentContactCard=page.locator("section").filter({
     has:page.getByRole("heading",{name:consentEmail,exact:true})
   });
   await mutation(consentContactCard.getByRole("button",{
     name:"Подтвердить email (Access / тестовый администратор)",exact:true
   }),ContactPointService.method.verifyOwnEmailContactPoint);
   await navigate("consents","Коммуникации");
   // N-06: consume only original Party/ContactPoint owner reads instead of opaque IDs.
   await selectPagedPicker(page,"Фильтр по участнику",partyId);
   await page.getByRole("button",{name:"Выдать согласие",exact:true}).click();
   const grantPickerPanel=page.getByRole("dialog");
   await selectPagedPicker(grantPickerPanel,"Участник",partyId);
   const unverifiedEmail=grantPickerPanel.getByLabel("Подтверждённый email",{exact:true});
   const unverifiedOption=unverifiedEmail.locator('option[value="'+browserSalesContactId+'"]');
   await unverifiedOption.waitFor({state:"attached"});
   await expect(unverifiedOption).toBeDisabled();
   await expect(unverifiedOption).toContainText("не подтверждён");
   const verifiedOption=unverifiedEmail.locator('option[value="'+consentVerifiedContactId+'"]');
   await verifiedOption.waitFor({state:"attached"});
   await expect(verifiedOption).toBeEnabled();
   await unverifiedEmail.selectOption(consentVerifiedContactId);
   const n06GrantPurpose="n06.newsletter."+runId;
   await grantPickerPanel.getByLabel("Цель согласия",{exact:true}).fill(n06GrantPurpose);
   const consentGrantMethod=ConsentAuthorizationService.method.grantVerifiedEmailConsent;
   const consentGrantReply=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(consentGrantMethod))&&r.request().method()==="POST");
   await mutation(grantPickerPanel.getByRole("button",{
     name:"Выдать согласие на email-коммуникацию",exact:true
   }),consentGrantMethod);
   const consentGranted=decodeFixtureRpcOutput(consentGrantMethod,new Uint8Array(await (await consentGrantReply).body())).authorization;
   assert.ok(consentGranted);
   assert.equal(consentGranted.purpose,n06GrantPurpose);
   assert.equal(consentGranted.channel,1);
   assert.equal(consentGranted.legalBasisCode,adminIdentity.startsWith("service:")?"consent.test.agent":"consent.affirmative");
   assert.ok(consentGranted.effectiveFromUnixNanos>0n);
   const consentTime=(nanos:bigint)=>page.evaluate(value=>new Date(Number(BigInt(value)/1000000n)).toLocaleString("ru-RU"),nanos.toString());
   const effectiveConsentTime=await consentTime(consentGranted.effectiveFromUnixNanos);
   const grantCard=page.locator("section").filter({hasText:n06GrantPurpose});
   await grantCard.getByText("Канал: Email · Область: "+consentVerifiedContactId,{exact:true}).waitFor();
   await expect(grantCard.getByText(/Основание:/)).toContainText("Основание: "+consentGranted.legalBasisCode);
   await grantCard.getByText("Действует с: "+effectiveConsentTime,{exact:true}).waitFor();
   await grantCard.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await grantCard.getByRole("heading",{name:"Контакт разрешён",exact:true}).waitFor();
   // W8 restriction uses the actual original Consent evaluator, not a
   // synthetic denial record. Preserve the existing grant across both writes.
   const beforeRestriction=new Set((await sql("SELECT id FROM crm_privacy_communication_restrictions WHERE tenant=?",tenantA)).map(row=>row.id));
   await navigate("privacy","Запросы о данных");
   await selectPagedPicker(page,"Участник для ограничения",partyId);
   await mutation(page.getByRole("button",{name:"Ограничить коммуникации",exact:true}),PrivacyCaseService.method.placeCommunicationRestriction);
   const restrictionRows=(await sql("SELECT id,version,status FROM crm_privacy_communication_restrictions WHERE tenant=? AND party_id=?",tenantA,partyId)).filter(row=>!beforeRestriction.has(row.id));
   assert.equal(restrictionRows.length,1);
   const browserRestrictionId=string(restrictionRows[0]?.id);
   assert.equal(restrictionRows[0]?.version,1);assert.equal(restrictionRows[0]?.status,"active");
   await reloadDocument();
   await selectPagedPicker(page,"Участник для ограничения",partyId);
   const restrictionCard=page.getByRole("article",{name:"Ограничение "+browserRestrictionId,exact:true});
   await expect(restrictionCard).toContainText("Действует");
   const restrictionViewerContext=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC",locale:"en-US"});
   const restrictionViewer=await restrictionViewerContext.newPage();
   await restrictionViewer.goto(base+"/#privacy?partyId="+encodeURIComponent(partyId));
   const observedRestriction=restrictionViewer.getByRole("article",{name:"Ограничение "+browserRestrictionId,exact:true});
   const restrictionRefresh=restrictionViewer.getByRole("button",{name:"Обновить ограничения участника",exact:true});
   const restrictionPanel=restrictionViewer.locator("section").filter({has:restrictionRefresh}).last();
   await expect(observedRestriction.getByText("Действует · версия 1",{exact:true})).toBeVisible();
   await expect(observedRestriction.getByRole("button",{name:"Снять ограничение коммуникаций",exact:true})).toHaveCount(0);
   await navigate("consents","Коммуникации");
   await selectPagedPicker(page,"Фильтр по участнику",partyId);
   await grantCard.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await grantCard.getByRole("heading",{name:"Контакт не разрешён",exact:true}).waitFor();
   await grantCard.getByText("Действующее ограничение коммуникаций (Privacy)",{exact:true}).waitFor();
   await expect(grantCard.getByText("ID ограничения: "+browserRestrictionId,{exact:true})).toBeVisible();
   await navigate("privacy","Запросы о данных");
   await selectPagedPicker(page,"Участник для ограничения",partyId);
   try{
     // C298/P326: measure the actual signed write and the very first reads
     // from the already open, independently authorized Viewer context.
     // No retry or browser reload before observing the committed revision.
     const restrictionMethod=PrivacyCaseService.method.getCommunicationRestriction;
     const evaluationMethod=ConsentAuthorizationService.method.evaluateConsent;
     const restrictionInput={restrictionId:browserRestrictionId};
     const evaluationInput={partyId,contactPointId:consentVerifiedContactId,purpose:n06GrantPurpose,channel:1};
     const readHeaders={"content-type":"application/proto","connect-protocol-version":"1"};
     const readRestriction=async()=>{
       const response=await restrictionViewer.request.post(base+fixtureRpcPath(restrictionMethod),{
         headers:readHeaders,data:Buffer.from(encodeFixtureRpcInput(restrictionMethod,restrictionInput))});
       assert.equal(response.status(),200);
       assert.equal(response.headers()["x-crm-source-sha"],sourceSha);
       return decodeFixtureRpcOutput(restrictionMethod,new Uint8Array(await response.body()));
     };
     const evaluateRestriction=async()=>{
       const response=await restrictionViewer.request.post(base+fixtureRpcPath(evaluationMethod),{
         headers:readHeaders,data:Buffer.from(encodeFixtureRpcInput(evaluationMethod,evaluationInput))});
       assert.equal(response.status(),200);
       assert.equal(response.headers()["x-crm-source-sha"],sourceSha);
       return decodeFixtureRpcOutput(evaluationMethod,new Uint8Array(await response.body()));
     };
     const [beforeRestrictionRead,beforeConsentDecision]=await Promise.all([readRestriction(),evaluateRestriction()]);
     assert.equal(beforeRestrictionRead.restriction?.version,1n);
     assert.equal(beforeConsentDecision.allowed,false);
     assert.equal(beforeConsentDecision.blockingRestrictionId,browserRestrictionId);
     const releaseMethod=PrivacyCaseService.method.releaseCommunicationRestriction;
     const releasePending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(releaseMethod))&&r.request().method()==="POST");
     const writeStarted=performance.now();
     await restrictionCard.getByRole("button",{name:"Снять ограничение коммуникаций",exact:true}).click();
     const releaseResponse=await releasePending;
     const acknowledged=performance.now();
     assert.equal(releaseResponse.status(),200);
     const released=decodeFixtureRpcOutput(releaseMethod,new Uint8Array(await releaseResponse.body()));
     assert.equal(released.restriction?.version,2n);
     assert.equal(released.receipt?.resourceVersion,2n);
     const timed=async<T,>(read:()=>Promise<T>)=>{
       const value=await read();
       const observed=performance.now();
       return {value,ack_to_read_ms:Math.round(observed-acknowledged),write_to_read_ms:Math.round(observed-writeStarted)};
     };
     const [restrictionRead,consentRead]=await Promise.all([timed(readRestriction),timed(evaluateRestriction)]);
     assert.equal(restrictionRead.value.restriction?.version,2n);
     assert.equal(consentRead.value.allowed,true);
     assert.equal(consentRead.value.blockingRestrictionId,undefined);
     assert.ok(consentRead.value.determiningAuthorizationIds.includes(consentGranted.authorizationId));
     await assertMutation(releaseResponse,releaseMethod.name);
     await page.getByRole("heading",{name:/^Сохранено/}).last().waitFor();
     const readAuditBefore=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
     const refreshStarted=performance.now();
     await restrictionRefresh.click();
     await expect(observedRestriction.getByText("Снято · версия 2",{exact:true})).toBeVisible();
     const refreshMs=Math.round(performance.now()-refreshStarted);
     assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),readAuditBefore);
     console.log(JSON.stringify({event:"crm.browser.w10c-cross-owner-freshness",result:"PASS",source_sha:sourceSha,
       signed_second_session:true,first_read_after_ack:true,privacy_version:2,consent_owner:true,
       write_to_ack_ms:Math.round(acknowledged-writeStarted),
       privacy_ack_to_read_ms:restrictionRead.ack_to_read_ms,privacy_write_to_read_ms:restrictionRead.write_to_read_ms,
       consent_ack_to_read_ms:consentRead.ack_to_read_ms,consent_write_to_read_ms:consentRead.write_to_read_ms,
       explicit_viewer_refresh_ms:refreshMs,production_slo_claim:false}));
     await reloadDocument();
     await selectPagedPicker(page,"Участник для ограничения",partyId);
     await expect(restrictionCard).toContainText("Снято");
     const restrictionPath="**"+fixtureRpcPath(PrivacyCaseService.method.listCommunicationRestrictions);
     await restrictionViewer.route(restrictionPath,route=>route.abort("failed"));
     try{
       await restrictionRefresh.click();
       await expect(restrictionPanel.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
       await expect(observedRestriction).toHaveCount(0);
       await expect(restrictionPanel.getByText("Ограничений участника не найдено.",{exact:true})).toHaveCount(0);
     }finally{await restrictionViewer.unroute(restrictionPath);}
     await restrictionPanel.getByRole("button",{name:"Повторить чтение",exact:true}).click();
     await expect(observedRestriction.getByText("Снято · версия 2",{exact:true})).toBeVisible();
     await expect(observedRestriction.getByRole("button",{name:"Снять ограничение коммуникаций",exact:true})).toHaveCount(0);
     assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),readAuditBefore);
   }finally{await restrictionViewerContext.close();}
   checkpoint("W10C Privacy second signed viewer refresh shows exact release; failed read hides old restriction and false absence; no read audit");
   const restrictionAfter=record((await sql("SELECT version,status FROM crm_privacy_communication_restrictions WHERE tenant=? AND id=?",tenantA,browserRestrictionId))[0]);
   assert.equal(restrictionAfter.version,2);assert.equal(restrictionAfter.status,"released");
   assert.deepEqual((await sql("SELECT action FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid",tenantA,browserRestrictionId)).map(row=>row.action),
     ["customer_privacy.restriction.place","customer_privacy.restriction.release"]);
   await navigate("consents","Коммуникации");
   await selectPagedPicker(page,"Фильтр по участнику",partyId);
   await grantCard.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await grantCard.getByRole("heading",{name:"Контакт разрешён",exact:true}).waitFor();
   checkpoint("W8 Privacy communication restriction overrides existing Consent, release restores grant, Chromium reload and physical D1 audit");
   const consentWithdrawMethod=ConsentAuthorizationService.method.withdrawConsentAuthorization;
   const consentWithdrawReply=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(consentWithdrawMethod))&&r.request().method()==="POST");
   await mutation(grantCard.getByRole("button",{name:"Отозвать согласие",exact:true}),consentWithdrawMethod);
   const consentWithdrawn=decodeFixtureRpcOutput(consentWithdrawMethod,new Uint8Array(await (await consentWithdrawReply).body())).authorization;
   assert.ok(consentWithdrawn&&consentWithdrawn.withdrawnAtUnixNanos!==undefined);
   assert.equal(consentWithdrawn.authorizationId,consentGranted.authorizationId);
   assert.equal(consentWithdrawn.purpose,n06GrantPurpose);
   assert.equal(consentWithdrawn.channel,consentGranted.channel);
   assert.equal(consentWithdrawn.legalBasisCode,consentGranted.legalBasisCode);
   assert.equal(consentWithdrawn.effectiveFromUnixNanos,consentGranted.effectiveFromUnixNanos);
   assert.ok(consentWithdrawn.withdrawnAtUnixNanos>=consentGranted.effectiveFromUnixNanos);
   const withdrawnConsentTime=await consentTime(consentWithdrawn.withdrawnAtUnixNanos);
   const consentMetadataAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await reloadDocument();
   await selectPagedPicker(page,"Фильтр по участнику",partyId);
   await grantCard.getByText("Канал: Email · Область: "+consentVerifiedContactId,{exact:true}).waitFor();
   await expect(grantCard.getByText(/Основание:/)).toContainText("Основание: "+consentGranted.legalBasisCode);
   await grantCard.getByText("Действует с: "+effectiveConsentTime+" · Отозвано: "+withdrawnConsentTime,{exact:true}).waitFor();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),consentMetadataAudit);
   checkpoint("W10C C42 original signed consent purpose/channel/basis and exact grant/withdraw times after reload");
   await grantCard.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await grantCard.getByRole("heading",{name:"Контакт не разрешён",exact:true}).waitFor();
   await grantCard.getByText("Согласие отозвано",{exact:true}).waitFor();
   checkpoint("N-06 original signed-human verified Email -> typed Grant -> allowed -> CAS Withdraw -> denied");
   // The original signed Email grant guard is independently tested in R3a.
   // This browser session may use a non-human service principal: never self-grant.
   await page.getByRole("button",{name:"Запретить коммуникацию",exact:true}).click();
   const suppress=page.getByRole("dialog");
   await selectPagedPicker(suppress,"Участник",partyId);
   const n06DenyPurpose="n06.deny."+runId;
   await suppress.getByLabel("Цель",{exact:true}).fill(n06DenyPurpose);
   await mutation(suppress.getByRole("button",{name:"Запретить контакт",exact:true}),ConsentAuthorizationService.method.suppressCommunication);
   const authCard=page.locator("section").filter({hasText:n06DenyPurpose});
   await authCard.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await authCard.getByRole("heading",{name:"Контакт не разрешён",exact:true}).waitFor();
   await authCard.getByText("Действующий запрет",{exact:true}).waitFor();
   const consentReadAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await reloadDocument();
   const authCardAfterReload=page.locator("section").filter({hasText:n06DenyPurpose});
   await authCardAfterReload.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await authCardAfterReload.getByRole("heading",{name:"Контакт не разрешён",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     consentReadAudit,"Consent card Evaluate must remain read-only after reload");
   checkpoint("N-06 named Party filter and original ContactPoint chooser, unverified Email disabled; exact consent card Evaluate after reload with no read audit");
   const evaluate=page.locator("section").filter({has:page.getByRole("heading",{name:"Проверить возможность контакта",exact:true})});
   await selectPagedPicker(evaluate,"Участник",partyId);
   const scopeContact=evaluate.getByLabel("Контакт (необязательно)",{exact:true});
   await scopeContact.locator('option[value="'+browserSalesContactId+'"]').waitFor({state:"attached"});
   await scopeContact.selectOption(browserSalesContactId);
   await evaluate.getByLabel("Цель",{exact:true}).fill(n06DenyPurpose);
   await evaluate.getByRole("button",{name:"Проверить разрешение",exact:true}).click();
   await page.getByRole("heading",{name:"Контакт не разрешён",exact:true}).waitFor();
   checkpoint("Quality and consent evaluation/suppression");
   // #471 S5b Consent DENY: verify immutable original commit after HTTP ack loss.
   // The recovery must never issue a second suppression or create a GRANT.
   await page.getByRole("button",{name:"Запретить коммуникацию",exact:true}).click();
   const s5bConsentDialog=page.getByRole("dialog");
   await selectPagedPicker(s5bConsentDialog,"Участник",partyId);
   await s5bConsentDialog.getByLabel("Цель",{exact:true}).fill("s5b_recovery_"+runId);
   const s5bConsentBefore=new Set((await sql("SELECT id FROM crm_consent_records WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   let s5bConsentCalls=0,s5bConsentRequestId;
   const loseConsentAck=async (route: Route)=>{
     s5bConsentCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"SuppressCommunication");
     s5bConsentRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   };
   const s5bConsentPath="**"+fixtureRpcPath(ConsentAuthorizationService.method.suppressCommunication);
   await page.route(s5bConsentPath,loseConsentAck);
   await s5bConsentDialog.getByRole("button",{name:"Запретить контакт",exact:true}).click();
   await s5bConsentDialog.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(s5bConsentDialog.getByRole("button",{name:"Запретить контакт",exact:true})).toBeDisabled();
   const s5bConsentMarker=await pendingMarker("crm.consents.pending.v1");
   assert.deepEqual(Object.keys(s5bConsentMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(s5bConsentMarker.expectedVersion,"0");
   const s5bConsentCreated=(await sql("SELECT id FROM crm_consent_records WHERE tenant='"+tenantSql+"'"))
     .filter(x=>!s5bConsentBefore.has(x.id));
   assert.equal(s5bConsentCreated.length,1);
   assert.equal(s5bConsentMarker.resourceId,record(s5bConsentCreated[0]).id);
   const acceptConsentReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptConsentReload);
   try{await reloadDocument();}finally{page.off("dialog",acceptConsentReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Запретить коммуникацию",exact:true})).toBeDisabled();
   const s5bConsentRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(ConsentAuthorizationService.method.getConsentAuthorization))
     &&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const s5bConsentChecked=await s5bConsentRead;
   assert.equal(s5bConsentChecked.status(),200);
   const s5bConsentReadId=string((await s5bConsentChecked.headers())["x-request-id"]);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(string(s5bConsentRequestId));
   assert.equal(s5bConsentCalls,1);
   await assertAuditRecovery(string(s5bConsentRequestId),s5bConsentReadId,"consents.operator_suppress","consent");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.consents.pending.v1")),null);
   ownerRecovery.push({owner:"consent",kind:"lookup",original_request_id:string(s5bConsentRequestId),
     subsequent_request_id:s5bConsentReadId});
   await page.unroute(s5bConsentPath,loseConsentAck);
   checkpoint("S5b consent DENY lost acknowledgment: read-only receipt after reload, no duplicate write");
   await navigate("privacy","Запросы о данных");
   await page.getByRole("button",{name:"Новое обращение",exact:true}).click();
   const privacyBefore=new Set((await sql("SELECT id FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   await mutation(page.getByRole("button",{name:"Создать обращение",exact:true}),PrivacyCaseService.method.createPrivacyCase);
   const newCases=(await sql("SELECT id FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"'")).filter(x=>!privacyBefore.has(x.id));
   assert.equal(newCases.length,1);
   const privacyId=string(newCases[0]?.id);
   const privacyCard=page.locator("section").filter({has:page.getByText("ID: "+privacyId,{exact:true})});
   await privacyCard.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await mutation(page.getByRole("button",{name:"Подать запрос",exact:true}),PrivacyCaseService.method.submitPrivacyCase);
   await privacyCard.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await mutation(page.getByRole("button",{name:"Отменить запрос",exact:true}),PrivacyCaseService.method.cancelPrivacyCase);
   const privacyState=record((await sql("SELECT version,json_extract(state,'$.status.code') AS status FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"' AND id='"+privacyId+"'"))[0]);
   assert.equal(privacyState.version,3);assert.equal(privacyState.status,"cancelled");
   // A service token is deliberately not a human identity. Run the positive
   // signed-human E2E only in the native workerd session; live service-token
   // deployment still checks its unchanged published release and fails closed.
   if(!adminIdentity.startsWith("service:")){
   // #352 R4a: one real Chromium flow, not just a new RPC:
   // signed human email -> original ContactPoint verification -> submitted
   // PrivacyCase -> original Rust subject binding -> D1 audit/readback.
   // The earlier Account scenario uses an Organization. Privacy subjects must
   // be a *Person*, so create one through the real generated-client UI.
   const privacyPersonName="Browser Privacy Person "+runId;
   await navigate("parties","Люди и организации");
   await page.getByRole("button",{name:"Создать участника",exact:true}).click();
   await page.getByLabel("Тип",{exact:true}).selectOption("1");
   await page.getByLabel("Имя или название",{exact:true}).fill(privacyPersonName);
   await mutation(page.getByRole("button",{name:"Сохранить участника",exact:true}),PartyService.method.createParty);
   const [privacyPerson]=await sql("SELECT id FROM crm_party_records "+
     "WHERE tenant=? AND json_extract(state,'$.display_name')=?",tenantA,privacyPersonName);
   assert.ok(privacyPerson?.id);
   const privacyPartyId=string(privacyPerson.id);
   await navigate("contacts","Контакты");
   await page.getByRole("button",{name:"Создать контакт",exact:true}).click();
   await selectPagedPicker(page,"Участник",privacyPartyId);
   await page.getByLabel("Значение контакта",{exact:true}).fill(adminIdentity);
   await mutation(page.getByRole("button",{name:"Сохранить контакт",exact:true}),ContactPointService.method.createContactPoint);
   await selectPagedPicker(page,"Фильтр по участнику",privacyPartyId);
   await page.getByRole("heading",{name:adminIdentity,exact:true}).waitFor();
   const ownContactSection=page.locator("section").filter({
     has:page.getByRole("heading",{name:adminIdentity,exact:true})
   });
   await mutation(ownContactSection.getByRole("button",{
     name:"Подтвердить email (Access / тестовый администратор)",exact:true
   }),ContactPointService.method.verifyOwnEmailContactPoint);
   const ownContactRows=await sql(
     "SELECT id FROM crm_contact_point_records WHERE tenant=? AND party_id=? "+
     "AND json_extract(state,'$.normalized_value')=?",tenantA,privacyPartyId,adminIdentity);
   assert.equal(ownContactRows.length,1);
   const ownContactId=string(ownContactRows[0]?.id);
   await navigate("privacy","Запросы о данных");
   const r4CaseBefore=new Set((await sql("SELECT id FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   await page.getByRole("button",{name:"Новое обращение",exact:true}).click();
   await page.getByLabel("Вид обращения",{exact:true}).selectOption("3");
   await mutation(page.getByRole("button",{name:"Создать обращение",exact:true}),PrivacyCaseService.method.createPrivacyCase);
   const r4Cases=(await sql("SELECT id FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"'"))
     .filter(x=>!r4CaseBefore.has(x.id));
   assert.equal(r4Cases.length,1);
   const r4CaseId=string(r4Cases[0]?.id);
   const r4Card=page.locator("section").filter({has:page.getByText("ID: "+r4CaseId,{exact:true})});
   await r4Card.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await mutation(page.getByRole("button",{name:"Подать запрос",exact:true}),PrivacyCaseService.method.submitPrivacyCase);
   await r4Card.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await selectPagedPicker(page,"Мой участник (Person)",privacyPartyId);
   await selectPagedPicker(page,"Подтверждённый email",ownContactId,"contact");
   await mutation(page.getByRole("button",{name:"Подтвердить свою личность",exact:true}),
     PrivacyCaseService.method.verifyOwnPrivacyCaseSubject);
   const [r4State]=await sql("SELECT version,json_extract(state,'$.status.code') AS status, "+
     "json_extract(state,'$.subject_binding.canonical_party_id') AS party_id "+
     "FROM crm_privacy_case_records WHERE tenant=? AND id=?",tenantA,r4CaseId);
   assert.ok(r4State);
   assert.equal(r4State.version,3);assert.equal(r4State.status,"subject_verified");
   assert.equal(r4State.party_id,privacyPartyId);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? "+
     "AND subject_id=? AND action='customer_privacy.subject.verify_own'",tenantA,r4CaseId))[0]).n,1);
   checkpoint("R4a signed human ContactPoint -> original PrivacyCase subject verification, D1 receipt and audit");
   // Only the verified human can inspect the current owner preview.
   // The original ten-owner registry is required. Native fixtures have not
   // started durable imports yet; all ten local contributions must be complete.
   // The preview itself is not execution authority and must not write audit.
   await r4Card.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   const beforeScopeReads=record((await sql("SELECT COUNT(*) AS n FROM crm_audit "+
     "WHERE tenant_id=? AND subject_id=?",tenantA,r4CaseId))[0]).n;
   const scopeMethod=PrivacyCaseService.method.previewOwnPrivacyScope;
   const scopeResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(scopeMethod))&&r.request().method()==="POST");
   await page.getByRole("button",{
     name:"Посмотреть предварительный состав моих данных",exact:true
   }).click();
   const scopeReply=await scopeResponse;
   assert.equal(scopeReply.status(),200);
   const preview=decodeFixtureRpcOutput(scopeMethod,await scopeReply.body());
   assert.equal(preview.caseId,r4CaseId);
   assert.equal(preview.caseVersion,3n);
   assert.equal(preview.canonicalPartyId,privacyPartyId);
   assert.equal(preview.complete,false,"An owner census is not a finalized execution scope");
   assert.deepEqual(preview.missingOwnerModuleIds,[]);
   assert.deepEqual(preview.owners.map(owner=>owner.ownerModuleId).sort(),[
     "crm.communications","crm.consents","crm.contact-points","crm.customer-accounts",
     "crm.customer-data-operations","crm.customer-enrichment","crm.data-quality",
     "crm.identity-resolution","crm.parties","crm.party-relationships"
   ].sort());
   const partialOwners=preview.owners.filter(owner=>owner.partial).map(owner=>owner.ownerModuleId);
   if(features.includes("native-ci")){
     // Establish the expected completeness independently of the RPC response.
     assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_customer_data_source_artifacts WHERE tenant=?",tenantA))[0]).n,0);
     assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_customer_data_import_jobs WHERE tenant=?",tenantA))[0]).n,0);
     assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_enrichment_requests WHERE tenant=? AND party_id=?",tenantA,privacyPartyId))[0]).n,0);
     assert.deepEqual(partialOwners,[],"All ten local contributions must be complete before import fixtures");
   }else{
     // Existing production data may contain unresolved source identities.
     assert.ok(partialOwners.every(owner=>owner==="crm.customer-data-operations"),
       "No unexpected partial owner is permitted for the newly created subject");
   }
   await page.getByText("Неполный предварительный состав",{exact:true}).waitFor();
   await expect(page.getByText(new RegExp("Проверено владельцев: "+(10-partialOwners.length)+" из 10"))).toBeVisible();
   if(partialOwners.length){
     await expect(page.getByText("Частично охвачены: "+partialOwners.join(", ")+". Общие файлы и неподтверждённые записи не включены.",{exact:true})).toBeVisible();
   }else{
     await expect(page.getByText(/Частично охвачены:/)).toHaveCount(0);
   }
   await expect(page.getByText("Ещё не охвачены: нет.",{exact:true})).toBeVisible();
   const afterScopeReads=record((await sql("SELECT COUNT(*) AS n FROM crm_audit "+
     "WHERE tenant_id=? AND subject_id=?",tenantA,r4CaseId))[0]).n;
   assert.equal(afterScopeReads,beforeScopeReads,"Privacy preview must be read-only in real Chromium");
   await mutation(page.getByRole("button",{name:"Исполнить ограничение коммуникаций по обращению",exact:true}),
     PrivacyCaseService.method.placeCommunicationRestriction);
   const caseEffects=await sql("SELECT id,party_id,privacy_case_version,status FROM crm_privacy_communication_restrictions WHERE tenant=? AND privacy_case_id=?",tenantA,r4CaseId);
   assert.equal(caseEffects.length,1);
   const caseEffectId=string(caseEffects[0]?.id);
   assert.equal(caseEffects[0]?.party_id,privacyPartyId);
   assert.equal(caseEffects[0]?.privacy_case_version,3);
   assert.equal(caseEffects[0]?.status,"active");
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await reloadDocument();
   await r4Card.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   const caseEffect=page.getByRole("article",{name:"Исполнение "+caseEffectId});
   await expect(caseEffect.getByText("Коммуникации ограничены · версия 1",{exact:true})).toBeVisible();
   await page.getByRole("button",{name:"Обновить ограничения по обращению",exact:true}).click();
   await expect(caseEffect.getByText("Коммуникации ограничены · версия 1",{exact:true})).toBeVisible();
   await mutation(caseEffect.getByRole("button",{name:"Снять ограничение по обращению",exact:true}),PrivacyCaseService.method.releaseCommunicationRestriction);
   await expect(caseEffect.getByText("Ограничение снято · версия 2",{exact:true})).toBeVisible();
   assert.equal(record((await sql("SELECT version FROM crm_privacy_case_records WHERE tenant=? AND id=?",tenantA,r4CaseId))[0]).version,3);
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   checkpoint("R4a own-scope preview: "+(10-partialOwners.length)+"/10 complete contributions, "+partialOwners.length+" partial, none missing, D1 read-only");

   // Legal Hold must survive document reload and be visible on a verified
   // subject preview; releasing it preserves the original state in receipts.
   const holdPartyBefore=await sql("SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?",tenantA,privacyPartyId);
   const holdIdsBefore=new Set((await sql("SELECT id FROM crm_privacy_legal_holds WHERE tenant=?",tenantA)).map(x=>x.id));
   await selectPagedPicker(page,"Участник для сохранения",privacyPartyId);
   await page.getByLabel("ID основания (без текста документа)",{exact:true}).fill("browser-hold-"+runId);
   await page.getByLabel("Причина сохранения",{exact:true}).selectOption("DISPUTE_PRESERVATION");
   await page.getByLabel("Область сохранения",{exact:true}).selectOption("class:personal");
   await mutation(page.getByRole("button",{name:"Установить Legal Hold",exact:true}),PrivacyCaseService.method.placeLegalHold);
   const holdRows=(await sql("SELECT id,version,status FROM crm_privacy_legal_holds WHERE tenant=? AND party_id=?",tenantA,privacyPartyId)).filter(row=>!holdIdsBefore.has(row.id));
   assert.equal(holdRows.length,1);
   const browserHoldId=string(holdRows[0]?.id);
   assert.equal(holdRows[0]?.version,1);assert.equal(holdRows[0]?.status,"active");
   await reloadDocument();
   await selectPagedPicker(page,"Участник для сохранения",privacyPartyId);
   const browserHold=page.getByRole("article",{name:"Legal Hold "+browserHoldId,exact:true});
   await expect(browserHold).toContainText("Действует");
   await expect(browserHold).toContainText("DISPUTE_PRESERVATION");
   await expect(browserHold).toContainText("Класс: personal");
   await r4Card.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await page.getByRole("button",{name:"Посмотреть предварительный состав моих данных",exact:true}).click();
   await expect(page.getByText("Действует Legal Hold: уничтожение охваченных данных запрещено.",{exact:true})).toBeVisible();
   await expect(page.getByText(/Активных ограничений: 1\./)).toBeVisible();
   await page.getByText(/^Все записи и правила обработки \(/).click();
   await expect(page.getByText("Действующих Legal Hold для записи: 1",{exact:true}).first()).toBeVisible();
   await mutation(page.getByRole("button",{name:"Сохранить состав и предварительный план",exact:true}),PrivacyCaseService.method.captureOwnPrivacyScope);
   await expect(page.getByText("Сохранённый неполный состав",{exact:true})).toBeVisible();
   await expect(page.getByText("Актуальность сохранённого состава",{exact:true})).toBeVisible();
   const scopeCaptureRows=await sql("SELECT id,case_version FROM crm_privacy_scope_captures WHERE tenant=? AND case_id=?",tenantA,r4CaseId);
   assert.equal(scopeCaptureRows.length,1);
   const scopeCaptureId=string(scopeCaptureRows[0]?.id);
   assert.equal(scopeCaptureRows[0]?.case_version,3);
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await page.getByRole("dialog").waitFor({state:"hidden"});
   await mutation(browserHold.getByRole("button",{name:"Снять Legal Hold",exact:true}),PrivacyCaseService.method.releaseLegalHold);
   await reloadDocument();
   await selectPagedPicker(page,"Участник для сохранения",privacyPartyId);
   await expect(browserHold).toContainText("Снято");
   await expect(browserHold.getByRole("button",{name:"Снять Legal Hold",exact:true})).toHaveCount(0);
   const releasedHold=record((await sql("SELECT version,status FROM crm_privacy_legal_holds WHERE tenant=? AND id=?",tenantA,browserHoldId))[0]);
   assert.equal(releasedHold.version,2);assert.equal(releasedHold.status,"released");
   assert.deepEqual((await sql("SELECT action FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid",tenantA,browserHoldId)).map(row=>row.action),
     ["customer_privacy.legal_hold.place","customer_privacy.legal_hold.release"]);
   assert.deepEqual(await sql("SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?",tenantA,privacyPartyId),holdPartyBefore);
   await r4Card.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await page.getByRole("button",{name:"Посмотреть предварительный состав моих данных",exact:true}).click();
   await page.getByText("Неполный предварительный состав",{exact:true}).waitFor();
   await expect(page.getByText("Действует Legal Hold: уничтожение охваченных данных запрещено.",{exact:true})).toHaveCount(0);
   await page.getByRole("button",{name:"Открыть последнее сохранённое наблюдение",exact:true}).click();
   await expect(page.getByText("Сохранённый неполный состав",{exact:true})).toBeVisible();
   await expect(page.getByText("Действует Legal Hold: уничтожение охваченных данных запрещено.",{exact:true})).toBeVisible();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?",tenantA,scopeCaptureId))[0]).n,1);
   const auditBeforeCompare=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await page.getByRole("button",{name:"Сверить сохранённый состав с текущими данными",exact:true}).click();
   await expect(page.getByText("Сохранённый состав изменился. Перед планированием требуется новое наблюдение.",{exact:true})).toBeVisible();
   await expect(page.getByText("Изменились действующие Legal Hold.",{exact:true})).toBeVisible();
   await expect(page.getByText("Сверка не разрешает исполнение полного плана.",{exact:true})).toBeVisible();
   const captureReadPattern="**"+fixtureRpcPath(PrivacyCaseService.method.getOwnPrivacyScopeCapture);
   await page.route(captureReadPattern,route=>route.abort());
   await page.getByRole("button",{name:"Сверить сохранённый состав с текущими данными",exact:true}).click();
   await expect(page.getByRole("dialog").locator(".crm-feedback-danger")).toBeVisible();
   await expect(page.getByText("Сохранённый неполный состав",{exact:true})).toHaveCount(0);
   await expect(page.getByText("Актуальность сохранённого состава",{exact:true})).toHaveCount(0);
   await expect(page.getByRole("button",{name:"Зафиксировать полный состав данных",exact:true})).toHaveCount(0);
   await expect(page.getByRole("button",{name:"Сформировать план для утверждения",exact:true})).toHaveCount(0);
   await expect(page.getByText("Сохранённых наблюдений нет.",{exact:true})).toHaveCount(0);
   await page.unroute(captureReadPattern);
   await page.getByRole("button",{name:"Открыть последнее сохранённое наблюдение",exact:true}).click();
   await expect(page.getByText("Сохранённый неполный состав",{exact:true})).toBeVisible();
   await page.getByRole("button",{name:"Сверить сохранённый состав с текущими данными",exact:true}).click();
   await expect(page.getByText("Изменились действующие Legal Hold.",{exact:true})).toBeVisible();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),auditBeforeCompare);
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await page.getByRole("dialog").waitFor({state:"hidden"});
   checkpoint("W8 Legal Hold place/release, reload, live and immutable captured scope comparison, D1 versions and audit, original Party unchanged");

   const beforePrivacyExports=new Set((await sql("SELECT id FROM crm_privacy_case_records WHERE tenant=?",tenantA)).map(x=>x.id));
   await page.getByRole("button",{name:"Новое обращение",exact:true}).click();
   await page.getByLabel("Вид обращения",{exact:true}).selectOption("2");
   await mutation(page.getByRole("button",{name:"Создать обращение",exact:true}),PrivacyCaseService.method.createPrivacyCase);
   const newExportCases=(await sql("SELECT id FROM crm_privacy_case_records WHERE tenant=?",tenantA)).filter(x=>!beforePrivacyExports.has(x.id));
   assert.equal(newExportCases.length,1);
   const exportCaseId=string(newExportCases[0]?.id);
   const exportCaseCard=page.locator("section").filter({has:page.getByText("ID: "+exportCaseId,{exact:true})});
   await exportCaseCard.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await mutation(page.getByRole("button",{name:"Подать запрос",exact:true}),PrivacyCaseService.method.submitPrivacyCase);
   await exportCaseCard.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await selectPagedPicker(page,"Мой участник (Person)",privacyPartyId);
   await selectPagedPicker(page,"Подтверждённый email",ownContactId,"contact");
   await mutation(page.getByRole("button",{name:"Подтвердить свою личность",exact:true}),PrivacyCaseService.method.verifyOwnPrivacyCaseSubject);
   await exportCaseCard.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   await mutation(page.getByRole("button",{name:"Создать экспорт исходной записи",exact:true}),CustomerDataExportService.method.createPartyExportJob);
   const caseJobs=await sql("SELECT id FROM crm_customer_data_export_jobs WHERE tenant=? AND json_extract(state,'$.specification.scope.privacy_subject.case_id')=?",tenantA,exportCaseId);
   assert.equal(caseJobs.length,1);
   const caseJobId=string(caseJobs[0]?.id);
   const caseJob=page.getByRole("article",{name:"Экспорт обращения "+caseJobId});
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await reloadDocument();
   await exportCaseCard.getByRole("button",{name:"Открыть запрос",exact:true}).click();
   const caseExecutionResponse=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(CustomerDataExportService.method.startPartyExportExecution))&&r.request().method()==="POST");
   await caseJob.getByRole("button",{name:"Выполнить экспорт обращения",exact:true}).click();
   await assertMutation(await caseExecutionResponse,"StartPartyExportExecution");
   await expect(caseJob).toContainText("Файл сформирован");
   const caseDownloadPending=page.waitForEvent("download");
   await caseJob.getByRole("button",{name:"Скачать CSV исходной записи",exact:true}).click();
   const caseDownload=await caseDownloadPending;
   assert.equal(caseDownload.suggestedFilename(),"crm-parties-"+caseJobId+".csv");
   assert.equal(await caseDownload.failure(),null);
   const caseCsv=await readFile(await caseDownload.path(),"utf8");
   assert.ok(caseCsv.includes(privacyPartyId)&&caseCsv.includes(privacyPersonName));
   assert.ok(!caseCsv.includes(otherPartyId)&&!caseCsv.includes(partyId));
   assert.deepEqual(await sql("SELECT party_id FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?",tenantA,caseJobId),[{party_id:privacyPartyId}]);
   assert.equal(record((await sql("SELECT version FROM crm_privacy_case_records WHERE tenant=? AND id=?",tenantA,exportCaseId))[0]).version,3);
   // The download event precedes the final export-list refresh. Closing the
   // panel while exportAction is active is intentionally ignored by the UI.
   await expect(caseJob.getByRole("button",{name:"Скачать CSV исходной записи",exact:true})).toBeEnabled();
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await page.getByRole("dialog").waitFor({state:"hidden"});
   checkpoint("W8 Privacy partial Party export: exact verified subject, reload, existing durable job, verified CSV, case remains open");

   }else{
     checkpoint("R4a human-only positive verification reserved for signed human browser; service principal cannot verify");
   }

   // #471 S5b Privacy: a committed intake write loses its browser acknowledgment.
   // Reload must use original signed GetPrivacyCase receipt provenance, never
   // repeat CreatePrivacyCase or store the subject's payload in sessionStorage.
   await page.getByRole("button",{name:"Новое обращение",exact:true}).click();
   const s5bPrivacyBefore=new Set((await sql("SELECT id FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   let s5bPrivacyCalls=0, s5bPrivacyRequestId;
   const losePrivacyAck=async (route: Route)=>{
     s5bPrivacyCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"CreatePrivacyCase");
     s5bPrivacyRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   };
   await page.route("**"+fixtureRpcPath(PrivacyCaseService.method.createPrivacyCase),losePrivacyAck);
   await page.getByRole("button",{name:"Создать обращение",exact:true}).click();
   await page.getByRole("dialog").getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(page.getByRole("button",{name:"Создать обращение",exact:true})).toBeDisabled();
   const s5bPrivacyMarker=await pendingMarker("crm.privacy.pending.v1");
   assert.deepEqual(Object.keys(s5bPrivacyMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(s5bPrivacyMarker.expectedVersion,"0");
   const s5bPrivacyNew=(await sql("SELECT id FROM crm_privacy_case_records WHERE tenant='"+tenantSql+"'"))
     .filter(x=>!s5bPrivacyBefore.has(x.id));
   assert.equal(s5bPrivacyNew.length,1);
   assert.equal(s5bPrivacyMarker.resourceId,record(s5bPrivacyNew[0]).id);
   const acceptPrivacyReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptPrivacyReload);
   try {await reloadDocument();} finally {page.off("dialog",acceptPrivacyReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Новое обращение",exact:true})).toBeDisabled();
   const s5bPrivacyRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PrivacyCaseService.method.getPrivacyCase))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const s5bPrivacyChecked=await s5bPrivacyRead;
   assert.equal(s5bPrivacyChecked.status(),200);
   const s5bPrivacyReadId=string((await s5bPrivacyChecked.headers())["x-request-id"]);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(string(s5bPrivacyRequestId));
   assert.equal(s5bPrivacyCalls,1);
   await assertAuditRecovery(string(s5bPrivacyRequestId),s5bPrivacyReadId,"customer_privacy.create","privacy");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.privacy.pending.v1")),null);
   ownerRecovery.push({owner:"privacy",kind:"lookup",original_request_id:string(s5bPrivacyRequestId),
     subsequent_request_id:s5bPrivacyReadId});
   await page.unroute("**"+fixtureRpcPath(PrivacyCaseService.method.createPrivacyCase),losePrivacyAck);
   checkpoint("S5b Privacy lost acknowledgement: reload + immutable GetPrivacyCase provenance without duplicate create");
   await navigate("enrichment","Обогащение данных");
   const providerKey="browser_registry_"+runId;
   const profileBefore=new Set((await sql("SELECT id FROM crm_enrichment_profiles WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   let s5bProfileCalls=0,s5bProfileRequestId;
   const loseProfileAck=async (route: Route)=>{
     s5bProfileCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"PublishProviderProfile");
     s5bProfileRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   };
   const s5bProfilePath="**"+fixtureRpcPath(EnrichmentConfigurationService.method.publishProviderProfile);
   await page.route(s5bProfilePath,loseProfileAck);
   await page.getByRole("button",{name:"Новый профиль",exact:true}).click();
   await page.getByLabel("Ключ провайдера",{exact:true}).fill(providerKey);
   await page.getByLabel("Лицензия",{exact:true}).fill("Browser test license");
   await page.getByLabel("Имена ссылок на учётные данные (не секреты)",{exact:true})
     .fill("browser-credential-handle-"+runId);
   await page.getByLabel("Начало действия",{exact:true}).fill("2026-11-12T12:00");
   assert.equal(await page.getByLabel("Начало действия",{exact:true}).inputValue(),"2026-11-12T12:00");
   const profileDialog=page.getByRole("dialog");
   await profileDialog.getByRole("button",{name:"Опубликовать профиль",exact:true}).click();
   await profileDialog.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(profileDialog.getByRole("button",{name:"Опубликовать профиль",exact:true})).toBeDisabled();
   const s5bProfileMarker=await pendingMarker("crm.enrichment.profile.pending.v1");
   assert.deepEqual(Object.keys(s5bProfileMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(s5bProfileMarker.expectedVersion,"0");
   assert.equal(s5bProfileMarker.resourceId,providerKey);
   const s5bProfileCreated=(await sql("SELECT id FROM crm_enrichment_profiles WHERE tenant='"+tenantSql+"'"))
     .filter(x=>!profileBefore.has(x.id));
   assert.equal(s5bProfileCreated.length,1);
   syntheticPrivateProbes.push(
     {kind:"enrichment-provider-key",request_id:s5bProfileRequestId,value:providerKey},
     {kind:"enrichment-license",request_id:s5bProfileRequestId,value:"Browser test license"},
     {kind:"enrichment-credential-handle",request_id:s5bProfileRequestId,
       value:"browser-credential-handle-"+runId});
   const acceptProfileReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptProfileReload);
   try{await reloadDocument();}finally{page.off("dialog",acceptProfileReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Новый профиль",exact:true})).toBeDisabled();
   const s5bProfileRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(EnrichmentConfigurationService.method.getProviderProfile))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const s5bProfileChecked=await s5bProfileRead;
   assert.equal(s5bProfileChecked.status(),200);
   const s5bProfileReadId=string((await s5bProfileChecked.headers())["x-request-id"]);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(string(s5bProfileRequestId));
   assert.equal(s5bProfileCalls,1,"Enrichment profile recovery must not publish twice");
   await assertAuditRecovery(string(s5bProfileRequestId),s5bProfileReadId,"customer_enrichment.profile_publish","enrichment-profile");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.enrichment.profile.pending.v1")),null);
   ownerRecovery.push({owner:"enrichment-profile",kind:"lookup",original_request_id:string(s5bProfileRequestId),
     subsequent_request_id:s5bProfileReadId});
   await page.unroute(s5bProfilePath,loseProfileAck);
   const profileId=await firstId("crm_enrichment_profiles","provider_key",providerKey);
   await page.getByRole("button",{name:providerKey+" · 1.0.0",exact:true}).click();
   await page.getByText("ID: "+profileId,{exact:true}).waitFor();
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await page.getByRole("dialog").waitFor({state:"hidden"});

   const mappingKey="browser_mapping_"+runId;
   const mappingBefore=new Set((await sql("SELECT id FROM crm_enrichment_mappings WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   let s5bMappingCalls=0,s5bMappingRequestId;
   const loseMappingAck=async (route: Route)=>{
     s5bMappingCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"PublishMapping");
     s5bMappingRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   };
   const s5bMappingPath="**"+fixtureRpcPath(EnrichmentConfigurationService.method.publishMapping);
   await page.route(s5bMappingPath,loseMappingAck);
   await page.getByRole("button",{name:"Новое сопоставление",exact:true}).click();
   const mappingDialog=page.getByRole("dialog");
   await mappingDialog.getByLabel("Версия профиля",{exact:true}).selectOption(profileId);
   await mappingDialog.getByLabel("Ключ сопоставления",{exact:true}).fill(mappingKey);
   await mappingDialog.getByRole("button",{name:"Опубликовать сопоставление",exact:true}).click();
   await mappingDialog.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(mappingDialog.getByRole("button",{name:"Опубликовать сопоставление",exact:true})).toBeDisabled();
   const s5bMappingMarker=await pendingMarker("crm.enrichment.mapping.pending.v1");
   assert.deepEqual(Object.keys(s5bMappingMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(s5bMappingMarker.expectedVersion,"0");
   assert.equal(s5bMappingMarker.resourceId,mappingKey);
   const s5bMappingCreated=(await sql("SELECT id FROM crm_enrichment_mappings WHERE tenant='"+tenantSql+"'"))
     .filter(x=>!mappingBefore.has(x.id));
   assert.equal(s5bMappingCreated.length,1);
   syntheticPrivateProbes.push({kind:"enrichment-mapping-key",request_id:s5bMappingRequestId,value:mappingKey});
   const acceptMappingReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptMappingReload);
   try{await reloadDocument();}finally{page.off("dialog",acceptMappingReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Новое сопоставление",exact:true})).toBeDisabled();
   const s5bMappingRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(EnrichmentConfigurationService.method.getMapping))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const s5bMappingChecked=await s5bMappingRead;
   assert.equal(s5bMappingChecked.status(),200);
   const s5bMappingReadId=string((await s5bMappingChecked.headers())["x-request-id"]);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(string(s5bMappingRequestId));
   assert.equal(s5bMappingCalls,1,"Enrichment mapping recovery must not publish twice");
   await assertAuditRecovery(string(s5bMappingRequestId),s5bMappingReadId,"customer_enrichment.mapping_publish","enrichment-mapping");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.enrichment.mapping.pending.v1")),null);
   ownerRecovery.push({owner:"enrichment-mapping",kind:"lookup",original_request_id:string(s5bMappingRequestId),
     subsequent_request_id:s5bMappingReadId});
   await page.unroute(s5bMappingPath,loseMappingAck);
   const mappingId=await firstId("crm_enrichment_mappings","mapping_key",mappingKey);
   await page.getByRole("button",{name:mappingKey,exact:true}).click();
   await page.getByText("ID: "+mappingId+"; поле: organization.legal_name; профиль: "+profileId,{exact:true}).waitFor();
   await page.getByRole("button",{name:"Закрыть панель",exact:true}).click();
   await page.getByRole("dialog").waitFor({state:"hidden"});

   // Exact existing owner preflight -> local draft -> reload -> cancellation.
   const draftPartyBefore=await sql("SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?",tenantA,otherPartyId);
   const draftIdsBefore=new Set((await sql("SELECT id FROM crm_enrichment_requests WHERE tenant=?",tenantA)).map(x=>x.id));
   const previewCard=page.locator("section").filter({has:page.getByRole("heading",{name:"Предварительная проверка задания",exact:true})});
   await selectPagedPicker(previewCard,"Участник",otherPartyId);
   await previewCard.getByLabel("Версия профиля",{exact:true}).selectOption(profileId);
   await previewCard.getByLabel("Версия сопоставления",{exact:true}).selectOption(mappingId);
   const draftPreviewRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(EnrichmentConfigurationService.method.previewEnrichment)));
   await previewCard.getByRole("button",{name:"Проверить",exact:true}).click();
   assert.equal((await draftPreviewRead).status(),200);
   await previewCard.getByText("Версии и настройки согласованы на момент проверки.",{exact:true}).waitFor();
   await mutation(previewCard.getByRole("button",{name:"Сохранить черновик задания",exact:true}),EnrichmentConfigurationService.method.createEnrichmentDraft);
   const browserDraftRows=(await sql("SELECT id,version,status FROM crm_enrichment_requests WHERE tenant=? AND party_id=?",tenantA,otherPartyId)).filter(row=>!draftIdsBefore.has(row.id));
   assert.equal(browserDraftRows.length,1);
   const browserDraftId=string(browserDraftRows[0]?.id);
   assert.equal(browserDraftRows[0]?.version,1);
   assert.equal(browserDraftRows[0]?.status,"created");
   await reloadDocument();
   const browserDraft=page.getByRole("article",{name:"Задание "+browserDraftId,exact:true});
   await expect(browserDraft).toContainText("Ожидает проверки основания");
   await expect(browserDraft).toContainText("Срок действия:");
   const beforeDraftRecheckAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   const authorizationRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(EnrichmentConfigurationService.method.getEnrichmentDraft)));
   await browserDraft.getByRole("button",{name:"Перепроверить исходные данные",exact:true}).click();
   assert.equal((await authorizationRead).status(),200);
   await expect(browserDraft).toContainText("Исходные версии актуальны.");
   await expect(browserDraft).toContainText("Разрешение субъекта не зафиксировано.");
   await expect(browserDraft).toContainText("Это не разрешение на отправку провайдеру.");
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),beforeDraftRecheckAudit);
   await mutation(browserDraft.getByRole("button",{name:"Отменить черновик",exact:true}),EnrichmentConfigurationService.method.cancelEnrichmentDraft);
   await reloadDocument();
   await expect(browserDraft).toContainText("Отменено");
   await expect(browserDraft.getByRole("button",{name:"Отменить черновик",exact:true})).toHaveCount(0);
   await page.getByLabel("Статус черновика",{exact:true}).selectOption({label:"Ожидает проверки"});
   await expect(browserDraft).toHaveCount(0);
   await page.getByLabel("Статус черновика",{exact:true}).selectOption({label:"Отменено"});
   await expect(browserDraft).toContainText("Отменено");
   const cancelledBrowserDraft=record((await sql("SELECT version,status FROM crm_enrichment_requests WHERE tenant=? AND id=?",tenantA,browserDraftId))[0]);
   assert.equal(cancelledBrowserDraft.version,2);
   assert.equal(cancelledBrowserDraft.status,"cancelled");
   assert.equal((await sql("SELECT action FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid",tenantA,browserDraftId)).length,2);
   assert.deepEqual(await sql("SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?",tenantA,otherPartyId),draftPartyBefore);
   checkpoint("W8 Enrichment preflight, local draft, cancel, original Party unchanged, D1 audit and reload");
   // Read the canonical response fixture committed by verifyEnrichment. This
   // proves the actual browser comparison, not external provider delivery.
   const responseFixtureRows=await sql("SELECT id FROM crm_enrichment_requests WHERE tenant=? AND party_id=? AND status='suggestions_materialized'",
     tenantA,"enrichment-local-draft-party");
   assert.equal(responseFixtureRows.length,1);
   const responseFixtureId=string(responseFixtureRows[0]?.id);
   await page.getByLabel("Статус черновика",{exact:true}).selectOption({label:"Ответ сохранён"});
   await selectPagedPicker(page,"Участник задания","enrichment-local-draft-party");
   const responseFixture=page.getByRole("article",{name:"Задание "+responseFixtureId,exact:true});
   await expect(responseFixture).toContainText("Ответ и предложения сохранены");
   const beforeResponseView=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await responseFixture.getByRole("button",{name:"Перепроверить исходные данные",exact:true}).click();
   await expect(responseFixture).toContainText("Текущее имя: Updated local draft fixture");
   await expect(responseFixture).toContainText("Исходная версия изменилась. Автоматическое применение невозможно.");
   await expect(responseFixture).toContainText("Предложение: Verified fixture name");
   await expect(responseFixture).toContainText("Сравнение не изменяет данные участника.");
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),beforeResponseView);
   checkpoint("W8 Enrichment immutable response fixture, original Party comparison and no browser write");
   await expect(responseFixture.getByRole("button",{name:"Принять предложение",exact:true})).toBeDisabled();
   await expect(responseFixture).toContainText("Отклонено · версия решения 2");
   await mutation(responseFixture.getByRole("button",{name:"Отклонить предложение",exact:true}),EnrichmentConfigurationService.method.reviewEnrichmentSuggestion);
   await expect(responseFixture).toContainText("Отклонено · версия решения 3");
   await reloadDocument();
   await page.getByLabel("Статус черновика",{exact:true}).selectOption({label:"Ответ сохранён"});
   await selectPagedPicker(page,"Участник задания","enrichment-local-draft-party");
   await responseFixture.getByRole("button",{name:"Перепроверить исходные данные",exact:true}).click();
   await expect(responseFixture).toContainText("Отклонено · версия решения 3");
   checkpoint("W8 Enrichment immutable review revision and reload");
   const appliedFixtureRows=await sql("SELECT id FROM crm_enrichment_requests WHERE tenant=? AND party_id=? AND status='suggestions_materialized'",
     tenantA,"enrichment-application-fixture-party");
   assert.equal(appliedFixtureRows.length,1);
   await selectPagedPicker(page,"Участник задания","enrichment-application-fixture-party");
   const appliedFixture=page.getByRole("article",{name:"Задание "+string(appliedFixtureRows[0]?.id),exact:true});
   const beforeApplicationRead=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await appliedFixture.getByRole("button",{name:"Перепроверить исходные данные",exact:true}).click();
   await expect(appliedFixture).toContainText("Текущее имя: Verified fixture name");
   await expect(appliedFixture).toContainText("Применено к участнику · версия 2");
   await expect(appliedFixture).toContainText("Источник: профиль провайдера");
   await expect(appliedFixture).toContainText("наблюдение:");
   await expect(appliedFixture).toContainText("Зафиксированная цель: customer_profile_enrichment");
   await expect(appliedFixture).toContainText("основание: consent.affirmative");
   await expect(appliedFixture).toContainText("разрешённое использование:");
   await expect(appliedFixture).toContainText("Исторические сведения о разрешении не означают разрешение на новую обработку.");
   await expect(appliedFixture.getByRole("button",{name:"Применить к участнику",exact:true})).toHaveCount(0);
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),beforeApplicationRead);
   checkpoint("W8 Enrichment actual Party application evidence after browser reload");
   const runtimeRows=await sql("SELECT id FROM crm_enrichment_requests WHERE tenant=? AND party_id=? AND status='suggestions_materialized'",
     tenantA,"enrichment-runtime-fixture-party");
   assert.equal(runtimeRows.length,1);
   await selectPagedPicker(page,"Участник задания","enrichment-runtime-fixture-party");
   const runtimeFixture=page.getByRole("article",{name:"Задание "+string(runtimeRows[0]?.id),exact:true});
   const beforeRuntimeRead=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await runtimeFixture.getByRole("button",{name:"Перепроверить исходные данные",exact:true}).click();
   await expect(runtimeFixture).toContainText("Текущее имя: Native CI runtime proposal");
   await expect(runtimeFixture).toContainText("Применено к участнику · версия 2");
   await expect(runtimeFixture).toContainText("попытка 1");
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),beforeRuntimeRead);
   checkpoint("W8 Enrichment full native-ci adapter lifecycle and authoritative Party readback");

   await navigate("data","Импорт и экспорт");
   const brokenCsv="party_id,kind,display_name,resource_version\r\n"+
     "same-key,invalid,Wrong,0\r\n"+
     "same-key,person,Second,1\r\n"+
     "empty-name,organization,,1\r\n";
   const n01AuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   const n01PartiesBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+tenantSql+"'"))[0]).n;
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"invalid.csv",mimeType:"text/csv",buffer:Buffer.from(brokenCsv)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   const csvErrors=page.getByRole("region",{name:"Ошибки CSV"});
   await csvErrors.getByText(/Найдено ошибок: 4/).waitFor();
   await csvErrors.getByText(/Строка данных 1 · Версия исходной записи: Укажите положительное целое число/).waitFor();
   await csvErrors.getByText(/Строка данных 1 · Тип участника: Допустимы только person и organization/).waitFor();
   await csvErrors.getByText(/Строка данных 2 · ID исходной системы: ID пустой или повторяется/).waitFor();
   await csvErrors.getByText(/Строка данных 3 · Имя или название: Недопустимое или пустое/).waitFor();
   assert.equal(await page.getByRole("button",{name:"Подтвердить импорт",exact:true}).count(),0,
     "Invalid CSV preview must never offer an Apply action");
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,n01AuditBefore);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+tenantSql+"'"))[0]).n,n01PartiesBefore);
   checkpoint("N-01 invalid CSV shows all original row+field reasons, never enables Apply or writes");
   const csv="party_id,kind,display_name,resource_version\r\nbrowser-import,person,Browser Import "+runId+",1\r\n";
   const obsoleteCsv=csv.replace("Browser Import ","Browser Obsolete ");
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"obsolete.csv",mimeType:"text/csv",buffer:Buffer.from(obsoleteCsv)});
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"browser.csv",mimeType:"text/csv",buffer:Buffer.from(csv)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByRole("button",{name:"Подтвердить импорт",exact:true}).waitFor();
   const csvBefore=new Set((await sql("SELECT id FROM crm_party_records WHERE tenant='"+tenantSql+"'")).map(x=>x.id));
   let s5bCsvCalls=0,s5bCsvRequestId;
   const loseCsvAck=async (route: Route)=>{
     s5bCsvCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"ApplyPartyImport");
     s5bCsvRequestId=committed.headers()["x-request-id"];
     await route.abort("failed");
   };
   const s5bCsvPath="**"+fixtureRpcPath(PartyCsvService.method.applyPartyImport);
   await page.route(s5bCsvPath,loseCsvAck);
   await page.getByRole("button",{name:"Подтвердить импорт",exact:true}).click();
   await page.getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(page.getByRole("button",{name:"Подтвердить импорт",exact:true})).toBeDisabled();
   const s5bCsvMarker=await pendingMarker("crm.data.csv-import.pending.v1");
   assert.deepEqual(Object.keys(s5bCsvMarker).sort(),["expectedVersion","key","resourceId"]);
   assert.equal(s5bCsvMarker.expectedVersion,"0");
   const s5bCsvReceipt=(await sql("SELECT source_sha256,row_count,request_id FROM crm_party_import_receipts WHERE tenant='"+
     tenantSql+"' AND key='"+s5bCsvMarker.key+"'"));
   assert.equal(s5bCsvReceipt.length,1);
   assert.equal(s5bCsvMarker.resourceId,record(s5bCsvReceipt[0]).source_sha256);
   assert.equal(record(s5bCsvReceipt[0]).row_count,1);
   assert.equal(record(s5bCsvReceipt[0]).request_id,s5bCsvRequestId);
   syntheticPrivateProbes.push(
     {kind:"csv-party-name",request_id:s5bCsvRequestId,value:"Browser Import "+runId},
     {kind:"csv-payload",request_id:s5bCsvRequestId,value:csv});
   const csvCreated=(await sql("SELECT id FROM crm_party_records WHERE tenant='"+tenantSql+"'"))
     .filter(x=>!csvBefore.has(x.id));
   assert.equal(csvCreated.length,1);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+tenantSql+
     "' AND json_extract(state,'$.display_name')='Browser Obsolete "+runId+"'"))[0]).n,0,
     "A replaced CSV file must never commit its superseded records");
   const storedSession=await page.evaluate(()=>JSON.stringify(
     Object.keys(sessionStorage).sort().map(key=>[key,sessionStorage.getItem(key)])));
   assert.ok(!storedSession.includes("Browser Import "+runId));
   assert.ok(!storedSession.includes("party_id,kind,display_name"));
   const acceptCsvReload=(dialog: Dialog)=>void dialog.accept();
   page.on("dialog",acceptCsvReload);
   try{await reloadDocument();}finally{page.off("dialog",acceptCsvReload);}
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   assert.equal(await page.getByRole("button",{name:"Подтвердить импорт",exact:true}).count(),0,
     "CSV payload is not restored after reload; only receipt lookup is available");
   const s5bCsvRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyCsvService.method.previewPartyImport))&&r.request().method()==="POST");
   await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   const s5bCsvChecked=await s5bCsvRead;
   assert.equal(s5bCsvChecked.status(),200);
   const s5bCsvReadId=string((await s5bCsvChecked.headers())["x-request-id"]);
   await expect(page.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(string(s5bCsvRequestId));
   assert.equal(s5bCsvCalls,1,"CSV recovery must not apply the import twice");
   await assertAuditRecovery(string(s5bCsvRequestId),s5bCsvReadId,"parties.create","party-csv-import");
   assert.equal(await page.evaluate(()=>sessionStorage.getItem("crm.data.csv-import.pending.v1")),null);
   ownerRecovery.push({owner:"party-csv-import",kind:"lookup",original_request_id:string(s5bCsvRequestId),
     subsequent_request_id:s5bCsvReadId});
   await page.unroute(s5bCsvPath,loseCsvAck);
   assert.ok(await firstId("crm_party_records","display_name","Browser Import "+runId));

   // New-user flow: download the two-column template and apply it using the
   // existing typed N-01 owner, not manually invented source IDs or versions.
   const templatePromise=page.waitForEvent("download");
   await page.getByRole("link",{name:"Скачать простой шаблон CSV",exact:true}).click();
   const template=await templatePromise;
   assert.equal(await template.failure(),null);
   assert.ok((await readFile(await template.path(),"utf8")).startsWith("kind,display_name\r\n"));
   const simpleCsv="kind,display_name\r\nperson,Browser Simple Person "+runId+
     '\r\norganization,"Browser, Simple Organization '+runId+'"\r\n';
   const simpleAuditBefore=number(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n);
   const simplePartyBefore=number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+tenantSql+"'"))[0]).n);
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"simple-people.csv",mimeType:"text/csv",buffer:Buffer.from(simpleCsv)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText(/записей 2, ранее импортировано 0/).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,simpleAuditBefore,
     "Simple CSV preview must not write");
   await mutation(page.getByRole("button",{name:"Подтвердить импорт",exact:true}),PartyCsvService.method.applyPartyImport);
   assert.ok(await firstId("crm_party_records","display_name","Browser Simple Person "+runId));
   assert.ok(await firstId("crm_party_records","display_name","Browser, Simple Organization "+runId));
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+tenantSql+"'"))[0]).n,simplePartyBefore+2);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,simpleAuditBefore+2);
   checkpoint("Simple two-column CSV template -> original Rust preview -> atomic Party apply / D1 audit");

   const browserSourceName="Browser CSV Source "+runId;
   await page.getByLabel("Название нового источника",{exact:true}).fill(browserSourceName);
   await page.getByRole("button",{name:"Добавить источник",exact:true}).click();
   const sourcePicker=page.getByLabel("Источник CSV (необязательно)",{exact:true});
   await expect(sourcePicker.locator("option").filter({hasText:browserSourceName})).toHaveCount(1);
   const browserSourceId=await sourcePicker.inputValue();
   assert.ok(browserSourceId.startsWith("csv-source-"));
   const sourceCsvOne="party_id,kind,display_name,resource_version\r\nbrowser-source-1,person,Browser Source Person "+runId+",1\r\n";
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"source-one.csv",mimeType:"text/csv",buffer:Buffer.from(sourceCsvOne)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText(/новых участников 1, найдено по внешнему ID 0/).waitFor();
   const sourceOnePartyCount=number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+
     tenantSql+"'"))[0]).n);
   await mutation(page.getByRole("button",{name:"Подтвердить импорт",exact:true}),PartyCsvService.method.applyPartyImport);
   assert.equal(number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+
     tenantSql+"'"))[0]).n),sourceOnePartyCount+1);
   const sourceOnePartyId=string(record((await sql("SELECT party_id FROM crm_party_source_identities WHERE tenant=? AND source_id=?",
     tenantA,browserSourceId))[0]).party_id);

   const sourceCsvTwo="party_id,kind,display_name,resource_version\r\nbrowser-source-1,person,Browser Source Person "+runId+",2\r\nbrowser-source-2,organization,Browser New Organization "+runId+",1\r\n";
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"source-two.csv",mimeType:"text/csv",buffer:Buffer.from(sourceCsvTwo)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText(/новых участников 1, найдено по внешнему ID 1/).waitFor();
   await mutation(page.getByRole("button",{name:"Подтвердить импорт",exact:true}),PartyCsvService.method.applyPartyImport);
   assert.equal(record((await sql("SELECT party_id FROM crm_party_source_identities WHERE tenant=? AND source_id=? AND party_id=?",
     tenantA,browserSourceId,sourceOnePartyId))[0]).party_id,sourceOnePartyId);
   const sourceIdentityMappings=records(await sql(
     "SELECT external_id_sha256,party_id FROM crm_party_source_identities WHERE tenant=? AND source_id=? ORDER BY external_id_sha256",
     tenantA,browserSourceId));
   assert.equal(sourceIdentityMappings.length,2,"both external IDs must have durable source bindings");
   assert.equal(new Set(sourceIdentityMappings.map(row=>string(row.party_id))).size,2,
     "the new external ID must map to a distinct Party, not overwrite the known identity");
   assert.ok(sourceIdentityMappings.some(row=>string(row.party_id)===sourceOnePartyId),
     "the changed-byte reimport must preserve the original Party mapping");

   const sourceConflictCsv="party_id,kind,display_name,resource_version\r\nbrowser-source-1,person,Browser Changed Name "+runId+",3\r\n";
   const beforeSourceConflict=number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",
     tenantA))[0]).n);
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"source-conflict.csv",mimeType:"text/csv",buffer:Buffer.from(sourceConflictCsv)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText("Обнаружены расхождения по известному ID источника. Импорт всего файла запрещён; исправьте CSV. Данные не записаны.",{exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Подтвердить импорт",exact:true})).toHaveCount(0);
   assert.equal(number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",
     tenantA))[0]).n),beforeSourceConflict);
   await reloadDocument();
   await expect(page.getByLabel("Источник CSV (необязательно)",{exact:true})
     .locator("option").filter({hasText:browserSourceName})).toHaveCount(1);
   await page.getByLabel("Источник CSV (необязательно)",{exact:true}).selectOption(browserSourceId);
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"source-after-reload.csv",mimeType:"text/csv",buffer:Buffer.from(sourceCsvTwo)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText(/новых участников 0, найдено по внешнему ID 2/).waitFor();
   const afterReloadPartyCount=number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",
     tenantA))[0]).n);
   await mutation(page.getByRole("button",{name:"Подтвердить импорт",exact:true}),PartyCsvService.method.applyPartyImport);
   assert.equal(number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",
     tenantA))[0]).n),afterReloadPartyCount);
   const beforeReloadConflict=number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",
     tenantA))[0]).n);
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"source-conflict-after-reload.csv",mimeType:"text/csv",buffer:Buffer.from(sourceConflictCsv)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText("Обнаружены расхождения по известному ID источника. Импорт всего файла запрещён; исправьте CSV. Данные не записаны.",{exact:true}).waitFor();
   await expect(page.getByRole("button",{name:"Подтвердить импорт",exact:true})).toHaveCount(0);
   assert.equal(number(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",
     tenantA))[0]).n),beforeReloadConflict);
   // A selected source with the old two-column CSV is a schema error, not a known-ID conflict.
   const sourceMissingIdCsv="kind,display_name\r\nperson,Missing External ID "+runId+"\r\n";
   await page.getByLabel("CSV-файл",{exact:true}).setInputFiles({
     name:"source-missing-id.csv",mimeType:"text/csv",buffer:Buffer.from(sourceMissingIdCsv)});
   await page.getByRole("button",{name:"Проверить импорт",exact:true}).click();
   await page.getByText("Проверьте введённые данные.",{exact:false}).waitFor();
   await expect(page.getByText("Обнаружены расхождения по известному ID источника. Импорт всего файла запрещён; исправьте CSV. Данные не записаны.",
     {exact:true})).toHaveCount(0);
   await expect(page.getByRole("button",{name:"Подтвердить импорт",exact:true})).toHaveCount(0);
   checkpoint("CSV source registry survives reload; changed-byte reimport reuses Party; known-ID conflict blocks writes; schema errors remain distinct");

   const provenanceAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
   await navigate("review","Качество и совпадения");
   const verifyNameProvenance=async()=>{
     const pair=page.locator("section").filter({has:page.getByRole("heading",{name:"Сравнить участников",exact:true})});
     await selectPagedPicker(pair,"Первый участник",s5aPartyId);
     await selectPagedPicker(pair,"Второй участник",sourceOnePartyId);
     const method=IdentityResolutionService.method.compareParties;
     const reply=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
     await pair.getByRole("button",{name:"Сравнить",exact:true}).click();
     const response=await reply;
     assert.equal(response.status(),200);
     const read=decodeFixtureRpcOutput(method,new Uint8Array(await response.body()));
     assert.equal(read.displayNameReview?.rule,"prefer_source_authorship_v1");
     assert.equal(read.displayNameReview?.outcome,"preferred");
     assert.equal(read.displayNameReview?.preferredPartyId,sourceOnePartyId);
     assert.equal(read.secondParty?.displayName,"Browser Source Person "+runId);
     assert.ok(read.sourceFieldObservations.some(row=>row.partyId===sourceOnePartyId&&row.sourceId===browserSourceId&&row.fieldPath==="display_name"&&row.currentValueCreatedFromSource));
     const recommendation=page.getByText(/^Приоритет имени \(prefer_source_authorship_v1\):/);
     await expect(recommendation.getByRole("link",{name:"Browser Source Person "+runId,exact:true})).toHaveAttribute("href","#parties?partyId="+encodeURIComponent(sourceOnePartyId));
     await expect(recommendation).toContainText("источник авторства: "+browserSourceId);
     await expect(recommendation).toContainText("Наблюдение не означает авторство или подтверждение личности.");
   };
   await verifyNameProvenance();
   await reloadDocument();
   await verifyNameProvenance();
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),provenanceAudit);
   checkpoint("W10C F01-01/C39 actual preferred name, original source, Rust rule, reload and zero read audit");
   await page.goBack();
   await page.getByLabel("Источник CSV (необязательно)",{exact:true}).waitFor();

   // Wave 3 durable jobs: exercise the actual DataScreen projection through
   // generated Connect RPCs, then verify the persisted job, artifact and audit in D1.
   const durablePartyName="Browser Durable Organization "+runId;
   const durableExternalId="browser-durable-"+runId;
   const durableCsv="party_id,kind,display_name\r\n"+durableExternalId+",organization,"+durablePartyName+"\r\n";
   await page.getByLabel("Источник CSV (необязательно)",{exact:true}).selectOption(browserSourceId);
   const durableImportJobsBefore=number(record((await sql(
     "SELECT COUNT(*) AS n FROM crm_customer_data_import_jobs WHERE tenant=? AND source_id=?",
     tenantA,browserSourceId))[0]).n);
   await page.getByLabel("Файл для пакетного импорта",{exact:true}).setInputFiles({
     name:"durable-import.csv",mimeType:"text/csv",buffer:Buffer.from(durableCsv)});
   const createDurableImportButton=page.getByRole("button",{name:"Загрузить файл и создать задание импорта",exact:true});
   await expect(createDurableImportButton).toBeEnabled();
   await createDurableImportButton.click();
   await expect.poll(async()=>number(record((await sql(
     "SELECT COUNT(*) AS n FROM crm_customer_data_import_jobs WHERE tenant=? AND source_id=?",
     tenantA,browserSourceId))[0]).n),{timeout:30000}).toBeGreaterThan(durableImportJobsBefore);
   const durableImportRow=record((await sql(
     "SELECT id,artifact_id FROM crm_customer_data_import_jobs WHERE tenant=? AND source_id=? ORDER BY created_at DESC LIMIT 1",
     tenantA,browserSourceId))[0]);
   const durableImportJobId=string(durableImportRow.id);
   const durableArtifactId=string(durableImportRow.artifact_id);
   let durableImportArticle=page.locator("article").filter({hasText:durableImportJobId});
   await expect(durableImportArticle).toContainText("Создано");
   // The job and finalized source survive a real browser reload before validation.
   await reloadDocument();
   durableImportArticle=page.locator("article").filter({hasText:durableImportJobId});
   await durableImportArticle.getByRole("button",{name:"Проверить следующую пачку",exact:true}).waitFor();
   await durableImportArticle.getByRole("button",{name:"Проверить следующую пачку",exact:true}).click();
   await durableImportArticle.getByRole("button",{name:"Завершить проверку",exact:true}).waitFor();
   await durableImportArticle.getByRole("button",{name:"Завершить проверку",exact:true}).click();
   await durableImportArticle.getByRole("button",{name:"Выполнить следующую пачку",exact:true}).waitFor();
   await durableImportArticle.getByRole("button",{name:"Выполнить следующую пачку",exact:true}).click();
   await expect(durableImportArticle).toContainText("Завершено");
   const durableImportState=record((await sql(
     "SELECT status FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",
     tenantA,durableImportJobId))[0]);
   assert.equal(durableImportState.status,"completed");
   await expect(durableImportArticle).toContainText("checkpoint: 1");
   const durablePartyRows=await sql(
     "SELECT id FROM crm_party_records WHERE tenant=? AND json_extract(state,'$.display_name')=?",
     tenantA,durablePartyName);
   assert.equal(durablePartyRows.length,1,"durable import must create exactly one Party");
   const durableImportAudit=records(await sql(
     "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid",
     tenantA,durableImportJobId));
   for(const action of ["customer_data.import.job.create","customer_data.import.rows.validate",
     "customer_data.import.validation.finalize","customer_data.import.execution.start"])
     assert.ok(durableImportAudit.some(row=>row.action===action),"missing durable import audit action "+action);
   assert.ok(durableImportAudit.every(row=>string(row.actor)===adminIdentity),
     "durable import audit must attribute every operation to the signed browser identity");
   assert.ok(durableImportAudit.every(row=>string(row.request_id).length>0));
   const durableSourceAudit=records(await sql(
     "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid",
     tenantA,durableArtifactId));
   assert.deepEqual(durableSourceAudit.map(row=>string(row.action)).sort(),[
     "customer_data.import.source_artifact.create",
     "customer_data.import.source_artifact.finalize",
     "customer_data.import.source_chunk.append",
   ].sort());
   assert.ok(durableSourceAudit.every(row=>string(row.actor)===adminIdentity&&string(row.request_id).length>0));
   await reloadDocument();
   durableImportArticle=page.locator("article").filter({hasText:durableImportJobId});
   await expect(durableImportArticle).toContainText("Завершено");
   checkpoint("DataScreen durable import: chunked upload, reload, server validation, execution, D1 Party and signed-actor audit");
   // Reuse the exact immutable mapping from the reloaded original job.
   await page.getByLabel("Источник CSV (необязательно)",{exact:true}).selectOption(browserSourceId);
   const savedMapping=string(record((await sql("SELECT json_extract(state,'$.mapping_version_id') AS mapping_id FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",tenantA,durableImportJobId))[0]).mapping_id);
   const beforeMappingReuse=await sql("SELECT state,version FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",tenantA,durableImportJobId);
   await durableImportArticle.getByText("Сохранённая спецификация импорта",{exact:true}).click();
   await durableImportArticle.getByRole("button",{name:"Использовать эту версию маппинга",exact:true}).click();
   await page.getByText("Настроить профиль и колонки CSV",{exact:true}).click();
   await expect(page.getByText("Выбрана сохранённая версия маппинга:",{exact:false})).toContainText(savedMapping);
   await expect(page.getByLabel("Колонка имени",{exact:true})).toBeDisabled();
   await expect(page.getByLabel("Колонка имени",{exact:true})).toHaveValue("display_name");
   await page.getByRole("button",{name:"Редактировать как новую версию",exact:true}).click();
   await expect(page.getByLabel("Колонка имени",{exact:true})).toBeEnabled();
   assert.deepEqual(await sql("SELECT state,version FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",tenantA,durableImportJobId),beforeMappingReuse);
   checkpoint("W8 immutable import mapping reuse after reload, exact version selected, editable new draft leaves original D1 unchanged");
   // Real browser: lose the successful inbound mutation response, reload, and
   // recover through the immutable owner receipt without a second write.
   const syncPanel=page.locator('section[aria-label="Внутренняя синхронизация"]');
   await expect(syncPanel.getByText(/Входной checkpoint: 0/)).toBeVisible();
   await syncPanel.getByLabel("SHA-256 нового входного курсора",{exact:true}).fill("a".repeat(64));
   const syncCommitRoute="**"+fixtureRpcPath(CustomerDataOperationsService.method.commitInboundSyncCheckpoint);
   let syncCommitCalls=0;
   let syncOriginalRequestId="";
   const loseSyncResponse=async(route:Route)=>{
     syncCommitCalls++;
     const committed=await route.fetch();
     recordResponse(committed);
     await assertMutation(committed,"CommitInboundSyncCheckpoint");
     syncOriginalRequestId=string((await committed.headers())["x-request-id"]);
     await route.abort("failed");
   };
   await page.route(syncCommitRoute,loseSyncResponse);
   await syncPanel.locator("p").filter({hasText:durableImportJobId})
     .getByRole("button",{name:"Принять завершённое задание в checkpoint",exact:true}).click();
   await syncPanel.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
   const syncMarker=await pendingMarker("crm.data.sync.pending.v1");
   assert.equal(syncMarker.resourceId,browserSourceId);
   assert.equal(syncMarker.expectedVersion,"0");
   assert.deepEqual(Object.keys(syncMarker).sort(),["expectedVersion","key","resourceId"]);
   await reloadAfterPending();
   await syncPanel.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
   await expect(syncPanel.getByRole("heading",{name:/Сохранено ранее. Подтверждение найдено/}))
     .toContainText(syncOriginalRequestId);
   assert.equal(syncCommitCalls,1);
   await page.unroute(syncCommitRoute,loseSyncResponse);
   await expect(syncPanel.getByText(/Входной checkpoint: 1/)).toBeVisible();
   assert.equal(number(record((await sql("SELECT COUNT(*) AS n FROM crm_customer_data_sync_inbound WHERE tenant=? AND source_id=?",
     tenantA,browserSourceId))[0]).n),1);
   assert.equal(number(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND action='customer_data.sync.inbound.commit' AND subject_id=?",
     tenantA,durableImportJobId))[0]).n),1);
   checkpoint("W8 sync inbound lost response, reload, original receipt readback and exactly one D1 journal/audit write");

   // The DataScreen export is also a persisted job: resume bounded batches and
   // download only the immutable, checksum-verified artifact.
   const exportIdsBefore=new Set(records(await sql(
     "SELECT id FROM crm_customer_data_export_jobs WHERE tenant=?",tenantA)).map(row=>string(row.id)));
   await page.getByLabel("Тип пакетного экспорта",{exact:true}).selectOption({label:"Организации"});
   await expect(page.getByLabel("Тип экспорта",{exact:true})).toHaveValue("");
   await page.getByLabel("Тип участника",{exact:true}).uncheck();
   await page.getByLabel("Версия записи",{exact:true}).uncheck();
   await page.getByRole("button",{name:"Создать пакетный экспорт участников",exact:true}).click();
   await expect.poll(async()=>records(await sql(
     "SELECT id FROM crm_customer_data_export_jobs WHERE tenant=?",tenantA))
     .filter(row=>!exportIdsBefore.has(string(row.id))).length,{timeout:30000}).toBe(1);
   const newExportRows=records(await sql(
     "SELECT id FROM crm_customer_data_export_jobs WHERE tenant=?",tenantA))
     .filter(row=>!exportIdsBefore.has(string(row.id)));
   assert.equal(newExportRows.length,1,"DataScreen must create exactly one export job");
   const durableExportJobId=string(record(newExportRows[0]).id);
   const durableExportArticle=page.locator("article").filter({hasText:durableExportJobId});
   for(let attempt=0;attempt<8;attempt++){
     const exportState=record((await sql(
       "SELECT status,version FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
       tenantA,durableExportJobId))[0]);
     if(exportState.status==="completed")break;
     const previousVersion=number(exportState.version);
     await durableExportArticle.getByRole("button",{name:"Продолжить экспорт",exact:true}).click();
     await expect.poll(async()=>number(record((await sql(
       "SELECT version FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
       tenantA,durableExportJobId))[0]).version)).toBeGreaterThan(previousVersion);
   }
   assert.equal(record((await sql(
     "SELECT status FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
     tenantA,durableExportJobId))[0]).status,"completed");
   // The immutable export must still be downloadable after the page is reconstructed from D1.
   await reloadDocument();
   const durableExportArticleAfterReload=page.locator("article").filter({hasText:durableExportJobId});
   await expect(durableExportArticleAfterReload).toContainText("Завершено");
   const durableDownloadPending=page.waitForEvent("download");
   await durableExportArticleAfterReload.getByRole("button",{name:"Скачать неизменяемый файл",exact:true}).click();
   const durableDownload=await durableDownloadPending;
   assert.equal(durableDownload.suggestedFilename(),"crm-parties-"+durableExportJobId+".csv");
   assert.equal(await durableDownload.failure(),null);
   const durableExportCsv=await readFile(await durableDownload.path(),"utf8");
   assert.ok(durableExportCsv.includes(durablePartyName));
   assert.match(durableExportCsv,/^party_id,display_name\n/);
   await expect(durableExportArticleAfterReload).toContainText("Поля: Идентификатор участника, Имя или название");
   await durableExportArticleAfterReload.getByRole("button",{name:"Использовать спецификацию экспорта",exact:true}).click();
   await expect(page.getByLabel("Тип участника",{exact:true})).not.toBeChecked();
   await expect(page.getByLabel("Версия записи",{exact:true})).not.toBeChecked();
   await expect(page.getByLabel("Имя или название",{exact:true})).toBeDisabled();
   const batchKind=page.getByLabel("Тип пакетного экспорта",{exact:true});
   const quickKind=page.getByLabel("Тип экспорта",{exact:true});
   await expect(batchKind).toBeDisabled();
   await expect(batchKind.locator("option:checked")).toHaveText("Организации");
   await expect(quickKind).toHaveValue("");
   await quickKind.selectOption({label:"Люди"});
   await expect(batchKind).toBeDisabled();
   await expect(batchKind.locator("option:checked")).toHaveText("Организации");
   await quickKind.selectOption({label:"Все"});
   await page.getByRole("button",{name:"Изменить спецификацию",exact:true}).click();
   await expect(batchKind).toBeEnabled();
   const durableExportAudit=records(await sql(
     "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid",
     tenantA,durableExportJobId));
   assert.ok(durableExportAudit.some(row=>row.action==="customer_data.export.job.create"));
   assert.ok(durableExportAudit.some(row=>row.action==="customer_data.export.execution.start"));
   assert.ok(durableExportAudit.every(row=>string(row.actor)===adminIdentity&&string(row.request_id).length>0));
   checkpoint("DataScreen durable export: resumable D1 job, reload, immutable artifact download, checksum verification and signed-actor audit");

   const exportReply=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyCsvService.method.previewPartyExport)));
   const downloadPending=page.waitForEvent("download");
   await page.getByRole("button",{name:"Скачать CSV",exact:true}).click();
   assert.equal((await exportReply).status(),200);
   const download=await downloadPending;
   assert.equal(download.suggestedFilename(),"crm-parties.csv");
   assert.equal(await download.failure(),null);
   const exported=await readFile(await download.path(),"utf8");
   assert.ok(exported.includes("Browser Import "+runId));
   assert.ok(exported.includes("Browser Updated "+runId));
   const exportViewerContext=await browser.newContext({extraHTTPHeaders:viewerHeaders});
   const exportViewerPage=await exportViewerContext.newPage();
   const viewerExportRequests:number[]=[];
   exportViewerPage.on("response",response=>{
     if(response.url().includes("/crm.customer_data_operations.v2."))
       viewerExportRequests.push(response.status());
   });
   await exportViewerPage.goto(base+"/#data");
   await exportViewerPage.getByText("Раздел доступен только администратору.",{exact:true}).waitFor();
   assert.equal(await exportViewerPage.getByRole("button",{name:"Скачать CSV",exact:true}).count(),0);
   assert.equal(await exportViewerPage.getByRole("button",{name:"Создать пакетный экспорт участников",exact:true}).count(),0);
   assert.deepEqual(viewerExportRequests,[],
     "Viewer must not issue privileged import/export RPCs when opening Data Operations");
   await exportViewerContext.close();
   checkpoint("Data Operations is admin-only in UI; signed Viewer makes no privileged import/export request");

   checkpoint("S5b Enrichment profile/mapping and CSV import: lost acknowledgments, reload, read-only receipt lookup, no duplicate writes or payload storage");
   // Two actual browser forms hold the same version. Only one may commit.
   await navigate("parties","Люди и организации");
   const stalePage=await context.newPage();
   await stalePage.goto(base+"/#parties");
   const editParty=async(target: Page)=>{
     await target.locator("section").filter({has:target.getByRole("heading",{name:"Browser Updated "+runId,exact:true})})
       .getByRole("button",{name:"Редактировать",exact:true}).click();
     await target.getByRole("heading",{name:"Изменить участника",exact:true}).waitFor();
   };
   await editParty(stalePage);await editParty(page);
   await page.getByLabel("Имя или название",{exact:true}).fill("Browser Winner "+runId);
   const partyUpdate=PartyService.method.updateParty;
   const partyUpdateResponse=(response: Response)=>matchesRpcPath(response,fixtureRpcPath(partyUpdate));
   const partyVersion=(async()=>(await sql("SELECT version FROM crm_party_records WHERE tenant=? AND id=?",
     tenantA,partyId))[0]?.version);
   const privateAuditError="fixture-private-browser-audit-error";
   let originalBody: Buffer|null=null;
   await sql("CREATE TRIGGER fixture_browser_party_update_audit BEFORE INSERT ON crm_audit "+
     "WHEN NEW.action='parties.update' BEGIN SELECT RAISE(ABORT,'fixture-private-browser-audit-error'); END;");
   try {
     const [failed]=await Promise.all([
       page.waitForResponse(partyUpdateResponse),
       page.getByRole("button",{name:"Сохранить участника",exact:true}).click(),
     ]);
     assert.equal(failed.status(),503);
     const body=record(await failed.json());
     assert.equal(body.code,"unavailable");
     assert.ok(!JSON.stringify(body).includes(privateAuditError),"Worker error must omit raw D1 text");
     const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(body.details));
     assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
     assert.equal(detail.domainCode,"PARTIES_WRITE_UNCONFIRMED");
     const failedRequestId=failed.headers()["x-request-id"];
     assert.match(failedRequestId??"",/^[a-f0-9-]{36}$/i);
     assert.equal(detail.requestId,failedRequestId);
     const warning=page.getByRole("dialog").getByRole("heading",{name:/Результат записи не подтверждён/});
     await expect(warning).toHaveText("Результат записи не подтверждён. Сервис временно недоступен. "+
       "Повторите тот же запрос. Запрос: "+failedRequestId+" Повторите именно исходную операцию.");
     await expect(page.getByRole("button",{name:"Сохранить участника",exact:true})).toBeDisabled();
     assert.equal(await partyVersion(),2);
     assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_party_receipts WHERE tenant=? AND original_request_id=?",
       tenantA,detail.requestId))[0]?.n,0);
     assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND request_id=?",
       tenantA,detail.requestId))[0]?.n,0);
     originalBody=failed.request().postDataBuffer();
     assert.ok(originalBody?.length);
   } finally {
     await sql("DROP TRIGGER fixture_browser_party_update_audit");
   }
   const [retried]=await Promise.all([
     page.waitForResponse(partyUpdateResponse),
     mutation(page.getByRole("dialog").getByRole("button",{name:"Повторить исходную операцию",exact:true}),partyUpdate),
   ]);
   assert.ok(retried.request().postDataBuffer()?.equals(originalBody),"Retry must preserve the exact generated command");
   await stalePage.getByLabel("Имя или название",{exact:true}).fill("Browser Lost Update "+runId);
   const conflict=stalePage.waitForResponse(partyUpdateResponse);
   await stalePage.getByRole("button",{name:"Сохранить участника",exact:true}).click();
   const conflictResponse=await conflict;
   assert.equal(conflictResponse.status(),409);
   const conflictHeaders=await conflictResponse.headers();
   assert.equal(conflictHeaders["x-crm-error-code"],"aborted");
   const conflictRequestId=conflictHeaders["x-request-id"];
   assert.match(conflictRequestId??"",/^[a-f0-9-]{36}$/i);
   const conflictBody=record(await conflictResponse.json());
   assert.equal(conflictBody.code,"aborted");
   const conflictDetail=decodeFixtureDetail(DomainErrorDetailSchema,records(conflictBody.details));
   assert.equal(conflictDetail.commitOutcome,MutationCommitOutcome.REJECTED);
   assert.equal(conflictDetail.requestId,conflictRequestId);
   await stalePage.getByRole("heading",{name:new RegExp("Конфликт изменения.*"+conflictRequestId)}).waitFor();
    assert.equal(await stalePage.getByRole("heading",{name:new RegExp("Конфликт изменения.*"+conflictRequestId)}).count(),1,
      "a conflict is shown once in the active panel, not behind it");
   assert.equal(await firstId("crm_party_records","display_name","Browser Winner "+runId),partyId);
   await expect(stalePage.getByRole("button",{name:"Повторить исходную операцию",exact:true})).toHaveCount(0);
   assert.equal(await partyVersion(),3);
   await flushHeaderReads();
   await stalePage.close();
   checkpoint("Two browser forms enforce CAS and show generated-client conflict");
   checkpoint("Party D1 failure and CAS rejection display correlated typed outcomes and recover safely");

   // Lose the response AFTER the server commits; retry the unchanged form.
   await navigate("parties","Люди и организации");
   await page.getByRole("button",{name:"Создать участника",exact:true}).click();
   await page.getByLabel("Имя или название",{exact:true}).fill("Browser Retry "+runId);
   let dropped=false;
   await page.route(createPartyRoute,async (route: Route)=>{
     if(dropped){await route.continue();return;}
     dropped=true;
     const committed=await route.fetch();
     // route.fetch receives the committed response which the browser will lose.
     recordResponse(committed);
     await assertMutation(committed,"CreateParty");
     await route.abort("failed");
   });
   await page.getByRole("button",{name:"Сохранить участника",exact:true}).click();
   await page.getByRole("dialog").getByRole("heading",{name:/Результат записи не подтверждён/}).waitFor();
   await expect(page.getByRole("button",{name:"Сохранить участника",exact:true})).toBeDisabled();
   const retryId=await firstId("crm_party_records","display_name","Browser Retry "+runId);
   // Only the explicit recovery action may replay the original immutable command.
   await mutation(page.getByRole("dialog").getByRole("button",
     {name:"Повторить исходную операцию",exact:true}),PartyService.method.createParty,{replay:true});
   await page.getByRole("heading",{name:/Сохранено ранее/}).waitFor();
   assert.equal(await firstId("crm_party_records","display_name","Browser Retry "+runId),retryId);
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"' AND subject_id='"+retryId+"'"))[0]).n,1);
   await page.unroute(createPartyRoute);
   checkpoint("Committed response loss and explicit same-key recovery replay without duplicate audit");

   // Commit succeeds but only the following list refresh fails.
   await navigate("parties","Люди и организации");
   await page.getByRole("button",{name:"Создать участника",exact:true}).click();
   await page.getByLabel("Имя или название",{exact:true}).fill("Browser Saved Stale "+runId);
   await page.route("**"+fixtureRpcPath(PartyService.method.listParties),(route: Route)=>route.abort("failed"));
   const created=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(PartyService.method.createParty)));
   await page.getByRole("button",{name:"Сохранить участника",exact:true}).click();
   await assertMutation(await created,"CreateParty");
   await page.getByRole("heading",{name:/Сохранено.*Список устарел/}).waitFor();
   assert.ok(await firstId("crm_party_records","display_name","Browser Saved Stale "+runId));
   await page.unroute("**"+fixtureRpcPath(PartyService.method.listParties));
   checkpoint("Committed write remains successful when refresh fails");

   const navigationAuditBefore=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   for(const [link,screen,title,filter,value,method] of [
     ["Все контакты участника","contacts","Контакты","Фильтр по участнику",partyId,ContactPointService.method.listContactPoints],
     ["Все связи участника","relationships","Связи","Фильтр по участнику",partyId,PartyRelationshipService.method.listPartyRelationships],
     ["Все сделки клиента","sales","Сделки","Фильтр по клиенту",accountId,DealService.method.listDeals],
     ["Все задачи клиента","tasks","Задачи","Фильтр по клиенту",accountId,TaskService.method.listTasks],
   ] as const){
     await navigate("accounts","Клиенты");
     await search("Поиск клиентов",accountId,AccountService.method.listAccounts);
     const [overviewResult]=await Promise.all([
       page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(Customer360Service.method.getAccountOverview))),
       page.locator("section").filter({has:page.getByRole("heading",
         {name:"Browser Account "+runId,level:2,exact:true})})
         .getByRole("button",{name:"Открыть карточку",exact:true}).click(),
     ]);
     assert.equal(overviewResult.status(),200);
     // The new global Sales overview is backed by ListDeals regardless of
     // tenant pipeline selection. Stage pages are fetched only when a board
     // is explicitly selected.
     const salesBoard=screen==="sales";
     const pending=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
     await page.getByRole("link",{name:string(link),exact:true}).click();
     assert.equal((await pending).status(),200);
     await page.getByRole("heading",{name:string(title),exact:true}).waitFor();
     assert.equal(await page.getByLabel(string(filter),{exact:true}).inputValue(),value);
     await expect(page.getByLabel(string(filter),{exact:true}).locator("option:checked"))
       .toHaveText((screen==="sales"||screen==="tasks"?
         "Browser Account ":"Browser Winner ")+runId);
     assert.equal(new URL(await page.url()).hash,"#"+screen+"?"+(screen==="sales"||screen==="tasks"?"accountId":"partyId")+"="+encodeURIComponent(string(value)));
     if(salesBoard){
       assert.equal(await page.getByLabel("Воронка продаж",{exact:true}).inputValue(),"",
         "Customer360 must open the all-pipelines overview by default");
       const all=page.locator('section[aria-label="Сделки клиента во всех воронках"]');
       await all.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
       await all.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true}).waitFor();
       // Selecting a specific Kanban must not hide Account Deals in other pipelines.
       const stageRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.listStageDeals))&&
         r.request().method()==="POST");
       await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
       assert.equal((await stageRead).status(),200);
       await all.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true}).waitFor();
     }
     const reloaded=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
     await reloadDocument();assert.equal((await reloaded).status(),200);
     assert.equal(await page.getByLabel(string(filter),{exact:true}).inputValue(),value,"Reload must retain the linked scope");
     await expect(page.getByLabel(string(filter),{exact:true}).locator("option:checked"))
       .toHaveText((screen==="sales"||screen==="tasks"?
         "Browser Account ":"Browser Winner ")+runId);
     if(salesBoard){
       assert.equal(await page.getByLabel("Воронка продаж",{exact:true}).inputValue(),newPipelineId,
         "Reload must restore the board explicitly selected from Customer360");
       assert.equal(new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get("pipelineId"),
         newPipelineId,"Customer360 scope and the explicit Kanban must share the native route");
       const all=page.locator('section[aria-label="Сделки клиента во всех воронках"]');
       await all.getByRole("heading",{name:"Browser Deal "+runId,exact:true}).waitFor();
       await all.getByRole("heading",{name:"Browser Alternate Deal "+runId,exact:true}).waitFor();
     }
     // S-M1-B: reopening a create dialog must restore the Account scope
     // from Customer360. Neither picker should retain a cancelled choice.
     if(salesBoard||screen==="tasks"){
       const action=page.getByRole("button",{
         name:salesBoard?"Новая сделка":"Новая задача",exact:true
       });
       if(salesBoard)await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
       await action.click();
       const draftAccount=page.getByRole("dialog").getByLabel("Клиент",{exact:true});
       await expect(draftAccount).toHaveValue(accountId);
       if(salesBoard)await page.getByLabel("Основной контакт сделки",{exact:true})
         .locator('option[value="'+browserSalesContactId+'"]').waitFor({state:"attached"});
       await draftAccount.selectOption("");
       await page.getByRole("dialog").getByRole("button",{name:"Закрыть панель"}).click();
       await action.click();
       await expect(page.getByRole("dialog").getByLabel("Клиент",{exact:true})).toHaveValue(accountId);
       await page.getByRole("dialog").getByRole("button",{name:"Закрыть панель"}).click();
       assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
         navigationAuditBefore,"Cancelled scoped create must not commit an operation");
     }
     if(screen==="tasks")await page.getByRole("heading",{name:"Browser Edited Urgent "+runId,exact:true}).waitFor();
   }
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,navigationAuditBefore);
   checkpoint("Customer360 links to server-filtered full lists, reload retains scope, no writes");
   // Product-first M1-08: a Deal can share an Account with several other
   // Deals and manual Tasks. Its page must expose its OWN linked Tasks,
   // not silently show all Account tasks or a generic resource-type picker.
   const dealTaskId=(await sql("SELECT task_id FROM crm_sales_link_delivery_records WHERE tenant='"+
     tenantSql+"' AND deal_id='"+dealId+"' AND disposition='applied' LIMIT 1"))[0]?.task_id;
   assert.ok(dealTaskId,"one original stage-linked Task must exist");
   const beforeDealTaskNavigation=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+
     tenantSql+"'"))[0]).n;
   await page.goto(base+"/#sales/"+encodeURIComponent(dealId));
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   await page.getByRole("link",{name:"Задачи этой сделки",exact:true}).click();
   await page.getByRole("heading",{name:"Задачи сделки",exact:true}).waitFor();
   await page.getByText("Browser Deal "+runId,{exact:true}).waitFor();
   assert.equal(new URL(page.url()).hash,"#tasks?accountId="+encodeURIComponent(accountId)+
     "&dealId="+encodeURIComponent(dealId));
   const scopedTaskLink=page.getByRole("link",{name:"Открыть карточку задачи",exact:true});
   await scopedTaskLink.waitFor({state:"visible"});
   assert.equal(await scopedTaskLink.count(),1,
     "The Deal shows only its own linked Task, not all Account Tasks");
   assert.equal(new URL(string(await scopedTaskLink.getAttribute("href")),base).hash,
     "#tasks?accountId="+encodeURIComponent(accountId)+"&taskId="+encodeURIComponent(string(dealTaskId)));
   await reloadDocument();
   await page.getByRole("heading",{name:"Задачи сделки",exact:true}).waitFor();
   await scopedTaskLink.waitFor({state:"visible"});
   assert.equal(await scopedTaskLink.count(),1);
   await scopedTaskLink.click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.getByRole("link",{name:"Открыть сделку",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+
     tenantSql+"'"))[0]).n,beforeDealTaskNavigation,
     "Deal→Task→Deal browsing must never create an audit write");
   checkpoint("Deal→original linked Task→Deal uses exact typed owner filter and reload without audit");

   // M1-08: a real, manually created Task belongs to this Deal rather than
   // merely to its Account. The form fixes the tenant-bound Account context.
   await page.getByRole("link",{name:"Задачи этой сделки",exact:true}).click();
   await page.getByRole("heading",{name:"Задачи сделки",exact:true}).waitFor();
   await page.getByRole("button",{name:"Новая задача сделки",exact:true}).click();
   const dealTaskForm=page.getByRole("dialog");
   await expect(dealTaskForm.getByLabel("Клиент",{exact:true})).toHaveCount(0);
   await dealTaskForm.getByLabel("Тема задачи",{exact:true}).fill("Browser Manual Deal Task "+runId);
   await mutation(dealTaskForm.getByRole("button",{name:"Создать задачу",exact:true}),TaskService.method.createTask);
   const manualTaskId=await firstId("crm_activity_task_records","subject","Browser Manual Deal Task "+runId);
   const manualState=record((await sql("SELECT account_id,json_extract(state,'$.related_resources') AS refs FROM crm_activity_task_records WHERE tenant='"+
     tenantSql+"' AND id='"+manualTaskId+"'"))[0]);
   assert.equal(manualState.account_id,accountId);
   assert.ok(records(JSON.parse(string(manualState.refs))).some(ref=>ref.resource_type==="sales.deal"&&ref.resource_id===dealId));
   const manualTaskCard=page.getByRole("heading",{name:"Browser Manual Deal Task "+runId,exact:true});
   await manualTaskCard.waitFor();
   await reloadDocument();
   await page.getByRole("heading",{name:"Задачи сделки",exact:true}).waitFor();
   await manualTaskCard.waitFor();
   assert.equal(await page.getByRole("link",{name:"Открыть карточку задачи",exact:true}).count(),2);
   await page.locator('a[href="#tasks?accountId='+encodeURIComponent(accountId)+'&taskId='+encodeURIComponent(manualTaskId)+'"]').click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.getByRole("link",{name:"Открыть сделку",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   checkpoint("Manual Deal Task→original Task owner→Deal survives reload, exactly one receipt and audit");

   // SK-06: the user sees one due-ordered, tenant-authorized workday,
   // follows the original Task record and returns to the SAME selected date.
   const workdayReadAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   await navigate("workday?date=2026-11-23","Рабочий день");
   await expect(page.getByLabel("Дата рабочего дня",{exact:true})).toHaveValue("2026-11-23");
   const workdayPast=page.getByRole("region",{name:"До выбранной даты"});
   const workdayFuture=page.getByRole("region",{name:"Ближайшие после даты"});
   const workdayUndated=page.getByRole("region",{name:"Без срока"});
   const workdayRecent=page.getByRole("region",{name:"Последние взаимодействия"});
   await workdayPast.getByRole("link",{name:"Native overdue Z",exact:true}).waitFor();
   await workdayFuture.getByRole("link",{name:"SK06 Workday earliest",exact:true}).waitFor();
   await workdayUndated.getByRole("heading",{name:"Без срока",exact:true}).waitFor();
   await workdayRecent.getByText(accountNote,{exact:true}).waitFor();
   assert.ok(await workdayRecent.getByRole("link",{name:"Browser Account "+runId,exact:true}).count()>0);
   await workdayFuture.getByRole("link",{name:"SK06 Workday earliest",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
   await page.goBack();
   await page.getByRole("heading",{name:"Рабочий день",exact:true}).waitFor();
   await expect(page.getByLabel("Дата рабочего дня",{exact:true})).toHaveValue("2026-11-23");
   await reloadDocument();
   await workdayRecent.getByText(accountNote,{exact:true}).waitFor();
   const recentMethod=InteractionService.method.listInteractions;
   const recentReply=await page.request.post(base+fixtureRpcPath(recentMethod),{
     headers:{"content-type":"application/proto","connect-protocol-version":"1"},
     data:Buffer.from(encodeFixtureRpcInput(recentMethod,{accountId,page:{pageSize:25}}))});
   assert.equal(recentReply.status(),200);
   const originalInteractions=decodeFixtureRpcOutput(recentMethod,new Uint8Array(await recentReply.body())).interactions;
   const originalNote=originalInteractions.find(item=>item.text===accountNote);
   const originalCall=originalInteractions.find(item=>item.text===laterCall);
   assert.ok(originalNote&&originalCall&&originalNote.accountId===accountId&&originalCall.dealId===dealId);
   for(const original of [originalNote,originalCall]){
     const row=workdayRecent.getByRole("listitem").filter({has:page.getByText(original.text,{exact:true})});
     const link=row.getByRole("link",{name:"Открыть исходное взаимодействие",exact:true});
     await expect(link).toHaveAttribute("href","#accounts/"+accountId+"?interactionId="+encodeURIComponent(original.interactionId));
     await link.click();
     const detail=page.getByRole("region",{name:original===originalNote?"Выбранная заметка":"Исходное взаимодействие",exact:true});
     await expect(detail.getByText("ID: "+original.interactionId,{exact:true})).toBeVisible();
     await expect(detail.getByText(original.text,{exact:true})).toBeVisible();
     await reloadDocument();
     await expect(detail.getByText("ID: "+original.interactionId,{exact:true})).toBeVisible();
     if(original===originalCall){
       const originalDealLink=detail.getByRole("link",{name:"Связанная сделка",exact:true});
       await expect(originalDealLink).toHaveAttribute("href","#sales/"+dealId);
       await originalDealLink.click();
       await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
       await page.goBack();
       await expect(detail.getByText("ID: "+original.interactionId,{exact:true})).toBeVisible();
     }
     await page.goBack();
     await page.getByRole("heading",{name:"Рабочий день",exact:true}).waitFor();
     await expect(page.getByLabel("Дата рабочего дня",{exact:true})).toHaveValue("2026-11-23");
     await workdayRecent.getByText(accountNote,{exact:true}).waitFor();
   }
   checkpoint("W10C F03-05 exact original note and call from Workday, linked Deal, Back/reload");
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     workdayReadAudit,"SK-06 workday Task/Interaction reads and Back/reload must not write audit");
   await page.screenshot({path:resolve(directory,"crm-workday.png"),fullPage:true});
   checkpoint("SK-06 typed workday: due-before-LIMIT, linked Task/Account/Deal, recent across tenant, Back/reload, read-only");

   if(features.includes("native-ci")){
     // Three real original-owner tasks on a dedicated date. One response is
     // lost AFTER commit, one version changes concurrently, one succeeds.
     const bulkTasks=["Lost","Stale","Confirmed"].map(label=>({
       taskId:crypto.randomUUID(),subject:"W10C bulk "+label+" "+runId}));
     const [lost,stale,confirmed]=bulkTasks;
     assert.ok(lost&&stale&&confirmed);
     const dueAt={seconds:BigInt(Date.parse("2030-01-02T03:00:00Z")/1000),nanos:0};
     const taskHeaders={"content-type":"application/proto","connect-protocol-version":"1"};
     const create=TaskService.method.createTask;
     for(const task of bulkTasks){
       const reply=await page.request.post(base+fixtureRpcPath(create),{headers:taskHeaders,
         data:Buffer.from(encodeFixtureRpcInput(create,{...task,accountId,priority:TaskPriority.NORMAL,
           dueAt,precondition:{idempotencyKey:crypto.randomUUID()}}))});
       await assertMutation(reply,create.name);
     }
     await page.setViewportSize({width:390,height:844});
     await navigate("workday?date=2030-01-02","Рабочий день");
     const group=page.getByRole("region",{name:"Массовое выполнение задач"});
     for(const task of bulkTasks)
       await page.getByRole("checkbox",{name:"Выбрать задачу "+task.subject,exact:true}).check();
     const update=TaskService.method.updateTask;
     const concurrent=await page.request.post(base+fixtureRpcPath(update),{headers:taskHeaders,
       data:Buffer.from(encodeFixtureRpcInput(update,{taskId:stale.taskId,priority:TaskPriority.HIGH,
         precondition:{expectedVersion:1n,idempotencyKey:crypto.randomUUID()}}))});
     await assertMutation(concurrent,update.name);
     const completePath="**"+fixtureRpcPath(TaskService.method.completeTask);
     let attempts=0;
     await page.route(completePath,async route=>{
       const reply=await route.fetch();
       attempts++;
       if(attempts===1){await assertMutation(reply,"CompleteTask");await route.abort("failed");}
       else if(attempts===2){assert.equal(reply.status(),409);await route.fulfill({response:reply});}
       else {await assertMutation(reply,"CompleteTask");await route.fulfill({response:reply});}
     });
     await group.getByRole("button",{name:"Выполнить выбранные задачи (3)",exact:true}).click();
     const outcome=(id:string)=>group.getByRole("list",{name:"Результаты по задачам"}).getByRole("listitem").filter({has:page.getByRole("link",{name:id,exact:true})});
     await outcome(lost.taskId).getByText("Результат не подтверждён",{exact:true}).waitFor();
     await outcome(stale.taskId).getByText("Отклонена",{exact:true}).waitFor();
     await outcome(confirmed.taskId).getByText("Выполнена, подтверждено",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Проверить квитанции",exact:true})).toBeEnabled();
     assert.equal(attempts,3);
     await page.unroute(completePath);
     const beforeRecovery=await sql("SELECT subject_id,COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='activity_tasks.complete' AND subject_id IN (?,?,?) GROUP BY subject_id ORDER BY subject_id",
       tenantA,lost.taskId,stale.taskId,confirmed.taskId);
     assert.equal(beforeRecovery.length,2);
     assert.ok(beforeRecovery.every(row=>row.n===1));
     await reloadDocument();
     await outcome(lost.taskId).getByText("Результат не подтверждён",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Повторить неподтверждённые операции",exact:true})).toHaveCount(0);
     await group.getByRole("button",{name:"Проверить квитанции",exact:true}).click();
     await outcome(lost.taskId).getByText("Выполнена, подтверждено",{exact:true}).waitFor();
     await outcome(stale.taskId).getByText("Отклонена",{exact:true}).waitFor();
     assert.deepEqual(await sql("SELECT subject_id,COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='activity_tasks.complete' AND subject_id IN (?,?,?) GROUP BY subject_id ORDER BY subject_id",
       tenantA,lost.taskId,stale.taskId,confirmed.taskId),beforeRecovery);
     await group.getByRole("button",{name:"Закрыть результаты",exact:true}).click();
     await expect(group.getByRole("list",{name:"Результаты по задачам"})).toHaveCount(0);
     await page.getByRole("link",{name:stale.subject,exact:true}).waitFor();
     const viewerContext=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC",viewport:{width:390,height:844}});
     try{
       const viewerPage=await viewerContext.newPage();
       await viewerPage.goto(base+"/#workday?date=2030-01-02");
       await viewerPage.getByRole("link",{name:stale.subject,exact:true}).waitFor();
       await viewerPage.getByText("Как начать работу",{exact:true}).click();
       const viewerGuide=viewerPage.getByRole("region",{name:"Первые шаги в CRM"});
       await viewerGuide.getByRole("link",{name:"Найти клиента или запись",exact:true}).waitFor();
       await expect(viewerGuide.getByRole("link",{name:"Создать первую задачу",exact:true})).toHaveCount(0);
       await expect(viewerGuide.getByRole("link",{name:"Импортировать клиентские данные",exact:true})).toHaveCount(0);
       await viewerPage.getByText("Как начать работу",{exact:true}).click();
       await viewerPage.getByRole("region",{name:"Массовое выполнение задач"}).waitFor();
       await expect(viewerPage.getByRole("checkbox",{name:"Выбрать задачу "+stale.subject,exact:true})).toHaveCount(0);
     }finally{await viewerContext.close();}
     // The same workday preview also supports typed priority and assignment
     // changes. The owner remains authoritative and each task gets its receipt.
     const nextTask={taskId:crypto.randomUUID(),subject:"W10C bulk Reassign "+runId};
     const nextCreated=await page.request.post(base+fixtureRpcPath(create),{headers:taskHeaders,
       data:Buffer.from(encodeFixtureRpcInput(create,{...nextTask,accountId,priority:TaskPriority.NORMAL,
         dueAt,precondition:{idempotencyKey:crypto.randomUUID()}}))});
     await assertMutation(nextCreated,create.name);
     // A second signed request creates a Task while the mobile workday is open.
     // Refresh must reveal it without changing route/date or causing another write.
     const workdayHash=new URL(page.url()).hash;
     const refreshAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n;
     await expect(page.getByRole("link",{name:nextTask.subject,exact:true})).toHaveCount(0);
     await page.getByRole("button",{name:"Обновить рабочий день",exact:true}).click();
     await page.getByRole("link",{name:nextTask.subject,exact:true}).waitFor();
     await expect(page.getByLabel("Дата рабочего дня",{exact:true})).toHaveValue("2030-01-02");
     assert.equal(new URL(page.url()).hash,workdayHash);
     assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA))[0]).n,refreshAudit,
       "refreshing the Workday after an independent write must remain read-only");
     const preview=group.getByRole("region",{name:"Предварительный просмотр массового действия"});
     const changeTasks=[stale,nextTask];
     for(const task of changeTasks)
       await page.getByRole("checkbox",{name:"Выбрать задачу "+task.subject,exact:true}).check();
     await group.getByLabel("Массовое действие",{exact:true}).selectOption("priority");
     await group.getByLabel("Новый приоритет задач",{exact:true}).selectOption(String(TaskPriority.URGENT));
     await expect(preview.getByRole("listitem")).toHaveCount(2);
     await expect(preview.getByText(/Высокий → Срочный/)).toHaveCount(1);
     await expect(preview.getByText(/Обычный → Срочный/)).toHaveCount(1);
     await preview.getByRole("button",{name:"Исключить: "+nextTask.subject,exact:true}).click();
     await expect(preview.getByRole("listitem")).toHaveCount(1);
     await page.getByRole("checkbox",{name:"Выбрать задачу "+nextTask.subject,exact:true}).check();
     const beforeUpdate=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='activity_tasks.update' AND subject_id IN (?,?)",tenantA,stale.taskId,nextTask.taskId);
     await group.getByRole("button",{name:"Изменить приоритет выбранных задач (2)",exact:true}).click();
     for(const task of changeTasks)await outcome(task.taskId).getByText("Изменение подтверждено",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Закрыть результаты",exact:true})).toBeEnabled();
     const afterPriority=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='activity_tasks.update' AND subject_id IN (?,?)",tenantA,stale.taskId,nextTask.taskId);
     assert.equal(Number(afterPriority[0]?.n),Number(beforeUpdate[0]?.n)+2);
     await group.getByRole("button",{name:"Закрыть результаты",exact:true}).click();
     for(const task of changeTasks)
       await page.getByRole("checkbox",{name:"Выбрать задачу "+task.subject,exact:true}).check();
     await group.getByLabel("Массовое действие",{exact:true}).selectOption("assign");
     await group.getByLabel("Новый ответственный задач",{exact:true}).selectOption("actor:native-viewer@example.test");
     await expect(preview.getByRole("listitem")).toHaveCount(2);
     await group.getByRole("button",{name:"Назначить выбранные задачи (2)",exact:true}).click();
     for(const task of changeTasks)await outcome(task.taskId).getByText("Изменение подтверждено",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Закрыть результаты",exact:true})).toBeEnabled();
     for(const task of changeTasks){
       const get=TaskService.method.getTask;
       const reply=await page.request.post(base+fixtureRpcPath(get),{headers:taskHeaders,
         data:Buffer.from(encodeFixtureRpcInput(get,{taskId:task.taskId}))});
       assert.equal(reply.status(),200);
       const result=decodeFixtureRpcOutput(get,new Uint8Array(await reply.body()));
       assert.equal(result.task?.priority,TaskPriority.URGENT);
       assert.equal(result.task?.owner?.owner.case,"assigneeIdentity");
       assert.equal(result.task?.owner?.owner.value,"native-viewer@example.test");
     }
     const afterAssign=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='activity_tasks.update' AND subject_id IN (?,?)",tenantA,stale.taskId,nextTask.taskId);
     assert.equal(Number(afterAssign[0]?.n),Number(afterPriority[0]?.n)+2);
     await group.getByRole("button",{name:"Закрыть результаты",exact:true}).click();
     await page.setViewportSize({width:1280,height:720});
     checkpoint("W10C mobile Workday bulk: preview and remove selection, mixed CAS outcomes, lost committed reply, receipt recovery after reload, priority and assignment readback, Viewer denied foreign owner");
   }


   // SK-07: complete portfolio analysis from existing Sales owner metrics,
   // not the visible first Deal pages. Audited read-only, URL-owned period.
   const intelligenceAudit=record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n;
   const portfolioRequests: string[]=[];
   const capturePortfolio=(request: Request)=>{
     if(request.url().includes("/crm.sales.v2.DealService/"))portfolioRequests.push(request.url());
   };
   page.on("request",capturePortfolio);
   await navigate("insights","Аналитика бизнеса");
   const portfolio=page.getByRole("region",{name:"Общий портфель"});
   const risks=page.getByRole("region",{name:"Операционные риски"});
   const portfolioForecast=page.getByRole("region",{name:"Прогноз портфеля"});
   const conversion=page.getByRole("region",{name:"Фактическая конверсия портфеля"});
   await portfolio.getByText(/Сделок:/).waitFor();
   await risks.getByText(/Просрочена ожидаемая дата закрытия:/).waitFor();
   await portfolioForecast.getByRole("heading",{name:"Прогноз и категории"}).waitFor();
   await conversion.getByText(/Знаменатель:/).waitFor();
   page.off("request",capturePortfolio);
   assert.equal(portfolioRequests.filter(url=>new URL(url).pathname===fixtureRpcPath(DealService.method.getSalesPortfolio)).length,1);
   assert.equal(portfolioRequests.filter(url=>new URL(url).pathname===fixtureRpcPath(DealService.method.getPipelineMetrics)).length,0);
   assert.equal(portfolioRequests.filter(url=>new URL(url).pathname===fixtureRpcPath(DealService.method.listPipelines)).length,0);
   const portfolioLink=page.getByRole("link",{name:"Открыть воронку Browser Pipeline "+runId,exact:true});
   await portfolioLink.waitFor();
   await portfolioLink.click();
   await page.getByRole("heading",{name:"Сделки",exact:true}).waitFor();
   await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(newPipelineId);
   await page.goBack();
   await page.getByRole("heading",{name:"Аналитика бизнеса",exact:true}).waitFor();
   await page.getByLabel("Начало периода",{exact:true}).fill("2026-11-01");
   await page.getByLabel("Конец периода",{exact:true}).fill("2026-11-30");
   await page.getByRole("button",{name:"Применить период",exact:true}).click();
   await expect(page.getByLabel("Начало периода",{exact:true})).toHaveValue("2026-11-01");
   assert.ok(new URL(page.url()).hash.includes("start=2026-11-01"));
   await page.getByLabel("Сравнить с предыдущим периодом той же длительности").check();
   await conversion.getByText(/Предыдущий период:/).waitFor();
   const historical=page.getByRole("region",{name:"Историческая аналитика продаж",exact:true});
   await historical.getByRole("region",{name:"История выбранного периода",exact:true}).waitFor();
   await historical.getByLabel("Часовой пояс истории",{exact:true}).fill("Europe/Warsaw");
   await historical.getByRole("button",{name:"Рассчитать историческую аналитику",exact:true}).click();
   assert.ok(new URL(page.url()).hash.includes("historyZone=Europe%2FWarsaw"));
   await historical.getByRole("region",{name:"История выбранного периода",exact:true}).waitFor();
   await historical.getByRole("region",{name:"История предыдущего периода",exact:true}).waitFor();
   const historySummaryDownload=page.waitForEvent("download");
   await historical.getByRole("button",{name:"Скачать историю CSV",exact:true}).click();
   assert.equal((await historySummaryDownload).suggestedFilename(),"crm-sales-history.csv");
   const historyCurrent=historical.getByRole("region",{name:"История выбранного периода",exact:true});
   await historical.getByText(/формула v1 · ревизия источника/).waitFor();
   await historyCurrent.getByRole("heading",{name:"Воронка и время на этапах",exact:true}).waitFor();
   await historyCurrent.getByRole("columnheader",{name:"Вошло",exact:true}).waitFor();
   await historyCurrent.getByRole("columnheader",{name:"Удержание на срез",exact:true}).waitFor();
   await historyCurrent.getByRole("columnheader",{name:"Конверсия",exact:true}).waitFor();
   await historyCurrent.locator("details > summary").first().click();
   const historyDetailDownload=page.waitForEvent("download");
   await historyCurrent.getByRole("button",{name:"Скачать детализацию истории CSV",exact:true}).click();
   assert.equal((await historyDetailDownload).suggestedFilename(),"crm-sales-history-deals.csv");
   await reloadDocument();
   await historical.getByRole("region",{name:"История выбранного периода",exact:true}).waitFor();
   await expect(historical.getByLabel("Часовой пояс истории",{exact:true})).toHaveValue("Europe/Warsaw");
   await conversion.getByText(/Предыдущий период:/).waitFor();
   await page.getByRole("heading",{name:"Аналитика бизнеса",exact:true}).waitFor();
   await expect(page.getByLabel("Конец периода",{exact:true})).toHaveValue("2026-11-30");
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,
     intelligenceAudit,"Portfolio reads/compare/Back/reload must never write audit");
   const business=page.getByRole("region",{name:"Межмодульный портфель",exact:true});
   const economicsRead=page.waitForResponse(r=>r.url().endsWith("/crm.orders.v2.OrderService/ListOrders")&&r.request().method()==="POST");
   const supportRead=page.waitForResponse(r=>r.url().endsWith("/crm.support.v2.CaseService/GetServiceReport")&&r.request().method()==="POST");
   const projectRead=page.waitForResponse(r=>r.url().endsWith("/crm.projects.v2.ProjectService/GetProjectPortfolio")&&r.request().method()==="POST");
   await business.getByRole("button",{name:"Рассчитать клиентский портфель",exact:true}).click();
   for(const result of await Promise.all([economicsRead,supportRead,projectRead]))assert.equal(result.status(),200);
   await expect(business.getByRole("region",{name:"Экономика портфеля по валютам",exact:true})).toBeVisible();
   await expect(business.getByRole("link",{name:"Открыть источники обслуживания",exact:true})).toHaveAttribute("href",/^#service\?report=1/);
   await expect(business.getByRole("link",{name:"Открыть портфель проектов",exact:true})).toHaveAttribute("href","#projects");
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,intelligenceAudit);
   await expect(business.getByRole("region",{name:"Портфель удержания",exact:true})).toContainText("Серверный срез");
   const accountName=String((await sql("SELECT json_extract(state,'$.name') AS name FROM crm_account_records WHERE tenant=? AND id=?",tenantA,accountId))[0]?.name);
   assert.ok(accountName&&accountName!=="undefined");
   const portfolioAccountSearch=business.getByLabel("Поиск: Клиент портфеля",{exact:true});
   await portfolioAccountSearch.fill(accountName);
   await portfolioAccountSearch.press("Enter");
   const picker=business.getByLabel("Клиент портфеля",{exact:true});
   await picker.selectOption(accountId);
   const latestSnapshot=String((await sql("SELECT id FROM crm_customer_success_health_snapshots WHERE tenant=? AND account_id=? ORDER BY created_at DESC,id DESC LIMIT 1",tenantA,accountId))[0]?.id);
   assert.ok(latestSnapshot&&latestSnapshot!=="undefined");
   const healthRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(CustomerSuccessService.method.listHealthSnapshots))&&r.request().method()==="POST");
   await business.getByRole("button",{name:"Рассчитать клиентский портфель",exact:true}).click();
   assert.equal((await healthRead).status(),200);
   await expect(business.getByRole("region",{name:"Портфель удержания",exact:true})).toContainText(latestSnapshot);
   const reportBuilder=business.getByRole("region",{name:"Конструктор межмодульного отчёта",exact:true});
   await reportBuilder.getByLabel("Подтверждённая выручка",{exact:true}).check();
   await reportBuilder.getByLabel("Доля продлений среди известных исходов",{exact:true}).check();
   const businessRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getBusinessReport))&&r.request().method()==="POST");
   await reportBuilder.getByRole("button",{name:"Сформировать выбранные показатели",exact:true}).click();
   assert.equal((await businessRead).status(),200);
   const metricTable=reportBuilder.getByRole("region",{name:"Выбранные межмодульные показатели",exact:true});
   await metricTable.getByRole("rowheader",{name:"Активные проекты",exact:true}).waitFor();
   await expect(metricTable.getByRole("row").filter({hasText:"Доля продлений среди известных исходов"})).toContainText("Неизвестно / не применимо");
   const coverageTable=reportBuilder.getByRole("region",{name:"Покрытие источников межмодульного отчёта",exact:true});
   await expect(coverageTable.getByRole("row").filter({hasText:"Удержание"})).toContainText("Область не поддерживается");
   await page.setViewportSize({width:390,height:844});
   await expect(metricTable).toBeVisible();
   assert.ok(await metricTable.evaluate(element=>element.clientWidth<=window.innerWidth));
   await page.setViewportSize({width:1280,height:720});
   await reportBuilder.getByLabel("Просроченные проекты",{exact:true}).check();
   await expect(metricTable).toHaveCount(0);
   checkpoint("W10D typed cross-owner report builder, unknown scope and mobile");
   await expect(business.getByRole("link",{name:"Открыть исходные снимки Customer Success",exact:true})).toHaveAttribute("href","#customer-success?accountId="+encodeURIComponent(accountId));
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+tenantSql+"'"))[0]).n,intelligenceAudit);
   checkpoint("W10D cross-domain owner portfolio, exact source links and read-only D1");
   const definitionName="Browser business definition "+runId;
   await reportBuilder.getByLabel("Название межмодульного отчёта",{exact:true}).fill(definitionName);
   await mutation(reportBuilder.getByRole("button",{name:"Сохранить конфигурацию отчёта",exact:true}),DealService.method.saveBusinessReportDefinition);
   const definitions=business.getByRole("region",{name:"Сохранённые конфигурации межмодульных отчётов",exact:true});
   const definitionRow=definitions.getByRole("row").filter({hasText:definitionName});
   await definitionRow.waitFor();
   const definitionDb=await sql("SELECT id,state FROM crm_sales_business_report_definitions WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,definitionName);
   assert.equal(definitionDb.length,1);
   const definitionId=String(definitionDb[0]?.id);
   const definitionAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.business_report.definition.save'",tenantA,definitionId);
   assert.equal(definitionAudit[0]?.n,1);
   await reloadDocument();
   await definitionRow.getByRole("button",{name:"Открыть конфигурацию",exact:true}).click();
   await expect(business.getByLabel("Клиент портфеля",{exact:true})).toHaveValue(accountId);
   await expect(reportBuilder.getByLabel("Просроченные проекты",{exact:true})).toBeChecked();
   await expect(reportBuilder.getByLabel("Подтверждённая выручка",{exact:true})).toBeChecked();
   await expect(reportBuilder.getByLabel("Доля продлений среди известных исходов",{exact:true})).toBeChecked();
   const definitionRead=page.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.getBusinessReport))&&r.request().method()==="POST");
   await reportBuilder.getByRole("button",{name:"Сформировать выбранные показатели",exact:true}).click();
   assert.equal((await definitionRead).status(),200);
   await metricTable.getByRole("rowheader",{name:"Просроченные проекты",exact:true}).waitFor();
   assert.deepEqual(await sql("SELECT id,state FROM crm_sales_business_report_definitions WHERE tenant=? AND id=?",tenantA,definitionId),definitionDb);
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.business_report.definition.save'",tenantA,definitionId),definitionAudit);
   const beforeBusinessExport=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
   const businessDownloadPending=page.waitForEvent("download");
   await reportBuilder.getByRole("button",{name:"Скачать межмодульный отчёт CSV",exact:true}).click();
   const businessDownload=await businessDownloadPending;
   assert.equal(businessDownload.suggestedFilename(),"crm-business-report.csv");
   assert.equal(await businessDownload.failure(),null);
   const businessCsv=await readFile(await businessDownload.path(),"utf8");
   assert.ok(businessCsv.includes("business_source,retention,coverage,unsupported_scope\n"));
   assert.ok(businessCsv.includes("business_scope,,independent_owner_reads,true\n"));
   await expect(reportBuilder.getByText("Таблица обновлена точным срезом CSV.",{exact:false})).toBeVisible();
   await expect(metricTable.getByRole("rowheader",{name:"Просроченные проекты",exact:true})).toBeVisible();
   assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),beforeBusinessExport);
   checkpoint("W10D saved cross-owner definition, reload, exact field order, authorized CSV and fresh read");
   await navigate("insights?start=2026-02-30&end=2026-03-01","Страница не найдена");
   await page.goBack();
   await page.getByRole("heading",{name:"Аналитика бизнеса",exact:true}).waitFor();
   await page.screenshot({path:resolve(directory,"crm-portfolio-intelligence.png"),fullPage:true});
   await page.setViewportSize({width:390,height:844});
   const portfolioTableScroll=page.getByRole("region",{name:"Портфель воронок — таблица"});
   await portfolioTableScroll.waitFor();
   const mobilePortfolio=await portfolioTableScroll.evaluate(element=>({
     viewport:window.innerWidth,document:document.documentElement.scrollWidth,
     local:element.clientWidth,content:element.scrollWidth
   }));
   assert.ok(mobilePortfolio.viewport<=391&&mobilePortfolio.document<=391,
     "SK-07 cannot overflow the 390px mobile viewport: "+JSON.stringify(mobilePortfolio));
   assert.ok(mobilePortfolio.content>mobilePortfolio.local,
     "Enterprise portfolio wide table must scroll INSIDE named region on mobile");
   await portfolioTableScroll.focus();
   assert.equal(await portfolioTableScroll.evaluate(element=>element===document.activeElement),true,
     "Portable table scroll region must be keyboard focusable");
   await page.keyboard.press("ArrowRight");
   await expect.poll(()=>portfolioTableScroll.evaluate(element=>element.scrollLeft)).toBeGreaterThan(0);
   await page.setViewportSize({width:1280,height:720});
   checkpoint("SK-07 complete portfolio, period comparison, read-only D1, Back/reload and accessible mobile tables");

   // SK-07.B: human roster + original TaskOwner assignment through the same
   // compiled Rust Access + Activities owners. This is signed CI human proof,
   // not a claim that our live service principal is a person.
   const browserStaff="browser-sk07-"+runId+"@example.test";
   const beforeStaffAudit=number(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+
     tenantSql+"'"))[0]).n);
   await navigate("team","Команда и распределение работы");
   await page.getByRole("heading",{name:"Сотрудники и роли",exact:true}).waitFor();
   await page.getByLabel("Email нового сотрудника",{exact:true}).fill(browserStaff);
   await page.getByLabel("Роль нового сотрудника",{exact:true}).selectOption("1");
   await mutation(page.getByRole("button",{name:"Добавить участника",exact:true}),MemberService.method.provisionMember);
   const memberDb=record((await sql("SELECT role,active,version FROM crm_users WHERE tenant_id='"+
     tenantSql+"' AND email='"+browserStaff+"'"))[0]);
   assert.deepEqual(memberDb,{role:"viewer",active:1,version:1});
   assert.equal(record((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id='"+
     tenantSql+"' AND subject_id='"+browserStaff+"' AND action='access.member.provision'"))[0]).n,1);
   assert.ok(record((await sql("SELECT actor FROM crm_audit WHERE tenant_id='"+
     tenantSql+"' AND subject_id='"+browserStaff+"'"))[0]).actor===adminIdentity);
   await page.getByRole("row").filter({hasText:browserStaff}).waitFor();
   const territoryEditor=page.getByRole("form",{name:"Настройка территории"});
   await page.getByRole("button",{name:"Создать территорию",exact:true}).click();
   await territoryEditor.getByLabel("Ответственный территории",{exact:true}).selectOption("actor:"+browserStaff);
   await territoryEditor.getByRole("button",{name:"Отмена",exact:true}).click();
   await reloadDocument();
   await page.getByRole("row").filter({hasText:browserStaff}).waitFor();
   const delegatedTitle="Browser SK07 delegated "+runId;
   await navigate("tasks","Задачи");
   await page.getByRole("button",{name:"Новая задача",exact:true}).click();
   await page.getByLabel("Тема задачи",{exact:true}).fill(delegatedTitle);
   await selectPagedPicker(page,"Клиент",accountId,"account");
   await page.getByLabel("Назначить сотруднику",{exact:true}).selectOption(browserStaff);
   await page.getByLabel("Срок",{exact:true}).fill("2030-01-04T11:00:00");
   await mutation(page.getByRole("button",{name:"Создать задачу",exact:true}),TaskService.method.createTask);
   const delegatedId=await firstId("crm_activity_task_records","subject",delegatedTitle);
   assert.ok(delegatedId);
   assert.equal(record((await sql("SELECT json_extract(state,'$.owner.actor_id') AS owner "+
     "FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+delegatedId+"'"))[0]).owner,
     browserStaff,"Original domain state persists the human actor identity");
   const delegatedCard=page.locator("section").filter({has:page.getByRole("heading",
     {name:delegatedTitle,exact:true})});
   await delegatedCard.getByText("Ответственный: "+browserStaff,{exact:true}).waitFor();
   await page.getByLabel("Ответственный: фильтр",{exact:true}).selectOption(browserStaff);
   assert.ok(new URL(page.url()).hash.includes("assigneeEmail="+encodeURIComponent(browserStaff)));
   await page.getByRole("heading",{name:delegatedTitle,exact:true}).waitFor();
   await reloadDocument();
   await expect(page.getByLabel("Ответственный: фильтр",{exact:true})).toHaveValue(browserStaff);
   await delegatedCard.getByRole("button",{name:"Редактировать задачу",exact:true}).click();
   await page.getByLabel("Переназначить задачу",{exact:true}).selectOption("native-viewer@example.test");
   await page.getByLabel("Срок задачи: изменение",{exact:true}).selectOption("set");
   const newPersonalDue="2030-01-04T13:00:00";
   await page.getByLabel("Срок задачи",{exact:true}).fill(newPersonalDue);
   await mutation(page.getByRole("button",{name:"Сохранить изменения задачи",exact:true}),TaskService.method.updateTask);
   const delegatedState=record((await sql("SELECT version,json_extract(state,'$.owner.actor_id') AS owner "+
     "FROM crm_activity_task_records WHERE tenant='"+tenantSql+"' AND id='"+delegatedId+"'"))[0]);
   assert.deepEqual(delegatedState,{version:2,owner:"native-viewer@example.test"});
   if(features.includes("native-ci")){
     const readAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA);
     const personalContext=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC",locale:"en-US"});
     watch(personalContext);
     try{
       const personalPage=await personalContext.newPage();
       await personalPage.goto(base+"/#workday?date=2030-01-04&scope=mine");
       const get=TaskService.method.getTask;
       const reply=await personalPage.request.post(base+fixtureRpcPath(get),{headers:{"content-type":"application/proto","connect-protocol-version":"1"},
         data:Buffer.from(encodeFixtureRpcInput(get,{taskId:delegatedId}))});
       assert.equal(reply.status(),200);
       const task=decodeFixtureRpcOutput(get,new Uint8Array(await reply.body())).task;
       assert.ok(task&&task.version===2n&&task.status===1);
       assert.equal(task.assigneeIdentity,"native-viewer@example.test");
       assert.equal(task.dueAt?.seconds,BigInt(Date.parse(newPersonalDue+"Z")/1000));
       assert.equal(task.dueAt?.nanos,0);
       const today=personalPage.getByRole("region",{name:"На выбранную дату",exact:true});
       const ownRow=today.getByRole("listitem").filter({has:personalPage.getByRole("link",{name:delegatedTitle,exact:true})});
       const personalPolicy=await datePolicy(personalPage);
       const formattedDue=await personalPage.evaluate(value=>new Date(value.due).toLocaleString(value.locale,{timeZone:value.timezone}),{due:newPersonalDue+"Z",...personalPolicy});
       const findOwnRow=async()=>{
         const next=today.getByRole("button",{name:"Следующие задачи: На выбранную дату",exact:true});
         for(let index=0;index<20;index++){
           await expect(ownRow.or(next).first()).toBeVisible();
           if(await ownRow.count()){
             await expect(ownRow).toContainText(formattedDue);return;
           }
           await next.click();
         }
         throw Error("Personal Workday fixture not found within 20 original pages");
       };
       await findOwnRow();
       await ownRow.getByRole("link",{name:delegatedTitle,exact:true}).click();
       await personalPage.getByRole("heading",{name:"Карточка задачи",exact:true}).waitFor();
       await expect(personalPage.getByText("ID: "+delegatedId+" · версия 2",{exact:true})).toBeVisible();
       await expect(personalPage.getByText("Ответственный: native-viewer@example.test",{exact:true})).toBeVisible();
       await personalPage.goBack();
       await findOwnRow();
       await personalPage.reload();
       await findOwnRow();
       assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenantA),readAudit);
       checkpoint("W10C personal Workday fresh signed browser, revised deadline, exact task, Back/reload");
     }finally{await flushHeaderReads();await personalContext.close();}
   }
   assert.deepEqual((await sql("SELECT action FROM crm_audit WHERE tenant_id='"+tenantSql+
     "' AND subject_id='"+delegatedId+"' ORDER BY rowid")).map(x=>x.action),
     ["activity_tasks.create","activity_tasks.update"]);
   await page.getByRole("heading",{name:delegatedTitle,exact:true}).waitFor({state:"hidden"});
   await navigate("team","Команда и распределение работы");
   const workforce=page.getByRole("region",{name:"Реальная нагрузка команды"});
   await workforce.getByText("native-viewer@example.test",{exact:false}).first().waitFor();
   const staffRow=page.getByRole("row").filter({hasText:browserStaff}).first();
   await staffRow.getByRole("button",{name:"Изменить доступ"}).click();
   await page.getByLabel("Активный доступ",{exact:true}).uncheck();
   await mutation(page.getByRole("button",{name:"Сохранить доступ",exact:true}),MemberService.method.updateMember);
   assert.deepEqual((await sql("SELECT active,version FROM crm_users WHERE tenant_id='"+
     tenantSql+"' AND email='"+browserStaff+"'")),[{active:0,version:2}]);
   await page.getByRole("row").filter({hasText:browserStaff}).getByText("Деактивирован",{exact:true}).waitFor();
   const workforceReadAudit=number(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+
     tenantSql+"'"))[0]).n);
   await reloadDocument();
   await workforce.getByText("native-viewer@example.test",{exact:false}).first().waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='"+
     tenantSql+"'"))[0]).n,workforceReadAudit,"Team/report reload may never create audit");
   assert.equal(workforceReadAudit-beforeStaffAudit,4,
     "SK-07 browser: provision + TaskCreate + reassignment + deactivate = four writes");
   await page.setViewportSize({width:390,height:844});
   const memberTable=page.getByRole("region",{name:"Участники tenant — таблица"});
   await memberTable.waitFor();
   const memberMobile=await memberTable.evaluate(el=>({
     viewport:window.innerWidth,page:document.documentElement.scrollWidth,
     local:el.clientWidth,content:el.scrollWidth
   }));
   assert.ok(memberMobile.viewport<=391&&memberMobile.page<=391,
     "SK-07 Team table cannot overflow mobile viewport: "+JSON.stringify(memberMobile));
   await page.setViewportSize({width:1280,height:720});
   checkpoint("SK-07.B typed workforce, human membership, owner assignment/reassign, ACL audit, D1, reload and mobile");

   if(features.includes("native-ci")){
     const teamName="Browser SK07 team "+runId;
     await navigate("team","Команда и распределение работы");
     await page.getByRole("button",{name:"Создать команду",exact:true}).click();
     await page.getByLabel("Название команды",{exact:true}).fill(teamName);
     const teamForm=page.getByRole("form",{name:"Настройка команды"});
     await teamForm.getByLabel("native-viewer@example.test",{exact:true}).check();
     await mutation(teamForm.getByRole("button",{name:"Сохранить команду",exact:true}),MemberService.method.createTeam);
     const teamId=record((await sql("SELECT id FROM crm_access_teams WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,teamName))[0]).id;
     const teamRow=page.getByRole("row").filter({hasText:teamName});
     await page.getByRole("button",{name:"Создать территорию",exact:true}).click();
     await territoryEditor.getByLabel("Ответственный территории",{exact:true}).selectOption("team:"+teamId);
     await territoryEditor.getByRole("button",{name:"Отмена",exact:true}).click();
     await teamRow.getByRole("link",{name:"Задачи команды",exact:true}).click();
     await page.getByRole("button",{name:"Новая задача",exact:true}).click();
     const poolName="Browser SK07 pool "+runId;
     await page.getByLabel("Тема задачи",{exact:true}).fill(poolName);
     await selectPagedPicker(page,"Клиент",accountId,"account");
     await page.getByLabel("Назначить сотруднику",{exact:true}).selectOption("team:"+teamId);
     await mutation(page.getByRole("button",{name:"Создать задачу",exact:true}),TaskService.method.createTask);
     const poolTask=page.locator("section").filter({has:page.getByRole("heading",{name:poolName,exact:true})});
     await poolTask.getByText("Ответственный: Команда: "+teamName,{exact:true}).waitFor();
     await reloadDocument();
     await poolTask.getByText("Ответственный: Команда: "+teamName,{exact:true}).waitFor();
     await poolTask.getByRole("button",{name:"Редактировать задачу",exact:true}).click();
     await page.getByLabel("Переназначить задачу",{exact:true}).selectOption("native-viewer@example.test");
     await mutation(page.getByRole("button",{name:"Сохранить изменения задачи",exact:true}),TaskService.method.updateTask);
     await poolTask.waitFor({state:"hidden"});
     // Deal owner scope is shared by the list, board, saved views and portfolio.
     await navigate("team","Команда и распределение работы");
     await teamRow.getByRole("link",{name:"Сделки команды",exact:true}).click();
     await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
     await page.getByRole("button",{name:"Новая сделка",exact:true}).click();
     const ownedDealName="Browser SK07 owned deal "+runId;
     await page.getByLabel("Название сделки",{exact:true}).fill(ownedDealName);
     await selectPagedPicker(page,"Клиент",accountId,"account");
     await page.getByLabel("Ответственный за сделку",{exact:true}).selectOption("team:"+teamId);
     await page.getByLabel("Сумма",{exact:true}).fill("100.01");
     await page.getByLabel("Валюта",{exact:true}).selectOption("EUR");
     await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.createDeal);
     const ownedDealId=await firstId("crm_sales_deal_records","name",ownedDealName);
     assert.ok(ownedDealId);
     assert.equal(record((await sql("SELECT json_extract(state,'$.owner.team_id') AS owner FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,ownedDealId))[0]).owner,teamId);
     await expect(page.getByLabel("Ответственный за сделки: фильтр",{exact:true})).toHaveValue("team:"+teamId);
     await reloadDocument();
     await expect(page.getByLabel("Ответственный за сделки: фильтр",{exact:true})).toHaveValue("team:"+teamId);
     await page.getByRole("region",{name:"Аналитика воронки"}).getByText("Всего сделок: 1",{exact:true}).waitFor();
     const ownerViewName="Browser SK07 owner view "+runId;
     await page.getByRole("button",{name:"Сохранить как новое",exact:true}).click();
     await page.getByLabel("Название представления",{exact:true}).fill(ownerViewName);
     await mutation(page.getByRole("button",{name:"Сохранить новое представление",exact:true}),DealService.method.createSalesView);
     await reloadDocument();
     await expect(page.getByLabel("Ответственный за сделки: фильтр",{exact:true})).toHaveValue("team:"+teamId);
     await navigate("team","Команда и распределение работы");
     await teamRow.getByRole("link",{name:"Портфель команды",exact:true}).click();
     await page.getByRole("region",{name:"Общий портфель"}).getByText(/Сделок: 1 · Открыто: 1/).waitFor();
     await reloadDocument();
     await expect(page.getByLabel("Ответственный за портфель",{exact:true})).toHaveValue("team:"+teamId);
     await page.getByRole("region",{name:"Общий портфель"}).getByText(/Сделок: 1 · Открыто: 1/).waitFor();
     await navigate("sales/"+encodeURIComponent(ownedDealId),"Карточка сделки");
     await page.getByText("Ответственный: Команда: "+teamName,{exact:true}).waitFor();
     await page.getByRole("button",{name:"Редактировать сделку",exact:true}).click();
     await page.getByLabel("Ответственный за сделку",{exact:true}).selectOption("actor:native-viewer@example.test");
     await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.updateDeal);
     await page.getByText("Ответственный: native-viewer@example.test",{exact:true}).waitFor();
     await navigate("team","Команда и распределение работы");
     await teamRow.getByRole("link",{name:"Портфель команды",exact:true}).click();
     await page.getByRole("region",{name:"Общий портфель"}).getByText(/Сделок: 0 · Открыто: 0/).waitFor();
     checkpoint("SK-07.C Deal ownership, saved owner scope, portfolio, reassignment and reload");
     // Close with the original team as owner, archive the team, then reopen
     // atomically with an eligible replacement instead of a second update.
     await navigate("sales/"+encodeURIComponent(ownedDealId),"Карточка сделки");
     await page.getByRole("button",{name:"Редактировать сделку",exact:true}).click();
     await page.getByLabel("Ответственный за сделку",{exact:true}).selectOption("team:"+teamId);
     await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.updateDeal);
     await page.getByText("Ответственный: Команда: "+teamName,{exact:true}).waitFor();
     await page.getByRole("button",{name:"Завершить сделку",exact:true}).click();
     await page.getByLabel("Результат сделки",{exact:true}).selectOption("3");
     await page.getByLabel("Причина закрытия",{exact:true}).fill("qa.closed");
     await mutation(page.locator("dialog").getByRole("button",{name:"Завершить сделку",exact:true}),DealService.method.closeDeal);
     await page.getByText("Статус: Проиграна",{exact:true}).waitFor();
     await navigate("team","Команда и распределение работы");
     await teamRow.getByRole("button",{name:"Изменить команду",exact:true}).click();
     await teamForm.getByLabel("Активная команда",{exact:true}).uncheck();
     await mutation(teamForm.getByRole("button",{name:"Сохранить команду",exact:true}),MemberService.method.updateTeam);
     await teamRow.getByText("Архив",{exact:true}).waitFor();
     await page.getByRole("button",{name:"Создать территорию",exact:true}).click();
     await expect(territoryEditor.getByLabel("Ответственный территории",{exact:true}).locator(`option[value="team:${teamId}"]`)).toHaveCount(0);
     await territoryEditor.getByRole("button",{name:"Отмена",exact:true}).click();
     checkpoint("SK-07.C UI team roster, pool assignment, reload, reassignment and archive");
     await navigate("sales/"+encodeURIComponent(ownedDealId),"Карточка сделки");
     await page.getByRole("button",{name:"Открыть повторно",exact:true}).click();
     await page.getByLabel("Причина повторного открытия",{exact:true}).fill("qa.revisit");
     await page.locator("dialog").getByRole("button",{name:"Открыть повторно",exact:true}).click();
     await page.getByRole("heading",{name:/Выберите действующего ответственного для повторного открытия сделки/}).waitFor();
     await page.getByLabel("Ответственный при повторном открытии",{exact:true}).selectOption("actor:native-viewer@example.test");
     await mutation(page.locator("dialog").getByRole("button",{name:"Открыть повторно",exact:true}),DealService.method.reopenDeal);
     await reloadDocument();
     await page.getByText("Ответственный: native-viewer@example.test",{exact:true}).waitFor();
     await page.getByText("Статус: Открыта",{exact:true}).waitFor();
     assert.deepEqual(await sql("SELECT version,json_extract(state,'$.owner.actor_id') AS owner,json_extract(state,'$.status') AS status FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,ownedDealId),
       [{version:5,owner:"native-viewer@example.test",status:"open"}]);
     checkpoint("SK-07.C4 archived owner blocked, atomic reopen with replacement and D1 reload");

     const opportunity=page.getByRole("region",{name:"Команда сделки",exact:true});
     await opportunity.getByLabel("Участник сделки",{exact:true}).selectOption("native-viewer@example.test");
     await opportunity.getByLabel("Коммерческая роль",{exact:true}).selectOption("3");
     await mutation(opportunity.getByRole("button",{name:"Назначить роль сделки",exact:true}),DealService.method.setOpportunityParticipant);
     await opportunity.getByText(/native-viewer@example.test — Руководитель сделки/).waitFor();
     await reloadDocument();
     await opportunity.getByText(/native-viewer@example.test — Руководитель сделки/).waitFor();
     assert.equal(record((await sql("SELECT json_extract(state,'$.opportunity_team[0].role') role FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,ownedDealId))[0]).role,"lead");
     const leadContext=await browser.newContext({extraHTTPHeaders:viewerHeaders});
     watch(leadContext);
     try{
       const leadPage=await leadContext.newPage();
       await leadPage.goto(base+"/#sales?"+new URLSearchParams({search:ownedDealName}).toString());
       const searchRegion=leadPage.getByRole("region",{name:"Результаты поиска сделок",exact:true});
       await searchRegion.getByRole("heading",{name:ownedDealName,exact:true}).waitFor();
       await expect(searchRegion.getByRole("button",{name:"Завершить",exact:true})).toHaveCount(1);
       const boardAccountReads=[];
       const trackBoardAccountRead=(request: Request)=>{
         if(new URL(request.url()).pathname===fixtureRpcPath(AccountService.method.getAccount))boardAccountReads.push(request.url());
       };
       leadPage.on("request",trackBoardAccountRead);
       await leadPage.goto(base+"/#sales?"+new URLSearchParams({pipelineId:newPipelineId}).toString());
       const leadBoard=leadPage.getByRole("region",{name:"Kanban — этапы и сделки",exact:true});
       const leadCard=leadBoard.locator("section").filter({has:leadPage.getByRole("heading",{name:ownedDealName,exact:true})}).last();
       await leadCard.getByRole("heading",{name:ownedDealName,exact:true}).waitFor();
       await expect(leadCard.getByRole("button",{name:"Завершить сделку",exact:true})).toHaveCount(1);
       await expect(leadCard.getByLabel("Перетащить сделку "+ownedDealName,{exact:true})).toHaveCount(1);
       await expect(leadCard.locator('a[href="#accounts/'+accountId+'"]')).toHaveText(/.+/);
       leadPage.off("request",trackBoardAccountRead);
       assert.equal(boardAccountReads.length,0,"Kanban account names come from the typed stage page");
       checkpoint("SK-07 Sales Kanban: canonical account names without per-card GetAccount");
       await leadPage.goto(base+"/#sales/"+encodeURIComponent(ownedDealId));
       const leadRecord=leadPage.getByRole("region",{name:"Подробности сделки "+ownedDealId,exact:true});
       await leadRecord.getByRole("heading",{name:ownedDealName,exact:true}).waitFor();
       await leadRecord.getByRole("button",{name:"Завершить сделку",exact:true}).click();
       const closePanel=leadPage.getByRole("dialog");
       await closePanel.getByText(/Ручная корректировка доступна администратору/).waitFor();
       await expect(closePanel.getByLabel("Коммерческая команда",{exact:true})).toHaveCount(0);
       await expect(closePanel.getByLabel("Коммерческая территория",{exact:true})).toHaveCount(0);
       await closePanel.getByLabel("Результат сделки",{exact:true}).selectOption("3");
       await closePanel.getByLabel("Причина закрытия",{exact:true}).fill("qa.lead.close");
       const closed=leadPage.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(DealService.method.closeDeal))&&r.request().method()==="POST");
       await closePanel.getByRole("button",{name:"Завершить сделку",exact:true}).click();
       assert.equal((await closed).status(),200);
       await closePanel.waitFor({state:"hidden"});
       await leadPage.reload();
       await leadRecord.getByText("Статус: Проиграна",{exact:true}).waitFor();
       await expect(leadRecord.getByRole("button",{name:"Открыть повторно",exact:true})).toHaveCount(0);
       assert.equal(record((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND actor=? AND action='sales_deals.close'",tenantA,ownedDealId,"native-viewer@example.test"))[0]).n,1);
       assert.equal(record((await sql("SELECT COUNT(*) n FROM crm_sales_deal_events WHERE tenant=? AND deal_id=? AND action='closed' AND reason_code='qa.lead.close'",tenantA,ownedDealId))[0]).n,1);
       checkpoint("SK-07.C6 signed Lead closes through UI, automatic credit, D1 and reload");
     }finally{await flushHeaderReads();await leadContext.close();}
     await reloadDocument();
     await page.getByRole("button",{name:"Открыть повторно",exact:true}).click();
     await page.getByLabel("Причина повторного открытия",{exact:true}).fill("qa.lead.reopen");
     await mutation(page.locator("dialog").getByRole("button",{name:"Открыть повторно",exact:true}),DealService.method.reopenDeal);
     await reloadDocument();
     await mutation(opportunity.getByRole("button",{name:"Отозвать доступ native-viewer@example.test",exact:true}),DealService.method.setOpportunityParticipant);
     await opportunity.getByText("Участники не назначены.",{exact:true}).waitFor();
     const grantEvents=await sql("SELECT opportunity_team_after AS roster FROM crm_sales_deal_events WHERE tenant=? AND deal_id=? AND opportunity_team_after IS NOT NULL ORDER BY deal_version",tenantA,ownedDealId);
     assert.equal(grantEvents.length,2);
     assert.equal(records(JSON.parse(string(grantEvents[0]?.roster)))[0]?.email,"native-viewer@example.test");
     assert.deepEqual(records(JSON.parse(string(grantEvents[1]?.roster))),[]);
     const revokedLeadContext=await browser.newContext({extraHTTPHeaders:viewerHeaders});
     watch(revokedLeadContext);
     try{
       const revokedPage=await revokedLeadContext.newPage();
       await revokedPage.goto(base+"/#sales?"+new URLSearchParams({search:ownedDealName}).toString());
       const searchRegion=revokedPage.getByRole("region",{name:"Результаты поиска сделок",exact:true});
       await searchRegion.getByRole("heading",{name:ownedDealName,exact:true}).waitFor();
       await expect(searchRegion.getByRole("button",{name:"Завершить",exact:true})).toHaveCount(0);
       await revokedPage.goto(base+"/#sales?"+new URLSearchParams({pipelineId:newPipelineId}).toString());
       const board=revokedPage.getByRole("region",{name:"Kanban — этапы и сделки",exact:true});
       const card=board.locator("section").filter({has:revokedPage.getByRole("heading",{name:ownedDealName,exact:true})}).last();
       await card.getByRole("heading",{name:ownedDealName,exact:true}).waitFor();
       await expect(card.getByRole("button",{name:"Завершить сделку",exact:true})).toHaveCount(0);
       await expect(card.getByLabel("Перетащить сделку "+ownedDealName,{exact:true})).toHaveCount(0);
       await revokedPage.goto(base+"/#sales/"+encodeURIComponent(ownedDealId));
       const record=revokedPage.getByRole("region",{name:"Подробности сделки "+ownedDealId,exact:true});
       await record.getByRole("heading",{name:ownedDealName,exact:true}).waitFor();
       await expect(record.getByRole("button",{name:"Завершить сделку",exact:true})).toHaveCount(0);
       checkpoint("SK-07.C6 revoked Lead loses List, Kanban and record actions");
     }finally{await flushHeaderReads();await revokedLeadContext.close();}
     checkpoint("SK-07 opportunity team grant, immutable history, reload and revoke");

     // SK-07.D1: administration and customer card use the same Sales owner.
     await navigate("team","Команда и распределение работы");
     const coverage=page.getByRole("region",{name:"Территории продаж",exact:true});
     const territoryName="Browser territory "+runId;
     await coverage.getByRole("button",{name:"Создать территорию",exact:true}).click();
     await coverage.getByLabel("Название территории",{exact:true}).fill(territoryName);
     await coverage.getByLabel("Ответственный территории",{exact:true}).selectOption("actor:native-a@example.test");
     await mutation(coverage.getByRole("button",{name:"Сохранить территорию",exact:true}),DealService.method.createTerritory);
     const territoryId=await firstId("crm_sales_territory_records","name",territoryName);
     await coverage.getByRole("row").filter({hasText:territoryName}).waitFor();
     await navigate("accounts/"+encodeURIComponent(accountId),"Карточка клиента");
     const responsibility=page.getByRole("region",{name:"Коммерческая ответственность клиента",exact:true});
     await responsibility.getByRole("button",{name:"Настроить ответственность",exact:true}).click();
     await responsibility.getByLabel("Территория клиента",{exact:true}).selectOption(territoryId);
     await responsibility.getByLabel("Владелец клиентского портфеля",{exact:true}).selectOption("actor:native-a@example.test");
     await responsibility.getByRole("button",{name:"Добавить участника портфеля",exact:true}).click();
     await responsibility.getByLabel("Ответственный участник 1",{exact:true}).selectOption("actor:native-viewer@example.test");
     await mutation(responsibility.getByRole("button",{name:"Сохранить ответственность",exact:true}),DealService.method.createSalesAccountAssignment);
     await reloadDocument();
     await responsibility.getByText("Территория: "+territoryName,{exact:true}).waitFor();
     await responsibility.getByText("Специалист: native-viewer@example.test",{exact:true}).waitFor();
     assert.equal(record((await sql("SELECT json_extract(state,'$.territory_id') AS territory FROM crm_sales_account_assignment_records WHERE tenant=? AND id=?",tenantA,accountId))[0]).territory,territoryId);
     await navigate("team","Команда и распределение работы");
     await coverage.getByRole("row").filter({hasText:territoryName}).getByRole("button",{name:"Клиенты территории",exact:true}).click();
     await coverage.getByRole("link",{name:"Browser Account "+runId,exact:true}).click();
     await responsibility.getByText("Территория: "+territoryName,{exact:true}).waitFor();
     await responsibility.getByRole("button",{name:"Настроить ответственность",exact:true}).click();
     await responsibility.getByLabel("Архивное назначение",{exact:true}).check();
     await mutation(responsibility.getByRole("button",{name:"Сохранить ответственность",exact:true}),DealService.method.updateSalesAccountAssignment);
     await navigate("team","Команда и распределение работы");
     await coverage.getByRole("row").filter({hasText:territoryName}).getByRole("button",{name:"Изменить территорию",exact:true}).click();
     await coverage.getByLabel("Архивная территория",{exact:true}).check();
     await mutation(coverage.getByRole("button",{name:"Сохранить территорию",exact:true}),DealService.method.updateTerritory);
     await coverage.getByRole("row").filter({hasText:territoryName}).getByText("Архив",{exact:true}).waitFor();
     checkpoint("SK-07.D1 territory and account responsibility UI, overlay, drill-down, reload and archive");
     // D2: real rule creation and preview through the generated client.
     const routingRegion=page.getByRole("region",{name:"Правила распределения продаж",exact:true});
     const ruleName="Browser routing "+runId;
     await routingRegion.getByRole("button",{name:"Создать правило распределения",exact:true}).click();
     await routingRegion.getByLabel("Название правила",{exact:true}).fill(ruleName);
     await routingRegion.getByLabel("Воронка правила",{exact:true}).selectOption(newPipelineId);
     await routingRegion.getByLabel("Получатель правила",{exact:true}).selectOption("actor:native-a@example.test");
     await mutation(routingRegion.getByRole("button",{name:"Сохранить правило",exact:true}),DealService.method.createSalesRoutingRule);
     const ruleId=await firstId("crm_sales_routing_rule_records","name",ruleName);
     await routingRegion.getByRole("row").filter({hasText:ruleName}).waitFor();
     await navigate("sales","Сделки");
     await page.getByLabel("Воронка продаж",{exact:true}).selectOption(newPipelineId);
     await page.getByRole("button",{name:"Новая сделка",exact:true}).click();
     const autoName="Browser routed deal "+runId;
     await page.getByLabel("Название сделки",{exact:true}).fill(autoName);
     await selectPagedPicker(page,"Клиент",accountId,"account");
     await page.getByLabel("Ответственный за сделку",{exact:true}).selectOption("automatic");
     await page.getByRole("button",{name:"Проверить распределение",exact:true}).click();
     await page.getByText("Источник назначения: Правило: "+ruleName+" · версия 1",{exact:true}).waitFor();
     await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.createDeal);
     const autoId=await firstId("crm_sales_deal_records","name",autoName);
     await navigate("sales/"+encodeURIComponent(autoId),"Карточка сделки");
     await page.getByText("Источник назначения: Правило: "+ruleName+" · версия 1",{exact:true}).first().waitFor();
     await reloadDocument();
     await page.getByRole("region",{name:"История сделки "+autoId,exact:true}).getByText("Источник назначения: Правило: "+ruleName+" · версия 1",{exact:true}).waitFor();
     assert.deepEqual(await sql("SELECT json_extract(state,'$.initial_routing.rule_id') AS rule_id,json_extract(state,'$.owner.actor_id') AS owner FROM crm_sales_deal_records WHERE tenant=? AND id=?",tenantA,autoId),[{rule_id:ruleId,owner:"native-a@example.test"}]);
     await page.getByRole("button",{name:"Завершить сделку",exact:true}).click();
     await page.getByLabel("Результат сделки",{exact:true}).selectOption("3");
     await page.getByLabel("Причина закрытия",{exact:true}).fill("qa.routing");
     await mutation(page.locator("dialog").getByRole("button",{name:"Завершить сделку",exact:true}),DealService.method.closeDeal);
     await navigate("team","Команда и распределение работы");
     await routingRegion.getByRole("row").filter({hasText:ruleName}).getByRole("button",{name:"Изменить правило",exact:true}).click();
     await routingRegion.getByLabel("Архивное правило",{exact:true}).check();
     await mutation(routingRegion.getByRole("button",{name:"Сохранить правило",exact:true}),DealService.method.updateSalesRoutingRule);
     checkpoint("SK-07.D2 routing administration, automatic preview, atomic Deal attribution, history and archive");
     const quotaRegion=page.getByRole("region",{name:"Коммерческие цели и план-факт",exact:true});
     const quotaName="Browser report quota "+runId,reportName="Browser frozen report "+runId;
     await quotaRegion.getByRole("button",{name:"Создать коммерческую цель",exact:true}).click();
     const quotaForm=quotaRegion.getByRole("form",{name:"Настройка коммерческой цели"});
     await quotaForm.getByLabel("Название цели",{exact:true}).fill(quotaName);
     await quotaForm.getByLabel("Воронка цели",{exact:true}).selectOption(newPipelineId);
     await quotaForm.getByLabel("Тип периода",{exact:true}).selectOption("3");
     const year=new Date().getUTCFullYear();
     await quotaForm.getByLabel("Начало периода",{exact:true}).fill(year+"-01-01");
     await quotaForm.getByLabel("Последний день периода",{exact:true}).fill(year+"-12-31");
     await quotaForm.getByLabel("Плановая сумма",{exact:true}).fill("10000");
     await quotaForm.getByLabel("Причина версии",{exact:true}).fill("qa.report");
     await quotaForm.getByLabel("Опубликовать цель",{exact:true}).check();
     await mutation(quotaForm.getByRole("button",{name:"Сохранить цель",exact:true}),DealService.method.createSalesQuota);
     await quotaRegion.getByRole("row").filter({hasText:quotaName}).getByRole("button",{name:"План-факт",exact:true}).click();
     const reportRegion=quotaRegion.getByRole("region",{name:"Коммерческие отчёты и прогнозное покрытие"});
     await reportRegion.getByRole("button",{name:"Предпросмотр покрытия цели"}).click();
     await reportRegion.getByRole("region",{name:"Текущий прогноз"}).getByRole("heading",{name:"Прогнозное покрытие остатка цели"}).waitFor();
     await reportRegion.getByLabel("Название отчёта",{exact:true}).fill(reportName);
     await reportRegion.getByLabel("Фактическая сумма нетто",{exact:true}).check();
     await reportRegion.getByLabel("Число адресных получателей (только администратор)",{exact:true}).check();
     await mutation(reportRegion.getByRole("button",{name:"Сохранить коммерческий отчёт",exact:true}),DealService.method.saveSalesPerformanceReport);
     const reportDetail=reportRegion.getByRole("region",{name:"Сохранённый коммерческий отчёт"});
     await reportDetail.getByRole("heading",{name:reportName,exact:true}).waitFor();
     await reportDetail.getByRole("link",{name:"Постоянная ссылка на отчёт",exact:true}).click();
     await reloadDocument();
     await reportDetail.getByRole("heading",{name:reportName,exact:true}).waitFor();
     const metricRegion=reportDetail.getByRole("region",{name:"Выбранные показатели отчёта",exact:true});
     await metricRegion.getByRole("rowheader",{name:"Фактическая сумма нетто",exact:true}).waitFor();
     await metricRegion.getByRole("rowheader",{name:"Число адресных получателей (только администратор)",exact:true}).waitFor();
     const metricDownloadPending=page.waitForEvent("download");
     await reportDetail.getByRole("button",{name:"Скачать выбранные показатели CSV",exact:true}).click();
     const metricDownload=await metricDownloadPending;
     assert.equal(metricDownload.suggestedFilename(),"crm-sales-report-metrics.csv");
     const metricCsv=await readFile(await metricDownload.path(),"utf8");
     assert.ok(metricCsv.includes(",recipient_count,0\n"));
     assert.ok(!metricCsv.includes(",gross_minor_units,"));
     assert.equal(record((await sql("SELECT COUNT(*) n FROM crm_sales_performance_reports WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,reportName))[0]).n,1);
     const delivery=reportDetail.getByRole("region",{name:"Выдача отчёта по расписанию",exact:true});
     const deliveryRecipient=delivery.getByLabel("Получатель отложенного отчёта",{exact:true});
     await deliveryRecipient.locator('option[value="native-viewer@example.test"]').waitFor({state:"attached"});
     await deliveryRecipient.selectOption("native-viewer@example.test");
     // UTC browser context; keep this pending until the final isolated native
     // Cron scenario, without advancing existing Automation fixture clocks.
     const deliveryDue=new Date(Date.now()+300*86400000).toISOString().slice(0,16);
     await delivery.getByLabel("Дата и время выдачи (местное время)",{exact:true}).fill(deliveryDue);
     await mutation(delivery.getByRole("button",{name:"Запланировать выдачу отчёта",exact:true}),DealService.method.scheduleSalesReportDelivery);
     await delivery.getByRole("cell",{name:"Ожидает срока",exact:true}).waitFor();
     const reportHref=await reportDetail.getByRole("link",{name:"Постоянная ссылка на отчёт",exact:true}).getAttribute("href");
     assert.ok(reportHref);
     const deliveryRows=()=>sql("SELECT i.id,CAST(i.due_at AS TEXT) due_at,i.recipient_email FROM crm_sales_report_delivery_intents i JOIN crm_sales_performance_reports r ON r.tenant=i.tenant AND r.id=i.report_id WHERE i.tenant=? AND json_extract(r.state,'$.name')=?",tenantA,reportName);
     const deliveryBefore=await deliveryRows();
     assert.equal(deliveryBefore.length,1);
     assert.equal(deliveryBefore[0]?.recipient_email,"native-viewer@example.test");
     assert.equal(deliveryBefore[0]?.due_at,(BigInt(Date.parse(deliveryDue+"Z"))*1000000n).toString());
     const deliveryAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.report_delivery.schedule'",tenantA,String(deliveryBefore[0]?.id));
     assert.equal(deliveryAudit[0]?.n,1);
     await reloadDocument();
     await delivery.getByRole("cell",{name:"Ожидает срока",exact:true}).waitFor();
     await page.setViewportSize({width:390,height:844});
     await expect(delivery.getByRole("cell",{name:"Ожидает срока",exact:true})).toBeVisible();
     await page.setViewportSize({width:1280,height:720});
     const deliveryViewer=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC"});
     watch(deliveryViewer);
     try{
       const vp=await deliveryViewer.newPage();
       await vp.goto(new URL(reportHref,base).href);
       const viewerMetrics=vp.getByRole("region",{name:"Выбранные показатели отчёта",exact:true});
       await viewerMetrics.getByRole("rowheader",{name:"Фактическая сумма нетто",exact:true}).waitFor();
       assert.equal(await viewerMetrics.getByRole("rowheader",{name:"Число адресных получателей (только администратор)",exact:true}).count(),0);
       assert.equal(await vp.getByRole("button",{name:"Скачать выбранные показатели CSV",exact:true}).count(),0);
       const region=vp.getByRole("region",{name:"Выдача отчёта по расписанию",exact:true});
       await region.getByText("Нет доступных записей выдачи.",{exact:true}).waitFor();
       assert.equal(await region.getByRole("button",{name:"Запланировать выдачу отчёта",exact:true}).count(),0);
     }finally{await deliveryViewer.close();}
     assert.deepEqual(await deliveryRows(),deliveryBefore);
     assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.report_delivery.schedule'",tenantA,String(deliveryBefore[0]?.id)),deliveryAudit);
     checkpoint("W10D scheduled report delivery typed UI, reload, mobile, viewer denial and D1");
     await quotaRegion.getByRole("row").filter({hasText:quotaName}).getByRole("button",{name:"План-факт",exact:true}).click();
     const secondReportName=reportName+" baseline";
     await reportRegion.getByLabel("Название отчёта",{exact:true}).fill(secondReportName);
     await mutation(reportRegion.getByRole("button",{name:"Сохранить коммерческий отчёт",exact:true}),DealService.method.saveSalesPerformanceReport);
     await reportDetail.getByRole("heading",{name:secondReportName,exact:true}).waitFor();
     await reportDetail.getByLabel("Сравнить с отчётом этой цели").selectOption({label:reportName});
     const difference=reportDetail.getByRole("region",{name:"Разница коммерческих показателей"});
     await difference.getByRole("row").filter({has:page.getByRole("rowheader",{name:"Выполнение",exact:true})}).getByRole("cell",{name:"0.00 п. п.",exact:true}).waitFor();
     checkpoint("SK-07.D3 commercial report forecast preview, durable save, direct link, reload and D1");
     checkpoint("SK-07.D3 frozen report comparison through typed Connect");
     if(forecastReviewer){
       const governance=reportDetail.getByRole("region",{name:"Согласование прогноза",exact:true});
       await governance.getByLabel("Причина commit",{exact:true}).fill("Risk reviewed");
       await governance.getByLabel("Причина best case",{exact:true}).fill("Upside reviewed");
       await mutation(governance.getByRole("button",{name:"Подать прогноз",exact:true}),DealService.method.submitSalesForecast);
       await governance.getByRole("heading",{name:"Версия 1 · Подан",exact:true}).waitFor();
       assert.equal(await governance.getByRole("button",{name:"Начать проверку",exact:true}).count(),0);
       const href=await reportDetail.getByRole("link",{name:"Постоянная ссылка",exact:false}).first().getAttribute("href");
       assert.ok(href);
       const reviewerContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":forecastReviewer},timezoneId:"UTC"});
       const viewerContext=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC"});
       watch(reviewerContext);watch(viewerContext);
       try{
         const reviewerPage=await reviewerContext.newPage();
         await reviewerPage.goto(new URL(href,base).href);
         const rg=reviewerPage.getByRole("region",{name:"Согласование прогноза",exact:true});
         await rg.getByLabel("Причина решения",{exact:true}).fill("Independent review");
         const reviewResponse=reviewerPage.waitForResponse(r=>r.url().endsWith("/DecideSalesForecast"));
         await rg.getByRole("button",{name:"Начать проверку",exact:true}).click();
         assert.equal((await reviewResponse).status(),200);
         await rg.getByRole("heading",{name:"Версия 2 · На проверке",exact:true}).waitFor();
         await rg.getByLabel("Причина решения",{exact:true}).fill("Approved independently");
         const approvalResponse=reviewerPage.waitForResponse(r=>r.url().endsWith("/DecideSalesForecast"));
         await rg.getByRole("button",{name:"Утвердить прогноз",exact:true}).click();
         assert.equal((await approvalResponse).status(),200);
         await rg.getByRole("heading",{name:"Версия 3 · Утверждён",exact:true}).waitFor();
         await reviewerPage.reload();
         await rg.getByRole("heading",{name:"Версия 3 · Утверждён",exact:true}).waitFor();
         const vp=await viewerContext.newPage();await vp.goto(new URL(href,base).href);
         const vg=vp.getByRole("region",{name:"Согласование прогноза",exact:true});
         await vg.getByRole("heading",{name:"Версия 3 · Утверждён",exact:true}).waitFor();
         assert.equal(await vg.getByRole("button",{name:"Подать прогноз",exact:true}).count(),0);
         assert.equal(await vg.getByRole("button",{name:"Заменить прогноз",exact:true}).count(),0);
         await vg.getByRole("button",{name:"Версия 1 · Подан",exact:false}).click();
         await vg.getByRole("region",{name:"Сравнение с предыдущей версией",exact:true}).getByRole("heading",{name:"Версия 1 · Подан",exact:true}).waitFor();
       }finally{await reviewerContext.close();await viewerContext.close();}
       checkpoint("W5 Sales Forecast submit, distinct review, approval, viewer history and reload");
     }
     const reportDownloadPending=page.waitForEvent("download");
     await reportDetail.getByRole("button",{name:"Скачать отчёт CSV",exact:true}).click();
     const reportDownload=await reportDownloadPending;
     assert.equal(reportDownload.suggestedFilename(),"crm-sales-report.csv");
     assert.equal(await reportDownload.failure(),null);
     assert.ok((await readFile(await reportDownload.path(),"utf8")).includes("section,record_id,field,value\n"));
     const compareDownloadPending=page.waitForEvent("download");
     await reportDetail.getByRole("button",{name:"Скачать сравнение CSV",exact:true}).click();
     const compareDownload=await compareDownloadPending;
     assert.equal(compareDownload.suggestedFilename(),"crm-sales-comparison.csv");
     assert.ok((await readFile(await compareDownload.path(),"utf8")).includes(",status,comparable\n"));
     const scoreRegion=quotaRegion.getByRole("region",{name:"Коммерческая эффективность",exact:true});
     await scoreRegion.getByLabel("Измерение эффективности",{exact:true}).selectOption("2");
     await scoreRegion.getByLabel("Воронка эффективности",{exact:true}).selectOption(newPipelineId);
     await scoreRegion.getByLabel("Первый день периода",{exact:true}).fill(year+"-"+String(new Date().getUTCMonth()+1).padStart(2,"0")+"-01");
     await scoreRegion.getByLabel("Число периодов",{exact:true}).fill("2");
     await scoreRegion.getByRole("button",{name:"Рассчитать эффективность",exact:true}).click();
     const scoreTable=scoreRegion.getByRole("region",{name:"Таблица коммерческой эффективности",exact:true});
     const actorRow=scoreTable.getByRole("row").filter({has:page.getByRole("rowheader",{name:"native-a@example.test",exact:true})});
     await actorRow.getByRole("cell",{name:"Нет цели",exact:true}).waitFor();
     await actorRow.getByRole("button",{name:"Исходные события",exact:true}).click();
     const scoreFacts=scoreRegion.getByRole("region",{name:"Исходные коммерческие события",exact:true});
     await scoreFacts.getByRole("link",{name:"Сделка "+autoId,exact:true}).waitFor();
     const trend=scoreRegion.getByRole("region",{name:"Динамика коммерческой эффективности",exact:true});
     assert.equal(await trend.getByRole("row").count(),3);
     await scoreRegion.getByLabel("Период scorecard",{exact:true}).selectOption("1");
     await actorRow.getByRole("cell",{name:"0.00 EUR",exact:true}).first().waitFor();
     checkpoint("SK-07.D3 scorecard historical credit, period trends and event detail");
     const scoreDownloadPending=page.waitForEvent("download");
     await scoreRegion.getByRole("button",{name:"Скачать Scorecard CSV",exact:true}).click();
     const scoreDownload=await scoreDownloadPending;
     assert.equal(scoreDownload.suggestedFilename(),"crm-sales-scorecard.csv");
     const scoreCsv=await readFile(await scoreDownload.path(),"utf8");
     assert.ok(scoreCsv.includes(",axis,actor\n"));
     await scoreRegion.getByText("Показан новый согласованный срез, использованный для выгрузки.",{exact:true}).waitFor();
     await reloadDocument();
     await scoreRegion.getByRole("region",{name:"Таблица коммерческой эффективности",exact:true}).waitFor();
     assert.equal(await scoreRegion.getByLabel("Измерение эффективности",{exact:true}).inputValue(),"2");
     assert.equal(await scoreRegion.getByLabel("Воронка эффективности",{exact:true}).inputValue(),newPipelineId);
     await scoreRegion.getByRole("region",{name:"График плана и нетто",exact:true}).waitFor();
     checkpoint("SK-07.D3 commercial CSV downloads through typed Connect and URL-owned filters");
     // Check the one shared table presentation across real typed projections,
     // not an isolated Scorecard CSS fix.
     const projectionMetrics=await scoreTable.evaluate(el=>({
       local:el.clientWidth,content:el.scrollWidth,
       document:document.documentElement.scrollWidth,viewport:innerWidth,
       first:el.querySelector("tbody th[scope=row]")?.getBoundingClientRect().width??0,
       heights:Array.from(el.querySelectorAll("tbody tr"),row=>row.getBoundingClientRect().height),
       shared:el.classList.contains("crm-table-scroll"),
       allTablesShared:Array.from(document.querySelectorAll(".crm-main table"),table=>table.parentElement?.classList.contains("crm-table-scroll")).every(Boolean),
     }));
     assert.equal(projectionMetrics.shared,true);
     assert.equal(projectionMetrics.allTablesShared,true);
     assert.ok(projectionMetrics.document<=projectionMetrics.viewport+1,JSON.stringify(projectionMetrics));
     assert.ok(projectionMetrics.first>=190,JSON.stringify(projectionMetrics));
     assert.ok(projectionMetrics.heights.length>0&&projectionMetrics.heights.every(h=>h<=104),JSON.stringify(projectionMetrics));
     await scoreTable.screenshot({path:resolve(directory,"crm-scorecard-desktop.png")});
     await page.setViewportSize({width:390,height:844});
     await scoreTable.focus();
     const mobileProjection=await scoreTable.evaluate(el=>({
       local:el.clientWidth,content:el.scrollWidth,viewport:innerWidth,
       document:document.documentElement.scrollWidth,focused:document.activeElement===el,
     }));
     assert.ok(mobileProjection.document<=mobileProjection.viewport+1,JSON.stringify(mobileProjection));
     assert.ok(mobileProjection.content>mobileProjection.local&&mobileProjection.focused,JSON.stringify(mobileProjection));
     await page.keyboard.press("ArrowRight");
     await expect.poll(()=>scoreTable.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
     await scoreTable.screenshot({path:resolve(directory,"crm-scorecard-mobile.png")});
     await page.setViewportSize({width:1280,height:720});
     console.log(JSON.stringify({event:"crm.native-shared-projection",result:"PASS",desktop:projectionMetrics,mobile:mobileProjection}));
     checkpoint("Shared native table projection: compact desktop and keyboard-scroll mobile");

     // Reuse the two accepted QA records, without adding analytics fixtures.
     // Admin grants the fixed template; a distinct signed viewer uses the
     // exact same generated form on both original owner record pages.
     const coordinationName="Browser coordinator "+runId;
     await navigate("team","Команда и распределение работы");
     await page.getByRole("button",{name:"Создать команду",exact:true}).click();
     await page.getByLabel("Название команды",{exact:true}).fill(coordinationName);
     await teamForm.getByLabel("native-viewer@example.test",{exact:true}).check();
     await mutation(teamForm.getByRole("button",{name:"Сохранить команду",exact:true}),MemberService.method.createTeam);
     const coordinationId=record((await sql("SELECT id FROM crm_access_teams WHERE tenant=? AND json_extract(state,'$.name')=?",tenantA,coordinationName))[0]).id;
     const coordinationRow=page.getByRole("row").filter({hasText:coordinationName});
     await coordinationRow.getByRole("button",{name:"Полномочия координатора",exact:true}).click();
     const coordinatorForm=page.getByRole("form",{name:"Координатор очереди",exact:true});
     await coordinatorForm.getByLabel("Сотрудник-координатор",{exact:true}).selectOption("native-viewer@example.test");
     await mutation(coordinatorForm.getByRole("button",{name:"Сохранить полномочия координатора",exact:true}),MemberService.method.updateTeam);
     await coordinationRow.getByText(/Координатор очереди/).waitFor();
     const coordinationTask=await firstId("crm_activity_task_records","subject",poolName);
     const coordinationTaskRoute="tasks?"+new URLSearchParams({accountId,taskId:coordinationTask}).toString();
     await navigate(coordinationTaskRoute,"Карточка задачи");
     await page.getByRole("button",{name:"Редактировать задачу",exact:true}).click();
     await page.getByLabel("Переназначить задачу",{exact:true}).selectOption("team:"+coordinationId);
     await mutation(page.getByRole("button",{name:"Сохранить изменения задачи",exact:true}),TaskService.method.updateTask);
     await navigate("sales/"+encodeURIComponent(ownedDealId),"Карточка сделки");
     await page.getByRole("button",{name:"Редактировать сделку",exact:true}).click();
     await page.getByLabel("Ответственный за сделку",{exact:true}).selectOption("team:"+coordinationId);
     await mutation(page.getByRole("button",{name:"Сохранить сделку",exact:true}),DealService.method.updateDeal);
     const coordinatorContext=await browser.newContext({extraHTTPHeaders:viewerHeaders});
     watch(coordinatorContext);
     try {
       for(const [route,id,method,table,editLabel] of [
         [coordinationTaskRoute,coordinationTask,TaskService.method.updateTask,"crm_activity_task_records","Редактировать задачу"],
         ["sales/"+encodeURIComponent(ownedDealId),ownedDealId,DealService.method.updateDeal,"crm_sales_deal_records","Редактировать сделку"]
       ] as const){
         // Each deep link starts a fresh document under the same signed identity.
         const coordinatorPage=await coordinatorContext.newPage();
         await coordinatorPage.goto(base+"/#"+route);
         const isTask=method===TaskService.method.updateTask;
         await coordinatorPage.getByRole("heading",{name:isTask?"Карточка задачи":"Карточка сделки",exact:true}).waitFor();
         const record=isTask
           ?coordinatorPage.locator("section").filter({has:coordinatorPage.getByRole("heading",{name:poolName,exact:true})})
           :coordinatorPage.getByRole("region",{name:"Подробности сделки "+id,exact:true});
         await expect(record).toHaveCount(1);
         const distribution=record.getByRole("form",{name:"Распределение из очереди команды",exact:true});
         await expect(distribution).toHaveCount(1);
         await expect(distribution).toBeVisible();
         if(!isTask)await expect(record.getByRole("region",{name:"История сделки "+id,exact:true})).toHaveCount(1);
         await expect(coordinatorPage.getByRole("form",{name:"Распределение из очереди команды",exact:true})).toHaveCount(1);
         await expect(record.getByRole("button",{name:string(editLabel),exact:true})).toHaveCount(0);
         await distribution.getByLabel("Назначить сотруднику команды",{exact:true}).selectOption("native-viewer@example.test");
         const response=coordinatorPage.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(method))&&r.request().method()==="POST");
         await distribution.getByRole("button",{name:"Распределить из очереди",exact:true}).click();
         assert.equal((await response).status(),200);
         await distribution.waitFor({state:"hidden"});
         await coordinatorPage.reload();
         await record.getByText("Ответственный: native-viewer@example.test",{exact:true}).waitFor();
         await expect(record.getByRole("form",{name:"Распределение из очереди команды",exact:true})).toHaveCount(0);
         if(!isTask)await expect(record.getByRole("region",{name:"История сделки "+id,exact:true})).toHaveCount(1);
         assert.equal((await sql("SELECT json_extract(state,'$.owner.actor_id') AS owner FROM "+table+" WHERE tenant=? AND id=?",tenantA,string(id)))[0]?.owner,"native-viewer@example.test");
         checkpoint("SK-07 signed coordinator "+method+" exact record, D1 and reload");
         await flushHeaderReads();
         await coordinatorPage.close();
       }
     } finally {await flushHeaderReads();await coordinatorContext.close();}
     await navigate("team","Команда и распределение работы");
     await coordinationRow.getByRole("button",{name:"Полномочия координатора",exact:true}).click();
     await coordinatorForm.getByLabel("Сотрудник-координатор",{exact:true}).selectOption("native-viewer@example.test");
     await coordinatorForm.getByLabel("Действие с полномочиями",{exact:true}).selectOption("revoke");
     await mutation(coordinatorForm.getByRole("button",{name:"Сохранить полномочия координатора",exact:true}),MemberService.method.updateTeam);
     await expect(coordinationRow.getByText(/Координатор очереди/)).toHaveCount(0);
     checkpoint("SK-07 shared Team coordinator, signed viewer distributes Task and Deal, reload and revoke");

   }

   if(features.includes("native-ci")){
     const emailViewer=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC"});
     const emailForeign=await browser.newContext({extraHTTPHeaders:tenantBHeaders,timezoneId:"UTC"});
     watch(emailViewer);watch(emailForeign);
     try{
       await verifyBrowserEmail({page,viewerPage:await emailViewer.newPage(),foreignPage:await emailForeign.newPage(),
         base,tenantA,sql,adminIdentity,runId,navigate,reloadDocument,assertMutation,checkpoint});
       await verifyBrowserExternalCalendar({page,viewerPage:await emailViewer.newPage(),foreignPage:await emailForeign.newPage(),
         base,tenantA,sql,navigate,reloadDocument,assertMutation,checkpoint});
       await verifyBrowserWebChat({page,viewerPage:await emailViewer.newPage(),foreignPage:await emailForeign.newPage(),
         base,tenantA,sql,navigate,reloadDocument,assertMutation,checkpoint});
       await verifyBrowserPhoneChannels({page,viewerPage:await emailViewer.newPage(),foreignPage:await emailForeign.newPage(),
         base,tenantA,sql,navigate,reloadDocument,assertMutation,checkpoint});
       await verifyBrowserCommunicationPreferences({page,viewerPage:await emailViewer.newPage(),foreignPage:await emailForeign.newPage(),
         base,tenantA,partyId,sql,navigate,reloadDocument,assertMutation,checkpoint});
       // Run the mutable W10 workspace scenario after the frozen communication scenarios.
       await navigate("admin-studio","Администрирование");
       const pipelineHistoryAudit=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
       await page.getByRole("button",{name:"Просмотреть воронки",exact:true}).click();
       await page.getByLabel("Опубликованная воронка",{exact:true}).selectOption(clonedPipelineId);
       const publishedPipeline=page.getByRole("region",{name:"Версия воронки 2",exact:true});
       await expect(publishedPipeline).toContainText("Independent stage");
       const publicationList=page.getByRole("region",{name:"История публикаций воронки"});
       await expect(publicationList.getByRole("button",{name:"Версия 2 · Browser Cloned Pipeline "+runId,exact:true})).toBeVisible();
       await publicationList.getByRole("button",{name:"Версия 1 · Browser Cloned Pipeline "+runId,exact:true}).click();
       const originalPipeline=page.getByRole("region",{name:"Версия воронки 1",exact:true});
       await expect(originalPipeline).toContainText("Первичный контакт");
       await expect(originalPipeline).toContainText("Confirm budget");
       await expect(originalPipeline).not.toContainText("Independent stage");
       await expect(publishedPipeline).toContainText("Independent stage");
       await page.getByRole("button",{name:"Закрыть воронки",exact:true}).click();
       assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),pipelineHistoryAudit);
       checkpoint("W10 Admin Studio exact Sales pipeline editions, original stage rules and no read audit");
       await page.getByRole("button",{name:"Просмотреть представления",exact:true}).click();
       await page.getByLabel("Опубликованное представление",{exact:true}).selectOption(viewId);
       const publishedView=page.getByRole("region",{name:"Версия представления 3",exact:true});
       await expect(publishedView).toContainText("Browser Won View "+runId);
       await expect(publishedView).toContainText("архив");
       await expect(page.getByRole("link",{name:"Открыть действующее представление",exact:true})).toHaveCount(0);
       await page.getByLabel("Номер версии представления",{exact:true}).fill("1");
       await page.getByRole("button",{name:"Прочитать версию представления",exact:true}).click();
       const originalView=page.getByRole("region",{name:"Версия представления 1",exact:true});
       await expect(originalView).toContainText(savedViewName);
       await expect(originalView).not.toContainText("архив");
       await expect(publishedView).toContainText("архив");
       await page.getByRole("button",{name:"Закрыть представления",exact:true}).click();
       assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),pipelineHistoryAudit);
       checkpoint("W10 Admin Studio exact archived Sales view and original published filter revision");
       const workspaceForm=page.getByRole("form",{name:"Черновик настроек"});
       await workspaceForm.getByLabel("Название рабочей области").fill("CRM "+runId);
       await workspaceForm.getByLabel("Формат дат").selectOption("pl-PL");
       await workspaceForm.getByLabel("Часовой пояс отображения").selectOption("Europe/Warsaw");
       await workspaceForm.getByLabel("Представление журнала процессов").selectOption("pending");
       await workspaceForm.getByRole("button",{name:"Поднять раздел Коммерческие данные",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Поднять раздел Коммерческие данные",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Поднять раздел Сделки и задачи",exact:true}).click();
       await workspaceForm.getByLabel("Свернуть пустой раздел Сделки и задачи",{exact:true}).check();
       await workspaceForm.getByRole("button",{name:"Опустить поле Название клиента",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Опустить поле Название клиента",exact:true}).click();
       await workspaceForm.getByLabel("Подсказка: Название клиента",{exact:true}).fill("Введите полное название");
       await workspaceForm.getByRole("button",{name:"Добавить общий список",exact:true}).click();
       await workspaceForm.getByLabel("Ключ общего списка 1").fill("active");
       await workspaceForm.getByLabel("Название общего списка клиентов 1").fill("Клиенты Wave 10");
       await workspaceForm.getByLabel("Поиск общего списка клиентов 1").fill(accountId);
       await workspaceForm.getByLabel("Статус общего списка клиентов 1").selectOption("1");
       await workspaceForm.getByRole("button",{name:"Добавить общий список",exact:true}).click();
       await workspaceForm.getByLabel("Ключ общего списка 2").fill("inactive");
       await workspaceForm.getByLabel("Название общего списка клиентов 2").fill("Неактивные Wave 10");
       await workspaceForm.getByLabel("Поиск общего списка клиентов 2").fill(accountId);
       await workspaceForm.getByLabel("Статус общего списка клиентов 2").selectOption("2");
       await workspaceForm.getByRole("button",{name:"Поднять список 2",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Добавить атрибут",exact:true}).click();
       await workspaceForm.getByLabel("Ключ атрибута 1").fill("customer_score");
       await workspaceForm.getByLabel("Название атрибута 1").fill("Оценка клиента");
       await workspaceForm.getByLabel("Тип атрибута 1").selectOption("2");
       await workspaceForm.getByLabel("Минимум атрибута 1").fill("0");
       await workspaceForm.getByLabel("Максимум атрибута 1").fill("100");
       await workspaceForm.getByRole("button",{name:"Добавить атрибут",exact:true}).click();
       await workspaceForm.getByLabel("Ключ атрибута 2").fill("double_score");
       await workspaceForm.getByLabel("Название атрибута 2").fill("Удвоенная оценка");
       await workspaceForm.getByLabel("Тип атрибута 2").selectOption("2");
       await workspaceForm.getByLabel("Расчёт атрибута 2").selectOption("1");
       await workspaceForm.getByLabel("Левый операнд 2").selectOption("customer_score");
       await workspaceForm.getByLabel("Правый операнд 2").selectOption("customer_score");
       await workspaceForm.getByLabel("Название текстового поля процесса").fill("Kod procesu");
       await workspaceForm.getByLabel("Максимальная длина текста (символов)").fill("10");
       await workspaceForm.getByLabel("Название числового поля процесса").fill("Minuty");
       await workspaceForm.getByLabel("Минимальное число (включительно)").fill("0");
       await workspaceForm.getByLabel("Максимальное число (включительно)").fill("120");
       await workspaceForm.getByLabel("Профиль навигации").selectOption("service");
       await workspaceForm.getByLabel("Стартовый раздел").selectOption("service");
       const beforeWorkspace=await sql("SELECT COUNT(*) n FROM crm_access_workspace_versions WHERE tenant=?",tenantA);
       checkpoint("W10 workspace plain typed draft edited with sections, forms, lists and schema");
       const workspacePreviewResponse=page.waitForResponse(response=>matchesRpcPath(response,fixtureRpcPath(MemberService.method.previewWorkspaceSettings))&&response.request().method()==="POST");
       await workspaceForm.getByRole("button",{name:"Проверить влияние",exact:true}).click();
       assert.equal((await workspacePreviewResponse).status(),200);
       await expect(workspaceForm.getByRole("status")).toContainText("Проверено без записи");
       checkpoint("W10 workspace edited draft reached signed Rust preview");
       assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_access_workspace_versions WHERE tenant=?",tenantA),beforeWorkspace);
       await mutation(workspaceForm.getByRole("button",{name:"Опубликовать настройки",exact:true}),MemberService.method.publishWorkspaceSettings);
       await reloadDocument();
       await expect(page.getByRole("region",{name:"Настройки рабочей области"})).toContainText("CRM "+runId);
       await expect(page.locator("[data-workspace-locale]")).toHaveAttribute("data-workspace-locale","pl-PL");
       await expect(workspaceForm.getByLabel("Максимальная длина текста (символов)")).toHaveValue("10");
       await expect(workspaceForm.getByLabel("Минимальное число (включительно)")).toHaveValue("0");
       await expect(workspaceForm.getByLabel("Максимальное число (включительно)")).toHaveValue("120");
       await expect(page.locator("[data-workspace-timezone]")).toHaveAttribute("data-workspace-timezone","Europe/Warsaw");
       await expect(workspaceForm.getByLabel("Свернуть пустой раздел Сделки и задачи",{exact:true})).toBeChecked();
       await expect(workspaceForm.getByLabel("Ключ атрибута 1")).toHaveValue("customer_score");
       await expect(workspaceForm.getByLabel("Максимум атрибута 1")).toHaveValue("100");
       const sourceDigest=await page.locator("[data-workspace-content-digest]").getAttribute("data-workspace-content-digest");
       assert.match(sourceDigest??"",/^[0-9a-f]{64}$/);
       const profileDownload=page.waitForEvent("download");
       await page.getByRole("button",{name:"Скачать текущие настройки",exact:true}).click();
       const downloadedProfile=await profileDownload;
       assert.equal(await downloadedProfile.failure(),null);
       const profileBytes=await readFile(await downloadedProfile.path());
       const beforeProfile=await sql("SELECT COUNT(*) n FROM crm_access_workspace_versions WHERE tenant=?",tenantA);
       await page.getByLabel("Пакет настроек",{exact:true}).setInputFiles({name:"workspace.json",mimeType:"application/json",buffer:profileBytes});
       await expect(page.locator("[data-workspace-profile-digest]")).toHaveAttribute("data-workspace-profile-digest",sourceDigest!);
       await workspaceForm.getByRole("button",{name:"Проверить влияние",exact:true}).click();
       await expect(workspaceForm.locator("[data-workspace-preview-digest]")).toHaveAttribute("data-workspace-preview-digest",sourceDigest!);
       assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_access_workspace_versions WHERE tenant=?",tenantA),beforeProfile);
       checkpoint("W10 typed published workspace profile export/import exact digest, no preview writes");
       const layoutVersion=String((await sql("SELECT MAX(version) AS version FROM crm_access_workspace_versions WHERE tenant=?",tenantA))[0]?.version);
       const layoutViewer=await emailViewer.newPage();
       try{
         await layoutViewer.goto(base+"/#accounts/"+encodeURIComponent(accountId));
         const layout=layoutViewer.locator("[data-account-layout]");
         await expect(layout).toBeVisible();
         await expect(layout).toHaveAttribute("data-account-layout-version",layoutVersion);
         const sections=layout.locator(":scope > [data-account-related-section]");
         const order=()=>sections.evaluateAll(items=>items.map(item=>item.getAttribute("data-account-related-section")));
         assert.deepEqual(await order(),["commercial","work","relations","timeline"]);
         await expect(layout.getByRole("heading",{name:"Контакты",exact:true})).toBeVisible();
         await expect(layout.getByRole("heading",{name:"Сделки",exact:true})).toBeVisible();
         await expect(layout.locator('[data-account-related-section="work"] details')).toHaveAttribute("open","");
         await layoutViewer.reload();
         await expect(layout).toHaveAttribute("data-account-layout-version",layoutVersion);
         assert.deepEqual(await order(),["commercial","work","relations","timeline"]);
         // Separate Account created through the original Party -> Account path.
         const emptyWork=()=>sql("SELECT (SELECT COUNT(*) FROM crm_sales_deal_records WHERE tenant=? AND account_id=?) deals,(SELECT COUNT(*) FROM crm_activity_task_records WHERE tenant=? AND account_id=?) tasks",tenantA,linkedAccountId,tenantA,linkedAccountId);
         assert.deepEqual(await emptyWork(),[{deals:0,tasks:0}]);
         const beforeLayoutRead=await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA);
         await layoutViewer.goto(base+"/#accounts/"+encodeURIComponent(linkedAccountId));
         await expect(layout).toHaveAttribute("data-account-layout-version",layoutVersion);
         const work=layout.locator('[data-account-related-section="work"] details');
         const summary=work.locator("summary");
         await expect(summary).toHaveText("Сделки и задачи · Нет записей");
         await expect(work).not.toHaveAttribute("open","");
         await summary.focus();await summary.press("Enter");
         await expect(work).toHaveAttribute("open","");
         await expect(work.getByRole("link",{name:"Все сделки клиента",exact:true})).toBeVisible();
         await expect(work.getByRole("link",{name:"Все задачи клиента",exact:true})).toBeVisible();
         await layoutViewer.reload();
         await expect(work).not.toHaveAttribute("open","");
         await layoutViewer.goto(base+"/#accounts");
         await layoutViewer.getByLabel("Поиск клиентов",{exact:true}).fill(linkedAccountId);
         await layoutViewer.getByLabel("Поиск клиентов",{exact:true}).press("Enter");
         const emptyCard=layoutViewer.locator("section").filter({has:layoutViewer.getByRole("heading",{name:"Browser Party Account "+runId,level:2,exact:true})});
         await emptyCard.getByRole("button",{name:"Открыть карточку",exact:true}).click();
         const inlineLayout=emptyCard.locator("[data-account-layout]");
         await expect(inlineLayout).toHaveAttribute("data-account-layout-version",layoutVersion);
         assert.deepEqual(await inlineLayout.locator(":scope > [data-account-related-section]").evaluateAll(items=>items.map(item=>item.getAttribute("data-account-related-section"))),["commercial","work","relations","timeline"]);
         await expect(inlineLayout.locator('[data-account-related-section="work"] summary')).toHaveText("Сделки и задачи · Нет записей");
         await expect(inlineLayout.locator('[data-account-related-section="work"] details')).not.toHaveAttribute("open","");
         assert.deepEqual(await emptyWork(),[{deals:0,tasks:0}]);
         assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=?",tenantA),beforeLayoutRead);
       }finally{await layoutViewer.close();}
       checkpoint("W10 tenant-published Account related-section order and revision in Viewer after reload");
       const formPage=await page.context().newPage();
       try{
         await formPage.goto(base+"/#accounts");
         await formPage.getByRole("button",{name:"Создать клиента",exact:true}).click();
         const createForm=formPage.locator('[data-account-form="create"]');
         await expect(createForm).toHaveAttribute("data-account-form-version",layoutVersion);
         assert.deepEqual(await createForm.locator("[data-account-form-field]").evaluateAll(items=>items.map(item=>item.getAttribute("data-account-form-field"))),["2","1"]);
         await expect(createForm.getByText("Введите полное название",{exact:true})).toBeVisible();
         await expect(createForm.getByLabel("Название клиента",{exact:true})).toHaveAttribute("required","");
         await expect(createForm.getByLabel("Оценка клиента",{exact:true})).toBeVisible();
         await createForm.getByRole("button",{name:"Отмена",exact:true}).click();
         await formPage.goto(base+"/#accounts/"+encodeURIComponent(accountId));
         await formPage.getByRole("button",{name:"Редактировать",exact:true}).click();
         const editForm=formPage.locator('[data-account-form="edit"]');
         await expect(editForm).toHaveAttribute("data-account-form-version",layoutVersion);
         assert.deepEqual(await editForm.locator("[data-account-form-field]").evaluateAll(items=>items.map(item=>item.getAttribute("data-account-form-field"))),["3","1"]);
         await expect(editForm.getByText("Введите полное название",{exact:true})).toBeVisible();
         await expect(editForm.getByLabel("Название клиента",{exact:true})).toHaveAttribute("required","");
         await editForm.getByRole("button",{name:"Отмена",exact:true}).click();
         await formPage.goto(base+"/#accounts/"+encodeURIComponent(linkedAccountId));
         await formPage.getByRole("button",{name:"Редактировать",exact:true}).click();
         const score=editForm.getByLabel("Оценка клиента",{exact:true});
         await expect(score).toBeVisible();
         const beforeFields=await sql("SELECT version FROM crm_account_records WHERE tenant=? AND id=?",tenantA,linkedAccountId);
         await expect(editForm.getByText("Удвоенная оценка: рассчитывается сервером при сохранении",{exact:true})).toBeVisible();
         await score.fill("21");
         const savedFields=formPage.waitForResponse(response=>matchesRpcPath(response,fixtureRpcPath(AccountService.method.updateAccount))&&response.request().method()==="POST");
         await editForm.getByRole("button",{name:"Сохранить клиента",exact:true}).click();
         assert.equal((await savedFields).status(),200);
         await formPage.reload();
         const storedFields=formPage.locator("[data-account-fields-version]");
         await expect(storedFields).toHaveAttribute("data-account-fields-version",layoutVersion);
         await expect(storedFields).toContainText("Оценка клиента");
         await expect(storedFields.locator("dd")).toHaveText(["21","42"]);
         await expect(storedFields).toContainText("Удвоенная оценка");
         const afterFields=await sql("SELECT version,json_extract(state,'$.fields.workspace_version') schema_version,json_extract(state,'$.fields.values[0].value.value') score,json_extract(state,'$.fields.values[1].value.value') calculated FROM crm_account_records WHERE tenant=? AND id=?",tenantA,linkedAccountId);
         assert.deepEqual(afterFields,[{version:Number(beforeFields[0]?.version)+1,schema_version:Number(layoutVersion),score:21,calculated:42}]);
         checkpoint("W10 original Account typed attribute saved with exact publication and field-only version, reload");
       }finally{await formPage.close();}
       checkpoint("W10 published original Account create/edit forms with required fields and revision");
       const savedViewPage=await emailViewer.newPage();
       const foreignViewPage=await emailForeign.newPage();
       try{
         await savedViewPage.goto(base+"/#accounts");
         const sharedView=savedViewPage.locator("[data-account-saved-view-version]");
         await expect(sharedView).toHaveAttribute("data-account-saved-view-version",layoutVersion);
         await expect(sharedView.getByRole("button")).toHaveText(["Неактивные Wave 10","Клиенты Wave 10"]);
         await sharedView.getByRole("button",{name:"Неактивные Wave 10",exact:true}).click();
         await expect(savedViewPage.getByLabel("Статус клиента",{exact:true})).toHaveValue("2");
         await expect(savedViewPage.getByRole("heading",{name:"Browser Account "+runId,exact:true})).toHaveCount(0);
         await sharedView.getByRole("button",{name:"Клиенты Wave 10",exact:true}).click();
         await expect(savedViewPage.getByLabel("Поиск клиентов",{exact:true})).toHaveValue(accountId);
         await expect(savedViewPage.getByLabel("Статус клиента",{exact:true})).toHaveValue("1");
         await expect(savedViewPage.getByRole("heading",{name:"Browser Account "+runId,exact:true})).toBeVisible();
         await savedViewPage.reload();
         await expect(savedViewPage.getByLabel("Поиск клиентов",{exact:true})).toHaveValue(accountId);
         await savedViewPage.getByLabel("Статус клиента",{exact:true}).selectOption("2");
         await expect(savedViewPage.getByRole("heading",{name:"Browser Account "+runId,exact:true})).toHaveCount(0);
         await foreignViewPage.goto(base+"/#accounts");
         await expect(foreignViewPage.getByRole("heading",{name:"Клиенты",exact:true})).toBeVisible();
         await expect(foreignViewPage.getByRole("button",{name:"Клиенты Wave 10",exact:true})).toHaveCount(0);
         await expect(foreignViewPage.getByRole("button",{name:"Неактивные Wave 10",exact:true})).toHaveCount(0);
       }finally{await savedViewPage.close();await foreignViewPage.close();}
       checkpoint("W10 published shared Account filter uses original ListAccounts, Viewer reload and tenant isolation");
       const workspaceDate=page.locator("[data-workspace-date-example]");
       const expectedWorkspaceDate=await workspaceDate.evaluate(el=>new Date(el.getAttribute("datetime")??"").toLocaleString("pl-PL",{timeZone:"Europe/Warsaw"}));
       await expect(workspaceDate).toHaveText(expectedWorkspaceDate);
       const workspaceNav=page.getByRole("navigation",{name:"Primary navigation"});
       await expect(workspaceNav.getByRole("link").nth(1)).toHaveAttribute("href","#service");
       await expect(workspaceNav.getByRole("link",{name:"Администрирование"})).toBeVisible();
       const permissions=page.getByRole("region",{name:"Действующие полномочия"});
       await permissions.getByLabel("Сервис",{exact:true}).selectOption("crm.access.v2.MemberService");
       await permissions.getByLabel("Тип полномочия").selectOption("3");
       await expect(permissions.getByRole("list",{name:"Штатные операции"})).toContainText("PublishWorkspaceSettings");
       await expect(permissions.getByRole("list",{name:"Штатные операции"})).not.toContainText("GetWorkspaceSettings");
       const adminAudit=page.getByRole("region",{name:"Журнал администрирования"});
       await adminAudit.getByLabel("Область журнала").selectOption("1");
       await expect(adminAudit.getByRole("list",{name:"Подтверждённые операции"})).toContainText("Публикация настроек");
       const exactAudit=await sql("SELECT id,created_at,subject_id FROM crm_audit WHERE tenant_id=? AND action='access.workspace.publish' ORDER BY created_at DESC,id DESC LIMIT 1",tenantA);
       assert.ok(exactAudit[0]?.id);
       await adminAudit.getByLabel("ID операции или запроса").fill(String(exactAudit[0]?.id));
       await adminAudit.getByRole("button",{name:"Найти операцию",exact:true}).click();
       await expect(adminAudit.getByRole("list",{name:"Подтверждённые операции"}).getByRole("listitem")).toHaveCount(1);
       await expect(adminAudit.getByRole("list",{name:"Подтверждённые операции"})).toContainText(String(exactAudit[0]?.id));
       const auditTime=adminAudit.getByRole("list",{name:"Подтверждённые операции"}).locator("time");
       await expect(auditTime).toHaveAttribute("title",String(exactAudit[0]?.created_at));
       const localizedAuditTime=await auditTime.evaluate(el=>new Date(el.getAttribute("datetime")??"").toLocaleString("pl-PL",{timeZone:"UTC"})+" UTC");
       await expect(auditTime).toHaveText(localizedAuditTime);
       const auditSubject=String(exactAudit[0]?.subject_id);
       await adminAudit.getByRole("button",{name:"История объекта",exact:true}).click();
       await expect(adminAudit.getByLabel("ID объекта журнала")).toHaveValue(auditSubject);
       await expect(adminAudit.getByLabel("ID операции или запроса")).toHaveValue("");
       await expect(adminAudit.getByRole("list",{name:"Подтверждённые операции"})).toContainText(String(exactAudit[0]?.id));
       await adminAudit.getByLabel("ID объекта журнала").fill("missing-"+runId);
       await adminAudit.getByRole("button",{name:"Найти операцию",exact:true}).click();
       await expect(adminAudit.getByText("Нет операций в выбранной области.",{exact:true})).toBeVisible();
       await adminAudit.getByRole("button",{name:"Сбросить поиск",exact:true}).click();
       const publishedList=page.getByRole("list",{name:"Опубликованные версии"});
       await expect(publishedList).toContainText("CRM "+runId);
       const publishedBeforeRead=await sql("SELECT COUNT(*) n FROM crm_access_workspace_versions WHERE tenant=?",tenantA);
       await publishedList.getByRole("button").first().click();
       await expect(page.getByRole("button",{name:"Восстановить в черновике"})).toBeVisible();
       const workspaceDiff=page.getByRole("region",{name:"Сравнение версий настроек",exact:true});
       await expect(workspaceDiff).toContainText("Настройки совпадают.");
       await page.getByLabel("Версия настроек",{exact:true}).fill("0");
       await page.getByRole("button",{name:"Открыть версию",exact:true}).click();
       await expect(workspaceDiff).toContainText("Версия 0 → текущая");
       await expect(workspaceDiff).toContainText("CRM → CRM "+runId);
       await expect(workspaceDiff).toContainText("ru-RU → pl-PL");
       await expect(workspaceDiff).toContainText("Часовой пояс браузера → Europe/Warsaw");
       await expect(workspaceDiff).toContainText("Все запуски → Незавершённые");
       await expect(workspaceDiff).toContainText("Выключено → Kod procesu");
       await expect(workspaceDiff).toContainText("240 (по умолчанию) → 10");
       await expect(workspaceDiff).toContainText("Выключено → Minuty");
       await expect(workspaceDiff).toContainText("0 (по умолчанию) → 0");
       await expect(workspaceDiff).toContainText("1 000 000 (по умолчанию) → 120");
       await expect(workspaceDiff).toContainText("Клиенты → Обращения");
       await expect(workspaceDiff).toContainText("Стандартный → Сервис");
       await page.getByRole("button",{name:"Восстановить в черновике"}).click();
       await expect(workspaceForm.getByLabel("Название числового поля процесса")).toHaveValue("");
       await workspaceForm.getByLabel("Название числового поля процесса").fill("Trial number");
       await expect(workspaceForm.getByLabel("Минимальное число (включительно)")).toHaveValue("");
       await expect(workspaceForm.getByLabel("Максимальное число (включительно)")).toHaveValue("");
       await publishedList.getByRole("button").first().click();
       await page.getByRole("button",{name:"Восстановить в черновике"}).click();
       await expect(workspaceForm.getByLabel("Минимальное число (включительно)")).toHaveValue("0");
       await expect(workspaceForm.getByLabel("Максимальное число (включительно)")).toHaveValue("120");
       assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_access_workspace_versions WHERE tenant=?",tenantA),publishedBeforeRead);
       const workspaceViewer=await emailViewer.newPage();
       await workspaceViewer.goto(base+"/");
       await expect(workspaceViewer.locator("[data-crm-route-kind]")).toHaveAttribute("data-crm-route-kind","section");
       await expect(workspaceViewer.getByRole("navigation",{name:"Primary navigation"}).getByRole("link",{name:"Обращения",exact:true})).toHaveAttribute("aria-current","page");
       await workspaceViewer.goto(base+"/#admin-studio");
       await expect(workspaceViewer.getByRole("region",{name:"Настройки рабочей области"})).toContainText("CRM "+runId);
       await expect(workspaceViewer.locator("[data-workspace-locale]")).toHaveAttribute("data-workspace-locale","pl-PL");
       await expect(workspaceViewer.locator("[data-workspace-timezone]")).toHaveAttribute("data-workspace-timezone","Europe/Warsaw");
       await expect(workspaceViewer.getByRole("form",{name:"Черновик настроек"})).toHaveCount(0);
       await expect(workspaceViewer.getByRole("region",{name:"Журнал администрирования"})).toHaveCount(0);
       await expect(workspaceViewer.getByRole("region",{name:"Действующие полномочия"})).toHaveCount(0);
       await expect(workspaceViewer.getByRole("list",{name:"Опубликованные версии"})).toContainText("CRM "+runId);
       await workspaceViewer.getByRole("list",{name:"Опубликованные версии"}).getByRole("button").first().click();
       await expect(workspaceViewer.getByRole("button",{name:"Восстановить в черновике"})).toHaveCount(0);
       await workspaceViewer.goto(base+"/#automation");
       await expect(workspaceViewer.getByLabel("Stan uruchomienia",{exact:true})).toHaveValue("1");
       await workspaceViewer.getByLabel("Stan uruchomienia",{exact:true}).selectOption("0");
       await expect(workspaceViewer.getByLabel("Stan uruchomienia",{exact:true})).toHaveValue("0");
       await workspaceViewer.reload();
       await expect(workspaceViewer.getByLabel("Stan uruchomienia",{exact:true})).toHaveValue("1");
       await workspaceViewer.close();
       await navigate("automation","Automatyzacja");
       const localizedGraph=page.getByRole("region",{name:"Schemat procesu",exact:true});
       await expect(localizedGraph.getByRole("button",{name:"Dodaj gałąź warunków",exact:true})).toBeVisible();
       await localizedGraph.getByRole("button",{name:"Dodaj gałąź warunków",exact:true}).click();
       await expect(localizedGraph.getByRole("list",{name:"Warunki gałęzi 1",exact:true})).toContainText("Klient · Równe");
       const localizedHistory=page.getByRole("region",{name:"Historia automatyzacji",exact:true});
       await expect(localizedHistory.getByRole("heading",{name:"Uruchomienia",exact:true})).toBeVisible();
       await expect(localizedHistory.getByLabel("Stan uruchomienia",{exact:true})).toHaveValue("1");
       await expect(localizedHistory.getByRole("button",{name:"Odśwież historię",exact:true})).toBeVisible();
       const localizedEditor=page.getByRole("form",{name:"Nowa reguła",exact:true});
       await expect(localizedEditor.getByLabel("Tytuł nowego zadania",{exact:true})).toBeVisible();
       await expect(localizedEditor.getByLabel("Zdarzenie uruchamiające",{exact:true})).toBeVisible();
       await expect(localizedEditor.getByRole("group",{name:"Grupa 1",exact:true}).getByLabel("Fakt",{exact:true})).toBeVisible();
       await expect(localizedEditor.getByRole("button",{name:"Opublikuj regułę",exact:true})).toBeVisible();
       // The automation scenario runs later. Publish a disabled, isolated
       // fixture in this scenario instead of assuming another test's rule.
       await localizedEditor.getByRole("group",{name:"Grupa 1",exact:true}).getByRole("button",{name:"Usuń warunek",exact:true}).click();
       const localizedRuleTitle="W10 locale rule "+runId;
       await localizedEditor.getByLabel("Tytuł nowego zadania",{exact:true}).fill(localizedRuleTitle);
       await expect(localizedEditor.getByText("Tekst do 10 znaków.",{exact:true})).toBeVisible();
       await localizedEditor.getByLabel("Kod procesu",{exact:true}).fill("BROWSER-42");
       await localizedEditor.getByLabel("Minuty",{exact:true}).fill("0");
       await localizedEditor.getByLabel("Przypisz pracownikowi lub zespołowi",{exact:true}).selectOption("native-viewer@example.test");
       await expect(localizedEditor.getByLabel("Aktywuj regułę",{exact:true})).not.toBeChecked();
       const validationButton=localizedEditor.getByRole("button",{name:"Sprawdź strukturę i zależności",exact:true});
       const validationWritesBefore=await sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_rules WHERE tenant=?) rules,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) audit",tenantA,tenantA);
       const invalidReminder=localizedEditor.getByLabel("Przypomnienie po rozpoczęciu tworzenia zadania (sekundy; 0 — brak)",{exact:true});
       const originalReminder=await invalidReminder.inputValue();
       await invalidReminder.fill("31536001");
       const invalidPreviewResponse=page.waitForResponse(response=>matchesRpcPath(response,fixtureRpcPath(AutomationService.method.previewAutomationDraft))&&response.request().method()==="POST");
       await validationButton.focus();
       await validationButton.press("Enter");
       const invalidPreview=await invalidPreviewResponse;
       assert.equal(invalidPreview.status(),400);
       const invalidPreviewId=invalidPreview.headers()["x-request-id"]??"";
       assert.match(invalidPreviewId,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
       await expect(localizedEditor.getByRole("alert")).toContainText("Sprawdź terminy, przypomnienie, limity prób i wykonawcę reguły.");
       await expect(localizedEditor.getByRole("alert")).toContainText(invalidPreviewId);
       checkpoint("W10 automation rejected preview localized from correlated Rust detail");
       assert.deepEqual(await sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_rules WHERE tenant=?) rules,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) audit",tenantA,tenantA),validationWritesBefore);
       await invalidReminder.fill(originalReminder);
       await validationButton.focus();
       await validationButton.press("Enter");
       const localizedValidation=localizedEditor.getByRole("status",{name:"Wynik weryfikacji struktury",exact:true});
       await expect(localizedValidation.getByText("Sprawdzono bez zapisu: wersja 1.",{exact:true})).toBeVisible();
       await expect(localizedValidation.getByText(/Grupy warunków: 0 · Oczekiwanie: 0 s\./)).toBeVisible();
       assert.deepEqual(await sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_rules WHERE tenant=?) rules,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) audit",tenantA,tenantA),validationWritesBefore);
       await mutation(localizedEditor.getByRole("button",{name:"Opublikuj regułę",exact:true}),AutomationService.method.putAutomationRule);
       const localizedRuleRows=await sql("SELECT id,version,enabled,process_metadata_json FROM crm_activity_automation_rules WHERE tenant=? AND task_subject=?",tenantA,localizedRuleTitle);
       assert.equal(localizedRuleRows.length,1);
       assert.equal(localizedRuleRows[0]?.version,1);
       assert.equal(localizedRuleRows[0]?.enabled,0);
       const persistedMetadata=JSON.parse(String(localizedRuleRows[0]?.process_metadata_json));
       assert.equal(persistedMetadata.text_value,"BROWSER-42");
       assert.equal(persistedMetadata.number_value,0);
       const localizedRuleId=string(localizedRuleRows[0]?.id);
       const localizedRule=page.getByRole("region",{name:"Reguła "+localizedRuleId,exact:true});
       await reloadDocument();
       await expect(localizedRule).toContainText("Kod procesu: BROWSER-42");
       await expect(localizedRule).toContainText("Minuty: 0");
       await expect(localizedRule).toContainText("Pola procesu");
       await expect(localizedRule.getByRole("button",{name:"Edytuj",exact:true})).toBeVisible();
       await expect(page.getByRole("region",{name:"Wykonanie ręczne",exact:true}).getByLabel("ID istniejącej interakcji",{exact:true})).toBeVisible();
       await expect(page.getByRole("region",{name:"Zapisane wersje robocze",exact:true})).toBeVisible();
       const localizedSimulation=localizedRule.getByRole("button",{name:"Symulacja reguły",exact:true});
       await localizedSimulation.focus();
       await localizedSimulation.press("Enter");
       await expect(localizedRule.getByLabel("Interakcja do symulacji",{exact:true})).toBeVisible();
       await expect(localizedRule.getByRole("button",{name:"Sprawdź bez zapisu",exact:true})).toBeVisible();
       await localizedRule.getByRole("button",{name:"Porównaj wersje",exact:true}).click();
       await expect(localizedRule.getByLabel("Numer wersji do porównania",{exact:true})).toBeVisible();
       await expect(localizedRule.getByText("Ustawienia są zgodne.",{exact:true})).toBeVisible();
       await localizedRule.getByRole("button",{name:"Edytuj",exact:true}).click();
       const localizedEdit=page.getByRole("form",{name:"Edycja reguły",exact:true});
       await localizedEdit.getByLabel("Priorytet tworzonego zadania",{exact:true}).selectOption({label:"Niski priorytet"});
       await mutation(localizedEdit.getByRole("button",{name:"Zapisz nową wersję",exact:true}),AutomationService.method.putAutomationRule);
       await reloadDocument();
       const ruleProfileDownload=page.waitForEvent("download");
       await localizedRule.getByRole("button",{name:"Pobierz definicję reguły",exact:true}).click();
       const ruleProfileFile=await ruleProfileDownload;
       assert.equal(await ruleProfileFile.failure(),null);
       const ruleProfileBytes=await readFile(await ruleProfileFile.path());
       const ruleProfile=fromJsonString(AutomationMigrationProfileSchema,ruleProfileBytes.toString("utf8"));
       const profileRule=ruleProfile.sourceRule;
       assert.ok(profileRule);
       assert.equal(profileRule.ruleId,localizedRuleId);
       assert.equal(profileRule.version,2n);
       assert.match(profileRule.definitionDigest,/^[0-9a-f]{64}$/);
       const portableRule=page.getByRole("region",{name:"Przenoszenie definicji reguły",exact:true});
       const portableFile=portableRule.getByLabel("Plik definicji reguły",{exact:true});
       const portableBase=portableRule.getByLabel("Wersja publikacji w organizacji docelowej (0 — nowa reguła)",{exact:true});
       const portableValidate=portableRule.getByRole("button",{name:"Sprawdź dokładną definicję",exact:true});
       const portableCounts=()=>sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_rules WHERE tenant=?) rules,(SELECT COUNT(*) FROM crm_activity_automation_draft_versions WHERE tenant=?) drafts,(SELECT COUNT(*) FROM crm_activity_automation_runs WHERE tenant=?) runs,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) audit",tenantA,tenantA,tenantA,tenantA);
       const beforePortable=await portableCounts();
       const changedProfile=toJsonString(AutomationMigrationProfileSchema,{...ruleProfile,sourceRule:{...profileRule,taskSubject:profileRule.taskSubject+" changed"}});
       await portableFile.setInputFiles({name:"changed-rule.json",mimeType:"application/json",buffer:Buffer.from(changedProfile)});
       await portableBase.fill("2");
       const tamperedResponse=page.waitForResponse(response=>matchesRpcPath(response,fixtureRpcPath(AutomationService.method.previewAutomationDraft))&&response.request().method()==="POST");
       await portableValidate.click();
       assert.equal((await tamperedResponse).status(),400);
       await expect(portableRule.getByRole("alert")).toContainText("Treść definicji nie odpowiada zweryfikowanej sumie kontrolnej.");
       assert.deepEqual(await portableCounts(),beforePortable);
       await portableFile.setInputFiles({name:"rule.json",mimeType:"application/json",buffer:ruleProfileBytes});
       await expect(portableBase).toHaveValue("2");
       const exactRuleResponse=page.waitForResponse(response=>matchesRpcPath(response,fixtureRpcPath(AutomationService.method.previewAutomationDraft))&&response.request().method()==="POST");
       await portableValidate.click();
       assert.equal((await exactRuleResponse).status(),200);
       await expect(portableRule.locator("[data-automation-profile-digest]")).toHaveAttribute("data-automation-profile-digest",profileRule.definitionDigest);
       await expect(portableRule.getByRole("button",{name:"Zapisz zweryfikowaną definicję jako wersję roboczą",exact:true})).toBeVisible();
       assert.deepEqual(await portableCounts(),beforePortable);
       checkpoint("W10 actual rule download/import exact digest, tampered profile denied and preview read-only");
       await reloadDocument();
       await localizedRule.getByRole("button",{name:"Porównaj wersje",exact:true}).click();
       await expect(localizedRule.getByLabel("Numer wersji do porównania",{exact:true})).toHaveValue("1");
       await expect(localizedRule.getByText("Wysoki priorytet → Niski priorytet",{exact:true})).toBeVisible();
       await expect(localizedRule.getByText("Suma kontrolna definicji",{exact:true})).toBeVisible();
       await expect(localizedRule.getByText("Ustawienia są zgodne.",{exact:true})).toHaveCount(0);
       const localizedReuse=page.getByRole("form",{name:"Nowa reguła",exact:true});
       const reuseSummary=localizedReuse.getByText("Użyj ponownie opublikowanej grupy",{exact:true});
       await reuseSummary.focus();
       await reuseSummary.press("Enter");
       await localizedReuse.getByLabel("ID reguły źródłowej",{exact:true}).fill(localizedRuleId);
       const reuseBefore=await sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_rules WHERE tenant=?) rules,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) audit",tenantA,tenantA);
       await localizedReuse.getByRole("button",{name:"Wczytaj grupy",exact:true}).click();
       await expect(localizedReuse.getByText("Ta wersja nie zawiera grup.",{exact:true})).toBeVisible();
       assert.deepEqual(await sql("SELECT (SELECT COUNT(*) FROM crm_activity_automation_rules WHERE tenant=?) rules,(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) audit",tenantA,tenantA),reuseBefore);
       assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE tenant=? AND rule_id=?",tenantA,localizedRuleId))[0]?.n,0);
       await page.goto(base+"/#automation?"+new URLSearchParams({ruleId:localizedRuleId}));
       await expect(page.getByRole("region",{name:"Reguła "+localizedRuleId,exact:true})).toContainText("Kod procesu: BROWSER-42");
       await expect(page.getByRole("region",{name:"Reguły automatyzacji",exact:true}).locator('section[aria-label^="Reguła "]')).toHaveCount(1);
       await reloadDocument();
       await expect(page.getByRole("region",{name:"Reguła "+localizedRuleId,exact:true})).toContainText("Minuty: 0");
       await page.getByRole("link",{name:"Wszystkie reguły",exact:true}).click();
       const catalog=page.getByRole("region",{name:"Reguły automatyzacji",exact:true});
       await catalog.getByLabel("Szukaj ID lub nazwy reguły",{exact:true}).fill(localizedRuleId);
       await catalog.getByRole("button",{name:"Szukaj",exact:true}).click();
       await catalog.getByLabel("Stan reguły",{exact:true}).selectOption("2");
       await expect(catalog.locator('section[aria-label^="Reguła "]')).toHaveCount(1);
       await expect(catalog.getByRole("region",{name:"Reguła "+localizedRuleId,exact:true})).toContainText("Minuty: 0");
       await catalog.getByLabel("Stan reguły",{exact:true}).selectOption("1");
       await expect(catalog.getByText("Brak pasujących reguł",{exact:true})).toBeVisible();
       await expect(catalog.locator('section[aria-label^="Reguła "]')).toHaveCount(0);
       checkpoint("W10 localized published rule controls, exact rule link, filtered catalog and read-only revision comparison");
       await navigate("admin-studio","Администрирование");
       await workspaceForm.getByLabel("Представление журнала процессов").selectOption("reconcile");
       await workspaceForm.getByRole("button",{name:"Проверить влияние",exact:true}).click();
       await expect(workspaceForm.getByRole("status")).toContainText("Проверено без записи");
       await mutation(workspaceForm.getByRole("button",{name:"Опубликовать настройки",exact:true}),MemberService.method.publishWorkspaceSettings);
       const recoveryViewer=await emailViewer.newPage();
       try{
         await recoveryViewer.goto(base+"/#automation");
         const recoveryView=recoveryViewer.getByLabel("Kolejka odzyskiwania",{exact:true});
         await expect(recoveryView).toHaveValue("reconcile");
         await recoveryView.selectOption("all");
         await expect(recoveryView).toHaveValue("all");
         await recoveryViewer.reload();
         await expect(recoveryView).toHaveValue("reconcile");
       }finally{await recoveryViewer.close();}
       await workspaceForm.getByLabel("Исполнение автоматизации",{exact:true}).selectOption("paused");
       await workspaceForm.getByLabel("Формат дат").selectOption("en-GB");
       await workspaceForm.getByRole("button",{name:"Проверить влияние",exact:true}).click();
       await expect(workspaceForm.getByRole("status")).toContainText("Будет приостановлено");
       await mutation(workspaceForm.getByRole("button",{name:"Опубликовать настройки",exact:true}),MemberService.method.publishWorkspaceSettings);
       await reloadDocument();
       await expect(workspaceForm.getByLabel("Исполнение автоматизации",{exact:true})).toHaveValue("paused");
       const englishViewer=await emailViewer.newPage();
       try{
         await englishViewer.goto(base+"/#automation?"+new URLSearchParams({ruleId:localizedRuleId}));
         await expect(englishViewer.getByRole("heading",{name:"Automation",exact:true})).toBeVisible();
         const englishRule=englishViewer.getByRole("region",{name:"Rule "+localizedRuleId,exact:true});
         await expect(englishRule).toContainText("Process fields");
         await expect(englishRule).toContainText("Kod procesu: BROWSER-42");
         await expect(englishRule.getByRole("button",{name:"Edit",exact:true})).toHaveCount(0);
         await expect(englishViewer.getByRole("region",{name:"Manual execution",exact:true})).toHaveCount(0);
       }finally{await englishViewer.close();}
       checkpoint("W10 localized catalog and manual controls, Polish keyboard and English Viewer readback");
       await workspaceForm.getByLabel("Исполнение автоматизации",{exact:true}).selectOption("enabled");
       await page.setViewportSize({width:390,height:844});
       assert.ok(await page.getByRole("region",{name:"Настройки рабочей области"}).evaluate(el=>el.getBoundingClientRect().width<=innerWidth+1));
       await workspaceForm.getByLabel("Название рабочей области").fill("CRM");
       await workspaceForm.getByLabel("Формат дат").selectOption("ru-RU");
       await workspaceForm.getByLabel("Часовой пояс отображения").selectOption("");
       await workspaceForm.getByLabel("Представление журнала процессов").selectOption("");
       await workspaceForm.getByRole("button",{name:"Стандартный порядок карточки",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Стандартные формы клиента",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Удалить атрибут 2",exact:true}).click();
       await workspaceForm.getByRole("button",{name:"Удалить атрибут 1",exact:true}).click();
       await workspaceForm.getByLabel("Название текстового поля процесса").fill("");
       await workspaceForm.getByLabel("Название числового поля процесса").fill("");
       await workspaceForm.getByLabel("Профиль навигации").selectOption("standard");
       await workspaceForm.getByLabel("Стартовый раздел").selectOption("accounts");
       await workspaceForm.getByRole("button",{name:"Проверить влияние",exact:true}).click();
       await expect(workspaceForm.getByRole("status")).toContainText("Проверено без записи");
       await mutation(workspaceForm.getByRole("button",{name:"Опубликовать настройки",exact:true}),MemberService.method.publishWorkspaceSettings);
       await expect(page.locator("[data-workspace-locale]")).toHaveAttribute("data-workspace-locale","ru-RU");
       await expect(workspaceNav.getByRole("link").nth(1)).toHaveAttribute("href","#insights");
       await page.setViewportSize({width:1280,height:720});
       await reloadDocument();
       await expect(page.locator("[data-workspace-locale]")).toHaveAttribute("data-workspace-locale","ru-RU");
       await expect(page.locator("[data-workspace-timezone]")).toHaveAttribute("data-workspace-timezone","");
       await expect(workspaceNav.getByRole("link").nth(1)).toHaveAttribute("href","#insights");
       checkpoint("W10 workspace preview, publication, tenant viewer and mobile readback");
     }finally{await emailViewer.close();await emailForeign.close();}
   }
   await verifyBrowserMobile({page,directory,newPipelineId,navigate,reloadDocument,checkpoint});

   const automationScenario={page,sql,tenantA,dealId,laterCall,runId,navigate,adminIdentity,nativeCi:features.includes("native-ci"),
     reloadDocument,checkpoint,assertMutation,runScheduled};
   await verifyBrowserAutomation(automationScenario);

   browserServiceCase=await verifyBrowserServiceCases({page,sql,tenantA,partyId,accountId,adminIdentity,runId,
     navigate,reloadDocument,checkpoint,selectPagedPicker,assertMutation});
   await verifyBrowserServiceSla({page,sql,tenantA,caseId:browserServiceCase.caseId,checkpoint,reloadDocument,assertMutation});
   // The writer's Knowledge/Service fixtures are native-only, not published tenants.
   if(features.includes("native-ci")){
     const surveyId=await verifyBrowserServiceDepth({page,sql,tenantA,caseId:browserServiceCase.caseId,adminIdentity,checkpoint,reloadDocument,assertMutation});
     await verifyBrowserServiceAnalytics({page,sql,tenantA,caseId:browserServiceCase.caseId,surveyId,checkpoint,reloadDocument,assertMutation});
   }
   await navigate("parties?partyId="+encodeURIComponent(partyId),"Люди и организации");
   // The primary navigation also has an "Обращения" link. Assert the owner
   // card's link in main content, not the unfiltered navigation destination.
   const partyCaseLink=page.getByRole("main").getByRole("link",{name:"Обращения",exact:true});
   await expect(partyCaseLink).toHaveAttribute("href","#service?partyId="+encodeURIComponent(partyId));
   await partyCaseLink.click();
   await expect(page.getByRole("main").getByRole("heading",{name:browserServiceCase.subject,exact:true})).toBeVisible();
   await navigate("accounts/"+encodeURIComponent(accountId),"Карточка клиента");
   const accountCaseLink=page.getByRole("main").getByRole("link",{name:"Обращения клиента",exact:true});
   await expect(accountCaseLink).toHaveAttribute(
     "href","#service?partyId="+encodeURIComponent(partyId)+"&accountId="+encodeURIComponent(accountId));
   await accountCaseLink.click();
   await expect(page.getByRole("main").getByRole("heading",{name:browserServiceCase.subject,exact:true})).toBeVisible();
   checkpoint("Service Cases Party and Account cards link to scoped service routes");

   await navigate("leads","Лиды");
   const leadName="Browser referral "+runId;
   await page.getByRole("button",{name:"Новый лид",exact:true}).click();
   await selectPagedPicker(page,"Участник",partyId);
   await page.getByLabel("Тема интереса",{exact:true}).fill(leadName);
   const saveLead=()=>page.getByRole("button",{name:"Сохранить",exact:true});
   const leadCard=page.locator("section").filter({has:page.getByRole("heading",{name:leadName,exact:true})});
   await mutation(saveLead(),LeadService.method.createLead);
   await leadCard.getByRole("button",{name:"Квалифицировать",exact:true}).click();
   await page.getByLabel("Причина",{exact:true}).fill("Browser confirmed need");
   await page.getByLabel("Использовать оценку квалификации",{exact:true}).check();
   await page.getByLabel("Источник оценки",{exact:true}).fill("Browser discovery meeting");
   await page.getByRole("button",{name:"Рассчитать оценку",exact:true}).click();
   await expect(page.getByText(/недостаточно сведений/)).toBeVisible();
   await expect(saveLead()).toBeDisabled();
   await page.getByLabel("Потребность",{exact:true}).selectOption("yes");
   await page.getByLabel("Соответствие предложению",{exact:true}).selectOption("yes");
   await page.getByLabel("Бюджет",{exact:true}).selectOption("yes");
   await page.getByLabel("Срок",{exact:true}).selectOption("no");
   await expect(saveLead()).toBeDisabled();
   await page.getByRole("button",{name:"Рассчитать оценку",exact:true}).click();
   await expect(page.getByText(/75 \/ 100/)).toBeVisible();
   await expect(saveLead()).toBeEnabled();
   await mutation(saveLead(),LeadService.method.qualifyLead);
   await leadCard.getByRole("button",{name:"Создать сделку",exact:true}).click();
   await selectPagedPicker(page,"Клиент",accountId,"account");
   await page.getByLabel("Воронка",{exact:true}).selectOption(newPipelineId);
   const stageOptions=page.getByLabel("Этап",{exact:true}).locator("option");
   await expect(stageOptions.nth(1)).toBeAttached();
   const leadStage=await stageOptions.nth(1).getAttribute("value");
   assert.ok(leadStage);
   await page.getByLabel("Этап",{exact:true}).selectOption(leadStage);
   await mutation(saveLead(),LeadService.method.convertLead);
   await reloadDocument();
   await leadCard.getByRole("button",{name:"История лида",exact:true}).click();
   await expect(page.getByText("Квалифицирован — Browser confirmed need",{exact:true})).toBeVisible();
   await expect(leadCard.getByText(/75 \/ 100/)).toBeVisible();
   await expect(leadCard.getByText("Основание: Browser discovery meeting",{exact:true})).toBeVisible();
   checkpoint("W11A Lead staff assessment unknown, boundary 75, preview, persisted evidence after conversion and reload");
   await leadCard.getByRole("link",{name:"Открыть сделку",exact:true}).click();
   await page.getByRole("heading",{name:"Карточка сделки",exact:true}).waitFor();
   checkpoint("S0-03 Lead create, qualify, convert and history after reload");

   if(features.includes("native-ci")){
     // P322: independent original Sales pipeline, explicit row-by-row
     // checklist, one stale version, and one lost committed response.
     const pipelineId=crypto.randomUUID(),sourceId=crypto.randomUUID(),targetId=crypto.randomUUID(),itemId=crypto.randomUUID();
     const rpcHeaders={"content-type":"application/proto","connect-protocol-version":"1"};
     const createPipeline=DealService.method.createPipeline;
     const pipelineReply=await page.request.post(base+fixtureRpcPath(createPipeline),{headers:rpcHeaders,
       data:Buffer.from(encodeFixtureRpcInput(createPipeline,{pipelineId,name:"W10C bulk pipeline "+runId,
         stages:[{stageId:sourceId,name:"Bulk source",probabilityBasisPoints:1000,rules:{exitChecklist:[{itemId,label:"Проверено клиентом"}]}},
           {stageId:targetId,name:"Bulk target",probabilityBasisPoints:4000}],
         precondition:{idempotencyKey:crypto.randomUUID()}}))});
     await assertMutation(pipelineReply,createPipeline.name);
     const pipeline=decodeFixtureRpcOutput(createPipeline,new Uint8Array(await pipelineReply.body())).pipeline;
     assert.ok(pipeline);
     const source=pipeline.stages.find(stage=>stage.stageId===sourceId);
     assert.ok(source);
     const deals=["Lost","Stale","Confirmed"].map(label=>({dealId:crypto.randomUUID(),name:"W10C bulk deal "+label+" "+runId}));
     const [lost,stale,confirmed]=deals;
     assert.ok(lost&&stale&&confirmed);
     const create=DealService.method.createDeal;
     for(const deal of deals){
       const reply=await page.request.post(base+fixtureRpcPath(create),{headers:rpcHeaders,
         data:Buffer.from(encodeFixtureRpcInput(create,{...deal,accountId,stage:{pipelineId,stageId:sourceId,ordinal:source.ordinal},
           ...(deal.dealId===stale.dealId?{amount:{currencyCode:"PLN",minorUnits:12345n}}:{}),
           precondition:{idempotencyKey:crypto.randomUUID()}}))});
       await assertMutation(reply,create.name);
     }
     await page.setViewportSize({width:390,height:844});
     // The new pipeline was created outside the mounted Sales UI. The
     // deep link must read the current catalogue without a document reload.
     const catalogResponse=page.waitForResponse(response=>new URL(response.url()).pathname===fixtureRpcPath(DealService.method.listPipelines)&&response.request().method()==="POST");
     await navigate("sales?pipelineId="+encodeURIComponent(pipelineId),"Сделки");
     assert.equal((await catalogResponse).status(),200);
     await expect(page.getByLabel("Воронка продаж",{exact:true})).toHaveValue(pipelineId);
     await expect(page.getByRole("region",{name:"Kanban — этапы и сделки",exact:true})).toBeVisible();
     checkpoint("W10C bulk Sales deep link confirmed newly created pipeline without document reload");
     const group=page.getByRole("region",{name:"Массовое перемещение сделок"});
     const sortAudit=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
     const sourceCards=page.getByRole("region",{name:"Этап Bulk source",exact:true})
       .getByRole("heading",{name:/^W10C bulk deal /});
     const orderControl=page.getByLabel("Порядок сделок на странице",{exact:true});
     await page.getByRole("checkbox",{name:"Выбрать сделку "+lost.name,exact:true}).check();
     await orderControl.selectOption("nameAsc");
     await expect(sourceCards).toHaveText([confirmed.name,lost.name,stale.name]);
     await orderControl.selectOption("nameDesc");
     await expect(sourceCards).toHaveText([stale.name,lost.name,confirmed.name]);
     await expect(page.getByRole("checkbox",{name:"Выбрать сделку "+lost.name,exact:true})).toBeChecked();
     await expect(page.getByRole("checkbox",{name:"Выбрать сделку "+stale.name,exact:true})).not.toBeChecked();
     assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),sortAudit);
     for(const deal of [stale,confirmed])await page.getByRole("checkbox",{name:"Выбрать сделку "+deal.name,exact:true}).check();
     await group.getByLabel("Общий целевой этап",{exact:true}).selectOption(targetId);
     const preview=group.getByRole("region",{name:"Предварительный просмотр перемещения"});
     await expect(preview.getByRole("listitem")).toHaveCount(3);
     const submit=group.getByRole("button",{name:"Переместить выбранные сделки (3)",exact:true});
     await expect(submit).toBeDisabled();
     for(const deal of deals)await preview.getByRole("checkbox",{name:"Проверено клиентом — "+deal.name,exact:true}).check();
     await expect(submit).toBeEnabled();
     const update=DealService.method.updateDeal;
     const staleReply=await page.request.post(base+fixtureRpcPath(update),{headers:rpcHeaders,
       data:Buffer.from(encodeFixtureRpcInput(update,{dealId:stale.dealId,probabilityBasisPoints:1900,
         precondition:{expectedVersion:1n,idempotencyKey:crypto.randomUUID()}}))});
     await assertMutation(staleReply,update.name);
     const path="**"+fixtureRpcPath(DealService.method.advanceStage);
     let attempts=0;
     await page.route(path,async route=>{
       const reply=await route.fetch();
       attempts++;
       if(attempts===1){recordResponse(reply);await assertMutation(reply,"AdvanceStage");await route.abort("failed");}
       else if(attempts===2){assert.equal(reply.status(),409);await route.fulfill({response:reply});}
       else {await assertMutation(reply,"AdvanceStage");await route.fulfill({response:reply});}
     });
     await submit.click();
     const outcome=(id:string)=>group.getByRole("list",{name:"Результаты перемещения сделок"}).getByRole("listitem").filter({has:page.getByRole("link",{name:id,exact:true})});
     await outcome(lost.dealId).getByText("Результат не подтверждён",{exact:true}).waitFor();
     await outcome(stale.dealId).getByText("Отклонена",{exact:true}).waitFor();
     await outcome(confirmed.dealId).getByText("Этап изменён, подтверждено",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Проверить квитанции перемещения",exact:true})).toBeEnabled();
     assert.equal(attempts,3);
     await page.unroute(path);
     const audit=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
     await reloadDocument();
     await outcome(lost.dealId).getByText("Результат не подтверждён",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Повторить неподтверждённые переходы",exact:true})).toHaveCount(0);
     await group.getByRole("button",{name:"Проверить квитанции перемещения",exact:true}).click();
     await outcome(lost.dealId).getByText("Этап изменён, подтверждено",{exact:true}).waitFor();
     await expect(group.getByRole("button",{name:"Закрыть результаты перемещения",exact:true})).toBeEnabled();
     assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),audit);
     for(const deal of deals){
       const get=DealService.method.getDeal;
       const reply=await page.request.post(base+fixtureRpcPath(get),{headers:rpcHeaders,
         data:Buffer.from(encodeFixtureRpcInput(get,{dealId:deal.dealId}))});
       assert.equal(reply.status(),200);
       const result=decodeFixtureRpcOutput(get,new Uint8Array(await reply.body())).deal;
       assert.equal(result?.stage?.stageId,deal.dealId===stale.dealId?sourceId:targetId);
       assert.equal(result?.version,2n);
     }
     await group.getByRole("button",{name:"Закрыть результаты перемещения",exact:true}).click();
     const board=page.getByRole("region",{name:"Kanban — этапы и сделки"});
     const sourceRegion=board.getByRole("region",{name:"Этап Bulk source",exact:true});
     const targetRegion=board.getByRole("region",{name:"Этап Bulk target",exact:true});
     await targetRegion.getByRole("heading",{name:confirmed.name,exact:true}).waitFor();
     // P315/C405/C282/P324: real single-card server rejection, not a
     // synthetic browser response. Retain the native keyboard action and
     // original server-owned card while another signed request advances CAS.
     const staleCard=sourceRegion.locator("section").filter({has:page.getByRole("heading",{name:stale.name,exact:true})});
     const stageButton=staleCard.getByRole("button",{name:"Изменить этап",exact:true});
     await stageButton.press("Enter");
     const stageDialog=page.getByRole("dialog",{name:"Этап сделки: "+stale.name,exact:true});
     await expect(stageDialog).toBeVisible();
     await expect(stageDialog.getByLabel("Следующий этап",{exact:true})).toHaveValue(targetId);
     await stageDialog.getByRole("checkbox",{name:"Проверено клиентом",exact:true}).press("Space");
     const externalUpdate=await page.request.post(base+fixtureRpcPath(update),{headers:rpcHeaders,
       data:Buffer.from(encodeFixtureRpcInput(update,{dealId:stale.dealId,probabilityBasisPoints:2000,
         precondition:{expectedVersion:2n,idempotencyKey:crypto.randomUUID()}}))});
     await assertMutation(externalUpdate,update.name);
     const rejectionSnapshot=()=>sql("SELECT "+
       "(SELECT state FROM crm_sales_deal_records WHERE tenant=? AND id=?) AS state,"+
       "(SELECT COUNT(*) FROM crm_audit WHERE tenant_id=?) AS audits,"+
       "(SELECT COUNT(*) FROM crm_sales_deal_events WHERE tenant=? AND deal_id=?) AS events",
       tenantA,stale.dealId,tenantA,tenantA,stale.dealId);
     const beforeReject=await rejectionSnapshot();
     const rejectedResponse=page.waitForResponse(response=>
       matchesRpcPath(response,fixtureRpcPath(DealService.method.advanceStage))&&response.request().method()==="POST");
     await stageDialog.getByRole("button",{name:"Сохранить этап",exact:true}).press("Enter");
     assert.equal((await rejectedResponse).status(),409);
     await expect(stageDialog.locator(".crm-mutation-notice")).toBeVisible();
     await expect(stageDialog.getByRole("button",{name:"Сохранить этап",exact:true})).toBeEnabled();
     await expect(stageDialog.getByRole("button",{name:"Повторить исходную операцию",exact:true})).toHaveCount(0);
     assert.deepEqual(await rejectionSnapshot(),beforeReject);
     await page.keyboard.press("Escape");
     await expect(stageDialog).toHaveCount(0);
     await expect(stageButton).toBeFocused();
     await expect(sourceRegion.getByRole("heading",{name:stale.name,exact:true})).toBeVisible();
     await expect(targetRegion.getByRole("heading",{name:stale.name,exact:true})).toHaveCount(0);
     await page.getByRole("button",{name:"Обновить доску",exact:true}).click();
     await expect(staleCard.getByText(/версия 3$/)).toBeVisible();
     await expect(targetRegion.getByRole("heading",{name:stale.name,exact:true})).toHaveCount(0);
     assert.deepEqual(await rejectionSnapshot(),beforeReject);
     checkpoint("W10C P315/C405/C282/P324 keyboard single Deal CAS rejection, original stage, focus return, confirmed refresh, no write");
     // Same original Deal business fields, distinct capabilities. The fresh
     // signed contexts use the owner, not browser-side role/field masks.
     const parityViewer=await browser.newContext({extraHTTPHeaders:viewerHeaders,timezoneId:"UTC",locale:"en-US",viewport:{width:390,height:844}});
     const parityForeign=await browser.newContext({extraHTTPHeaders:tenantBHeaders,timezoneId:"UTC",locale:"en-US",viewport:{width:390,height:844}});
     const visibilityAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit");
     try{
       const pv=await parityViewer.newPage(),pf=await parityForeign.newPage();
       const stageList=DealService.method.listStageDeals,listDeals=DealService.method.listDeals,getDeal=DealService.method.getDeal;
       const stageInput={pipelineId,stageId:sourceId,page:{pageSize:25}};
       const listInput={search:stale.name,page:{pageSize:25}};
       const getInput={dealId:stale.dealId};
       const readStage=async(target:Page)=>{
         const reply=await target.request.post(base+fixtureRpcPath(stageList),{headers:rpcHeaders,data:Buffer.from(encodeFixtureRpcInput(stageList,stageInput))});
         assert.equal(reply.status(),200);
         return decodeFixtureRpcOutput(stageList,new Uint8Array(await reply.body()));
       };
       const readList=async(target:Page)=>{
         const reply=await target.request.post(base+fixtureRpcPath(listDeals),{headers:rpcHeaders,data:Buffer.from(encodeFixtureRpcInput(listDeals,listInput))});
         assert.equal(reply.status(),200);
         return decodeFixtureRpcOutput(listDeals,new Uint8Array(await reply.body()));
       };
       const readDeal=async(target:Page)=>{
         const reply=await target.request.post(base+fixtureRpcPath(getDeal),{headers:rpcHeaders,data:Buffer.from(encodeFixtureRpcInput(getDeal,getInput))});
         assert.equal(reply.status(),200);
         return decodeFixtureRpcOutput(getDeal,new Uint8Array(await reply.body()));
       };
       const adminStage=await readStage(page),viewerStage=await readStage(pv);
       const adminList=await readList(page),viewerList=await readList(pv);
       const adminDeal=await readDeal(page),viewerDeal=await readDeal(pv);
       assert.ok(adminDeal.deal);
       assert.equal(adminDeal.deal.amount?.minorUnits,12345n);assert.equal(adminDeal.deal.amount?.currencyCode,"PLN");
       assert.equal(adminDeal.deal.probabilityBasisPoints,2000);
       for(const rows of [adminStage.deals,viewerStage.deals,adminList.deals,viewerList.deals]){
         assert.deepEqual(rows.find(row=>row.dealId===stale.dealId),adminDeal.deal);
       }
       assert.deepEqual(viewerDeal.deal,adminDeal.deal);
       assert.equal(adminDeal.capabilities?.manageOpportunityTeam,true);
       assert.equal(viewerDeal.capabilities?.manageOpportunityTeam,false);
       assert.equal(viewerStage.dealCapabilities.find(row=>row.dealId===stale.dealId)?.capabilities?.advance,false);
       assert.equal(viewerList.dealCapabilities.find(row=>row.dealId===stale.dealId)?.capabilities?.edit,false);
       assert.equal((await pf.request.post(base+fixtureRpcPath(stageList),{headers:rpcHeaders,data:Buffer.from(encodeFixtureRpcInput(stageList,stageInput))})).status(),404);
       assert.equal((await pf.request.post(base+fixtureRpcPath(getDeal),{headers:rpcHeaders,data:Buffer.from(encodeFixtureRpcInput(getDeal,getInput))})).status(),404);
       assert.equal((await readList(pf)).deals.length,0);
       const boardUrl=base+"/#sales?pipelineId="+encodeURIComponent(pipelineId);
       const stageCard=(target:Page)=>target.getByRole("region",{name:"Этап Bulk source",exact:true}).locator("section").filter({has:target.getByRole("heading",{name:stale.name,exact:true})});
       const valueText="123.45 PLN · 20.00%";
       await pv.goto(boardUrl);
       await expect(stageCard(pv).getByText(valueText,{exact:true})).toBeVisible();
       await expect(stageCard(page).getByText(valueText,{exact:true})).toBeVisible();
       await expect(stageCard(pv).getByRole("button",{name:"Изменить этап",exact:true})).toHaveCount(0);
       const stageRpc="**"+fixtureRpcPath(stageList);
       await pv.route(stageRpc,route=>route.abort("failed"));
       try{
         await pv.getByRole("button",{name:"Обновить доску",exact:true}).click();
         await expect(pv.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
         await expect(stageCard(pv)).toHaveCount(0);
         await expect(pv.getByText("В выбранной воронке сделок пока нет.",{exact:true})).toHaveCount(0);
       }finally{await pv.unroute(stageRpc);}
       await pv.getByRole("button",{name:"Обновить доску",exact:true}).click();
       await expect(stageCard(pv).getByText(valueText,{exact:true})).toBeVisible();
       const listUrl=base+"/#sales?"+new URLSearchParams({search:stale.name}).toString();
       await pv.goto(listUrl);
       const listRegion=pv.getByRole("region",{name:"Результаты поиска сделок",exact:true});
       const listCard=listRegion.locator("section").filter({has:pv.getByRole("heading",{name:stale.name,exact:true})});
       await expect(listCard.getByText(valueText,{exact:true})).toBeVisible();
       await expect(listCard.getByRole("button",{name:"Редактировать",exact:true})).toHaveCount(0);
       const link=listCard.getByRole("link",{name:"Полная страница",exact:true});
       await expect(link).toHaveAttribute("href","#sales/"+stale.dealId);
       await link.click();
       const detail=pv.getByRole("region",{name:"Подробности сделки "+stale.dealId,exact:true});
       await expect(detail.getByText("ID: "+stale.dealId+" · версия 3",{exact:true})).toBeVisible();
       await expect(detail.getByText("Сумма: 123.45 PLN · вероятность: 20.00%",{exact:true})).toBeVisible();
       await expect(detail.getByRole("button",{name:"Редактировать сделку",exact:true})).toHaveCount(0);
       await pv.reload();await expect(detail.getByText("ID: "+stale.dealId+" · версия 3",{exact:true})).toBeVisible();
       await pf.goto(boardUrl);
       await expect(pf.getByText("Воронка по ссылке недоступна. Выберите существующую воронку.",{exact:true})).toBeVisible();
       await expect(pf.getByRole("heading",{name:stale.name,exact:true})).toHaveCount(0);
       await pf.goto(listUrl);
       await expect(pf.getByText("Сделки по запросу не найдены.",{exact:true})).toBeVisible();
       await expect(pf.getByRole("heading",{name:stale.name,exact:true})).toHaveCount(0);
       await pf.goto(base+"/#sales/"+stale.dealId);
       const foreignDetail=pf.getByRole("region",{name:"Подробности сделки "+stale.dealId,exact:true});
       await expect(foreignDetail.getByRole("button",{name:"Повторить чтение",exact:true})).toBeVisible();
       await expect(foreignDetail.getByRole("heading",{name:stale.name,exact:true})).toHaveCount(0);
       await expect(foreignDetail.getByText(/123\.45 PLN/)).toHaveCount(0);
       assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),visibilityAudit);
     }finally{await parityViewer.close();await parityForeign.close();}
     checkpoint("W10C P323 signed admin/viewer full business field parity across stage/list/detail; foreign tenant denied; failed board read hides old cards, retry restores, no audit");
     // C75/P368: actual mobile field-selling intent, not the separate
     // Field Work checklist fixture. The original Sales owner stays authoritative.
     const offlineRetry=stageDialog.getByRole("button",{name:"Повторить исходную операцию",exact:true});
     const offlineIntent=async(expectedVersion:string)=>{
       await stageButton.click();
       await expect(stageDialog.getByLabel("Следующий этап",{exact:true})).toHaveValue(targetId);
       await stageDialog.getByRole("checkbox",{name:"Проверено клиентом",exact:true}).check();
       const before=await rejectionSnapshot();
       await context.setOffline(true);
       try{
         await expect(stageDialog.getByText(/Нет сети\. Операция/)).toBeVisible();
         assert.equal(await page.evaluate(()=>navigator.onLine),false);
         await stageDialog.getByRole("button",{name:"Сохранить этап",exact:true}).click();
         await expect(offlineRetry).toBeEnabled();
         await expect(stageDialog.getByText(/Нет сети\. Операция/)).toBeVisible();
       }finally{await context.setOffline(false);}
       await expect(stageDialog.getByText(/^Сеть доступна\./)).toBeVisible();
       assert.equal(await page.evaluate(()=>navigator.onLine),true);
       const marker=await pendingMarker("crm.deal.pending.v1");
       assert.deepEqual(Object.keys(marker).sort(),["expectedVersion","key","resourceId"]);
       assert.equal(marker.resourceId,stale.dealId);assert.equal(marker.expectedVersion,expectedVersion);
       const key=string(marker.key);assert.match(key,/^[a-f0-9-]{36}$/i);
       assert.deepEqual(await rejectionSnapshot(),before);
       return {key,marker,before};
     };
     const receiptRead=async(key:string)=>{
       const method=DealService.method.getDeal;
       const reply=await page.request.post(base+fixtureRpcPath(method),{headers:rpcHeaders,
         data:Buffer.from(encodeFixtureRpcInput(method,{dealId:stale.dealId,receiptIdempotencyKey:key}))});
       assert.equal(reply.status(),200);
       return decodeFixtureRpcOutput(method,new Uint8Array(await reply.body()));
     };
     const conflict=await offlineIntent("3");
     const other=await receiptRead(conflict.key);
     assert.equal(other.deal?.version,3n);assert.equal(other.confirmedMutation,undefined);
     const concurrentWrite=await page.request.post(base+fixtureRpcPath(update),{headers:rpcHeaders,
       data:Buffer.from(encodeFixtureRpcInput(update,{dealId:stale.dealId,probabilityBasisPoints:2100,
         precondition:{expectedVersion:3n,idempotencyKey:crypto.randomUUID()}}))});
     await assertMutation(concurrentWrite,update.name);
     const afterConcurrent=await rejectionSnapshot();
     const offlineRejected=page.waitForResponse(response=>
       matchesRpcPath(response,fixtureRpcPath(DealService.method.advanceStage))&&response.request().method()==="POST");
     await offlineRetry.click();
     assert.equal((await offlineRejected).status(),409);
     await expect(offlineRetry).toBeEnabled();
     assert.deepEqual(await pendingMarker("crm.deal.pending.v1"),conflict.marker);
     assert.deepEqual(await rejectionSnapshot(),afterConcurrent);
     page.once("dialog",(dialog:Dialog)=>void dialog.accept());
     await stageDialog.getByRole("button",{name:"Перейти к сверке квитанции",exact:true}).click();
     await expect(stageDialog.getByText(/Совпадающее подтверждение отсутствует\. Это не доказывает откат записи/)).toBeVisible();
     await expect(offlineRetry).toHaveCount(0);
     const rejected=await receiptRead(conflict.key);
     assert.equal(rejected.confirmedMutation,undefined);assert.equal(rejected.deal?.version,4n);
     assert.equal(rejected.deal?.stage?.stageId,sourceId);
     assert.deepEqual(await rejectionSnapshot(),afterConcurrent);
     page.once("dialog",(dialog:Dialog)=>void dialog.accept());
     await stageDialog.getByRole("button",{name:"Прекратить восстановление",exact:true}).click();
     await expect.poll(()=>page.evaluate(()=>sessionStorage.getItem("crm.deal.pending.v1"))).toBe(null);
     await stageDialog.getByRole("button",{name:"Отмена",exact:true}).click();
     await expect(stageDialog).toHaveCount(0);
     await page.getByRole("button",{name:"Обновить доску",exact:true}).click();
     await expect(staleCard.getByText(/версия 4$/)).toBeVisible();
     const sync=await offlineIntent("4");
     assert.notEqual(sync.key,conflict.key);
     const beforeSync=await receiptRead(sync.key);
     assert.equal(beforeSync.deal?.version,4n);assert.equal(beforeSync.confirmedMutation,undefined);
     const syncResponse=page.waitForResponse(response=>
       matchesRpcPath(response,fixtureRpcPath(DealService.method.advanceStage))&&response.request().method()==="POST");
     await offlineRetry.click();
     const syncCommit=await syncResponse;
     await assertMutation(syncCommit,"AdvanceStage");
     await expect(stageDialog).toHaveCount(0);
     await expect(targetRegion.getByRole("heading",{name:stale.name,exact:true})).toBeVisible();
     await expect.poll(()=>page.evaluate(()=>sessionStorage.getItem("crm.deal.pending.v1"))).toBe(null);
     const synced=await receiptRead(sync.key);
     const syncRequestId=string(syncCommit.headers()["x-request-id"]);
     assert.ok(syncRequestId);assert.equal(synced.confirmedMutation?.originalRequestId,syncRequestId);
     assert.equal(synced.deal?.version,5n);assert.equal(synced.deal?.stage?.stageId,targetId);
     assert.equal(Number((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND request_id=? AND action='sales_deals.advance'",tenantA,syncRequestId))[0]?.n),1);
     const afterSync=await rejectionSnapshot();
     assert.equal(Number(afterSync[0]?.events)-Number(sync.before[0]?.events),1);
     await reloadDocument();
     await expect(targetRegion.getByRole("heading",{name:stale.name,exact:true})).toBeVisible();
     assert.deepEqual(await rejectionSnapshot(),afterSync);
     console.log(JSON.stringify({event:"crm.browser-w10c-offline-field-selling",result:"PASS",source_sha:sourceSha,
       real_offline:true,cas_conflict:true,explicit_receipt_review:true,original_key_commit:true,
       one_version:true,one_event:true,one_audit:true,reload:true}));
     await page.setViewportSize({width:1280,height:720});
     checkpoint("W10C P319/P322 mobile Sales: ascending/descending page order, original ID selection retained, per-deal checklist, mixed CAS, lost committed response, exact recovery, immutable audit and board readback");
   }

   restoreViewer=await beforeViewer();
   const denied=await browser.newContext({extraHTTPHeaders:viewerHeaders});
   watch(denied);
   const deniedPage=await denied.newPage();
   assert.ok(browserServiceCase,"Service Cases Admin browser scenario must create a persisted case");
   await verifyBrowserServiceCasesViewer(deniedPage,base,browserServiceCase.caseId,browserServiceCase.subject);
   await verifyBrowserServiceSlaViewer(deniedPage,base,browserServiceCase.caseId);
   if(features.includes("native-ci"))await verifyBrowserServiceDepthViewer(deniedPage,base,browserServiceCase.caseId);
   if(features.includes("native-ci"))await verifyBrowserServiceAnalyticsViewer(deniedPage,base,browserServiceCase.caseId);
   checkpoint("Service Cases signed Viewer reads persisted case history without write controls");
   if(Object.keys(adminNavigationPreferences).length>0){
     await deniedPage.goto(base+"/#search");
     await deniedPage.evaluate(values=>{for(const [key,value] of Object.entries(values))localStorage.setItem(key,value);},adminNavigationPreferences);
     await deniedPage.reload();
     await deniedPage.getByRole("button",{name:"Быстрый переход",exact:true}).click();
     const viewerPalette=deniedPage.getByRole("dialog",{name:"Быстрый переход",exact:true});
     const viewerFavorites=viewerPalette.getByRole("region",{name:"Избранное",exact:true});
     await expect(viewerFavorites.getByText("Нет доступных записей.",{exact:true})).toBeVisible();
     await expect(viewerFavorites.getByRole("link",{name:"Browser Task "+runId,exact:true})).toHaveCount(0);
     await expect(viewerPalette.getByRole("region",{name:"Популярные в вашем поиске",exact:true}).getByText("Нет доступных записей.",{exact:true})).toBeVisible();
     await deniedPage.keyboard.press("Escape");
     checkpoint("W10C C277 signed Viewer does not load another member's browser bookmarks even with shared origin storage");
   }
   const relationshipViewerAudit=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
   await deniedPage.goto(base+"/#relationships?partyId="+encodeURIComponent(partyId)+"&relationshipId="+encodeURIComponent(linkedRelationshipId));
   await expect(deniedPage.getByRole("heading",{name:"browser_relation_"+runId,exact:true})).toBeVisible();
   await expect(deniedPage.getByText("Режим просмотра: доступны связи и их история.",{exact:true})).toBeVisible();
   await expect(deniedPage.getByRole("button",{name:"Редактировать связь",exact:true})).toHaveCount(0);
   await deniedPage.getByRole("link",{name:"К связям участника",exact:true}).click();
   await expect(deniedPage.getByRole("heading",{name:"Связи",exact:true})).toBeVisible();
   await expect(deniedPage.getByRole("button",{name:"Создать связь",exact:true})).toHaveCount(0);
   await deniedPage.reload();
   await expect(deniedPage.getByText("Режим просмотра: доступны связи и их история.",{exact:true})).toBeVisible();
   await expect(deniedPage.getByRole("button",{name:"Редактировать связь",exact:true})).toHaveCount(0);
   assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),relationshipViewerAudit);
   checkpoint("W10C C36 signed Viewer scoped Relationship record/list/reload without write controls or D1 audit");
   // Privacy read-only user must never be offered admin-only owner commands.
   // The register is a governed read; opening or reloading a case creates no audit.
   const privacyViewerBefore=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
   await deniedPage.setViewportSize({width:390,height:844});
   await deniedPage.goto(base+"/#privacy");
   await deniedPage.getByRole("heading",{name:"Запросы о данных",exact:true}).waitFor();
   await expect(deniedPage.getByText(/^Режим просмотра: доступны реестр/)).toBeVisible();
   await deniedPage.getByRole("button",{name:"Открыть запрос",exact:true}).first().click();
   await expect(deniedPage.getByRole("dialog")).toBeVisible();
   for(const name of ["Новое обращение","Подать запрос","Отменить запрос","Подтвердить свою личность","Установить Legal Hold","Снять Legal Hold","Ограничить коммуникации","Снять ограничение коммуникаций","Сохранить состав и предварительный план","Утвердить точный план","Завершить обращение с отчётом"]){
     await expect(deniedPage.getByRole("button",{name,exact:true})).toHaveCount(0);
   }
   await deniedPage.reload();
   await expect(deniedPage.getByText(/^Режим просмотра: доступны реестр/)).toBeVisible();
   await expect(deniedPage.getByRole("button",{name:"Открыть запрос",exact:true}).first()).toBeVisible();
   assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),privacyViewerBefore);
   await deniedPage.setViewportSize({width:1280,height:720});
   checkpoint("W10C C43 Privacy signed Viewer mobile register/open/reload without admin actions or write audit");
   // Select an active shared view through the original Sales owner as Viewer.
   // The earlier named fixture was archived, so use the current authorized list.
   const viewViewerAuditBefore=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
   await deniedPage.goto(base+"/#sales");
   const sharedViews=deniedPage.getByRole("region",{name:"Сохранённые представления",exact:true});
   await expect(sharedViews.getByText(/^Общие представления доступны для чтения/)).toBeVisible();
   const sharedPicker=sharedViews.getByLabel("Сохранённое представление",{exact:true});
   await expect(sharedPicker).toBeEnabled();
   const availableViews=await sharedPicker.locator("option").evaluateAll(options=>options.flatMap(option=>
     option instanceof HTMLOptionElement&&option.value?[option.value]:[]));
   if(availableViews[0]){
     await sharedPicker.selectOption(availableViews[0]);
     await expect(sharedPicker).toHaveValue(availableViews[0]);
     await deniedPage.reload();
     await expect(sharedPicker).toHaveValue(availableViews[0]);
   }
   for(const name of ["Сохранить как новое","Обновить представление","Архивировать представление","Сохранить новое представление"]){
     await expect(sharedViews.getByRole("button",{name,exact:true})).toHaveCount(0);
   }
   assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),viewViewerAuditBefore);
   checkpoint("W10C C279/P318 signed Viewer shared saved views, native reload, no write controls or D1 audit");
   // Viewer can read the same persisted plan/health but gets no mutation controls.
   const customerSuccessViewerAuditBefore=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=?",tenantA);
   const customerSuccessViewerAuditIds=new Set(customerSuccessViewerAuditBefore.map(row=>String(row.id)));
   await deniedPage.goto(base+"/#customer-success?accountId="+encodeURIComponent(accountId));
   await deniedPage.getByRole("heading",{name:"Успех клиента",exact:true}).waitFor();
   await expect(deniedPage.getByLabel("Название",{exact:true})).toHaveValue(successPlanName);
   await deniedPage.getByRole("heading",{name:"Customer Health Score",exact:true}).waitFor();
   await expect(deniedPage.getByRole("button",{name:"Создать план",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Обновить Health Score",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Создать follow-up Task",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Создать координацию",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Сохранить изменения",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Создать Follow-up через Activities",exact:true})).toHaveCount(0);
   await expect(deniedPage.locator(".crm-renewal-detail")).toContainText(renewalSnapshotId);
   await expect(deniedPage.getByRole("heading",{name:"Карта участников клиента",exact:true})).toBeVisible();
   await expect(deniedPage.getByRole("heading",{name:"Обзоры и план контактов",exact:true})).toBeVisible();
   await expect(deniedPage.getByRole("heading",{name:"Risk Playbooks",exact:true})).toBeVisible();
   await expect(deniedPage.getByRole("button",{name:"Добавить участника карты",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Сохранить обзор",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Утвердить Risk Playbook",exact:true})).toHaveCount(0);
   await expect(deniedPage.getByRole("button",{name:"Выполнить Risk Playbook",exact:true})).toHaveCount(0);
   await expect(deniedPage.locator("section").filter({has:deniedPage.getByRole("heading",{name:"Обзоры и план контактов",exact:true})}).locator(".crm-record-row").filter({hasText:reviewAgenda}).first()).toBeVisible();
   const customerSuccessViewerAuditAfter=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=?",tenantA);
   const customerSuccessViewerAuditAdded=customerSuccessViewerAuditAfter.filter(row=>
     !customerSuccessViewerAuditIds.has(String(row.id)));
   console.log(JSON.stringify({event:"crm.customer-success.viewer-audit",
     added_count:customerSuccessViewerAuditAdded.length,
     added_actions:customerSuccessViewerAuditAdded.map(row=>String(row.action))}));
   assert.equal(customerSuccessViewerAuditAdded.length,0,
     "Customer Success Viewer reads must not write audit");
   checkpoint("Customer Success signed Viewer reads health and history without write controls");
   await deniedPage.goto(base+"/#parties");
   await deniedPage.getByRole("button",{name:"Создать участника",exact:true}).click();
   await deniedPage.getByLabel("Имя или название",{exact:true}).fill("Browser Denied "+runId);
   await deniedPage.getByRole("button",{name:"Сохранить участника",exact:true}).click();
   await deniedPage.getByRole("heading",{name:/Недостаточно прав/}).waitFor();
   assert.equal(record((await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='"+tenantSql+"' AND json_extract(state,'$.display_name')='Browser Denied "+runId+"'"))[0]).n,0);
   // Native signed viewer can operate an assigned Task, but cannot delegate
   // or use the administrator-only creation/edit controls.
   if(features.includes("native-ci")){
     await deniedPage.goto(base+"/#tasks?assigneeEmail=native-viewer%40example.test");
     const mine=deniedPage.locator("section").filter({has:deniedPage.getByRole("heading",
       {name:delegatedTitle,exact:true})});
     const done=mine.getByRole("button",{name:"Выполнить задачу",exact:true});
     await done.waitFor();
     await expect(deniedPage.getByRole("button",{name:"Новая задача",exact:true})).toHaveCount(0);
     await expect(mine.getByRole("button",{name:"Редактировать задачу",exact:true})).toHaveCount(0);
     const completing=deniedPage.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(TaskService.method.completeTask))&&r.request().method()==="POST");
     await done.click();
     assert.equal((await completing).status(),200);
     await mine.getByText(/Выполнена/).waitFor();
     await deniedPage.reload();
     await mine.getByText(/Выполнена/).waitFor();
     assert.equal(record((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND actor=? AND action=?",
       tenantA,delegatedId,"native-viewer@example.test","activity_tasks.complete"))[0]).n,1);
     checkpoint("SK-07.B signed viewer completes only own Task, no admin controls, reload and D1 audit");
     // Deterministic historical fixtures: the production owner rejects new
     // reminders in the past. Seed valid persisted v1 states in test D1 only;
     // do not sleep, fake the production clock or bypass its mutation policy.
     const reminderId=crypto.randomUUID(),viewerReminderId=crypto.randomUUID();
     const reminderTitle="W10C due reminder "+runId,viewerReminderTitle="W10C viewer reminder "+runId;
     const seedReminder=async(id:string,subject:string,owner:string,at:string)=>{
       await sql("INSERT INTO crm_activity_task_records(tenant,id,account_id,state,version,idem_key,idem_digest,request_id,actor) "+
         "SELECT tenant,?,account_id,json_set(state,'$.task_id',?,'$.subject',?,'$.owner',json_object('kind','actor','actor_id',?),"+
         "'$.status','open','$.completed_at_unix_nanos',NULL,'$.created_at_unix_nanos',1600000000000000000,"+
         "'$.updated_at_unix_nanos',1600000000000000000,'$.due_at_unix_nanos',1900000000000000000,"+
         "'$.reminder_at_unix_nanos',CAST(? AS INTEGER),'$.version',1),1,?,lower(hex(randomblob(32))),?,? "+
         "FROM crm_activity_task_records WHERE tenant=? AND id=?",
         id,id,subject,owner,at,crypto.randomUUID(),crypto.randomUUID(),adminIdentity,tenantA,delegatedId);
     };
     await seedReminder(reminderId,reminderTitle,adminIdentity,"1700000000000000000");
     await seedReminder(viewerReminderId,viewerReminderTitle,"native-viewer@example.test","1700000000000000000");
     const futureReminderId=crypto.randomUUID(),futureReminderTitle="W10C future reminder "+runId;
     await seedReminder(futureReminderId,futureReminderTitle,adminIdentity,"1890000000000000000");
     const notificationAudit=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
     const list=TaskService.method.listTasks;
     const reminderRequest={assignedToMe:true,reminderDueOnly:true,page:{pageSize:1,pageToken:""}};
     const readReminders=async(context:BrowserContext)=>{
       const found:string[]=[];const seen=new Set<string>();let pageToken="";
       do{
         const reply=await context.request.post(base+fixtureRpcPath(list),{headers:{"content-type":"application/proto","connect-protocol-version":"1"},
           data:Buffer.from(encodeFixtureRpcInput(list,{...reminderRequest,page:{pageSize:1,pageToken}}))});
         assert.equal(reply.status(),200);
         const result=decodeFixtureRpcOutput(list,new Uint8Array(await reply.body()));
         assert.ok(result.tasks.length<=1);
         found.push(...result.tasks.map(t=>t.taskId));pageToken=result.pageInfo?.nextPageToken??"";
         if(pageToken){assert.ok(!seen.has(pageToken));seen.add(pageToken);}
       }while(pageToken);
       assert.equal(new Set(found).size,found.length);return found;
     };
     const adminReminders=await readReminders(page.context());
     assert.ok(adminReminders.includes(reminderId));
     assert.ok(!adminReminders.includes(viewerReminderId)&&!adminReminders.includes(futureReminderId)&&!adminReminders.includes(delegatedId));
     const viewerReminders=await readReminders(deniedPage.context());
     assert.ok(viewerReminders.includes(viewerReminderId)&&!viewerReminders.includes(reminderId));
     const rejected=await page.request.post(base+fixtureRpcPath(list),{headers:{"content-type":"application/proto","connect-protocol-version":"1"},
       data:Buffer.from(encodeFixtureRpcInput(list,{...reminderRequest,assignedToMe:false}))});
     assert.equal(rejected.status(),400);
     await page.goto(base+"/#workday");
     const notifications=page.getByRole("region",{name:"Личные уведомления"});
     const openNotifications=()=>notifications.getByRole("button",{name:"Открыть уведомления",exact:true}).click();
     await openNotifications();
     const reminderRegion=notifications.getByRole("region",{name:"Наступившие напоминания"});
     const overdueRegion=notifications.getByRole("region",{name:"Просроченные задачи"});
     const reminderLink=reminderRegion.getByRole("link",{name:reminderTitle,exact:true});
     await reminderLink.waitFor();
     await expect(reminderRegion.getByRole("link",{name:viewerReminderTitle,exact:true})).toHaveCount(0);
     await expect(reminderRegion.getByRole("link",{name:futureReminderTitle,exact:true})).toHaveCount(0);
     await overdueRegion.getByRole("link",{name:"Native overdue Z",exact:true}).waitFor();
     await notifications.getByLabel("Показывать напоминания задач",{exact:true}).uncheck();
     await expect(reminderRegion).toHaveCount(0);
     // A disabled type is not even requested after reload. Decode the actual
     // generated request instead of counting unrelated Workday Task list calls.
     let disabledReminderReads=0;
     const observeReminderRead=(request:Request)=>{
       if(request.method()==="POST"&&new URL(request.url()).pathname===fixtureRpcPath(list)){
         const input=fromBinary(list.input,new Uint8Array(request.postDataBuffer()??[]));
         if(input.reminderDueOnly)disabledReminderReads++;
       }
     };
     page.on("request",observeReminderRead);
     await page.reload();await openNotifications();
     await expect(notifications.getByLabel("Показывать напоминания задач",{exact:true})).not.toBeChecked();
     await overdueRegion.getByRole("link",{name:"Native overdue Z",exact:true}).waitFor();
     assert.equal(disabledReminderReads,0);
     page.off("request",observeReminderRead);
     await notifications.getByLabel("Показывать просроченные задачи",{exact:true}).uncheck();
     await notifications.getByLabel("Показывать упоминания",{exact:true}).uncheck();
     await expect(overdueRegion).toHaveCount(0);
     await expect(notifications.getByText("Все виды уведомлений отключены.",{exact:true})).toBeVisible();
     const savedNotificationPrefs=await page.evaluate(()=>Object.fromEntries(Object.keys(localStorage)
       .filter(key=>key.startsWith("crm.task-notifications.v1.")).map(key=>[key,localStorage.getItem(key)??""])));
     assert.equal(Object.keys(savedNotificationPrefs).length,1);
     assert.deepEqual(JSON.parse(Object.values(savedNotificationPrefs)[0]??""),{reminders:false,overdue:false,mentions:false});
     await notifications.getByLabel("Показывать напоминания задач",{exact:true}).check();
     await reminderLink.waitFor();await reminderLink.click();
     await page.getByRole("heading",{name:reminderTitle,exact:true}).waitFor();
     await page.goBack();await openNotifications();await reminderLink.waitFor();
     await deniedPage.goto(base+"/#workday");
     await deniedPage.evaluate(values=>{for(const [key,value] of Object.entries(values))localStorage.setItem(key,value);},savedNotificationPrefs);
     const viewerNotifications=deniedPage.getByRole("region",{name:"Личные уведомления"});
     await viewerNotifications.getByRole("button",{name:"Открыть уведомления",exact:true}).click();
     await viewerNotifications.getByRole("link",{name:viewerReminderTitle,exact:true}).waitFor();
     await expect(viewerNotifications.getByRole("link",{name:reminderTitle,exact:true})).toHaveCount(0);
     const foreign=await browser.newContext({extraHTTPHeaders:tenantBHeaders});
     try{
       assert.ok(!(await readReminders(foreign)).includes(reminderId));
       const get=TaskService.method.getTask;
       const deniedRead=await foreign.request.post(base+fixtureRpcPath(get),{headers:{"content-type":"application/proto","connect-protocol-version":"1"},
         data:Buffer.from(encodeFixtureRpcInput(get,{taskId:reminderId}))});
       assert.equal(deniedRead.status(),404);
     }finally{await foreign.close();}
     assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),notificationAudit);
     checkpoint("W10C personal Task notification types, server clock, signed recipient, disabled read suppression, reload, original deep link and no read audit");
     // Complete the original Task through its signed owner while the
     // notification panel remains open. Global refresh must not close it.
     const complete=TaskService.method.completeTask;
     const completedReminder=await page.request.post(base+fixtureRpcPath(complete),{
       headers:{"content-type":"application/proto","connect-protocol-version":"1"},
       data:Buffer.from(encodeFixtureRpcInput(complete,{
         taskId:reminderId,precondition:{expectedVersion:1n,idempotencyKey:crypto.randomUUID()},
       })),
     });
     assert.equal(completedReminder.status(),200);
     const completion=decodeFixtureRpcOutput(complete,new Uint8Array(await completedReminder.body()));
     assert.equal(completion.changed,true);
     assert.equal(completion.receipt?.resourceVersion,2n);
     assert.ok(completion.receipt?.requestId);
     const afterCompletionAudit=await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA);
     assert.equal(afterCompletionAudit.length,notificationAudit.length+1);
     let refreshReads=0;
     const observeRefresh=(request:Request)=>{
       if(request.method()==="POST"&&new URL(request.url()).pathname===fixtureRpcPath(list)){
         const input=fromBinary(list.input,new Uint8Array(request.postDataBuffer()??[]));
         if(input.reminderDueOnly)refreshReads++;
       }
     };
     page.on("request",observeRefresh);
     try{
       await page.getByRole("button",{name:"Обновить рабочий день",exact:true}).click();
       await expect(notifications.getByRole("button",{name:"Закрыть уведомления",exact:true})).toBeVisible();
       await expect(reminderRegion.getByRole("button",{name:"Обновить: Наступившие напоминания",exact:true})).toBeEnabled();
       await expect(reminderLink).toHaveCount(0);
       assert.ok(refreshReads>=1);
       const beforeRefresh=refreshReads;
       await notifications.getByRole("button",{name:"Обновить все уведомления",exact:true}).click();
       await expect(reminderRegion.getByRole("button",{name:"Обновить: Наступившие напоминания",exact:true})).toBeEnabled();
       assert.ok(refreshReads>beforeRefresh);
       await expect(overdueRegion).toHaveCount(0);
       await expect(reminderLink).toHaveCount(0);
     }finally{page.off("request",observeRefresh);}
     assert.deepEqual(await sql("SELECT id,action FROM crm_audit WHERE tenant_id=? ORDER BY id",tenantA),afterCompletionAudit);
     checkpoint("W10 internal notifications preserve open panel on signed Workday refresh, remove completed original Task, refresh enabled types without write");

   }
   await flushHeaderReads();
   await denied.close();
   await restoreViewer();restoreViewer=async()=>{};
   const other=await browser.newContext({extraHTTPHeaders:tenantBHeaders});
   watch(other);
   const otherPage=await other.newPage();
   await otherPage.goto(base+"/#accounts");
   // Support's signed tenant B fixture owns an Account. Preserve the empty
   // tenant assertion for callers without that fixture; otherwise prove the
   // foreign tenant sees its own record, not tenant A's account.
   if(foreignAccount){
     await otherPage.getByRole("heading",{name:foreignAccount.name,exact:true}).waitFor();
     await expect(otherPage.locator('a[href="#accounts/'+encodeURIComponent(foreignAccount.id)+'"]')).toHaveCount(1);
   }else{
     await otherPage.getByText("Клиентов пока нет.",{exact:true}).waitFor();
   }
   await expect(otherPage.getByRole("heading",{name:"Browser Account "+runId,exact:true})).toHaveCount(0);
   await expect(otherPage.locator('a[href="#accounts/'+encodeURIComponent(accountId)+'"]')).toHaveCount(0);
   await flushHeaderReads();
   await other.close();
   phase="anonymous-denial";
   const anonymous=await browser.newContext();
   const anonymousPage=await anonymous.newPage();
   if(features.includes("native-ci")){
     const refused=anonymousPage.waitForResponse(r=>matchesRpcPath(r,fixtureRpcPath(AccountService.method.listAccounts)));
     await anonymousPage.goto(base+"/#accounts");
     assert.equal((await refused).status(),401);
     // Both the account list and its Party picker can report expired access.
     await anonymousPage.getByRole("heading",{name:/Сессия завершена/}).first().waitFor();
   }else{
     const response=await anonymous.request.get(base+"/api/session",{maxRedirects:0});
     assert.equal(response.status(),302,"Anonymous production request must stop at Access");
     assert.match(new URL(string(response.headers().location)).hostname,/\.cloudflareaccess\.com$/);
   }
   await flushHeaderReads();
   await anonymous.close();
   phase="scenario";
   checkpoint("Generated-client unauthenticated/permission errors and tenant B isolation");
   assert.deepEqual(pageErrors,[]);
   assert.ok(writes.length>0);
   phase="correlation";
   await flushHeaderReads();
   assertSource(sourceSha);
   const evidence={result:"PASS",source_sha:sourceSha,features,browser:"Chromium",
     started_at:startedAt,finished_at:Date.now(),tenant:tenantA,
     tested:"built React and generated Connect client against Rust Worker/D1",steps,requests,writes,recovery,
     synthetic_private_probes:syntheticPrivateProbes,owner_recovery:ownerRecovery};
   writeFileSync(resolve(directory,"typed-browser.json"),JSON.stringify(evidence,null,2)+"\n");
   return evidence;
 } catch(error) {
   await flushHeaderReads().catch(()=>{});
   primaryFailure=reportBrowserFailure(error,{scenario:"typed-browser",phase,sourceSha,directory,steps,requests});
   throw primaryFailure;
 } finally {
   try {
     await withBrowserCleanup(restoreViewer,closeBrowser);
   } catch(error) {
     if(!primaryFailure) throw reportBrowserFailure(error,{scenario:"typed-browser",phase:"cleanup",sourceSha,directory,steps,requests});
     console.error("typed-browser cleanup failed after browser failure");
   }
 }
}
