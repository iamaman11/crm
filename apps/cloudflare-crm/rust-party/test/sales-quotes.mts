import assert from "node:assert/strict";
import {fromBinary} from "@bufbuild/protobuf";
import {exportCatalogItemProfile,parseCatalogItemProfile,catalogItemImportRequest,exportConfigurationProfile,parseConfigurationProfile,configurationImportRequest} from "../../../../packages/client/src/cloudflare.ts";
import {randomUUID} from "node:crypto";
import {chromium} from "playwright";
import {CatalogService,CatalogItemKind,CatalogLifecycle,ConfigurationRuleKind} from "../../../../packages/client/gen/crm/catalog/v2/catalog_pb.js";
import {QuoteService,QuoteStatus,QuoteChargeKind,QuoteChargeSourceKind,MarginAssessment,QuoteGrantAction,BuyerQuoteOutcome} from "../../../../packages/client/gen/crm/sales/v2/quote_pb.js";
import {fixtureRpc,fixtureRpcError,fixtureRpcRace,fixtureRpcPath} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {AutomationService,AutomationActionKind,AutomationApprovalMode,AutomationApprovalDecision,AutomationTrigger,AutomationRunStatus} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {OrderService,OrderStatus} from "../../../../packages/client/gen/crm/orders/v2/order_pb.js";
import {MemberService,MemberRole} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture = {
  dispatch:RpcDispatch;
  sql:(statement:string,...bindings:string[])=>Promise<ReadonlyArray<Record<string,unknown>>>;
  jwt:(email:string)=>string;
  reviewerEmail:string;
  runScheduled:(input:{cron:string;scheduledTime:Date})=>Promise<{outcome:string}>;
  reloadAutomationWorker:()=>Promise<void>;
  admin:string; reviewer:string; viewer:string; tenantB:string; buyer:string; dealId:string; accountId:string; base:string; sourceSha:string;
};
const key=()=>({$typeName:"crm.core.v2.MutationPrecondition" as const,idempotencyKey:"quote-"+randomUUID()});
const ts=(ms:number)=>({$typeName:"google.protobuf.Timestamp" as const,seconds:BigInt(Math.floor(ms/1000)),nanos:(ms%1000)*1000000});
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
    sku:"QUOTE-"+randomUUID().slice(0,8),name:"Quote fixture",unit:"each",lifecycle:CatalogLifecycle.ACTIVE,
    costSchedule:{costs:[{unitAmount:{minorUnits:3n,currencyCode:"USD"},sourceReference:"fixture-cost-v1",effectiveFrom:ts(Date.now()-3600000)}]}};
  assert.equal((await fixtureRpc(dispatch,catalog.createCatalogItem,admin,{...item,precondition:key()})).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.publishCatalogItem,admin,{itemId,versionId:itemVersion,precondition:pre(1n)})).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.createPriceBook,admin,{priceBookId:bookId,versionId:bookVersion,name:"Quote fixture",minimumMarginBps:2500,precondition:key()})).status,200);
  const entryId="quote-entry-"+randomUUID();
  assert.equal((await fixtureRpc(dispatch,catalog.addPriceEntry,admin,{
    priceEntryId:entryId,priceBookId:bookId,priceBookVersionId:bookVersion,
    catalogItemId:itemId,catalogItemVersionId:itemVersion,unitAmount:{minorUnits:5n,currencyCode:"USD"},
    quantityMin:"1",customerAccountId:f.accountId,effectiveFrom:ts(Date.now()-3600000),effectiveTo:ts(Date.now()+7*86400000),
    promotion:{sourceReference:"fixture-approved-campaign",sourceVersion:7n},precondition:pre(1n)
  })).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.publishPriceBook,admin,{priceBookId:bookId,versionId:bookVersion,precondition:pre(1n)})).status,200);
  const configurationId="quote-config-"+randomUUID();
  const configurationVersion1="quote-config-v1-"+randomUUID();
  const optionGroups=[
    {groupId:"group-cpu",label:"Processor",minimumSelections:1,maximumSelections:1,options:[
      {optionId:"cpu-x86",label:"x86",requiredOptionIds:[],incompatibleOptionIds:[]},
      {optionId:"cpu-arm",label:"ARM",requiredOptionIds:[],incompatibleOptionIds:[]}
    ]},
    {groupId:"group-os",label:"Operating system",minimumSelections:1,maximumSelections:1,options:[
      {optionId:"os-linux",label:"Linux",requiredOptionIds:[],incompatibleOptionIds:[]},
      {optionId:"os-macos",label:"macOS",requiredOptionIds:[],incompatibleOptionIds:[]}
    ]}
  ];
  const bundles=[{bundleId:"bundle-linux-x86",label:"Linux x86",optionIds:["cpu-x86","os-linux"]}];
  const rules=[{ruleId:"arm-requires-macos",kind:ConfigurationRuleKind.REQUIRES,
    whenOptionId:"cpu-arm",targetOptionId:"os-macos",explanation:"ARM workstations require macOS."}];
  const configurationCreatePrecondition=key();
  const configurationCreate={configurationId,versionId:configurationVersion1,itemId,itemVersionId:itemVersion,
    optionGroups,bundles,rules,precondition:configurationCreatePrecondition};
  assert.equal((await fixtureRpcError(dispatch,catalog.createCatalogConfiguration,viewer,configurationCreate)).status,403);
  const configCreated=await fixtureRpc(dispatch,catalog.createCatalogConfiguration,admin,configurationCreate);
  assert.equal(configCreated.body.configuration?.versionNumber,1n);
  assert.equal((await fixtureRpc(dispatch,catalog.createCatalogConfiguration,admin,configurationCreate)).body.receipt?.replayed,true);
  const configurationPublishPrecondition=pre(1n);
  const configurationPublish={configurationId,versionId:configurationVersion1,precondition:configurationPublishPrecondition};
  assert.equal((await fixtureRpc(dispatch,catalog.publishCatalogConfiguration,admin,configurationPublish)).status,200);
  assert.equal((await fixtureRpc(dispatch,catalog.publishCatalogConfiguration,admin,configurationPublish)).body.receipt?.replayed,true);
  // Exercise both new read RPCs through the signed binary Connect harness.
  // Browser requests alone do not satisfy the compiled-RPC execution inventory.
  const viewerConfiguration=await fixtureRpc(dispatch,catalog.getCatalogConfiguration,viewer,{
    configurationId,versionId:configurationVersion1
  });
  assert.equal(viewerConfiguration.status,200);
  assert.equal(viewerConfiguration.body.configuration?.configurationId,configurationId);
  assert.equal(viewerConfiguration.body.configuration?.versionId,configurationVersion1);
  assert.equal(viewerConfiguration.body.configuration?.itemVersionId,itemVersion);
  const configurationPage={itemId,page:{pageSize:100,pageToken:""}};
  const adminConfigurations=await fixtureRpc(dispatch,catalog.listCatalogConfigurations,admin,configurationPage);
  const viewerConfigurations=await fixtureRpc(dispatch,catalog.listCatalogConfigurations,viewer,configurationPage);
  assert.equal(adminConfigurations.status,200);
  assert.equal(viewerConfigurations.status,200);
  assert.equal(adminConfigurations.body.canWrite,true);
  assert.equal(viewerConfigurations.body.canWrite,false);
  assert.ok(viewerConfigurations.body.configurations.some(value=>
    value.configurationId===configurationId&&value.versionId===configurationVersion1
  ));
  const tenantBConfigurations=await fixtureRpc(dispatch,catalog.listCatalogConfigurations,tenantB,configurationPage);
  assert.equal(tenantBConfigurations.status,200);
  assert.deepEqual(tenantBConfigurations.body.configurations,[],
    "Catalog configuration lists must remain tenant-scoped");
  const invalidConfiguration=await fixtureRpc(dispatch,catalog.validateCatalogConfiguration,viewer,{
    configurationId,versionId:configurationVersion1,selection:{optionIds:["cpu-arm","os-linux"],bundleIds:[]}
  });
  assert.equal(invalidConfiguration.body.validation?.valid,false);
  assert.ok(invalidConfiguration.body.validation?.conflicts.some(conflict=>conflict.code==="CATALOG_CONFIGURATION_RULE_REQUIRES"));
  const validConfiguration=await fixtureRpc(dispatch,catalog.validateCatalogConfiguration,viewer,{
    configurationId,versionId:configurationVersion1,selection:{optionIds:["cpu-x86","os-linux"],bundleIds:["bundle-linux-x86"]}
  });
  assert.equal(validConfiguration.body.validation?.valid,true);
  assert.equal(validConfiguration.body.validation?.snapshot?.configurationVersionId,configurationVersion1);
  assert.equal(validConfiguration.body.validation?.snapshot?.itemVersionId,itemVersion);
  assert.equal((await fixtureRpcError(dispatch,catalog.getCatalogConfiguration,tenantB,{
    configurationId,versionId:configurationVersion1
  })).status,404);
  const taxCharge={$typeName:"crm.sales.v2.QuoteChargeInput" as const,chargeId:"tax-"+randomUUID(),label:"Tax",kind:QuoteChargeKind.TAX,
    amount:{$typeName:"crm.core.v2.ExactMoney" as const,minorUnits:8n,currencyCode:"USD"},
    sourceKind:QuoteChargeSourceKind.GOVERNED_INPUT,sourceReference:"tax-policy-v1",sourceVersion:1n,
    evidenceRef:"tax-evidence-v1",roundingPolicy:"EXACT_MINOR_UNITS_V1"};
  const feeCharge={$typeName:"crm.sales.v2.QuoteChargeInput" as const,chargeId:"fee-"+randomUUID(),label:"Fee",kind:QuoteChargeKind.FEE,
    amount:{$typeName:"crm.core.v2.ExactMoney" as const,minorUnits:2n,currencyCode:"USD"},
    sourceKind:QuoteChargeSourceKind.SOURCE_BACKED_RESULT,sourceReference:"fee-source-v1",sourceVersion:1n,
    evidenceRef:"fee-evidence-v1",roundingPolicy:"EXACT_MINOR_UNITS_V1"};
  const quoteId="quote-"+randomUUID();
  const draft={$typeName:"crm.sales.v2.QuoteDraft" as const,priceBookId:bookId,priceBookVersionId:bookVersion,currencyCode:"USD",expiresAt:ts(Date.now()+86400000),
    lines:[{$typeName:"crm.sales.v2.QuoteLineInput" as const,catalogItemId:itemId,catalogItemVersionId:itemVersion,quantity:"1",discountBps:1000,
      configurationId,configurationVersionId:configurationVersion1,
      selectedOptionIds:["cpu-x86","os-linux"],selectedBundleIds:["bundle-linux-x86"],charges:[taxCharge,feeCharge]}]};
  const create={$typeName:"crm.sales.v2.CreateQuoteRequest" as const,quoteId,dealId,draft,precondition:key()};
  assert.equal((await fixtureRpcError(dispatch,rpc.createQuote,viewer,create)).status,403);
  const made=await fixtureRpc(dispatch,rpc.createQuote,admin,create);
  assert.equal(made.status,200);
  const calc=made.body.quote?.calculation;
  assert.equal(calc?.grossAmount?.minorUnits,5n);
  assert.equal(calc?.discountAmount?.minorUnits,1n);
  assert.equal(calc?.chargesAmount?.minorUnits,10n);
  assert.equal(calc?.taxAmount?.minorUnits,8n);
  assert.equal(calc?.feeAmount?.minorUnits,2n);
  assert.equal(calc?.netAmount?.minorUnits,14n);
  assert.equal(calc?.economics?.revenueAmount?.minorUnits,4n);
  assert.equal(calc?.economics?.costAmount?.minorUnits,3n);
  assert.equal(calc?.economics?.grossMarginAmount?.minorUnits,1n);
  assert.equal(calc?.economics?.marginPercent,"25.00");
  assert.equal(calc?.economics?.assessment,MarginAssessment.COMPLIANT);
  assert.equal(calc?.economics?.lines[0]?.cost?.sourceReference,"fixture-cost-v1");
  assert.equal(calc?.currencyPrecision,2);
  assert.equal(calc?.reviewRequired,true);
  assert.equal(calc?.lines[0]?.priceEntryId,entryId);
  assert.equal(calc?.lines[0]?.promotion?.sourceReference,"fixture-approved-campaign");
  assert.equal(calc?.lines[0]?.promotion?.sourceVersion,7n);
  assert.equal(calc?.lines[0]?.catalogItemVersionId,itemVersion);
  assert.equal(calc?.lines[0]?.priceBookVersionId,bookVersion);
  assert.equal(calc?.lines[0]?.configuration?.configurationVersionId,configurationVersion1);
  assert.deepEqual(calc?.lines[0]?.configuration?.selectedOptionIds,["cpu-x86","os-linux"]);
  assert.equal(calc?.lines[0]?.charges.length,2);
  assert.equal((await fixtureRpc(dispatch,rpc.createQuote,admin,create)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.createQuote,admin,{...create,draft:{...draft,lines:[{...draft.lines[0]!,discountBps:0}]}})).status,409);
  assert.equal((await fixtureRpcError(dispatch,rpc.getQuote,tenantB,{quoteId})).status,404);
  const quoteCharges=await sql("SELECT kind,amount_minor_units,source_reference,evidence_ref FROM crm_sales_quote_charges WHERE tenant=? AND quote_id=? AND quote_version=1","tenant-a",quoteId);
  assert.equal(quoteCharges.length,2);
  assert.equal(Number(quoteCharges.find(row=>row.kind==="tax")?.amount_minor_units),8);
  assert.equal(Number(quoteCharges.find(row=>row.kind==="fee")?.amount_minor_units),2);
  const quoteConfig=await sql("SELECT configuration_version_id,catalog_item_version_id FROM crm_sales_quote_configuration_snapshots WHERE tenant=? AND quote_id=? AND quote_version=1","tenant-a",quoteId);
  assert.equal(quoteConfig[0]?.configuration_version_id,configurationVersion1);
  assert.equal(quoteConfig[0]?.catalog_item_version_id,itemVersion);
  const read=await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId});
  assert.deepEqual(read.body.quote?.calculation?.economics,calc?.economics);
  assert.deepEqual(read.body.quote?.calculation?.lines[0]?.promotion,calc?.lines[0]?.promotion);
  assert.equal(read.body.canMutate,false);
  assert.equal(read.body.quote?.actions?.revise,false);
  const submit=await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId,precondition:pre(1n)});
  assert.equal(submit.body.quote?.status,QuoteStatus.SUBMITTED);
  const reviewQueue={allDeals:true,reviewableOnly:true,status:QuoteStatus.SUBMITTED,page:{pageSize:100}};
  assert.ok((await fixtureRpc(dispatch,rpc.listQuotes,reviewer,reviewQueue)).body.quotes.some(q=>q.quoteId===quoteId));
  assert.ok(!(await fixtureRpc(dispatch,rpc.listQuotes,admin,reviewQueue)).body.quotes.some(q=>q.quoteId===quoteId));
  assert.equal((await fixtureRpcError(dispatch,rpc.listQuotes,viewer,reviewQueue)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,admin,{quoteId,precondition:pre(2n)})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,viewer,{quoteId,precondition:pre(2n)})).status,403);
  const approved=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId,precondition:pre(2n)});
  assert.equal(approved.body.quote?.status,QuoteStatus.APPROVED);
  assert.equal(approved.body.quote?.acceptance,undefined);
  assert.deepEqual(approved.body.quote?.calculation?.lines[0]?.promotion,calc?.lines[0]?.promotion);
  const queue=await fixtureRpc(dispatch,rpc.listQuotes,admin,{allDeals:true,status:QuoteStatus.APPROVED,page:{pageSize:100}});
  assert.ok(queue.body.quotes.some(q=>q.quoteId===quoteId&&q.revision===1n&&q.version===3n));
  assert.ok(queue.body.quotes.every(q=>q.status===QuoteStatus.APPROVED));
  assert.equal((await fixtureRpcError(dispatch,rpc.listQuotes,viewer,{allDeals:true})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.listQuotes,admin,{allDeals:true,dealId:f.dealId})).status,400);
  const filtered=await fixtureRpc(dispatch,rpc.listQuotes,viewer,{dealId:f.dealId,status:QuoteStatus.APPROVED,page:{pageSize:100}});
  const approvedAdmin=queue.body.quotes.find(q=>q.quoteId===quoteId);
  const approvedViewer=filtered.body.quotes.find(q=>q.quoteId===quoteId);
  assert.ok(approvedAdmin&&approvedViewer);
  assert.equal(approvedViewer.status,approvedAdmin.status);
  assert.equal(approvedViewer.version,approvedAdmin.version);
  assert.equal(approvedViewer.revision,approvedAdmin.revision);
  assert.deepEqual(approvedViewer.calculation,approvedAdmin.calculation);
  assert.equal(approvedViewer.actions?.accept,false);
  assert.equal((await fixtureRpc(dispatch,rpc.listQuotes,tenantB,{allDeals:true,status:QuoteStatus.APPROVED,page:{pageSize:100}})).body.quotes.some(q=>q.quoteId===quoteId),false);
  const grantId="quote-grant-"+randomUUID();
  const grantInput={grantId,quoteId,quoteRevision:1n,quoteVersion:3n,subject:"native-viewer@example.test",
    action:QuoteGrantAction.VIEW_QUOTE,expiresAt:ts(Date.now()+60_000),precondition:key()};
  const faultGrantId="quote-grant-audit-"+randomUUID();
  const faultGrantInput={...grantInput,grantId:faultGrantId,precondition:key()};
  await sql("CREATE TRIGGER fixture_quote_grant_issue_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='sales.quote_grant.issue' BEGIN SELECT RAISE(ABORT,'FIXTURE_QUOTE_GRANT_ISSUE_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.issueQuoteGrant,admin,faultGrantInput)).status,503);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_quote_grant_events WHERE tenant=? AND grant_id=?","tenant-a",faultGrantId))[0]?.n,0);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",faultGrantId))[0]?.n,0);
  }finally{await sql("DROP TRIGGER fixture_quote_grant_issue_audit_abort");}
  const faultIssued=await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,faultGrantInput);
  assert.equal(faultIssued.body.grant?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,faultGrantInput)).body.receipt?.replayed,true);
  const faultRevokeInput={grantId:faultGrantId,quoteId,precondition:pre(1n)};
  await sql("CREATE TRIGGER fixture_quote_grant_revoke_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='sales.quote_grant.revoke' BEGIN SELECT RAISE(ABORT,'FIXTURE_QUOTE_GRANT_REVOKE_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,rpc.revokeQuoteGrant,admin,faultRevokeInput)).status,503);
    assert.equal((await fixtureRpc(dispatch,rpc.getQuoteGrant,admin,{grantId:faultGrantId})).body.grant?.effective,true);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_quote_grant_events WHERE tenant=? AND grant_id=?","tenant-a",faultGrantId))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",faultGrantId))[0]?.n,1);
  }finally{await sql("DROP TRIGGER fixture_quote_grant_revoke_audit_abort");}
  const faultRevoked=await fixtureRpc(dispatch,rpc.revokeQuoteGrant,admin,faultRevokeInput);
  assert.equal(faultRevoked.body.grant?.version,2n);
  assert.equal((await fixtureRpc(dispatch,rpc.revokeQuoteGrant,admin,faultRevokeInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,rpc.getQuoteGrant,admin,{grantId:faultGrantId})).body.grant?.effective,false);
  const internalAcceptGrantId="quote-internal-accept-"+randomUUID();
  assert.equal((await fixtureRpcError(dispatch,rpc.issueQuoteGrant,admin,{...grantInput,grantId:internalAcceptGrantId,
    action:QuoteGrantAction.ACCEPT_QUOTE,precondition:key()})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueQuoteGrant,viewer,grantInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueQuoteGrant,admin,{...grantInput,expiresAt:ts(Date.now()-1000)})).status,400);
  const issued=await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,grantInput);
  assert.equal(issued.body.grant?.version,1n);
  assert.equal((await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,grantInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.issueQuoteGrant,admin,{...grantInput,action:QuoteGrantAction.ACCEPT_QUOTE})).status,409);
  const check={grantId,quoteId,expectedGrantVersion:1n,action:QuoteGrantAction.VIEW_QUOTE};
  assert.equal((await fixtureRpc(dispatch,rpc.checkQuoteGrant,viewer,check)).body.grant?.subject,grantInput.subject);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkQuoteGrant,admin,check)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkQuoteGrant,tenantB,check)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkQuoteGrant,viewer,{...check,action:QuoteGrantAction.ACCEPT_QUOTE})).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.getQuoteGrant,viewer,{grantId})).status,403);
  const grantRead=await fixtureRpc(dispatch,rpc.getQuoteGrant,admin,{grantId,receiptIdempotencyKey:grantInput.precondition.idempotencyKey});
  assert.equal(grantRead.body.confirmedMutation?.originalRequestId,issued.body.receipt?.requestId);
  assert.equal(grantRead.body.grant?.effective,true);
  const grantPage1=await fixtureRpc(dispatch,rpc.listQuoteGrants,admin,{quoteId,page:{pageSize:1}});
  assert.ok(grantPage1.body.pageInfo?.nextPageToken);
  const grantPage2=await fixtureRpc(dispatch,rpc.listQuoteGrants,admin,{quoteId,page:{pageSize:1,pageToken:grantPage1.body.pageInfo!.nextPageToken}});
  assert.ok([...grantPage1.body.grants,...grantPage2.body.grants].some(g=>g.grantId===grantId));
  const [revoked,concurrentCheck]=await Promise.all([
    fixtureRpcRace(dispatch,rpc.revokeQuoteGrant,admin,{grantId,quoteId,precondition:pre(1n)}),
    fixtureRpcRace(dispatch,rpc.checkQuoteGrant,viewer,check)
  ]);
  assert.equal(revoked.status,200);
  assert.equal(revoked.body?.grant?.version,2n);
  assert.ok(revoked.body?.grant?.revokedAt);
  assert.ok([200,403].includes(concurrentCheck.status));
  assert.equal((await fixtureRpcError(dispatch,rpc.checkQuoteGrant,viewer,check)).status,403);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkQuoteGrant,viewer,{...check,expectedGrantVersion:2n})).status,403);
  const staleGrantId="quote-grant-"+randomUUID();
  await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,{...grantInput,grantId:staleGrantId,precondition:key()});
  const acceptance={quoteId,source:"email",evidenceRef:"message-"+randomUUID(),occurredAt:ts(Date.now()),precondition:pre(3n)};
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCustomerAcceptance,admin,{...acceptance,occurredAt:ts(Date.now()-60000)})).status,400);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCustomerAcceptance,admin,{...acceptance,evidenceRef:""})).status,400);
  const accepted=await fixtureRpc(dispatch,rpc.recordCustomerAcceptance,admin,acceptance);
  assert.equal(accepted.body.quote?.status,QuoteStatus.ACCEPTED);
  assert.equal((await fixtureRpcError(dispatch,rpc.checkQuoteGrant,viewer,{...check,grantId:staleGrantId})).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.getQuoteGrant,admin,{grantId:staleGrantId})).body.grant?.effective,false);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_quote_grant_events g JOIN crm_audit a ON a.tenant_id=g.tenant AND a.subject_id=g.grant_id AND a.request_id=g.request_id WHERE g.tenant=? AND g.grant_id=?","tenant-a",grantId))[0]?.n,2);
  console.log(JSON.stringify({event:"crm.native.quote-grants",result:"PASS",exact_scope:true,subject:true,revocation:true,stale_quote:true,replay:true,tenant:true}));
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

  // Original Approval graph executes the exact original Sales operation, never a surrogate Task.
  const automation=AutomationService.method;
  const secondEmail="quote-review-"+randomUUID()+"@example.test";
  assert.equal((await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,{
    email:secondEmail,role:MemberRole.ADMIN,precondition:key()
  })).status,200);
  const second=f.jwt(secondEmail);
  for(const scenario of ["serial","parallel","cancelled","rejected","stale","revoked"] as const){
    const targetId="quote-automation-"+scenario+"-"+randomUUID();
    await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:targetId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
    const submitted=await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:targetId,precondition:pre(1n)});
    assert.equal(submitted.body.quote?.version,2n);
    const start=Date.now()+120_000;
    const ruleId="quote-approval-"+randomUUID();
    const mode=scenario==="parallel"?AutomationApprovalMode.PARALLEL:AutomationApprovalMode.SERIAL;
    // The approval belongs to the exact quote action, not the entire run.
    // Successors must wait for the real Sales mutation receipt, not a vote.
    const composed=scenario==="parallel"||scenario==="rejected";
    const quoteAction={key:"approve-quote",kind:AutomationActionKind.APPROVE_QUOTE,subject:"",dependsOn:[],
      approveQuote:{accountId:f.accountId,quoteId:targetId,quoteRevision:1n,quoteVersion:2n},
      approvalPolicy:{mode,firstApprover:f.reviewerEmail,secondApprover:secondEmail,delaySeconds:0n,expirySeconds:3600n}};
    const definition={
      ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,omitPrimaryTask:true,
      taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",dueAfterSeconds:composed?3600n:0n,
      scheduleAccountId:f.accountId,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:0n,
      draftActions:composed?[{key:"review-approved",kind:AutomationActionKind.CREATE_TASK,subject:"Review approved quote",dependsOn:["approve-quote"],dueAfterSeconds:3600n},quoteAction]:[quoteAction]
    };
    if(composed){
      const duplicate={...definition,draftActions:[quoteAction,{...quoteAction,key:"duplicate"}]};
      assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...duplicate,precondition:key()})).status>=400);
    }
    const published=await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...definition,precondition:key()});
    assert.equal(published.status,200);
    const current=async()=>(await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:targetId})).body.quote;
    assert.equal((await current())?.automationReviewRuleId,ruleId);
    assert.equal((await current())?.actions?.approve,false);
    assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,reviewer,{quoteId:targetId,precondition:pre(2n)})).status,409);
    const preview=await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)});
    assert.equal(preview.status,200);
    assert.equal(preview.body.hypotheticalEffects.length,composed?2:1);
    const quotePlan=preview.body.hypotheticalEffects[0];
    const successor=preview.body.hypotheticalEffects[1];
    assert.ok(quotePlan);
    assert.equal(quotePlan.resourceId,targetId);
    assert.equal(quotePlan.expectedResourceVersion,2n);
    const successorCount=()=>sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",successor?.taskId??"unused");
    if(composed){
      assert.ok(successor);
      assert.deepEqual(successor.dependsOnTaskIds,[quotePlan.taskId]);
      assert.deepEqual(await successorCount(),[{n:0}]);
    }
    assert.equal((await current())?.version,2n);
    const tick=async()=>assert.equal((await f.runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(start)})).outcome,"ok");
    await tick();await tick();
    const lookup={ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+start,expectedRuleVersion:1n};
    const read=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,lookup)).body.run;
    const pending=await read();
    assert.ok(pending);assert.equal(pending.omitPrimaryTask,true);
    assert.equal(pending.actionEvidence.length,composed?2:1);
    if(composed){
      assert.equal(pending.actionEvidence[1]?.attemptCount,0n);
      assert.deepEqual(await successorCount(),[{n:0}]);
    }
    const action=pending.actionEvidence[0]!;
    assert.equal(action.taskId,preview.body.hypotheticalEffects[0]?.taskId);
    assert.equal(action.resourceId,targetId);
    const vote=(decision=AutomationApprovalDecision.APPROVE)=>({
      ruleId,ruleVersion:1n,sourceType:lookup.sourceType,sourceId:lookup.sourceId,
      expectedTaskId:action.taskId,decision,precondition:key()
    });
    const firstVote=vote(),secondVote=vote();
    if(scenario==="cancelled"){
      assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{...lookup,precondition:key()})).status,200);
    }else if(scenario==="rejected"){
      assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,reviewer,vote(AutomationApprovalDecision.REJECT))).status,200);
    }else{
      assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,viewer,firstVote)).status,403);
      assert.equal((await fixtureRpcError(dispatch,automation.decideAutomationApproval,tenantB,firstVote)).status,404);
      if(scenario==="parallel"){
        assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,second,secondVote)).status,200);
      }else{
        assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,reviewer,firstVote)).status,200);
      }
      await tick();
      assert.equal((await current())?.status,QuoteStatus.SUBMITTED);
      if(composed)assert.deepEqual(await successorCount(),[{n:0}]);
      if(scenario==="stale"){
        const revised=await fixtureRpc(dispatch,rpc.reviseQuote,admin,{quoteId:targetId,draft,precondition:pre(2n)});
        assert.equal(revised.body.quote?.version,3n);
      }
      const finalActor=scenario==="parallel"?reviewer:second;
      const finalVote=scenario==="parallel"?firstVote:secondVote;
      assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,finalActor,finalVote)).status,200);
      assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,finalActor,finalVote)).body.receipt?.replayed,true);
      if(scenario==="revoked"){
        assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
          email:secondEmail,active:false,precondition:pre(1n)
        })).status,200);
      }
    }
    await f.reloadAutomationWorker();await tick();await tick();
    const effects=await sql("SELECT version,revision,actor,request_id,idem_key FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? AND action='approve'","tenant-a",targetId);
    const result=await read();
    if(scenario==="serial"||scenario==="parallel"){
      assert.equal(result?.status,AutomationRunStatus.COMMITTED);
      assert.equal((await current())?.status,QuoteStatus.APPROVED);
      assert.equal((await current())?.version,3n);
      assert.equal(effects.length,1);
      const event=effects[0]!;
      assert.equal(event.idem_key,action.taskId);
      assert.equal(event.request_id,result?.actionEvidence[0]?.confirmedRequestId);
      assert.equal(event.revision,1);
      assert.ok([f.reviewerEmail,secondEmail].includes(String(event.actor)));
      if(scenario==="serial")assert.equal(event.actor,secondEmail);
      const receipt=await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:targetId,receiptIdempotencyKey:action.taskId});
      assert.equal(receipt.body.confirmedMutation?.originalRequestId,event.request_id);
      assert.equal(receipt.body.confirmedMutation?.resourceVersion,3n);
      assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=?","tenant-a",targetId,String(event.request_id)))[0]?.n,1);
    }else{
      assert.notEqual(result?.status,AutomationRunStatus.COMMITTED);
      assert.deepEqual(effects,[]);
      assert.equal((await current())?.version,scenario==="stale"?3n:2n);
    }
    if(composed){
      assert.equal(result?.actionEvidence[1]?.taskId,successor?.taskId);
      assert.equal(Boolean(result?.actionEvidence[1]?.confirmedRequestId),scenario==="parallel");
      assert.deepEqual(await successorCount(),[{n:scenario==="parallel"?1:0}]);
    }
    assert.deepEqual(await sql("SELECT id FROM crm_activity_task_records WHERE tenant=? AND id IN (?,?)","tenant-a",pending.taskId,action.taskId),[]);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?","tenant-a",action.taskId))[0]?.n,0);
    await tick();
    assert.deepEqual(await sql("SELECT version,revision,actor,request_id,idem_key FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? AND action='approve'","tenant-a",targetId),effects);
    if(composed)assert.deepEqual(await successorCount(),[{n:scenario==="parallel"?1:0}]);
  }
  console.log(JSON.stringify({event:"crm.native-w10-quote-automation",result:"PASS",serial:true,parallel:true,cancelled:true,rejected:true,stale:true,revoked:true,originalReceipt:true,noTaskProxy:true,dependentTaskAfterReceipt:true,rejectedZeroSuccessors:true,duplicateQuoteDenied:true}));
  // Create both accepted Order source Quotes while Catalog configuration v1 is
  // still current. Later Catalog edits must not reprice their immutable snapshots.
  const buyerQuoteId="quote-buyer-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:buyerQuoteId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:buyerQuoteId,precondition:pre(1n)});
  await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId:buyerQuoteId,precondition:pre(2n)});
  const buyerGrantId="buyer-grant-"+randomUUID();
  const buyerGrantInput={grantId:buyerGrantId,quoteId:buyerQuoteId,quoteRevision:1n,quoteVersion:3n,
    subject:"native-buyer@example.test",action:QuoteGrantAction.ACCEPT_QUOTE,externalRecipient:true,
    expiresAt:ts(Date.now()+60_000),precondition:key()};
  const externalMemberGrantId="buyer-grant-"+randomUUID();
  assert.equal((await fixtureRpcError(dispatch,rpc.issueQuoteGrant,admin,{...buyerGrantInput,
    grantId:externalMemberGrantId,subject:"native-viewer@example.test",precondition:key()})).status,403);
  assert.equal((await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,buyerGrantInput)).body.grant?.memberVersion,0n);
  const scoped:RpcDispatch=(path,options)=>dispatch(path,{...options,headers:{...options.headers,"x-crm-buyer-grant":buyerGrantId}});
  const getBuyer={grantId:buyerGrantId,expectedGrantVersion:1n};
  assert.equal((await fixtureRpcError(scoped,rpc.getBuyerQuote,viewer,getBuyer)).status,401);
  assert.equal((await fixtureRpcError(scoped,rpc.getBuyerQuote,tenantB,getBuyer)).status,401);
  const buyerView=(await fixtureRpc(scoped,rpc.getBuyerQuote,f.buyer,getBuyer)).body.quote;
  assert.ok(buyerView?.canDecide);
  assert.equal(buyerView.quoteVersion,3n);
  assert.equal(buyerView.totalAmount?.minorUnits,calc?.netAmount?.minorUnits);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_users WHERE email=?","native-buyer@example.test"))[0]?.n,0);
  const buyerDecision={...getBuyer,quoteRevision:buyerView.quoteRevision,termsSha256:buyerView.termsSha256,
    outcome:BuyerQuoteOutcome.ACCEPTED,precondition:pre(3n)};
  assert.equal((await fixtureRpcError(scoped,rpc.decideBuyerQuote,f.buyer,{...buyerDecision,termsSha256:"0".repeat(64)})).status,409);
  const buyerBrowser=await verifyBuyerBrowser(f,buyerGrantId,buyerQuoteId,1n,buyerView.termsSha256);
  const buyerAccepted=await fixtureRpc(scoped,rpc.decideBuyerQuote,f.buyer,buyerBrowser.input);
  assert.equal(buyerAccepted.body.outcome,BuyerQuoteOutcome.ACCEPTED);
  assert.equal(buyerAccepted.body.receipt?.replayed,true);
  const buyerProof=(await fixtureRpc(scoped,rpc.getBuyerQuote,f.buyer,{
    ...getBuyer,receiptIdempotencyKey:buyerBrowser.input.precondition.idempotencyKey
  })).body;
  assert.equal(buyerProof.confirmedMutation?.originalRequestId,buyerBrowser.requestId);
  assert.equal(buyerProof.quote?.outcome,BuyerQuoteOutcome.ACCEPTED);
  const buyerAcceptedRead=(await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:buyerQuoteId})).body.quote;
  assert.equal(buyerAcceptedRead?.acceptance?.source,"scoped_buyer");
  assert.equal(buyerAcceptedRead?.acceptance?.recordedBy,"native-buyer@example.test");
  assert.equal(buyerAcceptedRead?.acceptance?.evidenceRef,buyerGrantId);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? AND action='accept'","tenant-a",buyerQuoteId))[0]?.n,1);
  await fixtureRpc(dispatch,rpc.revokeQuoteGrant,admin,{grantId:buyerGrantId,quoteId:buyerQuoteId,precondition:pre(1n)});
  assert.equal((await fixtureRpcError(scoped,rpc.getBuyerQuote,f.buyer,getBuyer)).status,403);
  await verifyBuyerBrowserRevoked(f,buyerGrantId,1n);
  // W11A: the existing signed scheduler executes Orders.CreateOrder, not a
  // Task surrogate. Buyer acceptance remains an independent original fact.
  const orderPublisher="order-publisher-"+randomUUID()+"@example.test";
  assert.equal((await fixtureRpc(dispatch,MemberService.method.provisionMember,admin,{
    email:orderPublisher,role:MemberRole.ADMIN,precondition:key()
  })).status,200);
  for(const scenario of ["recover","cancel","revoked"] as const){
    const targetId="quote-order-workflow-"+scenario+"-"+randomUUID();
    await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:targetId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
    await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:targetId,precondition:pre(1n)});
    await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId:targetId,precondition:pre(2n)});
    const start=Date.now()+120000;
    const ruleId="order-workflow-"+randomUUID();
    const target={accountId:f.accountId,quoteId:targetId,quoteRevision:1n,quoteVersion:4n};
    const node={key:"order",kind:AutomationActionKind.CREATE_ORDER,subject:"",dependsOn:[],createOrder:target,
      ...(scenario!=="recover"?{approvalPolicy:{mode:AutomationApprovalMode.SINGLE,firstApprover:f.reviewerEmail,delaySeconds:0n,expirySeconds:3600n}}:{})};
    const definition={ruleId,trigger:AutomationTrigger.SCHEDULE_DUE,enabled:true,omitPrimaryTask:true,
      taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",dueAfterSeconds:0n,
      scheduleAccountId:f.accountId,scheduleStartMillis:BigInt(start),scheduleIntervalSeconds:0n,draftActions:[node]};
    const orderEvents=()=>sql("SELECT order_id,request_id,idempotency_key FROM crm_order_events WHERE tenant=? AND quote_id=?","tenant-a",targetId);
    assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...definition,precondition:key()})).status>=400,
      "internal approval cannot authorize an Order before customer acceptance");
    const grantId="buyer-order-workflow-"+randomUUID();
    await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,{...buyerGrantInput,grantId,quoteId:targetId,expiresAt:ts(Date.now()+60000),precondition:key()});
    const buyerScoped:RpcDispatch=(path,options)=>dispatch(path,{...options,headers:{...options.headers,"x-crm-buyer-grant":grantId}});
    const buyerInput={grantId,expectedGrantVersion:1n};
    const buyer=(await fixtureRpc(buyerScoped,rpc.getBuyerQuote,f.buyer,buyerInput)).body.quote;
    assert.ok(buyer?.canDecide);
    const accepted=await fixtureRpc(buyerScoped,rpc.decideBuyerQuote,f.buyer,{...buyerInput,quoteRevision:1n,termsSha256:buyer.termsSha256,
      outcome:BuyerQuoteOutcome.ACCEPTED,precondition:pre(3n)});
    assert.equal(accepted.body.outcome,BuyerQuoteOutcome.ACCEPTED);
    assert.equal((await fixtureRpcError(dispatch,automation.putAutomationRule,viewer,{...definition,precondition:key()})).status,403);
    const wrong={...definition,draftActions:[{...node,createOrder:{...target,quoteVersion:3n}}]};
    assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...wrong,precondition:key()})).status>=400);
    const duplicate={...definition,draftActions:[node,{...node,key:"duplicate"}]};
    assert.ok((await fixtureRpcError(dispatch,automation.putAutomationRule,admin,{...duplicate,precondition:key()})).status>=400);
    const publisher=scenario==="revoked"?f.jwt(orderPublisher):admin;
    const published=(await fixtureRpc(dispatch,automation.putAutomationRule,publisher,{...definition,precondition:key()})).body.rule;
    assert.equal(published?.draftActions[0]?.createOrder?.quoteVersion,4n);
    const plan=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId,version:1n,scheduleOccurrenceMillis:BigInt(start)})).body.hypotheticalEffects[0];
    assert.ok(plan);
    assert.equal(plan.kind,AutomationActionKind.CREATE_ORDER);
    assert.equal(plan.capabilityMethod,"crm.orders.v2.OrderService/CreateOrder");
    assert.equal(plan.resourceId,plan.taskId);
    assert.equal(plan.expectedResourceVersion,0n);
    assert.deepEqual(await orderEvents(),[]);
    const tick=async()=>assert.equal((await f.runScheduled({cron:"*/5 * * * *",scheduledTime:new Date(start)})).outcome,"ok");
    const lookup={ruleId,sourceType:AutomationTrigger.SCHEDULE_DUE,sourceId:"schedule-"+start,expectedRuleVersion:1n};
    const read=async()=>(await fixtureRpc(dispatch,automation.getAutomationRun,viewer,lookup)).body.run;
    if(scenario==="revoked"){
      await tick();await tick();
      const pinned=await read();
      assert.equal(pinned?.status,AutomationRunStatus.PENDING);
      assert.equal(pinned?.actionEvidence[0]?.attemptCount,0n);
      assert.deepEqual(await orderEvents(),[]);
      assert.equal((await fixtureRpc(dispatch,automation.decideAutomationApproval,reviewer,{
        ruleId,ruleVersion:1n,sourceType:lookup.sourceType,sourceId:lookup.sourceId,
        expectedTaskId:plan.taskId,decision:AutomationApprovalDecision.APPROVE,precondition:key()
      })).status,200);
      assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
        email:orderPublisher,active:false,precondition:pre(1n)
      })).status,200);
      await f.reloadAutomationWorker();await tick();
      assert.equal((await read())?.disposition,12);
      assert.equal((await read())?.actionEvidence[0]?.attemptCount,0n);
      assert.deepEqual(await orderEvents(),[]);
      assert.equal((await fixtureRpc(dispatch,MemberService.method.updateMember,admin,{
        email:orderPublisher,active:true,precondition:pre(2n)
      })).status,200);
      await tick();await tick();
      assert.equal((await read())?.disposition,12,"restoration cannot revive pinned publisher authority");
      assert.deepEqual(await orderEvents(),[]);
      assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{...lookup,precondition:key()})).status,200);
    }else if(scenario==="cancel"){
      await tick();await tick();
      assert.equal((await read())?.status,AutomationRunStatus.PENDING);
      assert.deepEqual(await orderEvents(),[]);
      assert.equal((await fixtureRpc(dispatch,automation.cancelAutomationRun,admin,{...lookup,precondition:key()})).status,200);
      await f.reloadAutomationWorker();await tick();await tick();
      assert.deepEqual(await orderEvents(),[]);
    }else{
      // The Order event, receipt and audit commit before the graph's separate
      // confirmation. Lose that acknowledgement and reload the real Worker.
      await sql("CREATE TRIGGER fixture_fail_order_graph_confirmation BEFORE INSERT ON crm_activity_automation_action_confirmations WHEN EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i JOIN crm_activity_automation_runs r ON r.tenant=i.tenant AND r.seq=i.run_seq WHERE i.tenant=NEW.tenant AND i.run_seq=NEW.run_seq AND i.action_number=NEW.action_number AND i.action_kind='create_order' AND r.rule_id='"+ruleId+"') BEGIN SELECT RAISE(ABORT,'fixture order confirmation unavailable'); END");
      let original="";
      try{
        await tick();
        const pending=await read();
        assert.equal(pending?.status,AutomationRunStatus.PENDING);
        assert.equal(pending?.actionEvidence[0]?.receiptObserved,true);
        assert.equal(pending?.actionEvidence[0]?.confirmedRequestId,"");
        const rows=await orderEvents();
        assert.equal(rows.length,1);
        assert.equal(rows[0]?.idempotency_key,plan.taskId);
        original=String(rows[0]?.request_id);
      }finally{await sql("DROP TRIGGER fixture_fail_order_graph_confirmation");}
      await f.reloadAutomationWorker();await tick();await tick();
      const committed=await read();
      assert.equal(committed?.status,AutomationRunStatus.COMMITTED);
      assert.equal(committed?.actionEvidence[0]?.confirmedRequestId,original);
      const order=(await fixtureRpc(dispatch,OrderService.method.getOrder,viewer,{orderId:plan.resourceId,receiptIdempotencyKey:plan.taskId})).body;
      assert.equal(order.order?.status,OrderStatus.CONFIRMED);
      assert.equal(order.order?.quoteId,targetId);
      assert.equal(order.order?.accountId,f.accountId);
      assert.equal(order.order?.quoteAcceptance?.source,"scoped_buyer");
      assert.equal(order.confirmedMutation?.originalRequestId,original);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_order_automation_owner_receipts WHERE tenant=? AND key=? AND original_request_id=?","tenant-a",plan.taskId,original),[{n:1}]);
      assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_activity_task_records WHERE tenant=? AND id=?","tenant-a",plan.taskId),[{n:0}]);
      assert.equal((await fixtureRpcError(dispatch,OrderService.method.getOrder,tenantB,{orderId:plan.resourceId})).status,404);
      await tick();
      assert.equal((await orderEvents()).length,1);
    }
    await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...definition,enabled:false,precondition:pre(1n)});
  }
  console.log(JSON.stringify({event:"crm.wave11.autonomous-order",result:"PASS",source_sha:f.sourceSha,scoped_buyer:true,original_order_receipt:true,no_task_proxy:true,worker_reload:true,lost_confirmation:true,cancelled_zero_effects:true,revoked_publisher_zero_effects:true,restored_membership_fenced:true}));

  // The buyer page is deliberately kept open while the grant is revoked.
  // Both the commit boundary and the next read must re-check the live grant.
  const revokedAfterOpenQuoteId="quote-buyer-revoked-open-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:revokedAfterOpenQuoteId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:revokedAfterOpenQuoteId,precondition:pre(1n)});
  await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId:revokedAfterOpenQuoteId,precondition:pre(2n)});
  const revokedAfterOpenGrantId="buyer-grant-"+randomUUID();
  await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,{...buyerGrantInput,grantId:revokedAfterOpenGrantId,
    quoteId:revokedAfterOpenQuoteId,precondition:key()});
  await verifyBuyerBrowserInvalidation(f,revokedAfterOpenGrantId,1n,revokedAfterOpenQuoteId,async()=>{
    await fixtureRpc(dispatch,rpc.revokeQuoteGrant,admin,{grantId:revokedAfterOpenGrantId,
      quoteId:revokedAfterOpenQuoteId,precondition:pre(1n)});
  });

  // Expiry is also tested after the customer page has already received the
  // quote; a stale rendered page must not be able to commit the decision.
  const expiredAfterOpenQuoteId="quote-buyer-expired-open-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:expiredAfterOpenQuoteId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:expiredAfterOpenQuoteId,precondition:pre(1n)});
  await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId:expiredAfterOpenQuoteId,precondition:pre(2n)});
  const expiredAfterOpenGrantId="buyer-grant-"+randomUUID();
  const expiresAtMs=Date.now()+10_000;
  await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,{...buyerGrantInput,grantId:expiredAfterOpenGrantId,
    quoteId:expiredAfterOpenQuoteId,expiresAt:ts(expiresAtMs),precondition:key()});
  await verifyBuyerBrowserInvalidation(f,expiredAfterOpenGrantId,1n,expiredAfterOpenQuoteId,async()=>{
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,expiresAtMs-Date.now()+100)));
  });

  const declineQuoteId="quote-buyer-decline-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:declineQuoteId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:declineQuoteId,precondition:pre(1n)});
  await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId:declineQuoteId,precondition:pre(2n)});
  const declineGrantId="buyer-grant-"+randomUUID();
  await fixtureRpc(dispatch,rpc.issueQuoteGrant,admin,{...buyerGrantInput,grantId:declineGrantId,quoteId:declineQuoteId,precondition:key()});
  const declineScoped:RpcDispatch=(path,options)=>dispatch(path,{...options,headers:{...options.headers,"x-crm-buyer-grant":declineGrantId}});
  const declineView=(await fixtureRpc(declineScoped,rpc.getBuyerQuote,f.buyer,{grantId:declineGrantId,expectedGrantVersion:1n})).body.quote;
  assert.ok(declineView?.canDecide);
  const declineInput={grantId:declineGrantId,expectedGrantVersion:1n,quoteRevision:1n,termsSha256:declineView.termsSha256,
    outcome:BuyerQuoteOutcome.DECLINED,precondition:pre(3n)};
  const declineAuditBefore=Number((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",declineQuoteId))[0]?.n);
  await sql("CREATE TRIGGER fixture_buyer_decline_audit_abort BEFORE INSERT ON crm_audit WHEN NEW.action='sales.quote.buyer_decline' BEGIN SELECT RAISE(ABORT,'FIXTURE_BUYER_DECLINE_ABORT'); END");
  try{
    assert.equal((await fixtureRpcError(declineScoped,rpc.decideBuyerQuote,f.buyer,declineInput)).status,503);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_sales_buyer_declines WHERE tenant=? AND quote_id=?","tenant-a",declineQuoteId))[0]?.n,0);
    assert.equal(Number((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",declineQuoteId))[0]?.n),declineAuditBefore,
      "A failed buyer decision must not add an audit row to the existing quote lifecycle");
    assert.equal((await fixtureRpc(dispatch,rpc.getQuote,admin,{quoteId:declineQuoteId})).body.quote?.buyerDeclined,false);
  }finally{await sql("DROP TRIGGER fixture_buyer_decline_audit_abort");}
  const declined=await fixtureRpc(declineScoped,rpc.decideBuyerQuote,f.buyer,declineInput);
  assert.equal(declined.body.outcome,BuyerQuoteOutcome.DECLINED);
  assert.equal((await fixtureRpc(declineScoped,rpc.decideBuyerQuote,f.buyer,declineInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,rpc.getQuote,admin,{quoteId:declineQuoteId})).body.quote?.buyerDeclined,true);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCustomerAcceptance,admin,{quoteId:declineQuoteId,source:"email",evidenceRef:"forbidden-after-decline",occurredAt:ts(Date.now()),precondition:pre(3n)})).status,409);
  assert.equal((await fixtureRpcError(declineScoped,rpc.decideBuyerQuote,f.buyer,{...declineInput,outcome:BuyerQuoteOutcome.ACCEPTED,precondition:pre(3n)})).status,409);
  console.log(JSON.stringify({event:"crm.native.scoped-buyer",result:"PASS",signed_subject:true,no_enrollment:true,immutable_revision:true,acceptance_replay:true,revocation:true,decline:true}));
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

  const configurationVersion2="quote-config-v2-"+randomUUID();
  const configV2=await fixtureRpc(dispatch,catalog.createCatalogConfiguration,admin,{
    configurationId,versionId:configurationVersion2,itemId,itemVersionId:itemVersion,optionGroups,bundles,rules,precondition:pre(1n)
  });
  assert.equal(configV2.body.configuration?.versionNumber,2n);
  await fixtureRpc(dispatch,catalog.publishCatalogConfiguration,admin,{
    configurationId,versionId:configurationVersion2,precondition:pre(2n)
  });
  const draftV2={...draft,lines:[{...draft.lines[0]!,configurationVersionId:configurationVersion2,
    selectedOptionIds:["cpu-arm","os-macos"],selectedBundleIds:[],
    charges:[
      {...taxCharge,chargeId:"tax-v2-"+randomUUID(),amount:{$typeName:"crm.core.v2.ExactMoney" as const,minorUnits:9n,currencyCode:"USD"},
        sourceReference:"tax-policy-v2",sourceVersion:2n,evidenceRef:"tax-evidence-v2"},
      {...feeCharge,chargeId:"fee-v2-"+randomUUID()}
    ]
  }]};
  const races=await Promise.all([
    fixtureRpcRace(dispatch,rpc.reviseQuote,admin,{$typeName:"crm.sales.v2.ReviseQuoteRequest" as const,quoteId,draft:draftV2,precondition:pre(4n)}),
    fixtureRpcRace(dispatch,rpc.reviseQuote,reviewer,{$typeName:"crm.sales.v2.ReviseQuoteRequest" as const,quoteId,draft:draftV2,precondition:pre(4n)})
  ]);
  assert.deepEqual(races.map(x=>x.status).sort(),[200,409]);
  const old=await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId,revision:1n});
  assert.equal(old.body.quote?.status,QuoteStatus.ACCEPTED);
  assert.deepEqual(old.body.quote?.calculation,calc);
  const compare=await fixtureRpc(dispatch,rpc.compareQuoteRevisions,viewer,{quoteId,beforeRevision:1n,afterRevision:2n});
  assert.equal(compare.body.before?.revision,1n);
  assert.equal(compare.body.after?.revision,2n);
  assert.equal(compare.body.netDelta?.minorUnits,1n);
  assert.equal(compare.body.lineChanges.length,1);
  assert.equal(compare.body.lineChanges[0]?.configurationChanged,true);
  assert.equal(compare.body.lineChanges[0]?.beforeConfiguration?.configurationVersionId,configurationVersion1);
  assert.equal(compare.body.lineChanges[0]?.afterConfiguration?.configurationVersionId,configurationVersion2);
  assert.equal(compare.body.lineChanges[0]?.beforeCharges.length,2);
  assert.equal(compare.body.lineChanges[0]?.afterCharges.length,2);
  assert.equal(compare.body.lineChanges[0]?.chargeDelta?.minorUnits,1n);
  const cloneId="quote-copy-"+randomUUID();
  const revision2Calc=compare.body.after?.calculation;
  const clone=await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:cloneId,sourceQuoteId:quoteId,sourceRevision:2n,expiresAt:draft.expiresAt,precondition:key()});
  assert.equal(clone.body.quote?.status,QuoteStatus.DRAFT);
  assert.deepEqual(clone.body.quote?.calculation,revision2Calc);
  assert.equal(clone.body.quote?.sourceRevision,2n);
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
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:expiringId,sourceQuoteId:quoteId,sourceRevision:2n,expiresAt:ts(expires),precondition:key()});
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,expires-Date.now()+100)));
  const elapsed=(await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:expiringId})).body.quote;
  assert.equal(elapsed?.status,QuoteStatus.DRAFT);
  assert.equal(elapsed?.effectiveStatus,QuoteStatus.EXPIRED);
  assert.ok((await fixtureRpc(dispatch,rpc.listQuotes,admin,{allDeals:true,status:QuoteStatus.EXPIRED,page:{pageSize:100}})).body.quotes.some(q=>q.quoteId===expiringId));
  assert.ok(!(await fixtureRpc(dispatch,rpc.listQuotes,admin,{allDeals:true,status:QuoteStatus.DRAFT,page:{pageSize:100}})).body.quotes.some(q=>q.quoteId===expiringId));
  assert.equal((await fixtureRpc(dispatch,rpc.expireQuote,admin,{quoteId:expiringId,precondition:pre(1n)})).body.quote?.status,QuoteStatus.EXPIRED);
  await verifyBrowserWrites(f,{bookVersion,itemId,itemVersion,itemSku:item.sku,configurationId,configurationVersionId:configurationVersion2});
  const exportedConfiguration=(await fixtureRpc(dispatch,catalog.getCatalogConfiguration,admin,{
    configurationId,versionId:configurationVersion1
  })).body.configuration;
  assert.ok(exportedConfiguration?.publishedAt);
  const portableConfiguration=exportConfigurationProfile([exportedConfiguration]);
  assert.deepEqual(parseConfigurationProfile(portableConfiguration),[exportedConfiguration]);
  assert.throws(()=>parseConfigurationProfile(exportConfigurationProfile([exportedConfiguration,exportedConfiguration])));
  const sameConfiguration=await configurationImportRequest(exportedConfiguration);
  assert.equal((await fixtureRpcError(dispatch,catalog.createCatalogConfiguration,viewer,sameConfiguration)).status,403);
  assert.equal((await fixtureRpcError(dispatch,catalog.createCatalogConfiguration,admin,sameConfiguration)).status,409);
  const transferred={...exportedConfiguration,configurationId:"transfer-config-"+randomUUID(),versionId:"transfer-config-v-"+randomUUID()};
  const transferCommand=await configurationImportRequest(parseConfigurationProfile(exportConfigurationProfile([transferred]))[0]!);
  const transfer=(await fixtureRpc(dispatch,catalog.createCatalogConfiguration,admin,transferCommand)).body;
  assert.equal(transfer.configuration?.publishedAt,undefined);
  assert.equal(transfer.configuration?.versionNumber,1n);
  assert.deepEqual(transfer.configuration?.optionGroups,transferred.optionGroups);
  assert.deepEqual(transfer.configuration?.bundles,transferred.bundles);
  assert.deepEqual(transfer.configuration?.rules,transferred.rules);
  const transferReplay=(await fixtureRpc(dispatch,catalog.createCatalogConfiguration,admin,transferCommand)).body;
  assert.equal(transferReplay.receipt?.replayed,true);
  assert.equal(transferReplay.receipt?.originalRequestId,transfer.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,catalog.getCatalogConfiguration,tenantB,{configurationId:transferred.configurationId,versionId:transferred.versionId})).status,404);
  const configurationItem=(await fixtureRpc(dispatch,catalog.getCatalogItem,admin,{itemId:exportedConfiguration.itemId,versionId:exportedConfiguration.itemVersionId})).body.item;
  assert.ok(configurationItem?.publishedAt);
  const foreignItemCommand=await catalogItemImportRequest(parseCatalogItemProfile(exportCatalogItemProfile([configurationItem]))[0]!);
  await fixtureRpc(dispatch,catalog.createCatalogItem,tenantB,foreignItemCommand);
  await fixtureRpc(dispatch,catalog.publishCatalogItem,tenantB,{itemId:configurationItem.itemId,versionId:configurationItem.versionId,precondition:pre(1n)});
  const foreignConfig=(await fixtureRpc(dispatch,catalog.createCatalogConfiguration,tenantB,sameConfiguration)).body.configuration;
  assert.ok(foreignConfig);
  assert.equal(foreignConfig.versionId,exportedConfiguration.versionId);
  assert.equal(foreignConfig.publishedAt,undefined);
  assert.deepEqual(foreignConfig.optionGroups,exportedConfiguration.optionGroups);
  assert.deepEqual(foreignConfig.bundles,exportedConfiguration.bundles);
  assert.deepEqual(foreignConfig.rules,exportedConfiguration.rules);
  assert.equal((await fixtureRpc(dispatch,catalog.createCatalogConfiguration,tenantB,sameConfiguration)).body.receipt?.replayed,true);
  assert.deepEqual((await fixtureRpc(dispatch,catalog.getCatalogConfiguration,admin,{configurationId,versionId:configurationVersion1})).body.configuration,exportedConfiguration);
  console.log(JSON.stringify({event:"crm.catalog.configuration.cross-tenant",result:"PASS",source_sha:f.sourceSha,exact_rules:true,replay:true,source_unchanged:true}));

  // A newer catalog item version must invalidate approval of a submitted old revision.
  const staleId="quote-stale-"+randomUUID();
  const staleConfigId="quote-stale-config-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:staleConfigId,sourceQuoteId:quoteId,sourceRevision:1n,expiresAt:draft.expiresAt,precondition:key()});
  assert.equal((await fixtureRpcError(dispatch,rpc.submitQuote,admin,{quoteId:staleConfigId,precondition:pre(1n)})).status,409);
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:staleId,sourceQuoteId:quoteId,sourceRevision:2n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:staleId,precondition:pre(1n)});
  const staleAcceptanceId="quote-stale-accept-"+randomUUID();
  await fixtureRpc(dispatch,rpc.cloneQuote,admin,{quoteId:staleAcceptanceId,sourceQuoteId:quoteId,sourceRevision:2n,expiresAt:draft.expiresAt,precondition:key()});
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:staleAcceptanceId,precondition:pre(1n)});
  const firstRevisionApproval={quoteId:staleAcceptanceId,precondition:pre(2n)};
  const firstRevisionApproved=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,firstRevisionApproval);
  assert.equal(firstRevisionApproved.body.quote?.revision,1n);
  const nextItemVersion="quote-iv-"+randomUUID();
  await fixtureRpc(dispatch,catalog.updateCatalogItem,admin,{...item,versionId:nextItemVersion,name:"Quote fixture changed",costSchedule:{costs:[{...item.costSchedule.costs[0]!,unitAmount:{minorUnits:6n,currencyCode:"USD"},sourceReference:"fixture-cost-v2"}]},precondition:pre(1n)});
  await fixtureRpc(dispatch,catalog.publishCatalogItem,admin,{itemId,versionId:nextItemVersion,precondition:pre(2n)});
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,reviewer,{quoteId:staleId,precondition:pre(2n)})).status,409);
  assert.equal((await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:staleId})).body.quote?.status,QuoteStatus.SUBMITTED);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId,revision:1n})).body.quote?.calculation,calc);
  assert.equal((await fixtureRpcError(dispatch,rpc.recordCustomerAcceptance,admin,{
    quoteId:staleAcceptanceId,source:"email",evidenceRef:"stale-cost",occurredAt:ts(Date.now()),precondition:pre(3n)
  })).status,409);
  const oldCost=await fixtureRpc(dispatch,catalog.getCatalogItem,viewer,{itemId,versionId:itemVersion});
  const newCost=await fixtureRpc(dispatch,catalog.getCatalogItem,viewer,{itemId,versionId:nextItemVersion});
  assert.equal(oldCost.body.item?.costSchedule?.costs[0]?.unitAmount?.minorUnits,3n);
  assert.equal(newCost.body.item?.costSchedule?.costs[0]?.unitAmount?.minorUnits,6n);
  await verifyBrowser(f,quoteId);
  // Reprice a stale lineage against exact new published item and Price Book versions.
  const nextBookVersion="quote-bv-"+randomUUID();
  await fixtureRpc(dispatch,catalog.createPriceBookVersion,admin,{priceBookId:bookId,versionId:nextBookVersion,name:"Economics v2",minimumMarginBps:3000,precondition:pre(1n)});
  await fixtureRpc(dispatch,catalog.addPriceEntry,admin,{
    priceEntryId:"quote-entry-"+randomUUID(),priceBookId:bookId,priceBookVersionId:nextBookVersion,
    catalogItemId:itemId,catalogItemVersionId:nextItemVersion,unitAmount:{minorUnits:5n,currencyCode:"USD"},
    quantityMin:"1",customerAccountId:f.accountId,effectiveFrom:ts(Date.now()-3600000),precondition:pre(2n)
  });
  await fixtureRpc(dispatch,catalog.publishPriceBook,admin,{priceBookId:bookId,versionId:nextBookVersion,precondition:pre(2n)});
  const newDraft={...draft,priceBookVersionId:nextBookVersion,lines:[{
    $typeName:"crm.sales.v2.QuoteLineInput" as const,
    catalogItemId:itemId,catalogItemVersionId:nextItemVersion,quantity:"1",discountBps:0,
    selectedOptionIds:[],selectedBundleIds:[],charges:[]
  }]};
  const revised=await fixtureRpc(dispatch,rpc.reviseQuote,admin,{quoteId:staleAcceptanceId,draft:newDraft,precondition:pre(3n)});
  assert.equal(revised.body.quote?.revision,2n);
  const loss=revised.body.quote?.calculation?.economics;
  assert.equal(loss?.costAmount?.minorUnits,6n);
  assert.equal(loss?.grossMarginAmount?.minorUnits,-1n);
  assert.equal(loss?.marginPercent,"-20.00");
  assert.equal(loss?.minimumMarginBps,3000);
  assert.equal(loss?.assessment,MarginAssessment.BELOW_THRESHOLD);
  assert.equal(revised.body.quote?.calculation?.reviewRequired,true);
  const costComparison=await fixtureRpc(dispatch,rpc.compareQuoteRevisions,viewer,{quoteId:staleAcceptanceId,beforeRevision:1n,afterRevision:2n});
  assert.equal(costComparison.body.before?.calculation?.economics?.costAmount?.minorUnits,3n);
  assert.equal(costComparison.body.after?.calculation?.economics?.costAmount?.minorUnits,6n);
  assert.equal(costComparison.body.economicsChanged,true);
  assert.equal(costComparison.body.costDelta?.minorUnits,3n);
  assert.equal(costComparison.body.grossMarginDelta?.minorUnits,-2n);
  assert.equal(costComparison.body.lineChanges[0]?.economicsChanged,true);
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:staleAcceptanceId,precondition:pre(4n)});
  // A previously issued review must never authorize the newly submitted revision.
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,reviewer,{quoteId:staleAcceptanceId,precondition:pre(2n)})).status,409);
  const oldApprovalReplay=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,firstRevisionApproval);
  assert.equal(oldApprovalReplay.body.receipt?.replayed,true);
  assert.equal(oldApprovalReplay.body.receipt?.originalRequestId,firstRevisionApproved.body.receipt?.requestId);
  assert.equal(oldApprovalReplay.body.quote?.revision,1n);
  assert.equal(oldApprovalReplay.body.quote?.version,3n);
  const submittedSecondRevision=(await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId:staleAcceptanceId})).body.quote;
  assert.equal(submittedSecondRevision?.revision,2n);
  assert.equal(submittedSecondRevision?.version,5n);
  assert.equal(submittedSecondRevision?.status,QuoteStatus.SUBMITTED);
  assert.deepEqual(await sql("SELECT revision,version FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? AND action='approve'","tenant-a",staleAcceptanceId),[{revision:1,version:3}]);
  assert.deepEqual(await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='sales.quote.approve'","tenant-a",staleAcceptanceId),[{n:1}]);
  assert.equal((await fixtureRpcError(dispatch,rpc.approveQuote,viewer,{quoteId:staleAcceptanceId,precondition:pre(5n)})).status,403);
  const denied=await fixtureRpc(dispatch,rpc.rejectQuote,reviewer,{quoteId:staleAcceptanceId,reason:"Margin below approved threshold",precondition:pre(5n)});
  assert.equal(denied.body.quote?.status,QuoteStatus.REJECTED);
  assert.deepEqual((await fixtureRpc(dispatch,rpc.getQuote,viewer,{quoteId,revision:1n})).body.quote?.calculation,calc);

  // The downstream Documents/Contracts fixture must use a current, independently
  // approved quote. Keep the stale approved fixture above for the rejection tests;
  // never weaken acceptance freshness merely to satisfy a downstream test.
  const downstreamQuoteId="quote-downstream-approved-"+randomUUID();
  const downstreamCreated=await fixtureRpc(dispatch,rpc.createQuote,admin,{
    quoteId:downstreamQuoteId,dealId,draft:newDraft,precondition:key()
  });
  assert.equal(downstreamCreated.body.quote?.calculation?.economics?.assessment,MarginAssessment.BELOW_THRESHOLD);
  assert.equal(downstreamCreated.body.quote?.calculation?.reviewRequired,true);
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:downstreamQuoteId,precondition:pre(1n)});
  const downstreamApproved=await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{
    quoteId:downstreamQuoteId,precondition:pre(2n)
  });
  assert.equal(downstreamApproved.body.quote?.status,QuoteStatus.APPROVED);
  assert.equal(downstreamApproved.body.quote?.calculation?.economics?.assessment,MarginAssessment.BELOW_THRESHOLD);
  const draftOnlyQuoteId="quote-draft-only-"+randomUUID();
  await fixtureRpc(dispatch,rpc.createQuote,admin,{quoteId:draftOnlyQuoteId,dealId,draft:newDraft,precondition:key()});
  // Independent EUR source: original Catalog → Quote → human acceptance, not
  // a conversion of the USD fixture or a directly seeded Order.
  const eurItem="economics-eur-item-"+randomUUID(),eurVersion="economics-eur-iv-"+randomUUID();
  const eurBook="economics-eur-book-"+randomUUID(),eurBookVersion="economics-eur-bv-"+randomUUID();
  await fixtureRpc(dispatch,catalog.createCatalogItem,admin,{
    itemId:eurItem,versionId:eurVersion,kind:CatalogItemKind.PRODUCT,sku:"EUR-"+randomUUID().slice(0,8),
    name:"Independent EUR economics",unit:"each",lifecycle:CatalogLifecycle.ACTIVE,
    costSchedule:{costs:[{unitAmount:{minorUnits:400n,currencyCode:"EUR"},sourceReference:"fixture-eur-cost",effectiveFrom:ts(Date.now()-3600000)}]},precondition:key()
  });
  await fixtureRpc(dispatch,catalog.publishCatalogItem,admin,{itemId:eurItem,versionId:eurVersion,precondition:pre(1n)});
  await fixtureRpc(dispatch,catalog.createPriceBook,admin,{priceBookId:eurBook,versionId:eurBookVersion,name:"Independent EUR economics",minimumMarginBps:6000,precondition:key()});
  await fixtureRpc(dispatch,catalog.addPriceEntry,admin,{
    priceEntryId:"economics-eur-entry-"+randomUUID(),priceBookId:eurBook,priceBookVersionId:eurBookVersion,
    catalogItemId:eurItem,catalogItemVersionId:eurVersion,unitAmount:{minorUnits:1000n,currencyCode:"EUR"},
    quantityMin:"1",customerAccountId:f.accountId,effectiveFrom:ts(Date.now()-3600000),precondition:pre(1n)
  });
  await fixtureRpc(dispatch,catalog.publishPriceBook,admin,{priceBookId:eurBook,versionId:eurBookVersion,precondition:pre(1n)});
  const economicsEurQuoteId="economics-eur-quote-"+randomUUID();
  const eurQuote=(await fixtureRpc(dispatch,rpc.createQuote,admin,{
    quoteId:economicsEurQuoteId,dealId,draft:{priceBookId:eurBook,priceBookVersionId:eurBookVersion,currencyCode:"EUR",
      expiresAt:ts(Date.now()+86400000),lines:[{catalogItemId:eurItem,catalogItemVersionId:eurVersion,quantity:"2",discountBps:1000}]},precondition:key()
  })).body.quote;
  assert.equal(eurQuote?.calculation?.netAmount?.minorUnits,1800n);
  assert.equal(eurQuote?.calculation?.economics?.costAmount?.minorUnits,800n);
  assert.equal(eurQuote?.calculation?.economics?.grossMarginAmount?.minorUnits,1000n);
  await fixtureRpc(dispatch,rpc.submitQuote,admin,{quoteId:economicsEurQuoteId,precondition:pre(1n)});
  await fixtureRpc(dispatch,rpc.approveQuote,reviewer,{quoteId:economicsEurQuoteId,precondition:pre(2n)});
  const eurAccepted=await fixtureRpc(dispatch,rpc.recordCustomerAcceptance,admin,{
    quoteId:economicsEurQuoteId,source:"email",evidenceRef:"fixture-eur-acceptance",occurredAt:ts(Date.now()),precondition:pre(3n)
  });
  assert.equal(eurAccepted.body.quote?.status,QuoteStatus.ACCEPTED);
  return {
    economicsEurQuoteId,
    acceptedQuoteId:buyerQuoteId,draftQuoteId:draftOnlyQuoteId,approvedUnacceptedQuoteId:downstreamQuoteId,
    cancellationQuoteId,browserQuoteId,buyerQuoteId,buyerGrantId
  };
}

async function verifyBrowser(f:Fixture,quoteId:string) {
  const browser=await chromium.launch({headless:true});
  try {
    for (const [token,writable] of [[f.admin,true],[f.viewer,false]] as const) {
      const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":token},timezoneId:"UTC",viewport:writable?{width:1280,height:800}:{width:390,height:844}});
      try {
        const page=await context.newPage();
        const list=page.waitForResponse(r=>r.url().endsWith("/crm.sales.v2.QuoteService/ListQuotes")&&r.request().method()==="POST");
        await page.goto(f.base+"/#sales/"+encodeURIComponent(f.dealId));
        const response=await list;
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        const section=page.getByRole("region",{name:"Коммерческие предложения"});
        await section.getByRole("heading",{name:"Коммерческие предложения",exact:true}).waitFor();
        const quoteButton=section.getByRole("button",{name:new RegExp(quoteId)});
        const listLabel=await quoteButton.textContent();
        await section.getByRole("button",{name:"Доска предложений",exact:true}).click();
        await section.getByRole("region",{name:"Доска предложений",exact:true}).waitFor();
        assert.equal(await quoteButton.textContent(),listLabel);
        await section.getByRole("button",{name:"Список предложений",exact:true}).click();
        await quoteButton.click();
        await section.getByRole("heading",{name:"История предложения",exact:true}).waitFor();
        await section.getByText("Маржа соответствует установленному порогу.",{exact:true}).first().waitFor();
        await section.getByText(/Валовая маржа:.*25\.00 %/).first().waitFor();
        await page.reload();
        await section.getByRole("button",{name:new RegExp(quoteId)}).click();
        await section.getByText("Маржа соответствует установленному порогу.",{exact:true}).first().waitFor();
        assert.equal(await section.getByRole("button",{name:"Создать предложение",exact:true}).count(),writable?1:0);
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
}

async function verifyBuyerBrowser(
  f:Fixture,grantId:string,quoteId:string,grantVersion:bigint,termsSha256:string
):Promise<{input:{grantId:string;expectedGrantVersion:bigint;quoteRevision:bigint;termsSha256:string;outcome:BuyerQuoteOutcome;precondition:{idempotencyKey:string;expectedVersion:bigint}};requestId:string}>{
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({
      extraHTTPHeaders:{"cf-access-jwt-assertion":f.buyer},timezoneId:"UTC",viewport:{width:390,height:844}
    });
    try{
      const page=await context.newPage();
      const route=f.base+"#buyer/"+encodeURIComponent(grantId)+"/"+grantVersion.toString();
      const read=page.waitForResponse(response=>
        response.url().endsWith("/crm.sales.v2.QuoteService/GetBuyerQuote")&&response.request().method()==="POST");
      await page.goto(route);
      const response=await read;
      assert.equal(response.status(),200);
      assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
      const responseBody=fromBinary(QuoteService.method.getBuyerQuote.output,new Uint8Array(await response.body()));
      assert.equal(responseBody.quote?.quoteId,quoteId);
      await page.getByRole("heading",{name:"Коммерческое предложение",exact:true}).waitFor();
      await page.getByText(/Редакция 1/).waitFor();
      assert.equal(await page.getByText(/Маржа|Себестоимость|Margin|Cost/i).count(),0,
        "Buyer quote projection must not expose internal economics");
      assert.equal(await page.getByText("Итого: 0.14 USD",{exact:true}).count(),1);
      await page.getByLabel("Я ознакомился с этой редакцией и суммой.").check();
      const decisionRoute="**"+fixtureRpcPath(QuoteService.method.decideBuyerQuote);
      const committed:{raw:{grantId?:string;expectedGrantVersion?:string|number|bigint;quoteRevision?:string|number|bigint;termsSha256?:string;
        outcome?:BuyerQuoteOutcome;precondition?:{idempotencyKey?:string|undefined;expectedVersion?:string|number|bigint|undefined}|undefined};requestId:string}[]=[];
      await page.route(decisionRoute,async route=>{
        // Connect application/proto requests are binary Protobuf, not JSON.
        const body=route.request().postDataBuffer();
        assert.ok(body,"Buyer decision must carry a binary Protobuf request body");
        const raw=fromBinary(QuoteService.method.decideBuyerQuote.input,body);
        const response=await route.fetch();
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
        committed.push({raw,requestId:response.headers()["x-request-id"]??""});
        await route.abort("failed");
      });
      await page.getByRole("button",{name:"Принять предложение",exact:true}).click();
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).waitFor();
      assert.equal(committed.length,1);
      const captured=committed[0];
      assert.ok(captured);
      assert.ok(captured.requestId);
      const raw=captured.raw;
      assert.equal(raw.grantId,grantId);
      assert.equal(raw.expectedGrantVersion,grantVersion);
      assert.equal(raw.quoteRevision,1n);
      assert.equal(raw.termsSha256,termsSha256);
      assert.equal(raw.outcome,BuyerQuoteOutcome.ACCEPTED);
      assert.ok(raw.precondition?.idempotencyKey&&raw.precondition.idempotencyKey.length>=8);
      assert.equal(raw.precondition?.expectedVersion,3n);
      const input={
        grantId:raw.grantId??grantId,
        expectedGrantVersion:BigInt(raw.expectedGrantVersion??grantVersion),
        quoteRevision:BigInt(raw.quoteRevision??1),
        termsSha256:raw.termsSha256??"",
        outcome:raw.outcome??BuyerQuoteOutcome.ACCEPTED,
        precondition:{
          idempotencyKey:raw.precondition?.idempotencyKey??"",
          expectedVersion:BigInt(raw.precondition?.expectedVersion??3)
        }
      };
      const requestId=captured.requestId;
      assert.ok(requestId);
      page.once("dialog",dialog=>void dialog.accept());
      const reload=page.waitForResponse(result=>
        result.url().endsWith("/crm.sales.v2.QuoteService/GetBuyerQuote")&&result.request().method()==="POST");
      await page.reload();
      assert.equal((await reload).status(),200);
      await page.getByRole("button",{name:"Проверить результат записи",exact:true}).click();
      await page.getByText("Предложение принято",{exact:true}).waitFor();
      assert.equal(committed.length,1,"Buyer acceptance receipt recovery must not submit a second decision");
      assert.equal(await page.getByRole("button",{name:"Принять предложение",exact:true}).count(),0);
      await page.unroute(decisionRoute);
      return {input,requestId};
    }finally{await context.close();}
  }finally{await browser.close();}
}

async function verifyBuyerBrowserRevoked(f:Fixture,grantId:string,grantVersion:bigint){
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.buyer},timezoneId:"UTC"});
    try{
      const page=await context.newPage();
      const pending=page.waitForResponse(response=>
        response.url().endsWith("/crm.sales.v2.QuoteService/GetBuyerQuote")&&response.request().method()==="POST");
      await page.goto(f.base+"#buyer/"+encodeURIComponent(grantId)+"/"+grantVersion.toString());
      assert.equal((await pending).status(),403);
      assert.equal(await page.getByText(/Итого:/).count(),0);
    }finally{await context.close();}
  }finally{await browser.close();}
}

async function verifyBuyerBrowserInvalidation(
  f:Fixture,grantId:string,grantVersion:bigint,quoteId:string,invalidate:()=>Promise<void>
){
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext({
      extraHTTPHeaders:{"cf-access-jwt-assertion":f.buyer},timezoneId:"UTC",viewport:{width:390,height:844}
    });
    try{
      const page=await context.newPage();
      const route=f.base+"#buyer/"+encodeURIComponent(grantId)+"/"+grantVersion.toString();
      const read=()=>page.waitForResponse(response=>
        response.url().endsWith("/crm.sales.v2.QuoteService/GetBuyerQuote")&&response.request().method()==="POST");
      const initial=read();
      await page.goto(route);
      const initialResponse=await initial;
      assert.equal(initialResponse.status(),200);
      assert.equal(initialResponse.headers()["x-crm-source-sha"],f.sourceSha);
      const accept=page.getByRole("button",{name:"Принять предложение",exact:true});
      await accept.waitFor();
      assert.equal(await accept.isEnabled(),false,"Buyer must explicitly acknowledge the exact terms");
      await page.getByLabel("Я ознакомился с этой редакцией и суммой.").check();
      assert.equal(await accept.isEnabled(),true,"Acknowledged buyer can attempt the decision before grant invalidation");
      await invalidate();
      const decision=page.waitForResponse(response=>
        response.url().endsWith("/crm.sales.v2.QuoteService/DecideBuyerQuote")&&response.request().method()==="POST");
      await page.getByRole("button",{name:"Принять предложение",exact:true}).click();
      assert.equal((await decision).status(),403,"A revoked or expired grant must be rechecked at commit");
      const quote=(await fixtureRpc(f.dispatch,QuoteService.method.getQuote,f.viewer,{quoteId})).body.quote;
      assert.equal(quote?.status,QuoteStatus.APPROVED);
      assert.equal(quote?.acceptance,undefined);
      assert.equal(quote?.buyerDeclined,false);
      const nextRead=read();
      await page.reload();
      assert.equal((await nextRead).status(),403,"A revoked or expired direct route must be denied on the next read");
      await page.getByText(/Итого:/).waitFor({state:"detached"});
      assert.equal(await page.getByText(/Итого:/).count(),0);
      assert.equal(await page.getByRole("button",{name:"Принять предложение",exact:true}).count(),0);
    }finally{await context.close();}
  }finally{await browser.close();}
}

async function verifyBrowserWrites(f:Fixture, catalog:{bookVersion:string;itemId:string;itemVersion:string;itemSku:string;configurationId:string;configurationVersionId:string}) {
  const browser=await chromium.launch({headless:true});
  try {
    const catalogContext=await browser.newContext({extraHTTPHeaders:{"cf-access-jwt-assertion":f.admin},timezoneId:"UTC"});
    try {
      const catalogPage=await catalogContext.newPage();
      catalogPage.setDefaultTimeout(15000);
      // Drain the initial page-load requests before registering the filtered
      // search waiter; otherwise it can accidentally consume the initial list
      // response and race the React state update from the search input.
      const initialItems=catalogPage.waitForResponse(response=>
        response.url().endsWith("/crm.catalog.v2.CatalogService/ListCatalogItems")
        &&response.request().method()==="POST");
      const initialBooks=catalogPage.waitForResponse(response=>
        response.url().endsWith("/crm.catalog.v2.CatalogService/ListPriceBooks")
        &&response.request().method()==="POST");
      await catalogPage.goto(f.base+"/#catalog");
      await catalogPage.getByRole("heading",{name:"Каталог и цены",exact:true}).waitFor();
      const [initialItemsResponse,initialBooksResponse]=await Promise.all([initialItems,initialBooks]);
      assert.equal(initialItemsResponse.status(),200,"Initial Catalog list must load");
      assert.equal(initialBooksResponse.status(),200,"Initial Price Book list must load");
      console.log(JSON.stringify({event:"crm.native.cpq-browser.catalog-loaded",source_sha:f.sourceSha}));
      // The catalog can contain more than one page of items. Search by the
      // unique fixture SKU before selecting the item so browser acceptance
      // does not depend on whichever 100 rows happen to be returned first.
      const filteredItems=catalogPage.waitForResponse(response=>
        response.url().endsWith("/crm.catalog.v2.CatalogService/ListCatalogItems")
        &&response.request().method()==="POST");
      await catalogPage.getByLabel("Поиск по каталогу",{exact:true}).fill(catalog.itemSku);
      const filteredItemsResponse=await filteredItems;
      assert.equal(filteredItemsResponse.status(),200,"Catalog fixture search must succeed");
      assert.equal(filteredItemsResponse.headers()["x-crm-source-sha"],f.sourceSha);
      const itemSelector=catalogPage.getByLabel("Товар для конфигурации",{exact:true});
      const fixtureOption=itemSelector.locator('option[value="'+catalog.itemId+'"]');
      try {
        await fixtureOption.waitFor({state:"attached",timeout:15000});
      } catch(error) {
        console.error(JSON.stringify({
          event:"crm.native.cpq-browser.catalog-item-not-visible",
          expected_item_id:catalog.itemId,expected_item_version:catalog.itemVersion,
          sku:catalog.itemSku,
          options:await itemSelector.locator("option").allTextContents().catch(()=>[])
        }));
        throw error;
      }
      assert.equal(await fixtureOption.count(),1,"Exactly one fixture item must be exposed");
      assert.ok((await fixtureOption.textContent())?.includes(catalog.itemVersion),
        "The fixture option must expose the exact published item version");
      await itemSelector.selectOption(catalog.itemId);
      assert.equal(await itemSelector.inputValue(),catalog.itemId);
      console.log(JSON.stringify({event:"crm.native.cpq-browser.catalog-item-selected",item_id:catalog.itemId,source_sha:f.sourceSha}));
      const configurationButton=catalogPage.getByRole("button").filter({hasText:catalog.configurationVersionId});
      try {
        await configurationButton.waitFor({state:"visible",timeout:15000});
      } catch(error) {
        console.error(JSON.stringify({
          event:"crm.native.cpq-browser.configuration-not-visible",
          expected_configuration_version_id:catalog.configurationVersionId,
          selected_item_id:await itemSelector.inputValue().catch(()=>null),
          option_count:await itemSelector.locator("option").count().catch(()=>-1),
          main_text:(await catalogPage.locator("main").innerText().catch(()=>"")).slice(0,2500)
        }));
        throw error;
      }
      await configurationButton.click();
      console.log(JSON.stringify({event:"crm.native.cpq-browser.configuration-selected",configuration_version_id:catalog.configurationVersionId,source_sha:f.sourceSha}));
      const validate=async(optionIds:string)=>{
        await catalogPage.getByLabel("Option IDs (через запятую)",{exact:true}).fill(optionIds);
        const pending=catalogPage.waitForResponse(response=>
          response.url().endsWith("/crm.catalog.v2.CatalogService/ValidateCatalogConfiguration")
          &&response.request().method()==="POST");
        await catalogPage.getByRole("button",{name:"Проверить совместимость",exact:true}).click();
        const response=await pending;
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
      };
      await catalogPage.getByLabel("Bundle IDs (через запятую)",{exact:true}).fill("");
      await validate("cpu-arm,os-linux");
      await catalogPage.getByText("Найдены конфликты",{exact:true}).waitFor();
      await catalogPage.getByLabel("Bundle IDs (через запятую)",{exact:true}).fill("bundle-linux-x86");
      await validate("cpu-x86,os-linux");
      await catalogPage.getByText("Конфигурация допустима",{exact:true}).waitFor();
      await catalogPage.getByText("Проверенная версия: "+catalog.configurationVersionId+" · товар: "+catalog.itemVersion,{exact:true}).waitFor();
      const exportConfig=catalogPage.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/GetCatalogConfiguration")&&r.request().method()==="POST");
      await catalogPage.getByRole("button",{name:"Экспорт конфигурации",exact:true}).click();
      const exportConfigResponse=await exportConfig;
      assert.equal(exportConfigResponse.status(),200);
      assert.equal(exportConfigResponse.headers()["x-crm-source-sha"],f.sourceSha);
      const configField=catalogPage.getByLabel("Профиль переноса конфигураций",{exact:true});
      await catalogPage.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>("#catalog-configuration-profile")?.value.includes('"profileVersion"'));
      assert.equal(await configField.count(),1,"The accessible configuration field name remains stable after export");
      const configs=parseConfigurationProfile(await configField.inputValue());
      assert.equal(configs[0]?.versionId,catalog.configurationVersionId);
      assert.ok(configs[0]);
      const copy={...configs[0],configurationId:"browser-transfer-"+randomUUID(),versionId:"browser-transfer-v-"+randomUUID()};
      await configField.fill(exportConfigurationProfile([copy]));
      const clickImport=async()=>{
        const pending=catalogPage.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/CreateCatalogConfiguration")&&r.request().method()==="POST");
        await catalogPage.getByRole("button",{name:"Импорт конфигураций в черновики",exact:true}).click();
        const response=await pending;
        assert.equal(response.status(),200);
        assert.equal(response.headers()["x-crm-source-sha"],f.sourceSha);
      };
      await clickImport();
      await catalogPage.getByText(copy.configurationId+" · создан черновик",{exact:false}).waitFor();
      await clickImport();
      await catalogPage.getByText(copy.configurationId+" · повтор квитанции",{exact:false}).waitFor();
      const readCopy=(await fixtureRpc(f.dispatch,CatalogService.method.getCatalogConfiguration,f.admin,{configurationId:copy.configurationId,versionId:copy.versionId})).body.configuration;
      assert.equal(readCopy?.publishedAt,undefined);
      assert.deepEqual(readCopy?.rules,copy.rules);
      assert.deepEqual(readCopy?.bundles,copy.bundles);
      assert.deepEqual(readCopy?.optionGroups,copy.optionGroups);
      const savedCost=catalogPage.getByRole("region",{name:"Сохранённая себестоимость"});
      await savedCost.getByText(/fixture-cost-v1/).waitFor();
      const sku="COST-"+randomUUID().slice(0,8);
      const newItemForm=catalogPage.locator("form").filter({has:catalogPage.getByRole("heading",{name:"Новая позиция",exact:true})});
      await newItemForm.getByLabel("Артикул / код",{exact:true}).fill(sku);
      await newItemForm.getByLabel("Название",{exact:true}).fill("Governed zero cost");
      await newItemForm.getByRole("button",{name:"Добавить интервал себестоимости",exact:true}).click();
      await newItemForm.getByLabel("Себестоимость, minor units 1",{exact:true}).fill("0");
      await newItemForm.getByLabel("Источник себестоимости 1",{exact:true}).fill("browser-zero-cost");
      const itemPublished=catalogPage.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/PublishCatalogItem")&&r.request().method()==="POST");
      await newItemForm.getByRole("button",{name:"Создать и опубликовать",exact:true}).click();
      assert.equal((await itemPublished).status(),200);
      const createdCost=(await f.sql("SELECT cost_schedule FROM crm_catalog_item_versions WHERE tenant=? AND sku=?","tenant-a",sku))[0];
      assert.equal(JSON.parse(String(createdCost?.cost_schedule)).costs[0].unit_amount_minor_units,0);
      assert.equal(JSON.parse(String(createdCost?.cost_schedule)).costs[0].source_reference,"browser-zero-cost");
      const bookName="Browser margin "+randomUUID().slice(0,8);
      await catalogPage.getByLabel("Название прайс-листа",{exact:true}).fill(bookName);
      await catalogPage.getByLabel("Минимальная маржа (bps)",{exact:true}).fill("3000");
      const bookCreated=catalogPage.waitForResponse(r=>r.url().endsWith("/crm.catalog.v2.CatalogService/CreatePriceBook")&&r.request().method()==="POST");
      await catalogPage.getByRole("button",{name:"Создать прайс-лист",exact:true}).click();
      assert.equal((await bookCreated).status(),200);
      const persistedRule=(await f.sql("SELECT minimum_margin_bps FROM crm_catalog_price_book_versions WHERE tenant=? AND name=?","tenant-a",bookName))[0];
      assert.equal(Number(persistedRule?.minimum_margin_bps),3000);
    } finally {await catalogContext.close();}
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
      const author=await open(f.admin);
      let quoteId:string;
      let createRequest:string;
      let submitRequest:string;
      try {
        await author.section.getByRole("button",{name:"Создать предложение",exact:true}).click();
        await author.section.getByLabel("Версия прайс-листа",{exact:true}).selectOption(catalog.bookVersion);
        const itemSearch=author.section.getByLabel("Поиск позиции предложения",{exact:true});
        await itemSearch.fill(catalog.itemSku);
        await itemSearch.press("Enter");
        await author.section.getByLabel("Позиция каталога 1",{exact:true}).selectOption(catalog.itemVersion);
        const changedSearch=author.page.waitForResponse(response=>response.url().endsWith("/crm.catalog.v2.CatalogService/ListCatalogItems"));
        await itemSearch.fill("not-a-catalog-item-"+randomUUID());
        await itemSearch.press("Enter");
        assert.equal((await changedSearch).status(),200);
        assert.equal(await author.section.getByLabel("Позиция каталога 1",{exact:true}).inputValue(),catalog.itemVersion);
        await author.section.getByLabel("Количество 1",{exact:true}).fill("1");
        await author.section.getByLabel("Скидка bps 1",{exact:true}).fill("1000");
        await author.section.getByLabel("Конфигурация 1",{exact:true}).selectOption(catalog.configurationVersionId);
        await author.section.getByLabel("Опции Processor 1",{exact:true}).selectOption("cpu-arm");
        await author.section.getByLabel("Опции Operating system 1",{exact:true}).selectOption("os-macos");
        await author.section.getByRole("button",{name:"Проверить конфигурацию 1",exact:true}).click();
        await author.section.getByText("Конфигурация допустима",{exact:false}).waitFor();
        await author.section.getByLabel("Налог, minor units 1",{exact:true}).fill("9");
        await author.section.getByLabel("Сбор, minor units 1",{exact:true}).fill("2");
        await author.section.getByLabel("Ссылка источника налога 1",{exact:true}).fill("tax-policy-v2");
        await author.section.getByLabel("Версия источника налога 1",{exact:true}).fill("2");
        await author.section.getByLabel("Evidence налога 1",{exact:true}).fill("browser-evidence-tax-v2");
        await author.section.getByLabel("Источник сбора 1",{exact:true}).selectOption(String(QuoteChargeSourceKind.SOURCE_BACKED_RESULT));
        await author.section.getByLabel("Ссылка источника сбора 1",{exact:true}).fill("fee-source-v2");
        await author.section.getByLabel("Версия источника сбора 1",{exact:true}).fill("3");
        await author.section.getByLabel("Evidence сбора 1",{exact:true}).fill("browser-evidence-fee-v2");
        await author.section.getByLabel("Срок действия предложения",{exact:true}).fill(new Date(Date.now()+86400000).toISOString().slice(0,16));
        createRequest=await clickRpc(author.page,author.section.getByRole("button",{name:"Сохранить предложение",exact:true}),"CreateQuote");
        const created=(await f.sql("SELECT quote_id,status FROM crm_sales_quote_events WHERE tenant=? AND request_id=?","tenant-a",createRequest))[0];
        assert.equal(created?.status,"draft");
        quoteId=String(created?.quote_id??"");
        assert.ok(quoteId);
        const persistedCharges=await f.sql(
          "SELECT kind,amount_minor_units,source_kind,source_reference,source_version,evidence_ref FROM crm_sales_quote_charges WHERE tenant=? AND quote_id=? AND quote_version=1",
          "tenant-a",quoteId
        );
        assert.equal(persistedCharges.length,2);
        assert.equal(persistedCharges.find(row=>row.kind==="tax")?.source_kind,"governed_input");
        assert.equal(persistedCharges.find(row=>row.kind==="tax")?.source_reference,"tax-policy-v2");
        assert.equal(persistedCharges.find(row=>row.kind==="tax")?.source_version,2);
        assert.equal(persistedCharges.find(row=>row.kind==="tax")?.evidence_ref,"browser-evidence-tax-v2");
        assert.equal(persistedCharges.find(row=>row.kind==="fee")?.source_kind,"source_backed_result");
        assert.equal(persistedCharges.find(row=>row.kind==="fee")?.source_reference,"fee-source-v2");
        assert.equal(persistedCharges.find(row=>row.kind==="fee")?.source_version,3);
        assert.equal(persistedCharges.find(row=>row.kind==="fee")?.evidence_ref,"browser-evidence-fee-v2");
        const persistedConfiguration=await f.sql(
          "SELECT configuration_id,configuration_version_id FROM crm_sales_quote_configuration_snapshots WHERE tenant=? AND quote_id=? AND quote_version=1",
          "tenant-a",quoteId
        );
        assert.equal(persistedConfiguration[0]?.configuration_id,catalog.configurationId);
        assert.equal(persistedConfiguration[0]?.configuration_version_id,catalog.configurationVersionId);
        await author.section.getByRole("heading",{name:"Предложение "+quoteId,exact:true}).waitFor();
        await author.section.getByText("Маржа соответствует установленному порогу.",{exact:true}).first().waitFor();
        await author.section.getByText(/Валовая маржа:.*25[.]00 %/).first().waitFor();
        submitRequest=await clickRpc(author.page,author.section.getByRole("button",{name:"Отправить на согласование",exact:true}),"SubmitQuote");
        await author.section.getByRole("button",{name:new RegExp(quoteId+" · На согласовании")}).waitFor();
        assert.equal(await author.section.getByRole("button",{name:"Согласовать",exact:true}).count(),0);
        const rulesBefore=await f.sql("SELECT COUNT(*) n FROM crm_activity_automation_rules WHERE tenant=?","tenant-a");
        await author.section.getByRole("link",{name:"Настроить процесс согласования предложения",exact:true}).click();
        const editor=author.page.getByRole("form",{name:"Новое правило",exact:true});
        await editor.getByLabel("ID предложения",{exact:true}).waitFor();
        assert.equal(await editor.getByLabel("ID предложения",{exact:true}).inputValue(),quoteId);
        assert.equal(await editor.getByLabel("Редакция предложения",{exact:true}).inputValue(),"1");
        assert.equal(await editor.getByLabel("Версия предложения",{exact:true}).inputValue(),"2");
        assert.equal(await editor.getByLabel("Создавать основную задачу",{exact:true}).isChecked(),false);
        await author.page.reload();
        await editor.getByLabel("ID предложения",{exact:true}).waitFor();
        assert.equal(await editor.getByLabel("ID предложения",{exact:true}).inputValue(),quoteId);
        await author.page.getByRole("link",{name:"Вернуться к предложению",exact:true}).click();
        await author.section.getByRole("heading",{name:"Предложение "+quoteId,exact:true}).waitFor();
        assert.deepEqual(await f.sql("SELECT COUNT(*) n FROM crm_activity_automation_rules WHERE tenant=?","tenant-a"),rulesBefore);
        console.log(JSON.stringify({event:"crm.browser.quote-review-selection",result:"PASS",exactRevision:true,reload:true,returnToQuote:true,zeroWrites:true}));
      } finally {await author.context.close();}
      const reviewer=await open(f.reviewer);
      let approveRequest:string;
      try {
        await reviewer.page.goto(f.base+"/#sales");
        const queue=reviewer.page.getByRole("region",{name:"Рабочая очередь предложений"});
        await queue.getByRole("button",{name:"Открыть очередь",exact:true}).click();
        await queue.getByLabel("Только доступные мне на согласование",{exact:true}).check();
        await queue.getByRole("link",{name:quoteId,exact:true}).click();
        await reviewer.section.getByRole("heading",{name:"Предложение "+quoteId,exact:true}).waitFor();
        await reviewer.page.reload();
        await reviewer.section.getByRole("heading",{name:"Предложение "+quoteId,exact:true}).waitFor();
        approveRequest=await clickRpc(reviewer.page,reviewer.section.getByRole("button",{name:"Согласовать",exact:true}),"ApproveQuote");
        await reviewer.section.getByRole("button",{name:new RegExp(quoteId+" · Внутренне согласовано")}).waitFor();
        assert.equal((await f.sql("SELECT status,actor,acceptance_evidence FROM crm_sales_quote_events WHERE tenant=? AND request_id=?","tenant-a",approveRequest))[0]?.acceptance_evidence,null);
        const grants=reviewer.section.getByRole("region",{name:"Ограниченные права на предложение"});
        await grants.getByLabel("Подтверждённый получатель права",{exact:true}).selectOption("native-viewer@example.test");
        await grants.getByLabel("Срок действия права",{exact:true}).fill(new Date(Date.now()+60_000).toISOString().slice(0,23));
        await clickRpc(reviewer.page,grants.getByRole("button",{name:"Выдать ограниченное право",exact:true}),"IssueQuoteGrant");
        await grants.getByText(/native-viewer@example.test.*Действует/).waitFor();
        await reviewer.page.reload();
        await reviewer.section.getByRole("button",{name:new RegExp(quoteId)}).click();
        await grants.getByText(/native-viewer@example.test.*Действует/).waitFor();
        await clickRpc(reviewer.page,grants.getByRole("button",{name:"Отозвать право",exact:true}),"RevokeQuoteGrant");
        await grants.getByText(/native-viewer@example.test.*Отозвано/).waitFor();
        console.log(JSON.stringify({event:"crm.browser.quote-grant",result:"PASS",issue:true,reload:true,revoke:true}));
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
