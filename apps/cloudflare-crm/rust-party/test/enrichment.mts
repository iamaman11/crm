import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { PartyKind, PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { PrivacyCaseKind, PrivacyCaseService, PrivacyRestrictionScope } from "../../../../packages/client/gen/crm/customer_privacy/v2/case_pb.js";
import { EnrichmentConfigurationService, RawPayloadPolicy, EnrichmentDraftStatusFilter, EnrichmentAuthorizationStatus, EnrichmentResponseClass, EnrichmentReviewKind } from "../../../../packages/client/gen/crm/customer_enrichment/v2/config_pb.js";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import { collectFixturePages, decodeFixtureDetail, fixtureRpc, fixtureRpcError, sendFixtureRpc } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { record, records } from "../../scripts/json-boundary.mts";
import { formatRpcFailure } from "../../scripts/rpc-error-response.mts";

type EnrichmentFixture = {
 dispatch: RpcDispatch;
 sql: (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
 admin: string;
 viewer: string;
 tenantB: string;
 knownService: string;
 unknownService: string;
};

export async function verifyEnrichment({dispatch,sql,admin,viewer,tenantB,knownService,unknownService}: EnrichmentFixture) {
 const methods=EnrichmentConfigurationService.method;
 const count=async (query: string) => {
   const [row]=await sql(query);
   assert.ok(typeof row?.n === "number", "Expected D1 count");
   return row.n;
 };
 const assertUnconfirmed = async (response: Awaited<ReturnType<RpcDispatch>>, code: string) => {
   const body = record(await response.json());
   assert.equal(body.code, "unavailable");
   const detail = decodeFixtureDetail(DomainErrorDetailSchema, records(body.details));
   assert.equal(detail.commitOutcome, MutationCommitOutcome.UNCONFIRMED);
   assert.equal(detail.domainCode, code);
   assert.equal(detail.requestId, response.headers.get("x-request-id"));
 };
 const profileInput={
   providerKey:"company_registry",adapterKind:"registry_http_v1",adapterContractVersion:"1.0.0",
   purposeCodes:["customer_profile_enrichment","due_diligence"],
   licenseId:"Registry commercial data licence v3",permittedUseClass:"customer_master_review",
   residencyRegion:"eu",retentionDays:30,rawPayloadPolicy:1,
   credentialHandleAliases:["registry_primary"],
   effectiveAt:{seconds:1n,nanos:123000000},expiresAt:{seconds:2n},
   precondition:{idempotencyKey:"enrichment-profile-main"}
 };
 const enrichmentAuditBefore=await count("SELECT COUNT(*) AS n FROM crm_audit");
 const partyCountBefore=await count("SELECT COUNT(*) AS n FROM crm_party_records");
 for(const bad of [
   {rawPayloadPolicy:0},{rawPayloadPolicy:999 as RawPayloadPolicy},{effectiveAt:undefined},
   {effectiveAt:{seconds:1n,nanos:1}},{effectiveAt:{seconds:-1n}},
   {effectiveAt:{seconds:253402300800n}},{effectiveAt:{seconds:1n,nanos:1000000000}},
   {retentionDays:3651},{expiresAt:{seconds:0n}},
   {precondition:{idempotencyKey:"enrichment-invalid-version",expectedVersion:1n}}
 ]){
   const result=await fixtureRpcError(dispatch, methods.publishProviderProfile, admin, {...profileInput,...bad});
   assert.equal(result.body.code,"invalid_argument",formatRpcFailure(result));
 }
 const profileResult=await fixtureRpc(dispatch, methods.publishProviderProfile, admin, profileInput, {
   "x-crm-actor":"forged@example.test","x-crm-tenant":"tenant-b",
   "cf-access-authenticated-user-email":"forged@example.test",
   "x-request-id":"forged-enrichment-request"
 });
 assert.equal(profileResult.status,200,formatRpcFailure(profileResult));
 assert.ok(profileResult.body.profile?.effectiveAt && profileResult.body.receipt);
 const profileId=profileResult.body.profile.profileVersionId;
 assert.ok(profileId);
 assert.equal(profileResult.body.profile.effectiveAt.nanos,123000000);
 assert.equal(profileResult.body.receipt.resourceVersion,1n);
 assert.equal(profileResult.body.receipt.requestId,profileResult.headers.get("x-request-id"));
 assert.equal(profileResult.body.receipt?.replayed,false);
 assert.equal((await fixtureRpc(dispatch, methods.publishProviderProfile, knownService, profileInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch, methods.publishProviderProfile, admin, {...profileInput,retentionDays:31})).body.code,"aborted");
 assert.equal((await fixtureRpc(dispatch, methods.getProviderProfile, viewer, {profileVersionId:profileId})).body.profile?.profileVersionId,profileId);
 assert.equal((await fixtureRpcError(dispatch, methods.getProviderProfile, tenantB, {profileVersionId:profileId})).body.code,"not_found");
 const enrichmentAuditBeforeProfileReceiptReads=await count("SELECT COUNT(*) AS n FROM crm_audit");
 const profileReceiptRead=await fixtureRpc(dispatch, methods.getProviderProfile, viewer, {
   profileVersionId:"",receiptIdempotencyKey:profileInput.precondition.idempotencyKey});
 assert.equal(profileReceiptRead.status,200,formatRpcFailure(profileReceiptRead));
 assert.equal(profileReceiptRead.body.profile?.profileVersionId,profileId);
 assert.equal(profileReceiptRead.body.confirmedMutation?.originalRequestId,profileResult.headers.get("x-request-id"));
 assert.equal(profileReceiptRead.body.confirmedMutation?.resourceVersion,1n);
 assert.equal(profileReceiptRead.body.confirmedMutation?.requestId,profileReceiptRead.headers.get("x-request-id"));
 assert.equal((await fixtureRpcError(dispatch, methods.getProviderProfile, tenantB, {
   profileVersionId:"",receiptIdempotencyKey:profileInput.precondition.idempotencyKey})).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch, methods.getProviderProfile, viewer, {profileVersionId:""})).body.code,"invalid_argument");
 assert.equal((await fixtureRpcError(dispatch, methods.getProviderProfile, viewer, {
   profileVersionId:"",receiptIdempotencyKey:"short"})).body.code,"invalid_argument");
 assert.equal((await fixtureRpcError(dispatch, methods.getProviderProfile, viewer, {
   profileVersionId:"",receiptIdempotencyKey:"enrichment-profile-missing"})).body.code,"not_found");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit"),enrichmentAuditBeforeProfileReceiptReads,
   "Profile receipt lookup is read-only");
 const mappingInput={
   mappingKey:"party_display_name",providerProfileVersionId:profileId,
   providerResponseFieldPath:"organization.legal_name",maximumSuggestionsPerResponse:1,
   confidenceRequired:true,precondition:{idempotencyKey:"enrichment-mapping-main"}
 };
 assert.equal((await fixtureRpcError(dispatch, methods.publishMapping, tenantB, mappingInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch, methods.publishMapping, admin, {...mappingInput,maximumSuggestionsPerResponse:0})).body.code,"invalid_argument");
 const mappingResult=await fixtureRpc(dispatch, methods.publishMapping, knownService, mappingInput);
 assert.equal(mappingResult.status,200,formatRpcFailure(mappingResult));
 assert.ok(mappingResult.body.mapping && mappingResult.body.receipt);
 const mappingId=mappingResult.body.mapping.mappingVersionId;
 assert.equal(mappingResult.body.mapping.providerProfileVersionId,profileId);
 assert.equal(mappingResult.body.receipt?.replayed,false);
 assert.equal((await fixtureRpc(dispatch, methods.publishMapping, admin, mappingInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch, methods.publishMapping, admin, {...mappingInput,confidenceRequired:false})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch, methods.publishMapping, admin, {...mappingInput,
   precondition:{idempotencyKey:"enrichment-profile-main"}})).body.code,"aborted");
 assert.equal((await fixtureRpc(dispatch, methods.getMapping, viewer, {mappingVersionId:mappingId})).body.mapping?.mappingVersionId,mappingId);
 assert.equal((await fixtureRpcError(dispatch, methods.getMapping, tenantB, {mappingVersionId:mappingId})).body.code,"not_found");
 const enrichmentAuditBeforeMappingReceiptReads=await count("SELECT COUNT(*) AS n FROM crm_audit");
 const mappingReceiptRead=await fixtureRpc(dispatch, methods.getMapping, viewer, {
   mappingVersionId:"",receiptIdempotencyKey:mappingInput.precondition.idempotencyKey});
 assert.equal(mappingReceiptRead.status,200,formatRpcFailure(mappingReceiptRead));
 assert.equal(mappingReceiptRead.body.mapping?.mappingVersionId,mappingId);
 assert.equal(mappingReceiptRead.body.confirmedMutation?.originalRequestId,mappingResult.headers.get("x-request-id"));
 assert.equal(mappingReceiptRead.body.confirmedMutation?.resourceVersion,1n);
 assert.equal(mappingReceiptRead.body.confirmedMutation?.requestId,mappingReceiptRead.headers.get("x-request-id"));
 assert.equal((await fixtureRpcError(dispatch, methods.getMapping, tenantB, {
   mappingVersionId:"",receiptIdempotencyKey:mappingInput.precondition.idempotencyKey})).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch, methods.getMapping, viewer, {
   mappingVersionId:"",receiptIdempotencyKey:"enrichment-profile-main"})).body.code,"not_found");
 assert.equal((await fixtureRpc(dispatch, methods.getMapping, viewer, {
   mappingVersionId:mappingId,receiptIdempotencyKey:"enrichment-profile-main"
 })).body.confirmedMutation,undefined,"a profile receipt cannot confirm a mapping");
 assert.equal((await fixtureRpcError(dispatch, methods.getProviderProfile, viewer, {
   profileVersionId:"",receiptIdempotencyKey:mappingInput.precondition.idempotencyKey
 })).body.code,"not_found","a mapping receipt cannot confirm a provider profile");
 assert.equal((await fixtureRpcError(dispatch, methods.getMapping, viewer, {mappingVersionId:""})).body.code,"invalid_argument");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit"),enrichmentAuditBeforeMappingReceiptReads,
   "Mapping receipt lookup is read-only");
 await sql("ALTER TABLE crm_enrichment_receipts RENAME TO fixture_unavailable_enrichment_receipts");
 try {
   assert.equal((await sendFixtureRpc(dispatch, methods.getProviderProfile, viewer, {
     profileVersionId:"",receiptIdempotencyKey:profileInput.precondition.idempotencyKey}, 503)).status,503,
     "an unavailable receipt source must not confirm a profile write");
   assert.equal((await fixtureRpc(dispatch, methods.getProviderProfile, viewer, {profileVersionId:profileId})).status,200,
     "ordinary immutable Get by ID remains available without receipt recovery");
 } finally {
   await sql("ALTER TABLE fixture_unavailable_enrichment_receipts RENAME TO crm_enrichment_receipts");
 }
 assert.deepEqual((await sql("SELECT action,subject_id,request_id,actor FROM crm_audit WHERE "+
   "tenant_id='tenant-a' AND subject_id IN ('"+profileId+"','"+mappingId+"') ORDER BY rowid")),[
   {action:"customer_enrichment.profile_publish",subject_id:profileId,
     request_id:profileResult.headers.get("x-request-id"),actor:"native-a@example.test"},
   {action:"customer_enrichment.mapping_publish",subject_id:mappingId,
     request_id:mappingResult.headers.get("x-request-id"),actor:"service:ci-fixture.access"},
 ],"Immutable definition audit must retain each original signed Access actor and request");
 assert.deepEqual((await sql("SELECT created_by FROM crm_enrichment_profiles WHERE id='"+profileId+"'")),
   [{created_by:"native-a@example.test"}]);
 assert.deepEqual((await sql("SELECT created_by FROM crm_enrichment_mappings WHERE id='"+mappingId+"'")),
   [{created_by:"service:ci-fixture.access"}]);
 const enrichmentSnapshot=async()=>(await sql("SELECT "+
   "(SELECT json_group_array(json_array(id,tenant,state,created_by)) "+
   " FROM crm_enrichment_profiles ORDER BY id) AS profiles,"+
   "(SELECT json_group_array(json_array(id,tenant,state,created_by)) "+
   " FROM crm_enrichment_mappings ORDER BY id) AS mappings,"+
   "(SELECT COUNT(*) FROM crm_enrichment_receipts) AS receipts,"+
   "(SELECT COUNT(*) FROM crm_audit) AS audits"));
 const enrichmentBeforeDenials=(await enrichmentSnapshot());
 for(const token of [null,viewer,unknownService]){
   assert.ok((await fixtureRpcError(dispatch, methods.publishProviderProfile, token, profileInput)).status>=400);
   assert.ok((await fixtureRpcError(dispatch, methods.publishMapping, token, mappingInput)).status>=400);
 }
 await sql("UPDATE crm_users SET active=0 WHERE email='service:ci-fixture.access'");
 assert.equal((await sendFixtureRpc(dispatch, methods.publishMapping, knownService, mappingInput, 401)).status,401,
   "Inactive service cannot replay a committed Enrichment mapping");
 await sql("UPDATE crm_users SET active=1,role='viewer' WHERE email='service:ci-fixture.access'");
 assert.equal((await sendFixtureRpc(dispatch, methods.publishMapping, knownService, mappingInput, 403)).status,403,
   "Permission must precede replay of immutable mapping");
 await sql("UPDATE crm_users SET role='admin' WHERE email='service:ci-fixture.access'");
 assert.deepEqual(await enrichmentSnapshot(),enrichmentBeforeDenials,"Denied calls cannot write definition, receipt or audit");
 const tenantAEnrichment=async()=>(await sql("SELECT "+
   "(SELECT COUNT(*) FROM crm_enrichment_profiles WHERE tenant='tenant-a') AS profiles,"+
   "(SELECT COUNT(*) FROM crm_enrichment_mappings WHERE tenant='tenant-a') AS mappings,"+
   "(SELECT COUNT(*) FROM crm_enrichment_receipts WHERE tenant='tenant-a') AS receipts,"+
   "(SELECT COUNT(*) FROM crm_audit WHERE tenant_id='tenant-a') AS audits"));
 const tenantABeforeOtherTenant=(await tenantAEnrichment());
 assert.equal((await fixtureRpc(dispatch, methods.publishProviderProfile, tenantB, profileInput)).status,200,
   "Separate tenant may publish its own independent immutable definition");
 assert.equal((await fixtureRpcError(dispatch, methods.getMapping, tenantB, {mappingVersionId:mappingId})).body.code,"not_found");
 assert.deepEqual((await tenantAEnrichment()),tenantABeforeOtherTenant,
   "Tenant B must not mutate tenant A's state, receipts or audit");
 assert.deepEqual((await sql("SELECT created_by FROM crm_enrichment_profiles "+
   "WHERE tenant='tenant-a' AND id='"+profileId+"'")),[
   {created_by:"native-a@example.test"}
 ]);
 // Failing audit INSERT must roll back immutable definition + receipt, for both kinds.
 // No test hook in production Worker; fixture trigger is installed only in isolated D1.
 (await sql("CREATE TRIGGER fixture_fail_enrichment_audit BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action LIKE 'customer_enrichment.%' "+
   "BEGIN SELECT RAISE(ABORT,'fixture enrichment audit failure'); END;"));
 const beforeAuditFailure=(await enrichmentSnapshot());
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch, methods.publishProviderProfile, admin, {
     ...profileInput,retentionDays:37,
     precondition:{idempotencyKey:"enrichment-profile-audit-failure"}
   }, 503),"ENRICHMENT_WRITE_UNCONFIRMED");
   await assertUnconfirmed(await sendFixtureRpc(dispatch, methods.publishMapping, knownService, {
     ...mappingInput,providerResponseFieldPath:"organization.alternate_legal_name",
     precondition:{idempotencyKey:"enrichment-mapping-audit-failure"}
   }, 503),"ENRICHMENT_WRITE_UNCONFIRMED");
   assert.deepEqual((await enrichmentSnapshot()),beforeAuditFailure,
     "Audit failure must atomically roll back published state and receipt");
 }finally{await sql("DROP TRIGGER fixture_fail_enrichment_audit");}
 console.log(JSON.stringify({event:"crm.native-r2a-enrichment-actor-audit",result:"PASS",
   human_profile:true,service_mapping:true,cross_actor_replay:true,
   forged_headers_ignored:true,authorization_before_replay:true,
   tenant_ab:true,sql_failure_rollback:true,immutable_created_by:true}));
 for(const index of [1,2]){
   const published=await fixtureRpc(dispatch, methods.publishProviderProfile, admin, {
     ...profileInput,retentionDays:30+index,
     precondition:{idempotencyKey:"enrichment-profile-page-"+index}});
   assert.equal(published.status,200,formatRpcFailure(published));
   assert.ok(published.body.profile);
   const mapped=await fixtureRpc(dispatch, methods.publishMapping, admin, {
     ...mappingInput,providerProfileVersionId:published.body.profile.profileVersionId,
     precondition:{idempotencyKey:"enrichment-mapping-page-"+index}});
   assert.equal(mapped.status,200,formatRpcFailure(mapped));
 }
 const profiles=await collectFixturePages(async pageToken=>{
   const {body}=await fixtureRpc(dispatch,methods.listProviderProfiles,viewer,{page:{pageSize:1,pageToken}});
   return {items:body.profiles,nextPageToken:body.pageInfo?.nextPageToken};
 });
 const mappings=await collectFixturePages(async pageToken=>{
   const {body}=await fixtureRpc(dispatch,methods.listMappings,viewer,{page:{pageSize:1,pageToken}});
   return {items:body.mappings,nextPageToken:body.pageInfo?.nextPageToken};
 });
 assert.equal(profiles.length,3);assert.equal(mappings.length,3);
 assert.equal(new Set(profiles.map(x=>x.profileVersionId)).size,3);
 assert.equal(new Set(mappings.map(x=>x.mappingVersionId)).size,3);
 for (const page of [{pageSize:101},{pageToken:"bad/id"}]) {
   const profilesError=await fixtureRpcError(dispatch,methods.listProviderProfiles,viewer,{page});
   const mappingsError=await fixtureRpcError(dispatch,methods.listMappings,viewer,{page});
   assert.equal(profilesError.body.code,"invalid_argument");
   assert.equal(mappingsError.body.code,"invalid_argument");
 }
 const isolatedProfiles=await fixtureRpc(dispatch,methods.listProviderProfiles,tenantB,{page:{pageSize:1}});
 assert.equal(isolatedProfiles.body.profiles.length,1,"Tenant B sees only its own deliberate profile");
 assert.equal(isolatedProfiles.body.profiles[0]?.profileVersionId,profileId);
 const isolatedMappings=await fixtureRpc(dispatch,methods.listMappings,tenantB,{page:{pageSize:1}});
 assert.equal(isolatedMappings.body.mappings.length,0,"Tenant B cannot see tenant A mappings");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_enrichment_receipts WHERE tenant='tenant-a'"),6);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_enrichment_profiles WHERE tenant='tenant-a'"),3);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_enrichment_mappings WHERE tenant='tenant-a'"),3);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit"),enrichmentAuditBefore+7,
   "six tenant-a publishes and one isolated tenant-b publish write audit; replay and denials never do");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_records"),partyCountBefore);
 // Separate preview fixtures after the frozen configuration assertions.
 const [target]=await sql("SELECT id,version FROM crm_party_records WHERE tenant='tenant-a' ORDER BY id LIMIT 1");
 assert.ok(typeof target?.id==="string"&&typeof target.version==="number");
 const activeProfile=(await fixtureRpc(dispatch,methods.publishProviderProfile,admin,{
   ...profileInput,providerKey:"preview_registry",effectiveAt:{seconds:1n},expiresAt:undefined,
   precondition:{idempotencyKey:"enrichment-preview-profile"}
 })).body.profile;
 assert.ok(activeProfile);
 const activeMapping=(await fixtureRpc(dispatch,methods.publishMapping,admin,{
   ...mappingInput,providerProfileVersionId:activeProfile.profileVersionId,
   precondition:{idempotencyKey:"enrichment-preview-mapping"}
 })).body.mapping;
 assert.ok(activeMapping);
 const previewInput={partyId:target.id,expectedPartyVersion:BigInt(target.version),
   providerProfileVersionId:activeProfile.profileVersionId,mappingVersionId:activeMapping.mappingVersionId,
   purposeCode:"customer_profile_enrichment"};
 const previewSnapshot=await enrichmentSnapshot();
 const preview=(await fixtureRpc(dispatch,methods.previewEnrichment,viewer,previewInput)).body;
 assert.equal(preview.partyId,target.id);
 assert.equal(preview.currentPartyVersion,BigInt(target.version));
 assert.equal(preview.targetField,"display_name");
 assert.equal(preview.policyApproved,false);
 assert.equal(preview.providerExecutionAvailable,false);
 assert.equal(preview.configurationBlockers.includes("party_version_changed"),false);
 assert.equal(preview.configurationBlockers.includes("provider_profile_not_effective"),false);
 assert.equal(preview.configurationBlockers.includes("mapping_profile_mismatch"),false);
 const stale=(await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{
   ...previewInput,expectedPartyVersion:previewInput.expectedPartyVersion+1n
 })).body;
 assert.equal(stale.configurationReady,false);
 assert.ok(stale.configurationBlockers.includes("party_version_changed"));
 const wrongPurpose=(await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{
   ...previewInput,purposeCode:"unconfigured_purpose"
 })).body;
 assert.ok(wrongPurpose.configurationBlockers.includes("purpose_not_permitted_by_profile"));
 const expired=(await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{
   ...previewInput,providerProfileVersionId:profileId,mappingVersionId:mappingId
 })).body;
 assert.ok(expired.configurationBlockers.includes("provider_profile_not_effective"));
 const mismatched=(await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{
   ...previewInput,mappingVersionId:mappingId
 })).body;
 assert.ok(mismatched.configurationBlockers.includes("mapping_profile_mismatch"));
 await sendFixtureRpc(dispatch,methods.previewEnrichment,tenantB,previewInput,404);
 await sendFixtureRpc(dispatch,methods.previewEnrichment,null,previewInput,401);
 assert.deepEqual(await enrichmentSnapshot(),previewSnapshot,"Preview must not mutate definitions, receipts or audit");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_records"),partyCountBefore);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-preflight",result:"PASS",
   exact_party_version:true,profile_mapping_match:true,purpose_check:true,expired_profile:true,
   tenant_isolation:true,read_only:true,policy_approved:false,provider_execution:false}));
 const draftParty="enrichment-local-draft-party";
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:draftParty,kind:PartyKind.PERSON,displayName:"Local draft fixture",
   precondition:{idempotencyKey:"enrichment-local-draft-party"}
 });
 const draftInput={target:{...previewInput,partyId:draftParty,expectedPartyVersion:1n},
   precondition:{idempotencyKey:"enrichment-local-draft-create"}};
 await sendFixtureRpc(dispatch,methods.createEnrichmentDraft,viewer,draftInput,403);
 await sendFixtureRpc(dispatch,methods.createEnrichmentDraft,tenantB,draftInput,404);
 await sendFixtureRpc(dispatch,methods.createEnrichmentDraft,admin,{
   ...draftInput,target:{...draftInput.target,expectedPartyVersion:2n}
 },400);
 const draftCounts=async()=>await sql("SELECT "+
   "(SELECT COUNT(*) FROM crm_enrichment_requests) AS drafts,"+
   "(SELECT COUNT(*) FROM crm_enrichment_request_receipts) AS receipts,"+
   "(SELECT COUNT(*) FROM crm_audit) AS audits");
 const beforeDraftFailure=await draftCounts();
 await sql("CREATE TRIGGER fixture_fail_draft_create BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.request.draft_create' "+
   "BEGIN SELECT RAISE(ABORT,'fixture draft audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.createEnrichmentDraft,admin,draftInput,503),
     "ENRICHMENT_REQUEST_WRITE_UNCONFIRMED");
   assert.deepEqual(await draftCounts(),beforeDraftFailure);
 }finally{await sql("DROP TRIGGER fixture_fail_draft_create");}
 const draft=(await fixtureRpc(dispatch,methods.createEnrichmentDraft,admin,draftInput)).body;
 assert.ok(draft.draft);
 assert.equal(draft.draft.status,"created");
 assert.equal(draft.draft.version,1n);
 assert.equal(draft.draft.policyApproved,false);
 assert.equal((await fixtureRpc(dispatch,methods.createEnrichmentDraft,admin,draftInput)).body.receipt?.replayed,true);
 const id=draft.draft.requestId;
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:id})).body.draft?.requestId,id);
 assert.equal((await fixtureRpc(dispatch,methods.listEnrichmentDrafts,viewer,{partyId:draftParty,page:{pageSize:1}})).body.drafts.length,1);
 await sendFixtureRpc(dispatch,methods.getEnrichmentDraft,tenantB,{enrichmentRequestId:id},404);
 const premature={enrichmentRequestId:id,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-local-draft-premature-expiry"}};
 const beforePremature=await draftCounts();
 await sendFixtureRpc(dispatch,methods.expireEnrichmentDraft,viewer,premature,403);
 await sendFixtureRpc(dispatch,methods.expireEnrichmentDraft,tenantB,premature,404);
 await sendFixtureRpc(dispatch,methods.expireEnrichmentDraft,admin,premature,400);
 assert.deepEqual(await draftCounts(),beforePremature);
 const cancel={enrichmentRequestId:id,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-local-draft-cancel"}};
 await sendFixtureRpc(dispatch,methods.cancelEnrichmentDraft,viewer,cancel,403);
 const beforeCancelFailure=await draftCounts();
 await sql("CREATE TRIGGER fixture_fail_draft_cancel BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.request.draft_cancel' "+
   "BEGIN SELECT RAISE(ABORT,'fixture draft audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.cancelEnrichmentDraft,admin,cancel,503),
     "ENRICHMENT_REQUEST_WRITE_UNCONFIRMED");
   assert.deepEqual(await draftCounts(),beforeCancelFailure);
   assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:id})).body.draft?.status,"created");
 }finally{await sql("DROP TRIGGER fixture_fail_draft_cancel");}
 const cancelled=(await fixtureRpc(dispatch,methods.cancelEnrichmentDraft,admin,cancel)).body;
 assert.equal(cancelled.draft?.status,"cancelled");
 assert.equal(cancelled.draft?.version,2n);
 assert.equal((await fixtureRpc(dispatch,methods.cancelEnrichmentDraft,admin,cancel)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,methods.createEnrichmentDraft,admin,draftInput)).body.draft?.status,"created");
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:id})).body.draft?.status,"cancelled");
 const createProof=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:"",receiptIdempotencyKey:draftInput.precondition.idempotencyKey
 })).body;
 assert.equal(createProof.draft?.status,"created");
 assert.equal(createProof.confirmedMutation?.resourceVersion,1n);
 const cancelProof=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:"",receiptIdempotencyKey:cancel.precondition.idempotencyKey
 })).body;
 assert.equal(cancelProof.draft?.status,"cancelled");
 assert.equal(cancelProof.confirmedMutation?.resourceVersion,2n);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_enrichment_request_receipts WHERE tenant='tenant-a'"),2);
 // Subject scope includes the current version of both active and cancelled
 // drafts, not the shared provider configuration or unrelated Party drafts.
 const activeDraft=(await fixtureRpc(dispatch,methods.createEnrichmentDraft,admin,{
   ...draftInput,precondition:{idempotencyKey:"enrichment-local-draft-active"}
 })).body.draft;
 assert.ok(activeDraft);
 const foreignParty="enrichment-other-draft-party";
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:foreignParty,kind:PartyKind.PERSON,displayName:"Other draft fixture",
   precondition:{idempotencyKey:"enrichment-other-draft-party"}
 });
 const foreignDraft=(await fixtureRpc(dispatch,methods.createEnrichmentDraft,admin,{
   target:{...draftInput.target,partyId:foreignParty},
   precondition:{idempotencyKey:"enrichment-other-draft-create"}
 })).body.draft;
 assert.ok(foreignDraft);
 const contact=ContactPointService.method;
 const ownEmail="enrichment-draft-own-contact";
 await fixtureRpc(dispatch,contact.createContactPoint,admin,{
   contactPointId:ownEmail,partyId:draftParty,kind:1,value:"native-a@example.test",preferred:false,
   precondition:{idempotencyKey:"enrichment-draft-own-contact"}
 });
 await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
   contactPointId:ownEmail,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-draft-own-proof"}
 });
 const privacy=PrivacyCaseService.method;
 const caseId="enrichment-draft-privacy-case";
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId,kind:2,precondition:{idempotencyKey:"enrichment-draft-privacy-create"}
 });
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-draft-privacy-submit"}
 });
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId,partyId:draftParty,contactPointId:ownEmail,
   precondition:{expectedVersion:2n,idempotencyKey:"enrichment-draft-privacy-verify"}
 });
 const beforeScopeAudit=await count("SELECT COUNT(*) AS n FROM crm_audit");
 const scope=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
 const contribution=scope.owners.find(o=>o.ownerModuleId==="crm.customer-enrichment");
 assert.equal(contribution?.partial,false);
 assert.equal(contribution?.resourceCount,5);
 assert.equal(scope.complete,false);
 const inventory=scope.resources.filter(r=>r.ownerModuleId==="crm.customer-enrichment");
 const requests=inventory.filter(r=>r.resourceType==="customer_enrichment.request");
 assert.deepEqual(requests.map(r=>[r.resourceId,r.resourceVersion]).sort(),
   [[id,2n],[activeDraft.requestId,1n]].sort());
 assert.ok(requests.every(r=>r.retentionPolicyId==="crm.customer_enrichment.provenance"&&
   r.evidenceClass==="retain_minimized_evidence"));
 const receiptRows=await sql("SELECT key,version,json_extract(state,'$.request_id') AS request_id,"+
   "json_extract(state,'$.target.resource_id') AS party_id FROM crm_enrichment_request_receipts WHERE tenant=?",
   "tenant-a");
 const receiptReference=(row:typeof receiptRows[number])=>"enrichment-receipt-"+createHash("sha256").update(JSON.stringify([
   "crm.customer-enrichment.request-receipt/v1","tenant-a",row.party_id,row.request_id,row.key,Number(row.version)
 ])).digest("hex");
 const ownReceiptRows=receiptRows.filter(r=>r.party_id===draftParty);
 const receipts=inventory.filter(r=>r.resourceType==="customer_enrichment.request-receipt");
 assert.equal(ownReceiptRows.length,3);
 assert.deepEqual(receipts.map(r=>[r.resourceId,r.resourceVersion]).sort(),
   ownReceiptRows.map(r=>[receiptReference(r),BigInt(Number(r.version))]).sort());
 assert.ok(receipts.every(r=>r.retentionPolicyId==="crm.customer_enrichment.provenance"&&
   r.evidenceClass==="immutable_required_evidence"));
 assert.ok(!inventory.some(r=>receiptRows.some(row=>row.key===r.resourceId||
   (row.party_id!==draftParty&&receiptReference(row)===r.resourceId))));
 assert.ok(!scope.resources.some(r=>r.resourceId===foreignDraft.requestId));
 const repeatedScope=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
 assert.ok(scope.holdEvaluatedAtUnixNanos>0n);
 assert.ok(repeatedScope.holdEvaluatedAtUnixNanos>=scope.holdEvaluatedAtUnixNanos);
 assert.deepEqual({...repeatedScope,holdEvaluatedAtUnixNanos:scope.holdEvaluatedAtUnixNanos},scope);
 await sendFixtureRpc(dispatch,privacy.previewOwnPrivacyScope,tenantB,{caseId},404);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit"),beforeScopeAudit);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-privacy-scope",result:"PASS",
   active_and_cancelled:true,exact_versions:true,other_subject_excluded:true,local_census:true,read_only:true}));
 const disclosureCase="enrichment-approved-history-disclosure";
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:disclosureCase,kind:PrivacyCaseKind.ACCESS,precondition:{idempotencyKey:disclosureCase+"-create"}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:disclosureCase,precondition:{expectedVersion:1n,idempotencyKey:disclosureCase+"-submit"}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:disclosureCase,partyId:draftParty,contactPointId:ownEmail,
   precondition:{expectedVersion:2n,idempotencyKey:disclosureCase+"-verify"}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   caseId:disclosureCase,captureId:disclosureCase+"-observation",expectedCaseVersion:3n,
   precondition:{idempotencyKey:disclosureCase+"-capture"}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   caseId:disclosureCase,captureId:disclosureCase+"-discovery",expectedCaseVersion:3n,
   finalizeFromCaptureId:disclosureCase+"-observation",precondition:{idempotencyKey:disclosureCase+"-finalize"}});
 await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:disclosureCase,discoveryCaptureId:disclosureCase+"-discovery",jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",precondition:{expectedVersion:3n,idempotencyKey:disclosureCase+"-plan"}});
 const disclosurePlan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:disclosureCase})).body;
 await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:disclosureCase,planId:disclosurePlan.privacyCase?.actionPlanId??"",planDigest:disclosurePlan.planDigest,
   precondition:{expectedVersion:6n,idempotencyKey:disclosureCase+"-approve"}});
 const disclosureInput={caseId:disclosureCase,disclosureBundle:{expectedCaseVersion:7n,planDigest:disclosurePlan.planDigest}};
 const disclosureAudit=await count("SELECT COUNT(*) AS n FROM crm_audit");
 const disclosure=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,disclosureInput)).body.disclosureBundle;
 assert.ok(disclosure);
 assert.deepEqual(disclosure.enrichmentRequestHistory.map(item=>[item.receiptRef,item.request?.version]).sort(),
   ownReceiptRows.map(row=>[receiptReference(row),BigInt(Number(row.version))]).sort());
 assert.ok(disclosure.enrichmentRequestHistory.every(item=>item.request?.partyId===draftParty));
 assert.ok(disclosure.enrichmentRequestHistory.some(item=>item.request?.requestId===id&&item.request?.status==="cancelled"));
 assert.ok(!disclosure.unresolvedItems.some(item=>ownReceiptRows.some(row=>receiptReference(row)===item.resourceId)));
 assert.equal(disclosure.manifestItemCount,disclosure.disclosedItemCount+disclosure.unresolvedItems.length);
 await sendFixtureRpc(dispatch,privacy.getPrivacyPlan,viewer,disclosureInput,403);
 await sendFixtureRpc(dispatch,privacy.getPrivacyPlan,tenantB,disclosureInput,404);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit"),disclosureAudit);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-enrichment-history-disclosure",result:"PASS",historical_versions:true,opaque_receipts:true,tenant_isolation:true,read_only:true}));
 // Historical fixture uses the original codec identity and past timestamps;
 // normal D1 creation guard, receipt and audit triggers remain enabled.
 const historicalKey="enrichment-historical-expiry-fixture";
 const [identityRow]=await sql("SELECT json_object('semantic_version','1.0.0','tenant_id',json_extract(state,'$.tenant_id'),"+
   "'idempotency_key',?,'target',json_extract(state,'$.target'),'provider_profile_version_id',json_extract(state,'$.provider_profile_version_id'),"+
   "'mapping_version_id',json_extract(state,'$.mapping_version_id'),'requested_fields',json_extract(state,'$.requested_fields'),"+
   "'policy_evidence',json_extract(state,'$.policy_evidence')) AS identity FROM crm_enrichment_requests WHERE tenant=? AND id=?",
   historicalKey,"tenant-a",foreignDraft.requestId);
 assert.ok(typeof identityRow?.identity==="string");
 const identityBytes=Buffer.from(identityRow.identity);
 const length=Buffer.alloc(8);length.writeBigUInt64BE(BigInt(identityBytes.length));
 const historicalId="enrichment-request-"+createHash("sha256").update("crm.customer-enrichment.request/v1").update(length).update(identityBytes).digest("hex");
 await sql("INSERT INTO crm_enrichment_requests(tenant,id,party_id,state,version,status,idem_key,idem_digest,request_id,actor) "+
   "SELECT tenant,?,party_id,json_set(state,'$.request_id',?,'$.idempotency_key',?,"+
   "'$.created_at_unix_ms',json_extract(state,'$.created_at_unix_ms')-120000,"+
   "'$.updated_at_unix_ms',json_extract(state,'$.created_at_unix_ms')-120000,"+
   "'$.deadline_at_unix_ms',json_extract(state,'$.created_at_unix_ms')-60000,"+
   "'$.expires_at_unix_ms',json_extract(state,'$.created_at_unix_ms')-60000),1,'created',?,?,?,actor "+
   "FROM crm_enrichment_requests WHERE tenant=? AND id=?",
   historicalId,historicalId,historicalKey,historicalKey,createHash("sha256").update(historicalKey).digest("hex"),
   historicalKey,"tenant-a",foreignDraft.requestId);
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:historicalId})).body.draft?.status,"created");
 const expire={enrichmentRequestId:historicalId,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-historical-expire"}};
 const beforeExpireFailure=await draftCounts();
 await sql("CREATE TRIGGER fixture_fail_draft_expire BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.request.draft_expire' BEGIN SELECT RAISE(ABORT,'fixture expiry audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.expireEnrichmentDraft,admin,expire,503),"ENRICHMENT_REQUEST_WRITE_UNCONFIRMED");
   assert.deepEqual(await draftCounts(),beforeExpireFailure);
 }finally{await sql("DROP TRIGGER fixture_fail_draft_expire");}
 const expiredDraft=(await fixtureRpc(dispatch,methods.expireEnrichmentDraft,admin,expire)).body;
 assert.equal(expiredDraft.draft?.status,"expired");
 assert.equal(expiredDraft.draft?.version,2n);
 assert.equal((await fixtureRpc(dispatch,methods.expireEnrichmentDraft,admin,expire)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:"",receiptIdempotencyKey:expire.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,2n);
 assert.equal((await fixtureRpcError(dispatch,methods.cancelEnrichmentDraft,admin,{...expire,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-expiry-cas"}})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,methods.cancelEnrichmentDraft,admin,expire)).body.code,"aborted");
 const expiredPage=(await fixtureRpc(dispatch,methods.listEnrichmentDrafts,viewer,{partyId:foreignParty,status:EnrichmentDraftStatusFilter.EXPIRED,page:{pageSize:1}})).body;
 assert.deepEqual(expiredPage.drafts.map(d=>d.requestId),[historicalId]);
 assert.equal(expiredPage.pageInfo?.nextPageToken??"","");
 const createdPage=(await fixtureRpc(dispatch,methods.listEnrichmentDrafts,viewer,{partyId:foreignParty,status:EnrichmentDraftStatusFilter.CREATED,page:{pageSize:1}})).body;
 assert.deepEqual(createdPage.drafts.map(d=>d.requestId),[foreignDraft.requestId]);
 assert.equal((await fixtureRpcError(dispatch,methods.listEnrichmentDrafts,viewer,{partyId:foreignParty,status:99 as EnrichmentDraftStatusFilter,page:{pageSize:1}})).body.code,"invalid_argument");
 const beforeDraftRecheck=await draftCounts();
 const readback=await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{...draftInput.target,partyId:foreignParty});
 assert.equal(readback.body.configurationReady,true);
 assert.equal(readback.body.policyApproved,false);
 assert.equal(readback.body.providerExecutionAvailable,false);
 assert.deepEqual(await draftCounts(),beforeDraftRecheck);
 await fixtureRpc(dispatch,PartyService.method.updateParty,admin,{partyId:foreignParty,displayName:"Updated other draft fixture",
   precondition:{expectedVersion:1n,idempotencyKey:"enrichment-stale-draft-recheck"}});
 const beforeStaleRecheck=await draftCounts();
 const staleReadback=await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{...draftInput.target,partyId:foreignParty});
 assert.equal(staleReadback.body.configurationReady,false);
 assert.ok(staleReadback.body.configurationBlockers.includes("party_version_changed"));
 assert.deepEqual(await draftCounts(),beforeStaleRecheck);
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:foreignDraft.requestId})).body.draft?.partyVersion,1n);
 const authorizedInput={
   target:draftInput.target,verifiedContactPointId:ownEmail,affirmativeAuthorization:true,
   precondition:{idempotencyKey:"enrichment-own-authorization-create"}
 };
 await sendFixtureRpc(dispatch,methods.createOwnEnrichment,viewer,authorizedInput,403);
 await sendFixtureRpc(dispatch,methods.createOwnEnrichment,tenantB,authorizedInput,404);
 await sendFixtureRpc(dispatch,methods.createOwnEnrichment,knownService,authorizedInput,403);
 await sendFixtureRpc(dispatch,methods.createOwnEnrichment,admin,{...authorizedInput,affirmativeAuthorization:false},400);
 await sendFixtureRpc(dispatch,methods.createOwnEnrichment,admin,{...authorizedInput,verifiedContactPointId:"nonexistent-contact"},403);
 const beforeOwnFailure=await draftCounts();
 await sql("CREATE TRIGGER fixture_fail_own_enrichment BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.request.own_authorized_create' BEGIN SELECT RAISE(ABORT,'fixture authorization audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.createOwnEnrichment,admin,authorizedInput,503),
     "ENRICHMENT_REQUEST_WRITE_UNCONFIRMED");
   assert.deepEqual(await draftCounts(),beforeOwnFailure);
 }finally{await sql("DROP TRIGGER fixture_fail_own_enrichment");}
 const ownRequest=(await fixtureRpc(dispatch,methods.createOwnEnrichment,admin,authorizedInput)).body;
 assert.ok(ownRequest.draft);
 assert.equal(ownRequest.draft.status,"queued");
 assert.equal(ownRequest.draft.ownAuthorizationRecorded,true);
 assert.equal(ownRequest.draft.policyApproved,false);
 assert.equal(ownRequest.draft.providerExecutionAvailable,false);
 assert.notEqual(ownRequest.draft.requestId,activeDraft.requestId);
 assert.equal((await fixtureRpc(dispatch,methods.createOwnEnrichment,admin,authorizedInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,methods.createOwnEnrichment,admin,{
   ...authorizedInput,target:{...authorizedInput.target,purposeCode:"due_diligence"}})).body.code,"aborted");
 const ownId=ownRequest.draft.requestId;
 const [ownStored]=await sql("SELECT authorization_contact_id,authorization_contact_version,"+
   "json_extract(state,'$.policy_evidence.legal_basis_code') AS basis,json_extract(state,'$.response_receipt_id') AS response "+
   "FROM crm_enrichment_requests WHERE tenant=? AND id=?","tenant-a",ownId);
 assert.deepEqual(ownStored,{authorization_contact_id:ownEmail,authorization_contact_version:2,basis:"consent.affirmative",response:null});
 const ownRecovery=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,admin,{
   enrichmentRequestId:ownId,receiptIdempotencyKey:authorizedInput.precondition.idempotencyKey})).body;
 assert.equal(ownRecovery.confirmedMutation?.originalRequestId,ownRequest.receipt?.originalRequestId);
 assert.equal(ownRecovery.confirmedMutation?.resourceVersion,1n);
 assert.equal(ownRecovery.authorizationCheck?.status,EnrichmentAuthorizationStatus.CURRENT);
 assert.deepEqual(ownRecovery.authorizationCheck?.configurationBlockers,[]);
 const beforeAuthorizationRead=await draftCounts();
 const viewerCheck=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:ownId})).body;
 assert.equal(viewerCheck.authorizationCheck?.status,EnrichmentAuthorizationStatus.CURRENT);
 assert.deepEqual(viewerCheck.authorizationCheck?.configurationBlockers,[]);
 await sendFixtureRpc(dispatch,methods.getEnrichmentDraft,tenantB,{enrichmentRequestId:ownId},404);
 const historyOnly=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,admin,{
   receiptIdempotencyKey:authorizedInput.precondition.idempotencyKey})).body;
 assert.equal(historyOnly.authorizationCheck,undefined);
 assert.deepEqual(await draftCounts(),beforeAuthorizationRead);
 assert.equal((await fixtureRpc(dispatch,methods.listEnrichmentDrafts,viewer,{
   partyId:draftParty,status:EnrichmentDraftStatusFilter.QUEUED,page:{pageSize:1}})).body.drafts[0]?.requestId,ownId);
 const ownScope=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
 assert.ok(ownScope.resources.some(resource=>resource.resourceId===ownId&&resource.resourceType==="customer_enrichment.request"));
 const cancelledOwn=(await fixtureRpc(dispatch,methods.cancelEnrichmentDraft,admin,{
   enrichmentRequestId:ownId,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-own-authorization-withdraw"}})).body;
 assert.equal(cancelledOwn.draft?.status,"cancelled");
 assert.equal(cancelledOwn.draft?.version,2n);
 assert.equal(cancelledOwn.draft?.ownAuthorizationRecorded,true);
 assert.equal(cancelledOwn.draft?.providerExecutionAvailable,false);
 assert.equal((await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:draftParty})).body.party?.version,1n);
 const closedCheck=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:ownId})).body;
 assert.equal(closedCheck.authorizationCheck?.status,EnrichmentAuthorizationStatus.REQUEST_CLOSED);
 // Persisted test-only sanitized response. The normal D1 transition guards,
 // immutable receipt and audit triggers remain enabled; no provider I/O.
 const responseFixture=(await fixtureRpc(dispatch,methods.createOwnEnrichment,admin,{
   ...authorizedInput,precondition:{idempotencyKey:"enrichment-response-fixture-request"}
 })).body.draft;
 assert.ok(responseFixture);
 const responseRequestId=responseFixture.requestId;
 const [responseRequestRow]=await sql("SELECT state FROM crm_enrichment_requests WHERE tenant=? AND id=?","tenant-a",responseRequestId);
 assert.ok(typeof responseRequestRow?.state==="string");
 const responseRequest=record(JSON.parse(responseRequestRow.state));
 const responseTarget=record(responseRequest.target);
 const responsePolicy=record(responseRequest.policy_evidence);
 const [responseProfileRow]=await sql("SELECT state FROM crm_enrichment_profiles WHERE tenant=? AND id=?","tenant-a",responseFixture.providerProfileVersionId);
 assert.ok(typeof responseProfileRow?.state==="string");
 const responseProfile=record(JSON.parse(responseProfileRow.state));
 const frameDigest=(domain:string,value:Buffer)=>{
   const size=Buffer.alloc(8);size.writeBigUInt64BE(BigInt(value.length));
   return createHash("sha256").update(domain).update(size).update(value).digest();
 };
 const fixtureId=(prefix:string,domain:string,identity:unknown)=>
   prefix+frameDigest(domain,Buffer.from(JSON.stringify(identity))).toString("hex");
 const retrievedAt=Date.now();
 const providerReplayKey="fixture-enrichment-response-generation-0";
 const providerReceiptId=fixtureId("enrichment-response-","crm.customer-enrichment.response-receipt/v1",{
   semantic_version:"1.0.0",request_id:responseRequestId,replay_key:providerReplayKey
 });
 const providerReceiptState={
   receipt_id:providerReceiptId,request_id:responseRequestId,
   provider_profile_version_id:responseFixture.providerProfileVersionId,
   mapping_version_id:responseFixture.mappingVersionId,replay_key:providerReplayKey,
   provider_correlation_id:null,response_class:"success",
   canonical_response_digest:Array.from(createHash("sha256").update("test-only-canonical-response").digest()),
   provider_observed_at_unix_ms:retrievedAt,retrieved_at_unix_ms:retrievedAt,
   metered_units:1,protected_evidence_reference:null
 };
 const proposedName="Verified fixture name";
 const valueDigest=Array.from(frameDigest("crm.customer-enrichment.proposed-value/v1",Buffer.from(proposedName)));
 const suggestionId=fixtureId("enrichment-suggestion-","crm.customer-enrichment.suggestion/v1",{
   semantic_version:"1.0.0",request_id:responseRequestId,response_receipt_id:providerReceiptId,
   mapping_version_id:responseFixture.mappingVersionId,target:responseTarget,proposed_value_digest:valueDigest
 });
 const suggestionState={
   suggestion_id:suggestionId,request_id:responseRequestId,response_receipt_id:providerReceiptId,
   provider_profile_version_id:responseFixture.providerProfileVersionId,mapping_version_id:responseFixture.mappingVersionId,
   target:responseTarget,proposed_value:proposedName,proposed_value_digest:valueDigest,
   observed_at_unix_ms:retrievedAt,retrieved_at_unix_ms:retrievedAt,effective_at_unix_ms:retrievedAt,
   fresh_until_unix_ms:retrievedAt+3600000,expires_at_unix_ms:retrievedAt+7200000,
   confidence_basis_points:9000,purpose_code:responsePolicy.purpose_code,legal_basis_code:responsePolicy.legal_basis_code,
   license_id:responseProfile.license_id,permitted_use_class:responseProfile.permitted_use_class,
   residency_region:responseProfile.residency_region,retention_days:responseProfile.retention_days,
   consent_evidence_reference:responsePolicy.consent_evidence_reference,evidence_references:[]
 };
 const materializedState=JSON.stringify({...responseRequest,status:"suggestions_materialized",
   response_receipt_id:providerReceiptId,updated_at_unix_ms:retrievedAt});
 const responseKey="enrichment-response-fixture-commit";
 const responseInsert=(generation:number,suggestions:readonly unknown[])=>{
   const proposalStates=JSON.stringify(suggestions.map(value=>JSON.stringify(value)));
   const digest=createHash("sha256").update(materializedState).update(JSON.stringify(providerReceiptState)).update(proposalStates).digest("hex");
   return sql("INSERT INTO crm_enrichment_request_receipts(tenant,key,digest,state,version,original_request_id,"+
     "provider_receipt_id,provider_generation,provider_response_state,suggestion_states,provider_actor) "+
     "VALUES(?,?,?,?,3,?,?,CAST(? AS INTEGER),?,?,?)",
     "tenant-a",responseKey,digest,materializedState,responseKey,providerReceiptId,String(generation),
     JSON.stringify(providerReceiptState),proposalStates,"native-a@example.test");
 };
 const beforeResponseDispatch=await draftCounts();
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:responseRequestId})).body.responseEvidence,undefined);
 await assert.rejects(responseInsert(0,[suggestionState]));
 assert.deepEqual(await draftCounts(),beforeResponseDispatch);
 const dispatchKey="enrichment-response-fixture-dispatch";
 await sql("UPDATE crm_enrichment_requests SET state=?,version=2,status='dispatched',idem_key=?,idem_digest=?,request_id=?,actor=? "+
   "WHERE tenant=? AND id=? AND version=1",
   JSON.stringify({...responseRequest,status:"dispatched",updated_at_unix_ms:retrievedAt}),
   dispatchKey,createHash("sha256").update(dispatchKey).digest("hex"),dispatchKey,
   "native-a@example.test","tenant-a",responseRequestId);
 const beforeResponseCommit=await draftCounts();
 await assert.rejects(responseInsert(1,[suggestionState]));
 await assert.rejects(responseInsert(0,[]));
 await assert.rejects(responseInsert(0,[{...suggestionState,target:{...responseTarget,resource_version:2}}]));
 await assert.rejects(responseInsert(0,[suggestionState,suggestionState]));
 assert.deepEqual(await draftCounts(),beforeResponseCommit);
 await sql("CREATE TRIGGER fixture_fail_enrichment_response BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.response.commit' BEGIN SELECT RAISE(ABORT,'fixture response audit failure'); END");
 try{
   await assert.rejects(responseInsert(0,[suggestionState]));
   assert.deepEqual(await draftCounts(),beforeResponseCommit);
   assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:responseRequestId})).body.draft?.status,"dispatched");
 }finally{await sql("DROP TRIGGER fixture_fail_enrichment_response");}
 await responseInsert(0,[suggestionState]);
 const afterResponseCommit=await draftCounts();
 await assert.rejects(responseInsert(0,[suggestionState]));
 assert.deepEqual(await draftCounts(),afterResponseCommit);
 const storedEvidence=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:responseRequestId,receiptIdempotencyKey:responseKey})).body;
 assert.equal(storedEvidence.draft?.status,"suggestions_materialized");
 assert.equal(storedEvidence.draft?.version,3n);
 assert.equal(storedEvidence.confirmedMutation?.resourceVersion,3n);
 assert.equal(storedEvidence.responseEvidence?.providerReceiptId,providerReceiptId);
 assert.equal(storedEvidence.responseEvidence?.responseClass,EnrichmentResponseClass.SUCCESS);
 assert.equal(storedEvidence.responseEvidence?.currentDisplayName,"Local draft fixture");
 assert.equal(storedEvidence.responseEvidence?.currentPartyVersion,1n);
 assert.equal(storedEvidence.responseEvidence?.targetVersionMatches,true);
 assert.equal(storedEvidence.responseEvidence?.suggestions.length,1);
 assert.equal(storedEvidence.responseEvidence?.suggestions[0]?.suggestionId,suggestionId);
 assert.equal(storedEvidence.responseEvidence?.suggestions[0]?.proposedDisplayName,proposedName);
 assert.equal(storedEvidence.responseEvidence?.suggestions[0]?.confidenceBasisPoints,9000);
 assert.equal(storedEvidence.responseEvidence?.suggestions[0]?.fresh,true);
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{receiptIdempotencyKey:responseKey})).body.responseEvidence,undefined);
 await sendFixtureRpc(dispatch,methods.getEnrichmentDraft,tenantB,{enrichmentRequestId:responseRequestId},404);
 const materializedPage=(await fixtureRpc(dispatch,methods.listEnrichmentDrafts,viewer,{
   partyId:draftParty,status:EnrichmentDraftStatusFilter.SUGGESTIONS_MATERIALIZED,page:{pageSize:1}})).body;
 assert.deepEqual(materializedPage.drafts.map(item=>item.requestId),[responseRequestId]);
 const responseScope=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
 assert.ok(responseScope.resources.some(resource=>resource.resourceId===providerReceiptId&&resource.resourceType==="customer_enrichment.provider_response_receipt"));
 assert.ok(responseScope.resources.some(resource=>resource.resourceId===suggestionId&&resource.resourceType==="customer_enrichment.suggestion"));
 assert.equal(responseScope.complete,false);
 assert.equal((await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:draftParty})).body.party?.version,1n);
 assert.deepEqual(await draftCounts(),afterResponseCommit);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-response-storage",result:"PASS",fixture_only:true,
   guarded_dispatch:true,atomic_receipt_and_suggestions:true,audit_rollback:true,stale_generation_denied:true,
   tenant_isolation:true,typed_comparison:true,privacy_inventory:true,party_unchanged:true,external_dispatch:false}));
 const reviewInput={
   enrichmentRequestId:responseRequestId,suggestionId,kind:EnrichmentReviewKind.ACCEPTED,
   expectedRequestVersion:3n,precondition:{idempotencyKey:"enrichment-review-accept"}
 };
 const reviewCounts=async()=>await sql("SELECT (SELECT COUNT(*) FROM crm_enrichment_review_decisions) AS reviews,"+
   "(SELECT COUNT(*) FROM crm_audit) AS audits");
 const beforeReview=await reviewCounts();
 await sendFixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,viewer,reviewInput,403);
 await sendFixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,tenantB,reviewInput,404);
 await sendFixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,knownService,reviewInput,403);
 await sendFixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   ...reviewInput,suggestionId:"nonexistent-suggestion"},404);
 assert.equal((await fixtureRpcError(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   ...reviewInput,expectedRequestVersion:2n})).body.code,"aborted");
 assert.deepEqual(await reviewCounts(),beforeReview);
 await sql("CREATE TRIGGER fixture_fail_enrichment_review BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.review.accept' BEGIN SELECT RAISE(ABORT,'fixture review audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,reviewInput,503),
     "ENRICHMENT_REVIEW_WRITE_UNCONFIRMED");
   assert.deepEqual(await reviewCounts(),beforeReview);
 }finally{await sql("DROP TRIGGER fixture_fail_enrichment_review");}
 const accepted=(await fixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,reviewInput)).body;
 assert.equal(accepted.review?.kind,EnrichmentReviewKind.ACCEPTED);
 assert.equal(accepted.review?.version,1n);
 assert.equal(accepted.receipt?.resourceVersion,1n);
 assert.ok(accepted.review?.decisionId);
 assert.equal((await fixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,reviewInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   ...reviewInput,kind:EnrichmentReviewKind.REJECTED})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   ...reviewInput,precondition:{idempotencyKey:"enrichment-review-stale-version"}})).body.code,"aborted");
 const reviewRecovery=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:responseRequestId,reviewReceiptIdempotencyKey:reviewInput.precondition.idempotencyKey})).body;
 assert.equal(reviewRecovery.confirmedReview?.decisionId,accepted.review?.decisionId);
 assert.equal(reviewRecovery.confirmedReviewMutation?.resourceVersion,1n);
 assert.equal(reviewRecovery.confirmedReviewMutation?.originalRequestId,accepted.receipt?.originalRequestId);
 assert.equal(reviewRecovery.responseEvidence?.suggestions[0]?.review?.kind,EnrichmentReviewKind.ACCEPTED);
 await sendFixtureRpc(dispatch,methods.getEnrichmentDraft,tenantB,{
   enrichmentRequestId:responseRequestId,reviewReceiptIdempotencyKey:reviewInput.precondition.idempotencyKey},404);
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:ownId,reviewReceiptIdempotencyKey:reviewInput.precondition.idempotencyKey})).body.confirmedReviewMutation,undefined);
 const reviewScope=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
 assert.ok(reviewScope.resources.some(resource=>resource.resourceId===accepted.review?.decisionId&&resource.resourceType==="customer_enrichment.review_decision"));
 assert.equal((await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:draftParty})).body.party?.version,1n);
 const blockedApplication={
   enrichmentRequestId:responseRequestId,suggestionId,decisionId:accepted.review.decisionId,
   expectedRequestVersion:3n,expectedReviewVersion:1n,precondition:{idempotencyKey:"enrichment-revoked-application"}
 };
 // Independent Party for the successful application; preserve the earlier
 // stale/revoked fixture and its browser review path.
 const appliedParty="enrichment-application-fixture-party";
 const appliedContact="enrichment-application-fixture-contact";
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:appliedParty,kind:PartyKind.PERSON,displayName:"Before verified application",
   precondition:{idempotencyKey:"enrichment-application-fixture-party"}
 });
 await fixtureRpc(dispatch,contact.createContactPoint,admin,{
   contactPointId:appliedContact,partyId:appliedParty,kind:1,value:"native-a@example.test",preferred:false,
   precondition:{idempotencyKey:"enrichment-application-fixture-contact"}
 });
 await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
   contactPointId:appliedContact,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-application-fixture-proof"}
 });
 const applicationDraft=(await fixtureRpc(dispatch,methods.createOwnEnrichment,admin,{
   ...authorizedInput,target:{...authorizedInput.target,partyId:appliedParty},
   verifiedContactPointId:appliedContact,precondition:{idempotencyKey:"enrichment-application-fixture-request"}
 })).body.draft;
 assert.ok(applicationDraft);
 const applicationRequestId=applicationDraft.requestId;
 const [applicationRequestRow]=await sql("SELECT state FROM crm_enrichment_requests WHERE tenant=? AND id=?","tenant-a",applicationRequestId);
 assert.ok(typeof applicationRequestRow?.state==="string");
 const applicationRequest=record(JSON.parse(applicationRequestRow.state));
 const applicationTarget=record(applicationRequest.target);
 const applicationPolicy=record(applicationRequest.policy_evidence);
 const applicationAt=Date.now();
 const applicationReceiptId=fixtureId("enrichment-response-","crm.customer-enrichment.response-receipt/v1",{
   semantic_version:"1.0.0",request_id:applicationRequestId,replay_key:providerReplayKey
 });
 const applicationResponse={
   ...providerReceiptState,receipt_id:applicationReceiptId,request_id:applicationRequestId,
   provider_observed_at_unix_ms:applicationAt,retrieved_at_unix_ms:applicationAt
 };
 const applicationSuggestionId=fixtureId("enrichment-suggestion-","crm.customer-enrichment.suggestion/v1",{
   semantic_version:"1.0.0",request_id:applicationRequestId,response_receipt_id:applicationReceiptId,
   mapping_version_id:applicationDraft.mappingVersionId,target:applicationTarget,proposed_value_digest:valueDigest
 });
 const applicationSuggestion={
   ...suggestionState,suggestion_id:applicationSuggestionId,request_id:applicationRequestId,
   response_receipt_id:applicationReceiptId,target:applicationTarget,
   observed_at_unix_ms:applicationAt,retrieved_at_unix_ms:applicationAt,effective_at_unix_ms:applicationAt,
   fresh_until_unix_ms:applicationAt+3600000,expires_at_unix_ms:applicationAt+7200000,
   consent_evidence_reference:applicationPolicy.consent_evidence_reference
 };
 const applicationDispatchKey="enrichment-application-fixture-dispatch";
 await sql("UPDATE crm_enrichment_requests SET state=?,version=2,status='dispatched',idem_key=?,idem_digest=?,request_id=?,actor=? "+
   "WHERE tenant=? AND id=? AND version=1",
   JSON.stringify({...applicationRequest,status:"dispatched",updated_at_unix_ms:applicationAt}),
   applicationDispatchKey,createHash("sha256").update(applicationDispatchKey).digest("hex"),applicationDispatchKey,
   "native-a@example.test","tenant-a",applicationRequestId);
 const applicationResponseKey="enrichment-application-fixture-response";
 const applicationState=JSON.stringify({...applicationRequest,status:"suggestions_materialized",
   response_receipt_id:applicationReceiptId,updated_at_unix_ms:applicationAt});
 const applicationSuggestions=JSON.stringify([JSON.stringify(applicationSuggestion)]);
 const applicationResponseDigest=createHash("sha256").update(applicationState).update(JSON.stringify(applicationResponse)).update(applicationSuggestions).digest("hex");
 await sql("INSERT INTO crm_enrichment_request_receipts(tenant,key,digest,state,version,original_request_id,"+
   "provider_receipt_id,provider_generation,provider_response_state,suggestion_states,provider_actor) "+
   "VALUES(?,?,?,?,3,?,?,0,?,?,?)",
   "tenant-a",applicationResponseKey,applicationResponseDigest,applicationState,applicationResponseKey,
   applicationReceiptId,JSON.stringify(applicationResponse),applicationSuggestions,"native-a@example.test");
 const applicationReview=(await fixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   enrichmentRequestId:applicationRequestId,suggestionId:applicationSuggestionId,kind:EnrichmentReviewKind.ACCEPTED,
   expectedRequestVersion:3n,precondition:{idempotencyKey:"enrichment-application-fixture-review"}
 })).body.review;
 assert.ok(applicationReview);
 const applyInput={
   enrichmentRequestId:applicationRequestId,suggestionId:applicationSuggestionId,decisionId:applicationReview.decisionId,
   expectedRequestVersion:3n,expectedReviewVersion:1n,precondition:{idempotencyKey:"enrichment-application-fixture-apply"}
 };
 const applicationCounts=async()=>await sql("SELECT (SELECT COUNT(*) FROM crm_enrichment_applications) AS applications,"+
   "(SELECT COUNT(*) FROM crm_party_receipts) AS receipts,(SELECT COUNT(*) FROM crm_audit) AS audits,"+
   "(SELECT version FROM crm_party_records WHERE tenant='tenant-a' AND id='enrichment-application-fixture-party') AS party_version");
 const beforeApplication=await applicationCounts();
 await sendFixtureRpc(dispatch,methods.applyEnrichmentSuggestion,viewer,applyInput,403);
 await sendFixtureRpc(dispatch,methods.applyEnrichmentSuggestion,tenantB,applyInput,404);
 await sendFixtureRpc(dispatch,methods.applyEnrichmentSuggestion,knownService,applyInput,403);
 assert.equal((await fixtureRpcError(dispatch,methods.applyEnrichmentSuggestion,admin,{
   ...applyInput,expectedReviewVersion:2n})).body.code,"aborted");
 assert.deepEqual(await applicationCounts(),beforeApplication);
 await sql("CREATE TRIGGER fixture_fail_enrichment_application BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.application.applied' BEGIN SELECT RAISE(ABORT,'fixture application audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.applyEnrichmentSuggestion,admin,applyInput,503),
     "ENRICHMENT_APPLICATION_WRITE_UNCONFIRMED");
   assert.deepEqual(await applicationCounts(),beforeApplication);
   assert.equal((await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:appliedParty})).body.party?.displayName,"Before verified application");
 }finally{await sql("DROP TRIGGER fixture_fail_enrichment_application");}
 // Simulate an authority change inside the atomic transaction, after
 // the original Party update. The application guard must roll back both.
 await sql("CREATE TRIGGER fixture_revoke_enrichment_application AFTER UPDATE ON crm_party_records "+
   "WHEN NEW.tenant='tenant-a' AND NEW.id='enrichment-application-fixture-party' "+
   "BEGIN UPDATE crm_users SET active=0 WHERE email='native-a@example.test' AND tenant_id='tenant-a'; END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.applyEnrichmentSuggestion,admin,applyInput,503),
     "ENRICHMENT_APPLICATION_WRITE_UNCONFIRMED");
   assert.deepEqual(await applicationCounts(),beforeApplication);
   const [membership]=await sql("SELECT active FROM crm_users WHERE email=? AND tenant_id=?","native-a@example.test","tenant-a");
   assert.equal(membership?.active,1);
 }finally{await sql("DROP TRIGGER fixture_revoke_enrichment_application");}
 const applicationResult=(await fixtureRpc(dispatch,methods.applyEnrichmentSuggestion,admin,applyInput)).body;
 assert.ok(applicationResult.application);
 assert.equal(applicationResult.application.resultingPartyVersion,2n);
 assert.equal(applicationResult.receipt?.resourceVersion,1n);
 const appliedOwner=(await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:appliedParty})).body.party;
 assert.equal(appliedOwner?.version,2n);
 assert.equal(appliedOwner?.displayName,proposedName);
 const afterApplication=await applicationCounts();
 assert.equal((await fixtureRpc(dispatch,methods.applyEnrichmentSuggestion,admin,applyInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,methods.applyEnrichmentSuggestion,admin,{
   ...applyInput,decisionId:"other-decision"})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,methods.applyEnrichmentSuggestion,admin,{
   ...applyInput,precondition:{idempotencyKey:"enrichment-application-second-write"}})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   enrichmentRequestId:applicationRequestId,suggestionId:applicationSuggestionId,kind:EnrichmentReviewKind.REJECTED,
   expectedRequestVersion:3n,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-review-after-application"}})).body.code,"aborted");
 const recoveredApplication=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:applicationRequestId,applicationReceiptIdempotencyKey:applyInput.precondition.idempotencyKey})).body;
 assert.equal(recoveredApplication.confirmedApplication?.attemptId,applicationResult.application.attemptId);
 assert.equal(recoveredApplication.confirmedApplicationMutation?.originalRequestId,applicationResult.receipt?.originalRequestId);
 const appliedEvidence=recoveredApplication.responseEvidence;
 const appliedSuggestion=appliedEvidence?.suggestions[0];
 assert.equal(appliedSuggestion?.application?.resultingPartyVersion,2n);
 assert.equal(appliedEvidence?.providerReceiptId,applicationReceiptId);
 assert.equal(appliedSuggestion?.suggestionId,applicationSuggestionId);
 assert.equal(appliedSuggestion?.proposedDisplayName,appliedOwner?.displayName);
 assert.equal(appliedSuggestion?.providerProfileVersionId,applicationDraft.providerProfileVersionId);
 assert.equal(appliedSuggestion?.purposeCode,applicationPolicy.purpose_code);
 assert.equal(appliedSuggestion?.legalBasisCode,applicationPolicy.legal_basis_code);
 assert.equal(appliedSuggestion?.legalBasisCode,"consent.affirmative");
 assert.equal(appliedSuggestion?.permittedUseClass,applicationSuggestion.permitted_use_class);
 assert.equal(appliedSuggestion?.licenseId,applicationSuggestion.license_id);
 assert.ok(appliedSuggestion?.observedAt&&appliedEvidence?.retrievedAt);
 assert.equal(Number(appliedSuggestion.observedAt.seconds)*1000+appliedSuggestion.observedAt.nanos/1000000,applicationAt);
 assert.equal(Number(appliedEvidence.retrievedAt.seconds)*1000+appliedEvidence.retrievedAt.nanos/1000000,applicationAt);
 console.log(JSON.stringify({event:"crm.native-w10c-enrichment-applied-provenance",result:"PASS",original_source:true,
   observation_time:true,recorded_purpose_and_basis:true,permitted_use:true,applied_owner_version:true,external_provider:false}));
 assert.deepEqual(await applicationCounts(),afterApplication);
 await sendFixtureRpc(dispatch,methods.getEnrichmentDraft,tenantB,{
   enrichmentRequestId:applicationRequestId,applicationReceiptIdempotencyKey:applyInput.precondition.idempotencyKey},404);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-application",result:"PASS",fixture_response_only:true,
   actual_party_owner_update:true,atomic_audit_rollback:true,authority_race_rollback:true,review_cas:true,receipt_recovery:true,replay:true,tenant_isolation:true}));
 // The configured profile is not itself a provider connection.
 const noAdapterInput={enrichmentRequestId:ownId,expectedRequestVersion:1n,expectedRetryGeneration:0,
   precondition:{idempotencyKey:"enrichment-runtime-unconnected"}};
 const beforeUnavailableRuntime=await draftCounts();
 assert.equal((await fixtureRpcError(dispatch,methods.executeEnrichment,admin,noAdapterInput)).body.code,"failed_precondition");
 assert.deepEqual(await draftCounts(),beforeUnavailableRuntime);
 // Only native-ci has this exact fixture coordinate. These are normal
 // signed typed RPCs and actual Worker/D1 transitions, not seeded responses.
 const runtimeProfile=(await fixtureRpc(dispatch,methods.publishProviderProfile,admin,{
   ...profileInput,providerKey:"native_ci_enrichment_fixture",adapterKind:"native_ci_fixture_v1",
   effectiveAt:{seconds:1n},expiresAt:undefined,
   precondition:{idempotencyKey:"enrichment-runtime-fixture-profile"}
 })).body.profile;
 assert.ok(runtimeProfile);
 const runtimeMapping=(await fixtureRpc(dispatch,methods.publishMapping,admin,{
   ...mappingInput,providerProfileVersionId:runtimeProfile.profileVersionId,
   precondition:{idempotencyKey:"enrichment-runtime-fixture-mapping"}
 })).body.mapping;
 assert.ok(runtimeMapping);
 const runtimeParty="enrichment-runtime-fixture-party";
 const runtimeContact="enrichment-runtime-fixture-contact";
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:runtimeParty,kind:PartyKind.PERSON,displayName:"Before runtime proposal",
   precondition:{idempotencyKey:"enrichment-runtime-fixture-party"}
 });
 await fixtureRpc(dispatch,contact.createContactPoint,admin,{
   contactPointId:runtimeContact,partyId:runtimeParty,kind:1,value:"native-a@example.test",preferred:false,
   precondition:{idempotencyKey:"enrichment-runtime-fixture-contact"}
 });
 await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
   contactPointId:runtimeContact,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-runtime-fixture-proof"}
 });
 const runtimeDraft=(await fixtureRpc(dispatch,methods.createOwnEnrichment,admin,{
   ...authorizedInput,target:{...authorizedInput.target,partyId:runtimeParty,
     providerProfileVersionId:runtimeProfile.profileVersionId,mappingVersionId:runtimeMapping.mappingVersionId},
   verifiedContactPointId:runtimeContact,precondition:{idempotencyKey:"enrichment-runtime-fixture-request"}
 })).body.draft;
 assert.ok(runtimeDraft);
 const runtimeId=runtimeDraft.requestId;
 const runtimeCase="enrichment-runtime-privacy-case";
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:runtimeCase,kind:2,precondition:{idempotencyKey:"enrichment-runtime-privacy-create"}
 });
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:runtimeCase,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-runtime-privacy-submit"}
 });
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:runtimeCase,partyId:runtimeParty,contactPointId:runtimeContact,
   precondition:{expectedVersion:2n,idempotencyKey:"enrichment-runtime-privacy-verify"}
 });
 const runtimeInventory=async()=>(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{
   caseId:runtimeCase})).body;
 const initialRuntimeScope=await runtimeInventory();
 assert.equal(initialRuntimeScope.owners.find(o=>o.ownerModuleId==="crm.customer-enrichment")?.partial,false);
 const runtimeInput={enrichmentRequestId:runtimeId,expectedRequestVersion:1n,expectedRetryGeneration:0,
   precondition:{idempotencyKey:"enrichment-runtime-first-attempt"}};
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{enrichmentRequestId:runtimeId})).body.draft?.providerExecutionAvailable,true);
 const runtimeCounts=async()=>await sql("SELECT (SELECT COUNT(*) FROM crm_enrichment_request_receipts WHERE tenant='tenant-a' AND json_extract(state,'$.request_id')=?) AS receipts,"+
   "(SELECT COUNT(*) FROM crm_audit) AS audits,(SELECT version FROM crm_enrichment_requests WHERE tenant='tenant-a' AND id=?) AS version",
   runtimeId,runtimeId);
 // The original approved RestrictProcessing plan controls the same
 // existing Enrichment request, without a second restriction owner.
 const restrictCase="enrichment-runtime-restrict-case";
 const observation="enrichment-runtime-restrict-observation";
 const discovery="enrichment-runtime-restrict-discovery";
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:restrictCase,kind:PrivacyCaseKind.RESTRICT_PROCESSING,precondition:{idempotencyKey:"create-"+restrictCase}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:restrictCase,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+restrictCase}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:restrictCase,partyId:runtimeParty,contactPointId:runtimeContact,
   precondition:{expectedVersion:2n,idempotencyKey:"verify-"+restrictCase}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:observation,caseId:restrictCase,expectedCaseVersion:3n,precondition:{idempotencyKey:"capture-"+observation}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:discovery,caseId:restrictCase,expectedCaseVersion:3n,finalizeFromCaptureId:observation,
   precondition:{idempotencyKey:"capture-"+discovery}});
 await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:restrictCase,discoveryCaptureId:discovery,jurisdictionCode:"EU",policyAuthorityReference:"fixture-policy-authority",
   precondition:{expectedVersion:3n,idempotencyKey:"plan-"+restrictCase}});
 const restrictPlan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:restrictCase})).body;
 await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:restrictCase,planId:restrictPlan.privacyCase?.actionPlanId??"",planDigest:restrictPlan.planDigest,
   precondition:{expectedVersion:6n,idempotencyKey:"approve-"+restrictCase}});
 const restrictionId="enrichment-runtime-restrict-effect";
 const restrictInput={restrictionId,privacyCaseId:restrictCase,expectedPrivacyCaseVersion:7n,
   approvedPlanId:restrictPlan.privacyCase?.actionPlanId??"",approvedPlanDigest:restrictPlan.planDigest,
   scope:PrivacyRestrictionScope.PROCESSING_AND_COMMUNICATION,precondition:{idempotencyKey:"place-"+restrictionId}};
 const restriction=(await fixtureRpc(dispatch,privacy.placeCommunicationRestriction,admin,restrictInput)).body.restriction;
 assert.equal(restriction?.scope,PrivacyRestrictionScope.PROCESSING_AND_COMMUNICATION);
 const blockedCounts=await runtimeCounts();
 assert.equal((await fixtureRpcError(dispatch,methods.executeEnrichment,admin,runtimeInput)).body.code,"failed_precondition");
 const blockedPreview=(await fixtureRpc(dispatch,methods.previewEnrichment,viewer,{
   ...authorizedInput.target,partyId:runtimeParty,providerProfileVersionId:runtimeProfile.profileVersionId,
   mappingVersionId:runtimeMapping.mappingVersionId})).body;
 assert.ok(blockedPreview.configurationBlockers.includes("privacy_processing_restricted"));
 assert.deepEqual(await runtimeCounts(),blockedCounts);
 await fixtureRpc(dispatch,privacy.releaseCommunicationRestriction,admin,{
   restrictionId,precondition:{expectedVersion:1n,idempotencyKey:"release-"+restrictionId}});
 console.log(JSON.stringify({event:"crm.native-w8-processing-restriction-enrichment",result:"PASS",
   original_restriction_owner:true,approved_plan:true,dispatch_denied:true,no_effect:true,released:true,whole_case_completed:false}));
 const beforeRuntime=await runtimeCounts();
 await sendFixtureRpc(dispatch,methods.executeEnrichment,viewer,runtimeInput,403);
 await sendFixtureRpc(dispatch,methods.executeEnrichment,tenantB,runtimeInput,404);
 await sendFixtureRpc(dispatch,methods.executeEnrichment,knownService,runtimeInput,403);
 assert.equal((await fixtureRpcError(dispatch,methods.executeEnrichment,admin,{
   ...runtimeInput,expectedRetryGeneration:1})).body.code,"aborted");
 assert.deepEqual(await runtimeCounts(),beforeRuntime);
 // Failed response commit must preserve one durable dispatch reservation.
 await sql("CREATE TRIGGER fixture_fail_runtime_response BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='customer_enrichment.response.commit' BEGIN SELECT RAISE(ABORT,'fixture runtime response audit failure'); END");
 try{
   await assertUnconfirmed(await sendFixtureRpc(dispatch,methods.executeEnrichment,admin,runtimeInput,503),
     "ENRICHMENT_RUNTIME_RESPONSE_UNCONFIRMED");
   const reserved=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
     enrichmentRequestId:runtimeId,executionReceiptIdempotencyKey:runtimeInput.precondition.idempotencyKey})).body;
   assert.equal(reserved.draft?.status,"dispatched");
   assert.equal(reserved.draft?.version,2n);
   assert.equal(reserved.confirmedExecutionMutation,undefined);
   assert.equal(reserved.responseEvidence,undefined);
   const [reservation]=await sql("SELECT COUNT(*) AS n FROM crm_enrichment_request_receipts WHERE tenant=? AND json_extract(state,'$.request_id')=? AND json_extract(state,'$.status')='dispatched'","tenant-a",runtimeId);
   assert.equal(reservation?.n,1);
   const pendingScope=await runtimeInventory();
   assert.equal(pendingScope.owners.find(o=>o.ownerModuleId==="crm.customer-enrichment")?.partial,true,
     "Unknown delivery cannot prove complete owner scope");
   assert.equal(pendingScope.complete,false);
 }finally{await sql("DROP TRIGGER fixture_fail_runtime_response");}
 const failedRuntime=(await fixtureRpc(dispatch,methods.executeEnrichment,admin,runtimeInput)).body;
 assert.equal(failedRuntime.draft?.status,"failed_retryable");
 assert.equal(failedRuntime.draft?.version,3n);
 assert.equal(failedRuntime.draft?.retryGeneration,0);
 assert.equal(failedRuntime.receipt?.resourceVersion,1n);
 const failedRead=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:runtimeId,executionReceiptIdempotencyKey:runtimeInput.precondition.idempotencyKey})).body;
 assert.equal(failedRead.responseEvidence?.responseClass,EnrichmentResponseClass.RETRYABLE_FAILURE);
 assert.equal(failedRead.confirmedExecutionMutation?.resourceVersion,1n);
 const afterRuntimeFailure=await runtimeCounts();
 assert.equal((await fixtureRpc(dispatch,methods.executeEnrichment,admin,runtimeInput)).body.receipt?.replayed,true);
 assert.deepEqual(await runtimeCounts(),afterRuntimeFailure);
 const retryInput={...runtimeInput,expectedRequestVersion:3n,precondition:{idempotencyKey:"enrichment-runtime-second-attempt"}};
 const retriedRuntime=(await fixtureRpc(dispatch,methods.executeEnrichment,admin,retryInput)).body;
 assert.equal(retriedRuntime.draft?.status,"suggestions_materialized");
 assert.equal(retriedRuntime.draft?.version,5n);
 assert.equal(retriedRuntime.draft?.retryGeneration,1);
 const runtimeRead=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:runtimeId,executionReceiptIdempotencyKey:retryInput.precondition.idempotencyKey})).body;
 assert.equal(runtimeRead.responseEvidence?.responseClass,EnrichmentResponseClass.SUCCESS);
 assert.equal(runtimeRead.responseEvidence?.retryGeneration,1);
 assert.equal(runtimeRead.responseEvidence?.suggestions.length,1);
 assert.equal(runtimeRead.confirmedExecutionMutation?.originalRequestId,retriedRuntime.receipt?.originalRequestId);
 assert.notEqual(runtimeRead.responseEvidence?.providerReceiptId,failedRead.responseEvidence?.providerReceiptId);
 const runtimeSuggestion=runtimeRead.responseEvidence?.suggestions[0];
 assert.ok(runtimeSuggestion);
 const runtimeReview=(await fixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   enrichmentRequestId:runtimeId,suggestionId:runtimeSuggestion.suggestionId,kind:EnrichmentReviewKind.ACCEPTED,
   expectedRequestVersion:5n,precondition:{idempotencyKey:"enrichment-runtime-fixture-review"}
 })).body.review;
 assert.ok(runtimeReview);
 const runtimeApplied=(await fixtureRpc(dispatch,methods.applyEnrichmentSuggestion,admin,{
   enrichmentRequestId:runtimeId,suggestionId:runtimeSuggestion.suggestionId,decisionId:runtimeReview.decisionId,
   expectedRequestVersion:5n,expectedReviewVersion:1n,precondition:{idempotencyKey:"enrichment-runtime-fixture-apply"}
 })).body;
 assert.equal(runtimeApplied.application?.resultingPartyVersion,2n);
 const runtimeOwner=(await fixtureRpc(dispatch,PartyService.method.getParty,viewer,{partyId:runtimeParty})).body.party;
 assert.equal(runtimeOwner?.displayName,"Native CI runtime proposal");
 assert.equal(runtimeOwner?.version,2n);
 const [runtimeHistory]=await sql("SELECT COUNT(*) AS n FROM crm_enrichment_request_receipts WHERE tenant=? AND json_extract(state,'$.request_id')=? AND provider_receipt_id IS NOT NULL","tenant-a",runtimeId);
 assert.equal(runtimeHistory?.n,2);
 const finalRuntimeScope=await runtimeInventory();
 const finalRuntimeResources=finalRuntimeScope.resources.filter(r=>r.ownerModuleId==="crm.customer-enrichment");
 const finalRuntimeOwner=finalRuntimeScope.owners.find(o=>o.ownerModuleId==="crm.customer-enrichment");
 assert.equal(finalRuntimeOwner?.partial,false);
 assert.equal(finalRuntimeOwner?.resourceCount,11);
 assert.equal(finalRuntimeResources.filter(r=>r.resourceType==="customer_enrichment.request-receipt").length,5);
 assert.equal(finalRuntimeResources.filter(r=>r.resourceType==="customer_enrichment.provider_response_receipt").length,2);
 assert.ok(finalRuntimeResources.some(r=>r.resourceId===runtimeApplied.application?.attemptId));
 assert.ok(finalRuntimeResources.some(r=>r.resourceId===runtimeReview.decisionId));
 assert.equal(finalRuntimeScope.complete,false);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-privacy-census",result:"PASS",unknown_partial:true,
   request_versions:5,responses:2,suggestions:1,review:1,application:1,owner_complete:true,overall_complete:false}));
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-runtime",result:"PASS",fixture_adapter_only:true,
   unconnected_fail_closed:true,dispatch_reservation:true,response_rollback:true,exact_resume:true,
   retry_generation:true,receipt_recovery:true,actual_party_application:true,external_provider:false}));
 const secondOwn=(await fixtureRpc(dispatch,methods.createOwnEnrichment,admin,{
   ...authorizedInput,precondition:{idempotencyKey:"enrichment-own-authorization-recheck"}
 })).body.draft;
 assert.ok(secondOwn);
 await fixtureRpc(dispatch,contact.updateContactPoint,admin,{
   contactPointId:ownEmail,value:"native-a@example.test",status:2,preferred:false,
   precondition:{expectedVersion:2n,idempotencyKey:"enrichment-own-contact-inactivated"}
 });
 const beforeChangedCheck=await draftCounts();
 assert.equal((await fixtureRpcError(dispatch,methods.applyEnrichmentSuggestion,admin,blockedApplication)).body.code,"failed_precondition");
 assert.deepEqual(await draftCounts(),beforeChangedCheck);
 const changedCheck=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:secondOwn.requestId})).body;
 assert.equal(changedCheck.authorizationCheck?.status,EnrichmentAuthorizationStatus.CONTACT_CHANGED);
 assert.equal(changedCheck.draft?.providerExecutionAvailable,false);
 assert.deepEqual(await draftCounts(),beforeChangedCheck);
 // Revoked subject proof blocks dispatch, even if a stale worker tries to
 // commit the previously authorized local request.
 await assert.rejects(sql("UPDATE crm_enrichment_requests SET "+
   "state=json_set(state,'$.status','dispatched'),version=2,status='dispatched',idem_key=?,idem_digest=?,request_id=?,actor=? "+
   "WHERE tenant=? AND id=? AND version=1",
   "enrichment-revoked-dispatch-fixture","fixture-digest","enrichment-revoked-dispatch-fixture",
   "native-a@example.test","tenant-a",secondOwn.requestId));
 assert.deepEqual(await draftCounts(),beforeChangedCheck);
 await fixtureRpc(dispatch,PartyService.method.updateParty,admin,{
   partyId:draftParty,displayName:"Updated local draft fixture",
   precondition:{expectedVersion:1n,idempotencyKey:"enrichment-response-stale-party"}
 });
 const afterPartyUpdate=await draftCounts();
 const staleComparison=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:responseRequestId})).body.responseEvidence;
 assert.equal(staleComparison?.currentDisplayName,"Updated local draft fixture");
 assert.equal(staleComparison?.currentPartyVersion,2n);
 assert.equal(staleComparison?.targetVersionMatches,false);
 assert.equal(staleComparison?.suggestions[0]?.proposedDisplayName,proposedName);
 assert.deepEqual(await draftCounts(),afterPartyUpdate);
 const afterRevocationReview=await reviewCounts();
 const revision={...reviewInput,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-review-revision"}};
 assert.equal((await fixtureRpcError(dispatch,methods.reviewEnrichmentSuggestion,admin,revision)).body.code,"failed_precondition");
 assert.deepEqual(await reviewCounts(),afterRevocationReview);
 const rejected=(await fixtureRpc(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   ...revision,kind:EnrichmentReviewKind.REJECTED})).body;
 assert.equal(rejected.review?.kind,EnrichmentReviewKind.REJECTED);
 assert.equal(rejected.review?.version,2n);
 assert.equal(rejected.receipt?.resourceVersion,2n);
 assert.equal((await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:responseRequestId})).body.responseEvidence?.suggestions[0]?.review?.decisionId,rejected.review?.decisionId);
 const oldReview=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:responseRequestId,reviewReceiptIdempotencyKey:reviewInput.precondition.idempotencyKey})).body;
 assert.equal(oldReview.confirmedReview?.decisionId,accepted.review?.decisionId);
 assert.equal(oldReview.responseEvidence?.suggestions[0]?.review?.version,2n);
 const [reviewHistory]=await sql("SELECT COUNT(*) AS n FROM crm_enrichment_review_decisions WHERE tenant=? AND suggestion_id=?","tenant-a",suggestionId);
 assert.equal(reviewHistory?.n,2);
 assert.equal((await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:draftParty})).body.party?.version,2n);
 // The applied historical suggestion must be physically minimized without
 // destroying its review, application, or original request receipt.
 const fullExportCase="enrichment-runtime-full-export";
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:fullExportCase,kind:PrivacyCaseKind.ACCESS,precondition:{idempotencyKey:fullExportCase+"-create"}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:fullExportCase,precondition:{expectedVersion:1n,idempotencyKey:fullExportCase+"-submit"}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:fullExportCase,partyId:runtimeParty,contactPointId:runtimeContact,
   precondition:{expectedVersion:2n,idempotencyKey:fullExportCase+"-verify"}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   caseId:fullExportCase,captureId:fullExportCase+"-observe",expectedCaseVersion:3n,
   precondition:{idempotencyKey:fullExportCase+"-observe"}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   caseId:fullExportCase,captureId:fullExportCase+"-discover",expectedCaseVersion:3n,finalizeFromCaptureId:fullExportCase+"-observe",
   precondition:{idempotencyKey:fullExportCase+"-discover"}});
 await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:fullExportCase,discoveryCaptureId:fullExportCase+"-discover",jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",precondition:{expectedVersion:3n,idempotencyKey:fullExportCase+"-plan"}});
 const fullExportPlan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:fullExportCase})).body;
 await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:fullExportCase,planId:fullExportPlan.privacyCase?.actionPlanId??"",planDigest:fullExportPlan.planDigest,
   precondition:{expectedVersion:6n,idempotencyKey:fullExportCase+"-approve"}});
 const fullExportInput={caseId:fullExportCase,disclosureBundle:{expectedCaseVersion:7n,planDigest:fullExportPlan.planDigest}};
 const fullExportAudit=await count("SELECT COUNT(*) AS n FROM crm_audit");
 const fullExport=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,fullExportInput)).body.disclosureBundle;
 assert.ok(fullExport);
 assert.equal(fullExport.enrichmentResponses.length,2);
 assert.ok(fullExport.enrichmentResponses.every(row=>row.requestId===runtimeId));
 assert.equal(fullExport.enrichmentSuggestions.length,1);
 assert.equal(fullExport.enrichmentSuggestions[0]?.suggestion?.suggestionId,runtimeSuggestion.suggestionId);
 assert.equal(fullExport.enrichmentSuggestions[0]?.suggestion?.proposedDisplayName,"Native CI runtime proposal");
 assert.equal(fullExport.enrichmentReviews[0]?.decisionId,runtimeReview.decisionId);
 assert.equal(fullExport.enrichmentApplications[0]?.attemptId,runtimeApplied.application?.attemptId);
 assert.ok(!fullExport.unresolvedItems.some(row=>row.ownerModuleId==="crm.customer-enrichment"));
 assert.equal(fullExport.manifestItemCount,fullExport.disclosedItemCount+fullExport.unresolvedItems.length);
 await sendFixtureRpc(dispatch,privacy.getPrivacyPlan,viewer,fullExportInput,403);
 await sendFixtureRpc(dispatch,privacy.getPrivacyPlan,tenantB,fullExportInput,404);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit"),fullExportAudit);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-full-privacy-disclosure",result:"PASS",responses:2,suggestions:1,review:1,application:1,exact_subject:true,read_only:true}));
 const eraseCase="enrichment-runtime-erasure";
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:eraseCase,kind:PrivacyCaseKind.ERASURE,precondition:{idempotencyKey:eraseCase+"-create"}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:eraseCase,precondition:{expectedVersion:1n,idempotencyKey:eraseCase+"-submit"}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:eraseCase,partyId:runtimeParty,contactPointId:runtimeContact,
   precondition:{expectedVersion:2n,idempotencyKey:eraseCase+"-verify"}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   caseId:eraseCase,captureId:eraseCase+"-observe",expectedCaseVersion:3n,
   precondition:{idempotencyKey:eraseCase+"-observe"}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   caseId:eraseCase,captureId:eraseCase+"-discover",expectedCaseVersion:3n,finalizeFromCaptureId:eraseCase+"-observe",
   precondition:{idempotencyKey:eraseCase+"-discover"}});
 await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:eraseCase,discoveryCaptureId:eraseCase+"-discover",jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",precondition:{expectedVersion:3n,idempotencyKey:eraseCase+"-plan"}});
 const erasePlan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:eraseCase})).body;
 await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:eraseCase,planId:erasePlan.privacyCase?.actionPlanId??"",planDigest:erasePlan.planDigest,
   precondition:{expectedVersion:6n,idempotencyKey:eraseCase+"-approve"}});
 const suggestionRead=()=>sql("SELECT s.value AS state FROM crm_enrichment_request_receipts r JOIN json_each(r.suggestion_states) s WHERE r.tenant=? AND json_extract(s.value,'$.suggestion_id')=?","tenant-a",runtimeSuggestion.suggestionId);
 const beforeMinimize=await suggestionRead();
 assert.equal(beforeMinimize.length,1);
 const finish={caseId:eraseCase,planDigest:erasePlan.planDigest,acceptPartial:true,
   precondition:{expectedVersion:7n,idempotencyKey:eraseCase+"-finish"}};
 await sql("CREATE TRIGGER fixture_fail_enrichment_minimize BEFORE INSERT ON crm_audit WHEN NEW.action='customer_enrichment.suggestion.privacy.minimize' BEGIN SELECT RAISE(ABORT,'fixture atomic failure'); END");
 try{
   assert.ok((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,finish)).status>=400);
   assert.deepEqual(await suggestionRead(),beforeMinimize);
 }finally{await sql("DROP TRIGGER fixture_fail_enrichment_minimize");}
 const finished=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish)).body;
 assert.ok(finished.completion);
 assert.ok(!finished.completion.unresolved.some(item=>item.resourceId===runtimeSuggestion.suggestionId));
 const afterMinimize=await suggestionRead();
 assert.deepEqual(JSON.parse(String(afterMinimize[0]?.state)),{
   ...JSON.parse(String(beforeMinimize[0]?.state)),proposed_value:""});
 const minimizedRead=(await fixtureRpc(dispatch,methods.getEnrichmentDraft,viewer,{
   enrichmentRequestId:runtimeId,applicationReceiptIdempotencyKey:"enrichment-runtime-fixture-apply"})).body;
 assert.equal(minimizedRead.responseEvidence?.suggestions[0]?.privacyMinimized,true);
 assert.equal(minimizedRead.responseEvidence?.suggestions[0]?.proposedDisplayName,"");
 assert.equal(minimizedRead.responseEvidence?.suggestions[0]?.application?.attemptId,runtimeApplied.application?.attemptId);
 assert.equal(minimizedRead.confirmedApplication?.attemptId,runtimeApplied.application?.attemptId);
 assert.equal((await fixtureRpcError(dispatch,methods.reviewEnrichmentSuggestion,admin,{
   enrichmentRequestId:runtimeId,suggestionId:runtimeSuggestion.suggestionId,kind:EnrichmentReviewKind.REJECTED,
   expectedRequestVersion:5n,precondition:{expectedVersion:1n,idempotencyKey:"enrichment-minimized-review"}
 })).body.code,"failed_precondition");
 await assert.rejects(sql("UPDATE crm_enrichment_request_receipts SET suggestion_states=json_array(?) WHERE tenant=? AND provider_receipt_id IS NOT NULL AND json_extract(state,'$.request_id')=?",
   String(beforeMinimize[0]?.state),"tenant-a",runtimeId));
 assert.equal((await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish)).body.receipt?.replayed,true);
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-privacy-minimization",result:"PASS",physical_value_removed:true,original_review_and_application_preserved:true,atomic_rollback:true,no_resurrection:true}));
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-review",result:"PASS",fixture_only:true,
   signed_human:true,accept_reject:true,cas:true,replay:true,receipt_recovery:true,audit_rollback:true,
   revoked_acceptance_denied:true,immutable_history:true,privacy_inventory:true,application_effect:false}));
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-own-authorization",result:"PASS",
   signed_subject:true,exact_target:true,local_queue:true,receipt_recovery:true,withdrawal:true,
   external_dispatch:false,party_unchanged:true}));
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-expiry",result:"PASS",historical_fixture:true,premature_denied:true,cas:true,replay:true,receipt:true,audit_failure_atomic:true,filtered_page:true}));
 console.log(JSON.stringify({event:"crm.native-w8-enrichment-draft",result:"PASS",
   original_owner:true,tenant_isolation:true,viewer_denied:true,create_cancel:true,receipt_replay:true,
   audit_failure_atomic:true,receipt_recovery:true,policy_unassessed:true}));
 console.log(JSON.stringify({event:"crm.native-enrichment-v2",result:"PASS",
   original_owner:"crm.customer-enrichment",immutable:true,tenant_ab:true,replay:true,
   page_bounds:true,d1_audit:true,timestamp_precision:true,provider_execution:"NOT_CONNECTED"}));


}
