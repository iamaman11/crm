// Full generated binary Connect contract and actual React against signed workerd/D1.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {verifyPartyNameQuality} from "./data-quality.mts";
import {verifyDataQualityStewardship,verifyDataQualityBrowser} from "./data-quality-stewardship.mts";
import {verifyKnowledge} from "./knowledge.mts";
import {verifySearchDiscoveryScale} from "./search-discovery-scale.mts";
import {verifyConsent,verifyConsentCustomerScope} from "./consent.mts";
import {verifyPurposeContact} from "./purpose-contact.mts";
import {verifyCadenceVersions} from "./cadence.mts";
import {verifyCadenceEnrollment} from "./cadence-enrollment.mts";
import {verifyMarketingSegments} from "./marketing-segment.mts";
import {verifyMarketingCampaign} from "./marketing-campaign.mts";
import {verifyTelegramAccountStorage} from "./communications-migration.mts";
import {verifyTelegramAccountRpc} from "./telegram-accounts.mts";
import {verifyTelegramCaseIntake} from "./telegram-case-intake.mts";
import {verifyExternalCalendar} from "./external-calendar.mts";
import {verifyWebChat} from "./web-chat.mts";
import {verifyPhoneChannels} from "./phone-channels.mts";
import {verifyMessageComposition} from "./message-composition.mts";
import {verifyCommunicationPreferences} from "./communication-preferences.mts";
import {verifyExternalCalendarUpgrade} from "./external-calendar-upgrade.mts";
import {verifySavedViews} from "./saved-views.mts";
import {verifyPipeline} from "./pipeline.mts";
import {verifyOverdueTasks} from "./task-overdue.mts";
import {verifyTaskReminder} from "./task-reminder.mts";
import {verifyTasks} from "./tasks.mts";
import {verifyRelationships} from "./relationships.mts";
import {verifyAccounts} from "./accounts.mts";
import {verifyContacts} from "./contacts.mts";
import {verifyParties} from "./parties.mts";
import {verifyTaskDueOrdering} from "./task-due-order.mts";
import {verifyPrivacyIntake} from "./privacy-intake.mts";
import {verifyPrivacySubject} from "./privacy-subject.mts";
import {verifyServiceCases} from "./service-cases.mts";
import {verifyServiceRouting} from "./service-routing.mts";
import {verifyProjectsFieldWork} from "./projects-field-work.mts";
import {verifyServiceSla} from "./service-sla.mts";
import {verifyServiceDepth} from "./service-depth.mts";
import {verifyServiceAnalytics} from "./service-analytics.mts";
import {verifyServiceAnalyticsUpgrade} from "./service-analytics-upgrade.mts";
import {verifyServicePublicRepliesUpgrade} from "./service-public-replies-upgrade.mts";
import {verifySalesForecastUpgrade} from "./sales-forecast-upgrade.mts";
import {verifyForecastBridgeUpgrade} from "./forecast-bridge-upgrade.mts";
import {verifyServiceDepthUpgrade} from "./service-depth-upgrade.mts";
import {verifyServiceRoutingUpgrade} from "./service-routing-upgrade.mts";
import {verifyRecentInteractions} from "./interaction-recent.mts";
import {verifyInteractions} from "./interactions.mts";
import {verifyNoteCollaboration} from "./note-collaboration.mts";
import {verifyAutomation} from "./automation.mts";
import {verifyWorkspaceAdmin} from "./workspace-admin.mts";
import {verifyAutomationApprovals} from "./automation-approvals.mts";
import {verifyEnrichment} from "./enrichment.mts";
import {verifyPartyCsv} from "./party-csv.mts";
import {verifyCustomerDataOperationsJobs,verifyPrivacyDataOperations,verifyPrivacyImportMinimization} from "./customer-data-operations-jobs.mts";
import {verifyIdentityResolution,verifyIdentityCandidateScale} from "./identity-resolution.mts";
import {verifyAccountOverview,verifyAccountBusinessOverview} from "./account-overview.mts";
import {verifySalesQuotes} from "./sales-quotes.mts";
import {verifyOrders,verifyOrderFinancialLineage} from "./orders.mts";
import {verifyOrderSettlementUpgrade} from "./orders-settlement-upgrade.mts";
import {verifyContracts} from "./contracts.mts";
import {verifyDocumentWorkflow} from "./documents.mts";
import {verifyContractsUpgrade} from "./contracts-upgrade.mts";
import {verifySubscriptionsUpgrade} from "./subscriptions-upgrade.mts";
import {verifyBuyerLifecycleUpgrade} from "./buyer-lifecycle-upgrade.mts";
import {verifyCatalogPricebook} from "./catalog.mts";
import {verifyCustomerSuccess} from "./customer-success.mts";
import {verifyRetentionPortfolioScale} from "./retention-portfolio.mts";
import {verifyScheduledReportDelivery} from "./report-delivery.mts";
import {verifyBusinessReport} from "./business-report.mts";
import {verifyCustomerSuccessRenewals} from "./customer-success-renewals.mts";
import {verifyCustomerSuccessRenewalUpgrade} from "./customer-success-renewal-upgrade.mts";
import {typedBrowser} from "./typed-browser.mts";
import {fixtureRpc,fixtureRpcError,collectFixturePages} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import {number} from "../../scripts/json-boundary.mts";
import {verifySalesLeads} from "./sales-leads.mts";
import {verifySalesCreate} from "./sales-create.mts";
import {verifySalesUpdate} from "./sales-update.mts";
import {verifySalesPages} from "./sales-pages.mts";
import {verifySalesCoverage,verifyTerritoryBoundary} from "./sales-coverage.mts";
import {verifySalesAdvance} from "./sales-advance.mts";
import {verifySalesSearch} from "./sales-search.mts";
import {verifySalesBoard} from "./sales-board.mts";
import {verifySalesStageRules} from "./sales-stage-rules.mts";
import {verifySalesOwner} from "./sales-owner.mts";
import {verifyPartyAccountSearch} from "./party-account-search.mts";
import {verifyWorkforce,verifyNewEmployeeGuide} from "./workforce.mts";
import {verifySalesLinkedTasks} from "./sales-linked-tasks.mts";
import {verifyLifecycle} from "./lifecycle.mts";
import {verifyCustomerReadParity} from "./customer-read-parity.mts";
import {verifyReceipts} from "./receipts.mts";
import {verifySalesOpportunity} from "./sales-opportunity.mts";
import {verifyDealPartners} from "./sales-partners.mts";
import {verifyForecast} from "./forecast.mts";
import {verifySalesScale} from "./sales-scale.mts";
import {verifySalesCommercial} from "./sales-commercial.mts";
import {verifySalesLifecycle} from "./sales-lifecycle.mts";
import {registerNativeTests} from "./native-harness.mts";

registerNativeTests(async ({cwd,base,worker,testHarness,reloadAutomationWorker,sql,statement,batch,partySnapshot,rpcFetch,call,
 sourceSha,admin,viewer,tenantB,knownService,unknownService,jwt,serviceJwt})=>{
 const describeQueryPlan=(value: unknown)=>JSON.stringify(value,
   (_key,item)=>typeof item==="bigint"?item.toString():item);
 const {id,creation,created,pagingPersonId}=await verifyParties({dispatch:rpcFetch,sql,partySnapshot,admin,viewer,tenantB,knownService,unknownService});

 // Accounts v2: original Account aggregate and D1 trigger, not a pilot record.
 const {accountId,accountInput,accountCreated,accountNextId,accountRetryInput}=await verifyAccounts({dispatch:rpcFetch,sql,id,admin,viewer,tenantB,knownService,unknownService});
 await verifyCatalogPricebook({dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId,base,sourceSha});

 // ContactPoints v2 uses the original Party-owned contact aggregate, NEVER
 // the removed pilot crm_contacts table. No browser-written verified=true.
 const {contactId,contactInput,contactCreated,contactLastId,contactRetryInput}=await verifyContacts({dispatch:rpcFetch,sql,id,pagingPersonId,admin,viewer,tenantB,knownService,unknownService});

 // G3 Relationships v2: original Rust domain owner and one D1, binary
 // Protobuf descriptor, signed JWT + tenant A/B + viewer rights.
 const {rMid,rLast,midRelation,midCreated}=await verifyRelationships({dispatch:rpcFetch,sql,id,pagingPersonId,admin,viewer,tenantB,knownService});

 // Activities v2: real signed workerd binary Protobuf against the ORIGINAL
 // crm-activities Task state, native one-D1 account FK, receipt and audit.
 const {taskOther,taskMid,taskLast,taskMidInput,taskCreated,taskActorSnapshot,taskAudits}=await verifyTasks({dispatch:rpcFetch,sql,accountId,accountNextId,admin,viewer,tenantB,knownService});
 await verifyTaskReminder({dispatch:rpcFetch,sql,taskActorSnapshot,taskAudits,taskOther,taskMid,admin,viewer,tenantB,knownService});

 await verifyOverdueTasks({dispatch:rpcFetch,sql,accountId,accountNextId,admin,viewer,tenantB});

 // Original read-only DataQuality and Identity Resolution, signed binary
 // Connect from the exact generated descriptor, with tenant A/B and viewer.
 await verifyPartyNameQuality(rpcFetch,sql,id,admin,viewer,tenantB);
 const {browserPartyId}=await verifyDataQualityStewardship({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,jwt});
 await verifyDataQualityBrowser({base,admin,adminIdentity:"native-a@example.test",partyId:browserPartyId,sql});

 await verifyIdentityResolution(rpcFetch,sql,id,pagingPersonId,admin,viewer,tenantB);

 const {r3Contact}=await verifyConsent({dispatch:rpcFetch,sql,id,contactId,pagingPersonId,admin,viewer,tenantB,knownService});
 const runTelegramScheduled=async()=>{
   const result=await worker.scheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
   assert.equal(result.outcome,"ok");
 };
 await verifyTelegramAccountStorage({sql,dispatch:rpcFetch,admin,runScheduled:runTelegramScheduled});
 await verifyTelegramAccountRpc({dispatch:rpcFetch,sql,admin,viewer,tenantB,jwt,runScheduled:runTelegramScheduled});


 // Original crm-sales v2: generated binary Connect, original Deal aggregate,
// one tenant D1, exact money, CAS, receipt replay, and atomic stage->Activity.
const sales=DealService.method;
const pipelineSeed=await verifyPipeline({dispatch:rpcFetch,sql,admin,viewer,tenantB});
await verifySavedViews({dispatch:rpcFetch,sql,accountId,admin,viewer,tenantB});
const {dealId,saleCreate,foreignSaleContactId,salesCreated}=await verifySalesCreate({
 dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId,contactId,pagingPersonId
});
// Capture actual original-owner records before subsequent commercial changes.
// The isolated 0085 upgrade test inserts these through the pre-0085 schema.
const commercialUpgradeSeed={
  party:(await sql("SELECT p.* FROM crm_party_records p JOIN crm_account_records a ON a.tenant=p.tenant AND a.primary_party=p.id WHERE a.tenant=? AND a.id=?","tenant-a",accountId))[0],
  account:(await sql("SELECT * FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",accountId))[0],
  pipeline:(await sql("SELECT * FROM crm_sales_pipeline_records WHERE tenant=? AND id=?","tenant-a","pipeline.enterprise"))[0],
  deal:(await sql("SELECT * FROM crm_sales_deal_records WHERE tenant=? AND id=?","tenant-a",dealId))[0],
  catalogItem:(await sql("SELECT * FROM crm_catalog_item_records WHERE tenant=? AND id LIKE 'migration-%' AND version=1 ORDER BY id LIMIT 1","tenant-a"))[0]
};
assert.ok(commercialUpgradeSeed.party&&commercialUpgradeSeed.account&&commercialUpgradeSeed.pipeline&&commercialUpgradeSeed.deal&&commercialUpgradeSeed.catalogItem);
await verifySalesOpportunity({dispatch:rpcFetch,sql,statement,batch,admin,viewer,tenantB,saleCreate});
// Run the partner portal fixture after the original Sales list/search/board/scale
// acceptance: its two dedicated browser/API Deals intentionally share the
// enterprise pipeline and must not contaminate the earlier exact-page fixture.
const {saleUpdated}=await verifySalesUpdate({
 dispatch:rpcFetch,sql,admin,viewer,knownService,dealId,foreignSaleContactId,saleCreate,salesCreated
});
const {advancedSale,closedSale,closeSale}=await verifySalesAdvance({
 dispatch:rpcFetch,sql,admin,viewer,accountId,dealId
});
const {dealOther,dealLast}=await verifySalesPages({
 dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId,dealId
});
await verifySalesSearch({dispatch:rpcFetch,sql,viewer,tenantB,accountId,dealId,dealOther,dealLast});
await verifySalesBoard({dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId,dealLast});
await verifySalesScale({dispatch:rpcFetch,cwd,accountId,viewer,admin,sql,statement,batch,describeQueryPlan,base,sourceSha});
assert.equal((await fixtureRpcError(rpcFetch,sales.listStageDeals,tenantB,{
  pipelineId:"pipeline.enterprise",stageId:"lead"
})).status,404,"tenant B cannot read tenant A pipeline");
assert.equal((await fixtureRpcError(rpcFetch,sales.listStageDeals,viewer,{
  pipelineId:"pipeline.enterprise",stageId:"not-a-stage"
})).status,404,"unmanaged stage is not a valid board column");
assert.equal((await fixtureRpc(rpcFetch,sales.listDeals,viewer,{
  page:{pageSize:1,pageToken:dealLast},pipelineId:"pipeline.enterprise"})
  ).body.deals.length,0);
assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_sales_deal_receipts "+
  "WHERE tenant='tenant-a' AND key IN ('connect-sales-create-main',"+
  "'connect-sales-update-main','connect-sales-advance-main','connect-sales-close-main')"
  ))[0]?.n,4,"original Deal receipt owners and D1 triggers remain singular");
assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' "+
  "AND subject_id='"+dealId+"'"))[0]?.n,4,
  "create + update + two stage transitions each write exactly one audit");

  assert.deepEqual((await sql("SELECT action,actor,request_id FROM crm_audit "+
    "WHERE tenant_id='tenant-a' AND subject_id='"+dealId+"' ORDER BY rowid")),[
    {action:"sales_deals.create",actor:"native-a@example.test",
      request_id:salesCreated.headers.get("x-request-id")},
    {action:"sales_deals.update",actor:"service:ci-fixture.access",
      request_id:saleUpdated.headers.get("x-request-id")},
    {action:"sales_deals.advance",actor:"native-a@example.test",
      request_id:advancedSale.headers.get("x-request-id")},
    {action:"sales_deals.close",actor:"native-a@example.test",
      request_id:closedSale.headers.get("x-request-id")}
  ],"Sales create/update/stage actor and action survive cross-actor replay");
  const linked=(await sql("SELECT delivery_id,task_id,disposition,CASE WHEN task_id IS NULL THEN 1 ELSE 0 END AS no_task,actor,request_id FROM crm_sales_link_delivery_records "+
    "WHERE tenant='tenant-a' AND deal_id='"+dealId+"' ORDER BY deal_version"));
  assert.equal(linked.length,2);
  // One signed server request atomically writes Deal, linked Task (if any),
  // and linked-delivery audits. Distinguish their actions AND subject IDs.
  for(const [i,row] of linked.entries()){
    assert.equal(row.actor,"native-a@example.test");
    assert.equal(row.request_id,(i===0?advancedSale:closedSale).headers.get("x-request-id"));
    assert.equal(row.disposition,i===0?"applied":"ignored");
    assert.equal(row.no_task,i===0?0:1,
      "Ignored delivery must not create a Task; validate SQL NULL, not serialized string");
    const expected=[
      {action:i===0?"sales_deals.advance":"sales_deals.close",subject_id:dealId,
        actor:"native-a@example.test",request_id:row.request_id},
      {action:i===0?"sales_activities_link.applied":"sales_activities_link.ignored",
        subject_id:row.delivery_id,actor:"native-a@example.test",
        request_id:row.request_id},
      ...(row.disposition==="applied"?[{action:"activity_tasks.create",subject_id:row.task_id,
        actor:"native-a@example.test",request_id:row.request_id}]:[])
    ].sort((a,b)=>a.action.localeCompare(b.action));
    const actual=(await sql("SELECT action,subject_id,actor,request_id FROM crm_audit "+
      "WHERE tenant_id='tenant-a' AND request_id='"+row.request_id+"' ORDER BY action"));
    assert.deepEqual(actual,expected,
      "One AdvanceStage request must commit attributed Deal + Task + delivery audit together");
  }
  await verifySalesLinkedTasks({dispatch:rpcFetch,sql,linked,admin,viewer,tenantB,knownService,
   dealId,dealLast,accountId,accountNextId,taskMid});
  await verifySalesLifecycle({dispatch:rpcFetch,sql,statement,batch,accountId,dealId,dealLast,
    admin,viewer,pipelineSeed,closeSale});
 console.log(JSON.stringify({event:"crm.native-g3-party-v3",
   result:"PASS",generated_binary:true,owner:"crm.parties",
   rpc_methods:["CreateParty","UpdateParty","GetParty","ListParties"],
   signed_access:true,tenant_ab:true,viewer_mutation_denied:true,
   original_d1_cas:true,d1_receipts:true,d1_audit:true,
   published_active:true}));

 assert.equal((await call("/crm.future.v9.FutureService/NotRegistered",viewer,"POST")).status,501);

 // Privacy intake: execute original domain transitions through binary Connect.

 await verifyPrivacyIntake({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,unknownService});

 await verifyPrivacySubject({dispatch:rpcFetch,sql,id,pagingPersonId,r3Contact,admin,viewer,tenantB,knownService});

 // Immutable configuration only: no provider I/O or Party mutation.
 await verifyEnrichment({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,unknownService});
 await verifyKnowledge({dispatch:rpcFetch,sql,admin,viewer,tenantB,jwt,base,sourceSha});

 const {linkedTaskId}=await verifyAccountOverview({
   dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId,partyId:id,contactId,
   relationshipId:rMid,dealId,taskId:taskMid,otherTaskId:taskOther,
 });
 await verifyPartyCsv({dispatch:rpcFetch,rpcFetch,sql,partySnapshot,admin,viewer,tenantB,knownService,unknownService});
 await verifyCustomerReadParity({dispatch:rpcFetch,sql,admin,viewer,tenantB,id,accountId,contactId,rMid,dealId,linkedTaskId});
 // SK-05: the SAME binary Connect + signed worker + original Activities D1
 // validates completed calls/meetings/notes independently of Sales stage audit.
 const runScheduled=(input:Parameters<typeof worker.scheduled>[0])=>
   testHarness.getWorker("crm-rust-party-ci-local").scheduled(input);
 const {eventLater,eventEarlier,eventNote,failedId}=await verifyInteractions({
   dispatch:rpcFetch,sql,accountId,accountNextId,dealId,sourceSha,admin,viewer,tenantB,
   runScheduledProbe:async()=>{
 // The actual scheduled entrypoint is invoked twice before any rule exists.
 // It must be a true no-op: no Task, run, source consumption or audit write.
 const scheduledAuditBefore=(await sql(
   "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n;
 const scheduledTaskBefore=(await sql(
   "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=?","tenant-a"))[0]?.n;
 const scheduledRunBefore=(await sql(
   "SELECT COUNT(*) AS n FROM crm_activity_automation_runs WHERE tenant=?","tenant-a"))[0]?.n;
 const logStart=testHarness.getLogs().length;
 for(let attempt=0;attempt<2;attempt++){
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date()});
   assert.equal(result.outcome,"ok","native scheduled Worker must dispatch without an exception");
   assert.equal(result.noRetry,false);
 }
 const scheduledLogs=testHarness.getLogs().slice(logStart).map(entry=>String(entry.message));
 assert.ok(scheduledLogs.some(message=>message.includes("CRM_AUTOMATION_SCHEDULED_DISPATCH:")),
   "actual Rust scheduled callback must execute the durable dispatcher");
 assert.equal(scheduledLogs.some(message=>message.includes("DISABLED")),false);
 assert.equal((await sql(
   "SELECT COUNT(*) AS n FROM crm_activity_automation_source_events WHERE tenant=?","tenant-a"))[0]?.n,3,
   "cron must not consume or duplicate Interaction source events");
 assert.equal((await sql(
   "SELECT COUNT(*) AS n FROM crm_activity_automation_runs WHERE tenant=?","tenant-a"))[0]?.n,
   scheduledRunBefore,"no matching rules must not claim runs");
 assert.equal((await sql(
   "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant=?","tenant-a"))[0]?.n,
   scheduledTaskBefore,"no matching rules must not create Tasks");
 assert.equal((await sql(
   "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,
   scheduledAuditBefore,"no matching rules must not write audit");
 console.log(JSON.stringify({event:"crm.native-sk08a-scheduled-boundary",result:"PASS",
   native_workerd_handler:true,repeat_count:2,no_matching_rule_no_effect:true,
   no_task_creation:true,no_new_audit:true,production_cron_enabled:true}));

   },
   cleanupLongestInteraction:async(cleanupId,cleanupKey)=>{
 await batch([
   statement("DELETE FROM crm_activity_automation_source_events WHERE tenant=? AND source_id=?",
     "tenant-a",cleanupId),
   statement("DELETE FROM crm_activity_interaction_receipts WHERE tenant=? AND key=?",
     "tenant-a",cleanupKey),
   statement("DELETE FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action=?",
     "tenant-a",cleanupId,"activities.interaction.recorded"),
   statement("DELETE FROM crm_activity_interactions WHERE tenant=? AND id=?",
     "tenant-a",cleanupId)
 ]);
   },
 });

 await verifyTaskDueOrdering({dispatch:rpcFetch,sql,accountNextId,admin,viewer,tenantB});

 await verifyRecentInteractions({dispatch:rpcFetch,sql,accountId,accountNextId,dealId,eventLater,eventEarlier,eventNote,failedId,sourceSha,admin,viewer,tenantB});
 await verifyExternalCalendar({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,unknownService,taskId:taskMid,interactionId:eventLater});
 await verifyExternalCalendarUpgrade(cwd);

 await verifyWorkforce({dispatch:rpcFetch,sql,jwt,accountId,admin,viewer,tenantB,knownService});
 const {foreignAccount,webChatCaseFixture}=await verifyServiceCases({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,jwt});
 await verifyServiceRouting({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService});
 const customerSuccessContext=await verifyCustomerSuccess({dispatch:rpcFetch,sql,accountId,admin,viewer,tenantB});
 await verifyCustomerSuccessRenewals({dispatch:rpcFetch,sql,accountId,dealId,admin,viewer,tenantB,...customerSuccessContext});
 await verifyServiceSla({dispatch:rpcFetch,sql,admin,viewer,tenantB,sourceSha,runScheduled:async(offsetMs=0)=>{
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)});
   assert.equal(result.outcome,"ok");
 }});
 await verifyServiceDepth({dispatch:rpcFetch,sql,admin,viewer,tenantB,jwt});
 await verifyServiceAnalytics({dispatch:rpcFetch,sql,admin,viewer,tenantB});
 await verifyServiceAnalyticsUpgrade(cwd);
 await verifyServicePublicRepliesUpgrade(cwd);
 await verifyServiceDepthUpgrade(cwd);
 await verifyServiceRoutingUpgrade(cwd);
 await verifyCustomerSuccessRenewalUpgrade(cwd);
 await verifySalesForecastUpgrade(cwd);
 await verifyForecastBridgeUpgrade(cwd);
 const forecastReviewerEmail="native-forecast-reviewer@example.test";
 await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",forecastReviewerEmail,"tenant-a","admin");
 const forecastReviewer=jwt(forecastReviewerEmail);
 const tickIntake=async(offsetMs=0)=>assert.equal((await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)})).outcome,"ok");
 await verifyWebChat({dispatch:rpcFetch,sql,runScheduled:tickIntake,admin,viewer,tenantB,knownService,unknownService,...webChatCaseFixture});
 await verifyPhoneChannels({dispatch:rpcFetch,sql,runScheduled:tickIntake,admin,viewer,tenantB,knownService,unknownService,...webChatCaseFixture});
 await verifyTelegramCaseIntake({dispatch:rpcFetch,sql,runScheduled:tickIntake,admin,viewer,tenantB,...webChatCaseFixture});
 await verifyMessageComposition({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,unknownService});
 await verifyCommunicationPreferences({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,partyId:browserPartyId});
 await verifyWorkspaceAdmin({dispatch:rpcFetch,sql,admin,viewer,tenantB,jwt});
 await typedBrowser({base,admin,viewer,tenantB,sql,sourceSha,runScheduled,adminIdentity:"native-a@example.test",foreignAccount,forecastReviewer});
 const salesAuditBeforeFilter=number((await sql("SELECT COUNT(*) AS n FROM crm_audit"))[0]?.n);
 const collectDeals=(pageSize:number,filter:{accountId?:string}={})=>collectFixturePages(async pageToken=>{
   const {body}=await fixtureRpc(rpcFetch,sales.listDeals,viewer,{...filter,page:{pageSize,pageToken}});
   return {items:body.deals,nextPageToken:body.pageInfo?.nextPageToken};
 },pageSize);
 assert.deepEqual((await collectDeals(1,{accountId})).map(d=>d.dealId),
   (await collectDeals(100)).filter(d=>d.accountId===accountId).map(d=>d.dealId));
 assert.deepEqual((await fixtureRpc(rpcFetch,sales.listDeals,tenantB,{accountId})).body.deals,[]);
 assert.deepEqual((await fixtureRpc(rpcFetch,sales.listDeals,viewer,{accountId:"missing-account"})).body.deals,[]);
 assert.equal((await fixtureRpcError(rpcFetch,sales.listDeals,viewer,{accountId:"bad/id"})).status,400);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit"))[0]?.n,salesAuditBeforeFilter);
 await verifyPartyAccountSearch({dispatch:rpcFetch,sql,partySnapshot,cwd,base,sourceSha,id,admin,viewer,tenantB});
 await verifyForecast({dispatch:rpcFetch,sql,accountId,admin,viewer,tenantB});
 await verifyReceipts({dispatch:rpcFetch,sql,call,admin,viewer,tenantB,saleCreate,accountRetryInput,contactRetryInput,
   party:{id,other:"binary-rpc-proof-01",key:creation.precondition.idempotencyKey,headers:created.headers},
   account:{id:accountId,other:accountNextId,key:accountInput.precondition.idempotencyKey,headers:accountCreated.headers},
   contact:{id:contactId,other:contactLastId,key:contactInput.precondition.idempotencyKey,headers:contactCreated.headers},
   relationship:{id:rMid,other:rLast,key:midRelation.precondition.idempotencyKey,headers:midCreated.headers},
   task:{id:taskMid,other:taskLast,key:taskMidInput.precondition.idempotencyKey,headers:taskCreated.headers}});
 await verifySalesOwner({dispatch:rpcFetch,sql,accountId,admin,viewer,tenantB,jwt});
 await verifySalesCoverage({dispatch:rpcFetch,sql,accountId,admin,viewer,tenantB});
 await verifySalesCommercial({dispatch:rpcFetch,sql,statement,batch,accountId,admin,viewer,tenantB,forecastReviewer});
 await verifyLifecycle({dispatch:rpcFetch,sql,jwt,accountId,admin,viewer,tenantB});
 const automationFixture={dispatch:rpcFetch,sql,accountId,contactId,existingDealId:dealId,admin,viewer,tenantB,knownService,jwt,serviceJwt,runScheduled,reloadAutomationWorker};
 await verifyAutomation(automationFixture);
 await verifyAutomationApprovals({...automationFixture,jwt});
 // Exercise the populated D1 upgrade on genuine signed graph rows, not an
 // empty migration database. Narrow only the old kind CHECK in this isolated
 // fixture, then apply the exact 0118 DDL with preserved child FKs/rowids.
 const intentUpgrade=readFileSync(new URL("../../migrations/0118_wave10_cadence_workflow.sql",import.meta.url),"utf8");
 const intentTables=["crm_activity_automation_action_intents","crm_activity_automation_action_execution",
   "crm_activity_automation_action_admissions","crm_activity_automation_action_confirmations",
   "crm_activity_automation_action_failures","crm_activity_automation_approval_gates"];
 const intentSnapshot=async()=>Object.fromEntries(await Promise.all(intentTables.map(async table=>[
   table,await sql("SELECT rowid AS original_rowid,* FROM "+table+" ORDER BY rowid")
 ] as const)));
 const beforeIntentUpgrade=await intentSnapshot();
 for(const table of intentTables.slice(0,4))assert.ok(beforeIntentUpgrade[table]?.length,table);
 const migrationStatements=(source:string)=>source.split("\n").filter(line=>!line.trimStart().startsWith("--"))
   .join("\n").split(/\n(?=CREATE |DROP |INSERT |PRAGMA )/).map(chunk=>chunk.trim()).filter(Boolean);
 const boundary=intentUpgrade.indexOf("DROP TRIGGER crm_activity_automation_serial_rule_insert;");
 assert.ok(boundary>0);
 const oldCheck=intentUpgrade.slice(0,boundary).replace("'enroll_cadence','change_cadence','create_document','issue_document','cancel_document_draft','void_document','queue_purpose_contact','escalate_sla'","'enroll_cadence','escalate_sla'");
 await batch(migrationStatements(oldCheck).map(query=>statement(query)));
 assert.deepEqual(await intentSnapshot(),beforeIntentUpgrade);
 assert.ok(!String((await sql("SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_activity_automation_action_intents'"))[0]?.sql).includes("'change_cadence'"));
 const removeNewGuards=["crm_activity_automation_change_cadence_rule_insert","crm_activity_automation_change_cadence_rule_update",
   "crm_activity_automation_change_cadence_claim_guard","crm_sales_automation_cadence_change_guard",
   "crm_activity_automation_create_document_rule_insert","crm_activity_automation_create_document_rule_update",
   "crm_activity_automation_create_document_claim_guard","crm_activity_automation_change_document_rule_insert",
   "crm_activity_automation_change_document_rule_update","crm_activity_automation_change_document_claim_guard",
   "crm_activity_automation_queue_purpose_contact_rule_insert","crm_activity_automation_queue_purpose_contact_rule_update",
   "crm_activity_automation_queue_purpose_contact_claim_guard"].map(name=>"DROP TRIGGER "+name+";");
 await batch([...removeNewGuards,...migrationStatements(intentUpgrade)].map(query=>statement(query)));
 assert.deepEqual(await intentSnapshot(),beforeIntentUpgrade,"populated action upgrade must retain original immutable history");
 assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
 assert.ok(String((await sql("SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_activity_automation_action_intents'"))[0]?.sql).includes("'change_cadence'"));
 assert.ok(String((await sql("SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_activity_automation_action_intents'"))[0]?.sql).includes("'create_document'"));
 for(const kind of ["issue_document","cancel_document_draft","void_document","queue_purpose_contact"])assert.ok(String((await sql("SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_activity_automation_action_intents'"))[0]?.sql).includes("'"+kind+"'"));
 console.log(JSON.stringify({event:"crm.wave10.automation-populated-0118-upgrade",result:"PASS",rows_preserved:true,child_foreign_keys:true,original_rowids:true,old_kind_check:true,new_kind_check:true}));

 await verifySalesLeads({dispatch:rpcFetch,sql,admin,viewer,tenantB});
 // A separate human reviewer, enrolled only in the isolated native fixture.
 const reviewerEmail="native-quote-reviewer@example.test";
 await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",reviewerEmail,"tenant-a","admin");
 const quoteDealId="quote-fixture-"+crypto.randomUUID();
 // The original sales fixture account is explicitly inactive; Catalog rejects it.
 const quoteAccountId=String((await sql("SELECT id FROM crm_account_records WHERE tenant=? AND id LIKE 'account-aaa-active-%' LIMIT 1","tenant-a"))[0]?.id??"");
 assert.ok(quoteAccountId,"Quote fixture needs an existing active account");
 await fixtureRpc(rpcFetch,sales.createDeal,admin,{dealId:quoteDealId,name:"Quote fixture",accountId:quoteAccountId,stage:{pipelineId:"pipeline.enterprise",stageId:"lead"},precondition:{idempotencyKey:"quote-deal-"+quoteDealId}});
 const orderQuoteFixture=await verifySalesQuotes({dispatch:rpcFetch,sql,admin,reviewer:jwt(reviewerEmail),reviewerEmail,jwt,runScheduled,reloadAutomationWorker,viewer,tenantB,buyer:jwt("native-buyer@example.test"),dealId:quoteDealId,accountId:quoteAccountId,base,sourceSha});
 const settlementOrderId=await verifyOrders({dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId:quoteAccountId,base,sourceSha,...orderQuoteFixture});
 const settlementOrderEvents=await sql("SELECT tenant,order_id,version,action,actor,request_id,CAST(occurred_at_unix_nanos AS TEXT) occurred_at_unix_nanos,quote_id,quote_revision,account_id,quote_snapshot,snapshot,idempotency_key,idempotency_digest FROM crm_order_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",settlementOrderId);
 // Preserve the original pre-link W7 settlement fixture for its populated upgrade.
 const settlementEvidenceEvents=await sql("SELECT * FROM crm_order_settlement_events WHERE tenant=? AND order_id=? AND version<=11 ORDER BY version","tenant-a",settlementOrderId);
 await verifyOrderSettlementUpgrade(cwd,settlementOrderEvents,settlementEvidenceEvents,{
   party:commercialUpgradeSeed.party,account:commercialUpgradeSeed.account,pipeline:commercialUpgradeSeed.pipeline,
   deal:commercialUpgradeSeed.deal,catalogItem:commercialUpgradeSeed.catalogItem
 });
 const {contractFixtureId,legacyPaymentDocumentId}=await verifyContracts({
   dispatch:rpcFetch,sql,admin,viewer,tenantB,jwt,buyer:jwt("native-buyer@example.test"),
   applyAttachmentDdl:async()=>{
     // Exact additive 0094 DDL in the isolated populated native D1. Both
     // objects are replaced atomically; the migration ledger stays intact.
     const ddl=readFileSync(new URL("../../migrations/0094_wave10_interaction_documents.sql",import.meta.url),"utf8");
     const cut=ddl.indexOf("CREATE TRIGGER crm_activity_interaction_document_guard");
     assert.ok(cut>0);
     await batch([
       statement("DROP TRIGGER crm_activity_interaction_document_guard"),
       statement("DROP VIEW crm_activity_document_sources"),
       statement(ddl.slice(0,cut).trim()),
       statement(ddl.slice(cut).trim())
     ]);
   },
   buyerTwo:jwt("native-buyer-two@example.test"),
   buyerOrderId:settlementOrderId,buyerGrantId:orderQuoteFixture.buyerGrantId,
   accountId:quoteAccountId,base,sourceSha
 },orderQuoteFixture.approvedUnacceptedQuoteId);
 const contractSeed=(await sql("SELECT tenant,contract_id,version,order_id,order_version,account_id,quote_id,quote_revision,action,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,snapshot,idempotency_key,idempotency_digest FROM crm_contract_events WHERE tenant=? AND contract_id=? AND version=1","tenant-a",contractFixtureId))[0];
 assert.ok(contractSeed&&typeof contractSeed.order_id==="string");
 const orderSeed=await sql("SELECT tenant,order_id,version,action,actor,request_id,CAST(occurred_at_unix_nanos AS TEXT) occurred_at_unix_nanos,quote_id,quote_revision,account_id,quote_snapshot,snapshot,idempotency_key,idempotency_digest FROM crm_order_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",contractSeed.order_id);
 await verifyContractsUpgrade(cwd,orderSeed,contractSeed);
 const contractEvents=await sql("SELECT tenant,contract_id,version,order_id,order_version,account_id,quote_id,quote_revision,action,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,snapshot,idempotency_key,idempotency_digest FROM crm_contract_events WHERE tenant=? AND contract_id=? ORDER BY version","tenant-a",contractFixtureId);
 // Reuse real typed-owner synthetic rows for the populated F3.1 upgrade.
 const issuedDocument=(await sql("SELECT document_id,source_id,source_version,account_id,version FROM crm_document_heads WHERE tenant=? AND kind='payment_request' AND status='issued' ORDER BY sequence LIMIT 1","tenant-a"))[0];
 assert.ok(typeof issuedDocument?.document_id==="string"&&typeof issuedDocument.source_id==="string"&&typeof issuedDocument.account_id==="string"&&typeof issuedDocument.source_version==="number");
 await verifyDocumentWorkflow({dispatch:rpcFetch,sql,admin,viewer,tenantB,sourceSha,runScheduled:async(offsetMs=0)=>{
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)});
   assert.equal(result.outcome,"ok");
 }},issuedDocument.document_id);
 const issuedDocumentVersion=issuedDocument.version;
 assert.ok(typeof issuedDocumentVersion==="number");
 const otherFinancialOrder=(await sql("SELECT order_id FROM crm_order_records WHERE tenant=? AND order_id LIKE 'order-cancel-%' AND order_id<>? ORDER BY order_id LIMIT 1","tenant-a",settlementOrderId))[0]?.order_id;
 assert.ok(typeof otherFinancialOrder==="string");
 await verifyOrderFinancialLineage({dispatch:rpcFetch,sql,admin,viewer,tenantB},
   {id:contractFixtureId,orderId:String(contractSeed.order_id),version:Number(contractSeed.version),orderVersion:Number(contractSeed.order_version)},
   {id:String(issuedDocument.document_id),orderId:String(issuedDocument.source_id),version:issuedDocumentVersion,sourceVersion:Number(issuedDocument.source_version)},
   otherFinancialOrder);
 // Financial lineage uses the current issued replacement. Historical migration
 // must instead replay the original invoice (create, optional edit, issue, void).
 const legacyDocument=(await sql("SELECT document_id,source_id,source_version,account_id FROM crm_document_events WHERE tenant=? AND document_id=? AND kind='payment_request' AND action='issue'","tenant-a",legacyPaymentDocumentId))[0];
 assert.ok(legacyDocument&&typeof legacyDocument.source_id==="string"&&typeof legacyDocument.account_id==="string"&&typeof legacyDocument.source_version==="number");
 assert.notEqual(legacyPaymentDocumentId,issuedDocument.document_id);
 assert.equal(legacyDocument.source_id,issuedDocument.source_id);
 assert.equal(legacyDocument.source_version,issuedDocument.source_version);
 assert.equal(legacyDocument.account_id,issuedDocument.account_id);
 const documentEvents=await sql("SELECT * FROM crm_document_events WHERE tenant=? AND document_id=? ORDER BY version","tenant-a",legacyPaymentDocumentId);
 assert.ok(documentEvents.length>=3&&documentEvents[0]?.action==="create"&&documentEvents.at(-1)?.action==="void");
 assert.equal(documentEvents.filter(event=>event.action==="issue").length,1);
 const documentTemplates=await sql("SELECT DISTINCT t.* FROM crm_document_templates t JOIN crm_document_events e ON e.tenant=t.tenant AND e.template_id=t.template_id AND e.template_revision=t.revision WHERE e.tenant=? AND e.document_id=? ORDER BY t.revision","tenant-a",legacyPaymentDocumentId);
 const documentOrderEvents=await sql("SELECT tenant,order_id,version,action,actor,request_id,CAST(occurred_at_unix_nanos AS TEXT) occurred_at_unix_nanos,quote_id,quote_revision,account_id,quote_snapshot,snapshot,idempotency_key,idempotency_digest FROM crm_order_events WHERE tenant=? AND order_id=? AND version<=CAST(? AS INTEGER) ORDER BY version","tenant-a",issuedDocument.source_id,String(issuedDocument.source_version));
 const documentAccount=(await sql("SELECT * FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",issuedDocument.account_id))[0];
 assert.ok(documentAccount&&typeof documentAccount.primary_party==="string");
 const documentParty=(await sql("SELECT * FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",documentAccount.primary_party))[0];
 assert.ok(documentParty);
 // Reuse actual pre-Case F1 events from the just-proven native usage scenario.
 const usageSeed=(await sql("SELECT subscription_id,contract_id FROM crm_subscription_events WHERE tenant=? AND usage_case_id IS NOT NULL LIMIT 1","tenant-a"))[0];
 // Seed the real W8 internal partner-grant history before the populated migration snapshot.
 await verifyDealPartners({dispatch:rpcFetch,sql,admin,viewer,tenantB,jwt,customerAccountId:accountId,base,sourceSha});
 // Prove the reserved Buyer Lifecycle migration preserves populated W8 owner history.
 const quoteGrantHead=(await sql("SELECT g.grant_id FROM crm_sales_quote_grant_events g WHERE g.tenant=? AND g.action='issue' AND json_extract(g.state,'$.member_version')>0 AND g.version=(SELECT MAX(n.version) FROM crm_sales_quote_grant_events n WHERE n.tenant=g.tenant AND n.grant_id=g.grant_id) AND EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.subject') AND m.active=1 AND m.version=json_extract(g.state,'$.member_version')) ORDER BY g.occurred_at_unix_nanos DESC LIMIT 1","tenant-a"))[0];
 assert.ok(typeof quoteGrantHead?.grant_id==="string","A live W8 member quote grant is required");
 const quoteGrantEvents=await sql("SELECT * FROM crm_sales_quote_grant_events WHERE tenant=? AND grant_id=? ORDER BY version","tenant-a",quoteGrantHead.grant_id);
 const quoteGrantState=JSON.parse(String(quoteGrantEvents[0]?.state)) as {subject?:string};
 assert.ok(typeof quoteGrantState.subject==="string");
 const quoteUser=(await sql("SELECT * FROM crm_users WHERE tenant_id=? AND email=?","tenant-a",quoteGrantState.subject))[0];
 assert.ok(quoteUser,"The exact member version for the W8 quote grant must be preserved");
 const partnerGrantHead=(await sql("SELECT grant_id,deal_id FROM crm_sales_partner_grant_events WHERE tenant=? AND COALESCE(json_extract(state,'$.scope.external_recipient'),0)=0 ORDER BY grant_id LIMIT 1","tenant-a"))[0];
 assert.ok(typeof partnerGrantHead?.grant_id==="string"&&typeof partnerGrantHead.deal_id==="string","A W8 internal partner grant is required");
 const partnerGrantEvents=await sql("SELECT * FROM crm_sales_partner_grant_events WHERE tenant=? AND grant_id=? ORDER BY version","tenant-a",partnerGrantHead.grant_id);
 const partnerGrantState=JSON.parse(String(partnerGrantEvents[0]?.state)) as {scope?:{partner_account_id?:string}};
 assert.ok(typeof partnerGrantState.scope?.partner_account_id==="string");
 const partnerDeal=(await sql("SELECT * FROM crm_sales_deal_records WHERE tenant=? AND id=?","tenant-a",partnerGrantHead.deal_id))[0];
 assert.ok(partnerDeal&&typeof partnerDeal.account_id==="string");
 const partnerDealState=JSON.parse(String(partnerDeal.state)) as {stage?:{pipeline_id?:string;stage_id?:string;ordinal?:number}};
 const partnerStage=partnerDealState.stage;
 assert.ok(partnerStage&&typeof partnerStage.pipeline_id==="string"&&typeof partnerStage.stage_id==="string"&&typeof partnerStage.ordinal==="number");
 const partnerPipeline=(await sql("SELECT * FROM crm_sales_pipeline_records WHERE tenant=? AND id=?","tenant-a",partnerStage.pipeline_id))[0];
 assert.ok(partnerPipeline,"The exact W8 pipeline catalog for the historical Deal is required");
 const partnerPipelineState=JSON.parse(String(partnerPipeline.state)) as {archived?:boolean;stages?:Array<{stage_id?:string;ordinal?:number;archived?:boolean}>};
 assert.ok(partnerPipelineState.archived!==true&&partnerPipelineState.stages?.some(stage=>stage.stage_id===partnerStage.stage_id&&stage.ordinal===partnerStage.ordinal&&stage.archived!==true),
   "The historical Deal's exact stage must exist in its source pipeline catalog");
 const partnerDealAccount=(await sql("SELECT * FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",partnerDeal.account_id))[0];
 const partnerAccount=(await sql("SELECT * FROM crm_account_records WHERE tenant=? AND id=?","tenant-a",partnerGrantState.scope.partner_account_id))[0];
 assert.ok(partnerDealAccount&&partnerAccount&&typeof partnerDealAccount.primary_party==="string"&&typeof partnerAccount.primary_party==="string");
 const accountRows=[...new Map([partnerDealAccount,partnerAccount].map(row=>[String(row.id),row])).values()];
 const partyRows=[...new Set(accountRows.map(row=>String(row.primary_party)))].map(id=>id);
 const parties=await Promise.all(partyRows.map(async id=>(await sql("SELECT * FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",id))[0]));
 assert.ok(parties.every(Boolean));
 const upgradeOrderIds=[...new Set([settlementOrderId,String(issuedDocument.source_id)])].sort();
 const upgradeOrderEvents:Record<string,unknown>[]=[];
 const upgradeSettlementEvents:Record<string,unknown>[]=[];
 const upgradeReturnIntentEvents:Record<string,unknown>[]=[];
 for(const orderId of upgradeOrderIds){
   upgradeOrderEvents.push(...await sql("SELECT * FROM crm_order_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId));
   upgradeSettlementEvents.push(...await sql("SELECT * FROM crm_order_settlement_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId));
   upgradeReturnIntentEvents.push(...await sql("SELECT * FROM crm_order_return_intent_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",orderId));
 }
 await verifyBuyerLifecycleUpgrade(cwd,{
   tenant:(await sql("SELECT * FROM crm_tenants WHERE id=?","tenant-a"))[0]!,
   quoteUser,parties:parties as Record<string,unknown>[],accounts:accountRows as Record<string,unknown>[],deal:partnerDeal,
   pipeline:partnerPipeline,
   quoteGrantId:String(quoteGrantHead.grant_id),quoteGrantEvents:quoteGrantEvents as Record<string,unknown>[],
   partnerGrantId:String(partnerGrantHead.grant_id),partnerGrantEvents:partnerGrantEvents as Record<string,unknown>[],
   orderEvents:upgradeOrderEvents,settlementEvents:upgradeSettlementEvents,returnIntentEvents:upgradeReturnIntentEvents,
   documentTemplates:documentTemplates as Record<string,unknown>[],documentEvents:documentEvents as Record<string,unknown>[]
 });

 assert.ok(typeof usageSeed?.subscription_id==="string"&&typeof usageSeed.contract_id==="string");
 const oldSubscriptionEvents=await sql("SELECT tenant,subscription_id,version,contract_id,contract_version,observed_contract_version,account_id,line_index,plan_id,plan_version,CAST(period_start AS TEXT) period_start,CAST(period_end AS TEXT) period_end,action,usage_code,usage_unit,usage_amount,usage_reference,snapshot,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,idempotency_key,idempotency_digest FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND version<10 ORDER BY version","tenant-a",usageSeed.subscription_id);
 assert.equal(oldSubscriptionEvents.length,9);
 const oldSubscriptionPlans=await sql("SELECT DISTINCT p.tenant,p.plan_id,p.version,p.catalog_item_id,p.catalog_item_version_id,p.price_book_version_id,p.snapshot,p.actor,p.request_id,CAST(p.occurred_at AS TEXT) occurred_at,p.idempotency_key,p.idempotency_digest FROM crm_subscription_plan_revisions p JOIN crm_subscription_events e ON e.tenant=p.tenant AND e.plan_id=p.plan_id AND e.plan_version=p.version WHERE e.tenant=? AND e.subscription_id=? AND e.version<10 ORDER BY p.version","tenant-a",usageSeed.subscription_id);
 const observedHeads=new Set(oldSubscriptionEvents.map(row=>row.observed_contract_version));
 assert.equal(observedHeads.size,1,"legacy subscription fixture uses one executed contract head");
 const observedHead=oldSubscriptionEvents[0]?.observed_contract_version;
 assert.equal(typeof observedHead,"number");
 const usageContracts=await sql("SELECT tenant,contract_id,version,order_id,order_version,account_id,quote_id,quote_revision,action,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,snapshot,idempotency_key,idempotency_digest FROM crm_contract_events WHERE tenant=? AND contract_id=? AND version<=CAST(? AS INTEGER) ORDER BY version","tenant-a",usageSeed.contract_id,String(observedHead));
 assert.ok(typeof usageContracts[0]?.order_id==="string");
 const usageOrders=await sql("SELECT tenant,order_id,version,action,actor,request_id,CAST(occurred_at_unix_nanos AS TEXT) occurred_at_unix_nanos,quote_id,quote_revision,account_id,quote_snapshot,snapshot,idempotency_key,idempotency_digest FROM crm_order_events WHERE tenant=? AND order_id=? ORDER BY version","tenant-a",usageContracts[0].order_id);
 await verifySubscriptionsUpgrade(cwd,orderSeed,contractEvents,{events:documentEvents,templates:documentTemplates,orderEvents:documentOrderEvents,account:documentAccount,party:documentParty},
   {events:oldSubscriptionEvents,plans:oldSubscriptionPlans,contracts:usageContracts,orders:usageOrders});

 await verifyAccountBusinessOverview({dispatch:rpcFetch,sql,admin,viewer,tenantB,base,
   commercialAccountId:quoteAccountId,successAccountId:accountId,
   documentAccountId:issuedDocument.account_id,emptyAccountId:accountNextId});

 // Keep this write-heavy fixture last: it creates a bounded set of Parties and
 // proves the durable CSV job path without changing earlier acceptance fixtures.
 await verifyCustomerDataOperationsJobs({dispatch:rpcFetch,sql,admin,viewer,tenantB,runScheduled:async(offsetMs=0)=>{
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)});
   assert.equal(result.outcome,"ok");
 }});
 await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)","tenant-privacy-data","Privacy data fixture");
 await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
   "privacy-data-admin@example.test","tenant-privacy-data","admin",
   "privacy-data-viewer@example.test","tenant-privacy-data","viewer");
 await verifyPrivacyDataOperations({dispatch:rpcFetch,sql,
   admin:jwt("privacy-data-admin@example.test"),viewer:jwt("privacy-data-viewer@example.test")});
 await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)","tenant-privacy-import-min","Privacy import minimization fixture");
 await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
   "privacy-import-min-admin@example.test","tenant-privacy-import-min","admin",
   "privacy-import-min-viewer@example.test","tenant-privacy-import-min","viewer");
 await verifyPrivacyImportMinimization({dispatch:rpcFetch,sql,
   admin:jwt("privacy-import-min-admin@example.test"),viewer:jwt("privacy-import-min-viewer@example.test")});
 // The scale fixture must run after all tests that assume smaller datasets.
 await verifyConsentCustomerScope({dispatch:rpcFetch,sql,admin,viewer});
 await verifyCadenceVersions({dispatch:rpcFetch,sql,admin,viewer,tenantB,sourceSha});
 await verifyCadenceEnrollment({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,sourceSha,runScheduled:async(offsetMs=0)=>{
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)});
   assert.equal(result.outcome,"ok");
 }});
 await verifyMarketingSegments({dispatch:rpcFetch,sql,admin,viewer,tenantB,sourceSha});
 await verifyMarketingCampaign({dispatch:rpcFetch,sql,admin,viewer,tenantB,sourceSha,base,runScheduled:async(offsetMs=0)=>{
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)});
   assert.equal(result.outcome,"ok");
 }});
 await verifyPurposeContact({dispatch:rpcFetch,sql,admin,viewer,tenantB,sourceSha,base,runScheduled:async(offsetMs=0)=>{
   const result=await runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(Date.now()+offsetMs)});
   assert.equal(result.outcome,"ok");
 }});
  // Identity scale is independent of the legacy tenant A bounded CSV fixtures.
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)","tenant-identity-scale","Identity scale fixture");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    "identity-scale-admin@example.test","tenant-identity-scale","admin",
    "identity-scale-viewer@example.test","tenant-identity-scale","viewer");
  await verifyIdentityCandidateScale(rpcFetch,sql,jwt("identity-scale-admin@example.test"),
    jwt("identity-scale-viewer@example.test"),viewer);
  // Immutable padding belongs last; previous business acceptance uses its smaller original dataset.
  await verifySearchDiscoveryScale({dispatch:rpcFetch,sql,testHarness,admin,viewer,tenantB,
    reviewer:jwt(reviewerEmail),reviewerEmail,sourceSha,orderId:issuedDocument.source_id,accountId:issuedDocument.account_id});
  await verifySalesStageRules({dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId,base,sourceSha});

  // Projects exercises the original Activities Cron and leaves immutable run
  // receipts. Run its independent synthetic scenario after existing native
  // browser/Automation assertions, which deliberately expect their own runs.
  // Preserve all preceding acceptance assertions and the final compiled RPC
  // coverage check; do not erase or hide any committed schedule evidence.
  await verifyProjectsFieldWork({dispatch:rpcFetch,sql,admin,viewer,tenantB,knownService,base,sourceSha,runScheduled});
  const territoryTenant="tenant-territory-boundary",territoryAdmin="territory-boundary-admin@example.test",territoryViewer="territory-boundary-viewer@example.test";
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",territoryTenant,"Territory boundary fixture");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    territoryAdmin,territoryTenant,"admin",territoryViewer,territoryTenant,"viewer");
  await verifyTerritoryBoundary({dispatch:rpcFetch,sql,admin:jwt(territoryAdmin),viewer:jwt(territoryViewer),tenantB,
    tenant:territoryTenant,adminEmail:territoryAdmin,viewerEmail:territoryViewer,sourceSha,base});
  await verifyNoteCollaboration({dispatch:rpcFetch,sql,jwt,admin,viewer,tenantB,otherAccountId:accountNextId,base,sourceSha});
  await verifyNewEmployeeGuide({dispatch:rpcFetch,sql,jwt,admin,viewer,tenantB,base,sourceSha});
  // Independent signed tenant; preserve earlier bounded business fixtures.
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)","tenant-retention-scale","Retention portfolio scale fixture");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1)",
    "retention-scale-admin@example.test","tenant-retention-scale","admin",
    "retention-scale-viewer@example.test","tenant-retention-scale","viewer");
  await verifyRetentionPortfolioScale({dispatch:rpcFetch,sql,
    admin:jwt("retention-scale-admin@example.test"),viewer:jwt("retention-scale-viewer@example.test"),tenantB});
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1),(?,?,?,1),(?,?,?,1)",
    "report-delivery-viewer@example.test","tenant-a","viewer",
    "report-delivery-stale@example.test","tenant-a","viewer",
    "report-delivery-inactive@example.test","tenant-a","viewer");
  await verifyBusinessReport({dispatch:rpcFetch,sql,admin,viewer,tenantB,accountId:quoteAccountId});
  await verifyScheduledReportDelivery({dispatch:rpcFetch,sql,admin,viewer:jwt("report-delivery-viewer@example.test"),
    stale:jwt("report-delivery-stale@example.test"),inactive:jwt("report-delivery-inactive@example.test"),tenantB,runScheduled});

});
