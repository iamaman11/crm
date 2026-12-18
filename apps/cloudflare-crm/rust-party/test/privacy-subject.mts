import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { PrivacyCaseKind, PrivacyCaseStatus, PrivacyCaseService, PrivacyDisclosureBundleSchema } from "../../../../packages/client/gen/crm/customer_privacy/v2/case_pb.js";
import { CustomerDataExportService, PartyExportKind, PartyExportJobStatus } from "../../../../packages/client/gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
import { AccountService } from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import { PartyRelationshipService } from "../../../../packages/client/gen/crm/party_relationships/v2/relationship_pb.js";
import { DataQualityDefinitionService, DataQualityEvaluationService, DataQualityFindingService } from "../../../../packages/client/gen/crm/data_quality/v3/quality_pb.js";
import { ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { ConsentAuthorizationService } from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
import { IdentityResolutionService } from "../../../../packages/client/gen/crm/identity_resolution/v2/identity_pb.js";
import { PartyKind, PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import { decodeFixtureDetail, decodeFixtureJson, fixtureRpc, fixtureRpcError } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { record, records, string } from "../../scripts/json-boundary.mts";
import { formatRpcFailure } from "../../scripts/rpc-error-response.mts";
import {requireCurrentRecoveryRows} from "./tenant-recovery.mts";

/** Signed subject verification, scope capture and original plan approval. */
export async function approveOwnPrivacyPlan(
 dispatch:RpcDispatch,admin:string,kind:PrivacyCaseKind,subjectParty:string,subjectContact:string
){
 const privacy=PrivacyCaseService.method;
   const caseId="privacy-terminal-case-"+randomUUID();
   await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
     caseId,kind,precondition:{idempotencyKey:"create-"+caseId}});
   await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
     caseId,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+caseId}});
   await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
     caseId,partyId:subjectParty,contactPointId:subjectContact,
     precondition:{expectedVersion:2n,idempotencyKey:"verify-"+caseId}});
   const capture="terminal-capture-"+randomUUID(),snapshot="terminal-snapshot-"+randomUUID();
   await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
     captureId:capture,caseId,expectedCaseVersion:3n,precondition:{idempotencyKey:"capture-"+capture}});
   await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
     captureId:snapshot,caseId,expectedCaseVersion:3n,finalizeFromCaptureId:capture,
     precondition:{idempotencyKey:"finalize-"+snapshot}});
   const plan=(await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
     caseId,discoveryCaptureId:snapshot,jurisdictionCode:"EU",policyAuthorityReference:"fixture-policy-authority",
     precondition:{expectedVersion:3n,idempotencyKey:"plan-"+caseId}})).body;
   const review=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId})).body;
   await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
     caseId,planId:plan.privacyCase?.actionPlanId??"",planDigest:review.planDigest,
     precondition:{expectedVersion:6n,idempotencyKey:"approve-"+caseId}});
   return {caseId,planDigest:review.planDigest,planId:plan.privacyCase?.actionPlanId??""};
 }

type PrivacySubjectFixture = {
 dispatch: RpcDispatch;
 sql: (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
 id: string;
 pagingPersonId: string;
 r3Contact: string;
 admin: string;
 viewer: string;
 tenantB: string;
 knownService: string;
};
export async function verifyPrivacySubject({dispatch,sql,id,pagingPersonId,r3Contact,admin,viewer,tenantB,knownService}: PrivacySubjectFixture) {
 const privacy=PrivacyCaseService.method;
 const contact=ContactPointService.method;
 const assertUnconfirmed=(failed: Awaited<ReturnType<typeof fixtureRpcError>>, domainCode: "PRIVACY_CASE_WRITE_UNCONFIRMED" | "PRIVACY_HOLD_WRITE_UNCONFIRMED") => {
   assert.equal(failed.status,503);
   assert.equal(failed.body.code,"unavailable");
   const detail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(failed.body).details));
   assert.equal(detail.commitOutcome,MutationCommitOutcome.UNCONFIRMED);
   assert.equal(detail.domainCode,domainCode);
   assert.equal(detail.requestId,failed.headers.get("x-request-id"));
 };
 // R4a human self-verification: signed Access email + independently verified
 // original ContactPoint + Person owner; never trust service or dev-agent proof.
 const r4Contact="privacy-own-contact-"+randomUUID();
 const r4Created=await fixtureRpc(dispatch,contact.createContactPoint,admin,{
   contactPointId:r4Contact,partyId:pagingPersonId,kind:1,
   value:"native-a@example.test",preferred:false,
   precondition:{idempotencyKey:"r4-privacy-contact-create-"+r4Contact}});
 assert.equal(r4Created.status,200,formatRpcFailure(r4Created));
 assert.equal((await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
   contactPointId:r4Contact,
   precondition:{expectedVersion:1n,idempotencyKey:"r4-privacy-contact-verify-"+r4Contact}
 })).status,200);
 const ownCaseId="privacy-own-"+randomUUID();
 const ownCreate=await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:ownCaseId,kind:2,
   precondition:{idempotencyKey:"r4-privacy-create-"+ownCaseId}});
 assert.equal(ownCreate.status,200,formatRpcFailure(ownCreate));
 const ownSubmit=await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:ownCaseId,
   precondition:{expectedVersion:1n,idempotencyKey:"r4-privacy-submit-"+ownCaseId}});
 assert.equal(ownSubmit.status,200,formatRpcFailure(ownSubmit));
 const ownProof={
   caseId:ownCaseId,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"r4-privacy-verify-"+ownCaseId}
 };
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,knownService,ownProof))
   .body.code,"permission_denied","Service cannot impersonate human");
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,viewer,ownProof))
   .body.code,"permission_denied","Another signed email cannot verify a subject");
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,tenantB,ownProof))
   .body.code,"permission_denied","Tenant B cannot verify tenant A's ContactPoint");
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   ...ownProof,partyId:id,
   precondition:{expectedVersion:2n,idempotencyKey:"r4-privacy-wrong-party"}
 })).body.code,"permission_denied","An Organization cannot be a verified Person");
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   ...ownProof,contactPointId:r3Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"r4-privacy-wrong-contact"}
 })).body.code,"permission_denied","A verified email on another Party is not ownership");
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   ...ownProof,contactPointId:"bad/id"
 })).body.code,"invalid_argument");
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,viewer,{caseId:ownCaseId}))
   .body.privacyCase?.subjectVerified,false);
 // A current-state scope read is unavailable before verification.
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId}))
   .body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:"bad/id"}))
   .body.code,"invalid_argument");
 const listForSubject=async(party:string,actor:string)=>{
   const ids:string[]=[];
   let pageToken="";
   do {
     const response=(await fixtureRpc(dispatch,privacy.listPrivacyCases,actor,{
       verifiedPartyId:party,page:{pageSize:1,pageToken}
     })).body;
     assert.ok(response.cases.every(c=>c.subjectVerified));
     for(const c of response.cases){
       assert.ok(!ids.includes(c.caseId));
       ids.push(c.caseId);
     }
     const next=response.pageInfo?.nextPageToken??"";
     assert.ok(!next||next>pageToken);
     pageToken=next;
   }while(pageToken);
   return ids;
 };
 assert.ok(!(await listForSubject(pagingPersonId,viewer)).includes(ownCaseId));
 const ownVerified=await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,ownProof,{
   "x-crm-tenant":"tenant-b","x-crm-actor":"forged@example.test",
   "cf-access-authenticated-user-email":"forged@example.test"});
 assert.equal(ownVerified.status,200,formatRpcFailure(ownVerified));
 assert.equal(ownVerified.body.privacyCase?.status,3);
 assert.equal(ownVerified.body.privacyCase?.subjectVerified,true);
 assert.equal(ownVerified.body.privacyCase?.version,3n);
 assert.equal(ownVerified.body.receipt?.resourceVersion,3n);
 assert.equal(ownVerified.body.receipt?.replayed,false);
 assert.equal((await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,ownProof))
   .body.receipt?.replayed,true,"Exact intent replay uses original snapshot");
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,viewer,{caseId:ownCaseId}))
   .body.privacyCase?.subjectVerified,true);
 const subjectAuditBefore=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
 assert.ok((await listForSubject(pagingPersonId,viewer)).includes(ownCaseId));
 assert.deepEqual(await listForSubject(pagingPersonId,admin),await listForSubject(pagingPersonId,viewer));
 assert.ok(!(await listForSubject(id,viewer)).includes(ownCaseId));
 assert.ok(!(await listForSubject(pagingPersonId,tenantB)).includes(ownCaseId));
 assert.equal((await fixtureRpcError(dispatch,privacy.listPrivacyCases,viewer,{
   verifiedPartyId:"bad/id",page:{pageSize:1}
 })).body.code,"invalid_argument");
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),subjectAuditBefore);
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   ...ownProof,precondition:{expectedVersion:2n,idempotencyKey:"r4-privacy-verify-stale"}
 })).body.code,"failed_precondition");
 // Scope includes the original retained consent authorization, even after
 // withdrawal. The preview is still incomplete and cannot execute erasure.
 const ownConsentId="privacy-consent-"+randomUUID();
 const consent=ConsentAuthorizationService.method;
 await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,{
   authorizationId:ownConsentId,partyId:pagingPersonId,contactPointId:r4Contact,
   purpose:"privacy.fixture",jurisdiction:"eu",precondition:{idempotencyKey:"privacy-grant-"+randomUUID()}});
 await fixtureRpc(dispatch,consent.withdrawConsentAuthorization,admin,{
   authorizationId:ownConsentId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-withdraw-"+randomUUID()}});
 // An inactive Account is still an original subject-linked business record.
 const ownAccountId="privacy-account-"+randomUUID();
 await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{
   accountId:ownAccountId,primaryPartyId:pagingPersonId,name:"Privacy retained account",
   precondition:{idempotencyKey:"privacy-account-create-"+randomUUID()}});
 await fixtureRpc(dispatch,AccountService.method.updateAccount,admin,{
   accountId:ownAccountId,name:"Privacy retained account",status:2,
   precondition:{expectedVersion:1n,idempotencyKey:"privacy-account-update-"+randomUUID()}});
 const ownRelationshipId="privacy-relationship-"+randomUUID();
 await fixtureRpc(dispatch,PartyRelationshipService.method.createPartyRelationship,admin,{
   relationshipId:ownRelationshipId,fromPartyId:id,toPartyId:pagingPersonId,
   type:{code:"employment",directionality:1,fromRole:"employer",toRole:"employee"},
   precondition:{idempotencyKey:"privacy-relationship-create-"+randomUUID()}});
 // Reuse the already published original-owner definitions to create real
 // evaluation records for this signed subject, without fixture SQL writes.
 const definition=DataQualityDefinitionService.method;
 const rules=(await fixtureRpc(dispatch,definition.getLatestPartyRuleSetVersion,admin,{}))
   .body.ruleSetVersion?.ruleSetVersionRef;
 const profile=(await fixtureRpc(dispatch,definition.getLatestPartyCompletenessProfileVersion,admin,{}))
   .body.completenessProfileVersion?.completenessProfileVersionRef;
 assert.ok(rules);
 assert.ok(profile);
 const qualityJob=(await fixtureRpc(dispatch,DataQualityEvaluationService.method.requestPartyEvaluation,admin,{
   partyId:pagingPersonId,ruleSetVersionRef:rules,completenessProfileVersionRef:profile,
   expectedPartyResourceVersion:1n,precondition:{idempotencyKey:"privacy-quality-"+randomUUID()}
 })).body.evaluationJob?.evaluationJobRef?.evaluationJobId;
 assert.ok(qualityJob);
 const expectedQuality: {type:string;id:unknown;version:unknown}[]=[];
 for(const [type,statement] of [
   ["evaluation-job","SELECT id,version FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=?"],
   ["evaluation-input","SELECT i.job_id AS id,1 AS version FROM crm_data_quality_evaluation_inputs i JOIN crm_data_quality_evaluation_jobs j ON j.tenant=i.tenant AND j.id=i.job_id WHERE j.tenant=? AND j.party_id=?"],
   ["rule-outcome","SELECT o.outcome_id AS id,1 AS version FROM crm_data_quality_rule_outcomes o JOIN crm_data_quality_evaluation_jobs j ON j.tenant=o.tenant AND j.id=o.job_id WHERE j.tenant=? AND j.party_id=?"],
   ["completeness-result","SELECT c.id,1 AS version FROM crm_data_quality_completeness_results c JOIN crm_data_quality_evaluation_jobs j ON j.tenant=c.tenant AND j.id=c.job_id WHERE j.tenant=? AND j.party_id=?"],
   ["finding","SELECT id,version FROM crm_data_quality_findings WHERE tenant=? AND party_id=?"],
   ["finding-observation","SELECT o.id,1 AS version FROM crm_data_quality_finding_observations o JOIN crm_data_quality_findings f ON f.tenant=o.tenant AND f.id=o.finding_id WHERE f.tenant=? AND f.party_id=?"],
 ] as const){
   for(const row of await sql(statement+" ORDER BY 1","tenant-a",pagingPersonId)){
     expectedQuality.push({type:"crm.data-quality."+type,id:row.id,version:row.version});
   }
 }
 assert.ok(expectedQuality.some(x=>x.type==="crm.data-quality.evaluation-input"&&x.id===qualityJob));
 assert.ok(expectedQuality.some(x=>x.type==="crm.data-quality.rule-outcome"));
 assert.ok(expectedQuality.some(x=>x.type==="crm.data-quality.completeness-result"));
 const expectedAccounts=await sql(
   "SELECT id,version FROM crm_account_records WHERE tenant=? AND (primary_party=? OR EXISTS "+
   "(SELECT 1 FROM json_each(state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=?)) ORDER BY id",
   "tenant-a",pagingPersonId,pagingPersonId);
 const expectedIdentity=await sql(
   "SELECT id,version FROM crm_identity_merge_records WHERE tenant=? AND (source_party=? OR survivor_party=?) ORDER BY id",
   "tenant-a",pagingPersonId,pagingPersonId);
 const expectedRelationships=await sql(
   "SELECT id,version FROM crm_party_relationship_records WHERE tenant=? AND (from_party=? OR to_party=?) ORDER BY id",
   "tenant-a",pagingPersonId,pagingPersonId);
 const expectedConsents=await sql(
   "SELECT id,version FROM crm_consent_records WHERE tenant=? AND party_id=? ORDER BY id",
   "tenant-a",pagingPersonId);
 const allAuditBefore=(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n;
 const previewAuditBefore=(await sql("SELECT COUNT(*) AS n FROM crm_audit "+
   "WHERE tenant_id='tenant-a' AND subject_id='"+ownCaseId+"'"))[0]?.n;
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,viewer,{caseId:ownCaseId}))
   .body.code,"permission_denied","Another human has no access to own-scope preview");
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,knownService,{caseId:ownCaseId}))
   .body.code,"permission_denied","Service identity cannot impersonate the human");
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,tenantB,{caseId:ownCaseId}))
   .body.code,"not_found","Tenant B must not see tenant A's scope");
 const preview=await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId},{
   "x-crm-actor":"forged@example.test","x-crm-tenant":"tenant-b",
   "cf-access-authenticated-user-email":"forged@example.test"});
 assert.equal(preview.status,200,formatRpcFailure(preview));
 assert.equal(preview.body.complete,false,"Never claim a complete ten-owner discovery snapshot");
 assert.equal(preview.body.caseId,ownCaseId);
 assert.equal(preview.body.caseVersion,3n);
 assert.equal(preview.body.canonicalPartyId,pagingPersonId);
 assert.equal(preview.body.registryDigest?.length,32);
 assert.deepEqual(preview.body.owners.map(o=>o.ownerModuleId),
   ["crm.communications","crm.consents","crm.contact-points","crm.customer-accounts","crm.customer-data-operations","crm.customer-enrichment","crm.data-quality","crm.identity-resolution","crm.parties","crm.party-relationships"],"Use the current canonical owner registry order");
 assert.equal(preview.body.owners.length,10);
 assert.deepEqual(preview.body.owners.filter(o=>o.partial).map(o=>o.ownerModuleId),[]);
 assert.equal(preview.body.owners.find(o=>o.ownerModuleId==="crm.communications")?.resourceCount,0,
   "A verified subject with no linked Telegram identity has an empty Communications inventory");
 assert.deepEqual(preview.body.missingOwnerModuleIds,[]);
 assert.equal(preview.body.owners.find(o=>o.ownerModuleId==="crm.customer-enrichment")?.resourceCount,0);
 assert.ok(preview.body.owners.every(o=>o.pageCount>=1));
 // Portability never proposes destructive changes. No partial preview grants
 // permission, even when an owner has no active hold.
 assert.ok(preview.body.resources.every(resource=>resource.proposedAction===1&&resource.retentionAction===1&&
   resource.planningReasonCode==="portability_disclosure_only"&&
   ["proposed_action_only","mandatory_retention"].includes(resource.retentionReasonCode)));
 const scopedConsents=preview.body.resources.filter(x=>x.ownerModuleId==="crm.consents");
 assert.deepEqual(scopedConsents.map(x=>({id:x.resourceId,version:Number(x.resourceVersion)})),expectedConsents);
 assert.ok(scopedConsents.some(x=>x.resourceId===ownConsentId&&x.resourceVersion===2n));
 assert.ok(scopedConsents.every(x=>x.evidenceClass==="immutable_required_evidence"&&
   x.retentionPolicyId==="crm.consents.authorization_evidence"));
 const scopedRelationships=preview.body.resources.filter(x=>x.ownerModuleId==="crm.party-relationships");
 assert.deepEqual(scopedRelationships.map(x=>({id:x.resourceId,version:Number(x.resourceVersion)})),expectedRelationships);
 assert.ok(scopedRelationships.every(x=>x.evidenceClass==="retain_minimized_evidence"));
 const scopedAccounts=preview.body.resources.filter(x=>x.ownerModuleId==="crm.customer-accounts");
 assert.deepEqual(scopedAccounts.map(x=>({id:x.resourceId,version:Number(x.resourceVersion)})),expectedAccounts);
 assert.ok(scopedAccounts.some(x=>x.resourceId===ownAccountId&&x.resourceVersion===2n));
 assert.ok(scopedAccounts.every(x=>x.evidenceClass==="retain_minimized_evidence"&&
   x.retentionPolicyId==="crm.customer-accounts.business_record"));
 const scopedIdentity=preview.body.resources.filter(x=>x.ownerModuleId==="crm.identity-resolution");
 assert.deepEqual(scopedIdentity.map(x=>({id:x.resourceId,version:Number(x.resourceVersion)})),expectedIdentity);
 assert.ok(scopedIdentity.every(x=>x.evidenceClass==="immutable_required_evidence"));
 const scopedQuality=preview.body.resources.filter(x=>x.ownerModuleId==="crm.data-quality");
 const qualityKey=(x:{type:string;id:unknown})=>x.type+":"+String(x.id);
 const sortQuality=(a:{type:string;id:unknown},b:{type:string;id:unknown})=>
   qualityKey(a)<qualityKey(b)?-1:qualityKey(a)>qualityKey(b)?1:0;
 assert.deepEqual(scopedQuality.map(x=>({type:x.resourceType,id:x.resourceId,version:Number(x.resourceVersion)})).sort(sortQuality),
   expectedQuality.sort(sortQuality),"Every subject-linked quality record matches native D1, excluding unrelated subjects");
 assert.ok(scopedQuality.some(x=>x.resourceType==="crm.data-quality.evaluation-input"&&
   x.evidenceClass==="retain_minimized_evidence"&&
   x.retentionPolicyId==="crm.data_quality.evaluation_input"));

 assert.ok(preview.body.owners.every(o=>o.contributionDigest?.length===32));
 assert.ok(preview.body.resources.some(x=>x.resourceId===pagingPersonId
   && x.ownerModuleId==="crm.parties"&&x.resourceVersion===1n));
 assert.ok(preview.body.resources.some(x=>x.resourceId===r4Contact
   && x.ownerModuleId==="crm.contact-points"&&x.resourceVersion===2n));
 assert.equal(preview.body.resources.length,
   preview.body.owners.reduce((sum,owner)=>sum+owner.resourceCount,0));
 const repeatedPreview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body;
 assert.ok(preview.body.holdEvaluatedAtUnixNanos>0n);
 assert.ok(repeatedPreview.holdEvaluatedAtUnixNanos>=preview.body.holdEvaluatedAtUnixNanos);
 assert.deepEqual({...repeatedPreview,holdEvaluatedAtUnixNanos:preview.body.holdEvaluatedAtUnixNanos},
   preview.body,"Deterministic owner contributions and hold matching when D1 state is unchanged");
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit "+
   "WHERE tenant_id='tenant-a' AND subject_id='"+ownCaseId+"'"))[0]?.n,
   previewAuditBefore,"Read-only preview must never create an audit write");
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"))[0]?.n,
   allAuditBefore,"Owner scope reads must not write any audit");
 // A canonical link does not authorize disclosure of an unrelated Party.
 // Both current preview and replay of the old proof must fail closed while
 // the topology is active; unmerge retains the original verified binding.
 const relatedParty="privacy-lineage-"+randomUUID();
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:relatedParty,kind:PartyKind.PERSON,displayName:"Privacy lineage fixture",
   precondition:{idempotencyKey:"privacy-lineage-party-"+randomUUID()}});
 const holdId="privacy-hold-"+randomUUID();
 const holdInput={holdId,partyId:pagingPersonId,authorityReference:"fixture-authority-"+randomUUID(),
   reasonCode:"DISPUTE_PRESERVATION",precondition:{idempotencyKey:"privacy-hold-place-"+holdId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,viewer,holdInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,tenantB,holdInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,admin,{
   ...holdInput,reasonCode:"dispute_preservation"})).body.code,"invalid_argument");
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_legal_holds WHERE tenant=? AND id=?","tenant-a",holdId))[0]?.n,0);
 await sql("CREATE TRIGGER fixture_w8_hold_audit_fail BEFORE INSERT ON crm_audit "+
   "WHEN NEW.subject_id='"+holdId+"' AND NEW.action='customer_privacy.legal_hold.place' "+
   "BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try {
   assertUnconfirmed(await fixtureRpcError(dispatch,privacy.placeLegalHold,admin,holdInput),"PRIVACY_HOLD_WRITE_UNCONFIRMED");
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_legal_holds WHERE tenant=? AND id=?","tenant-a",holdId))[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_hold_receipts WHERE tenant=? AND key=?","tenant-a",holdInput.precondition.idempotencyKey))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_w8_hold_audit_fail");}
 const placed=(await fixtureRpc(dispatch,privacy.placeLegalHold,admin,holdInput)).body;
 assert.equal(placed.hold?.status,"active");assert.equal(placed.hold?.version,1n);
 assert.equal(placed.hold?.reasonCode,"DISPUTE_PRESERVATION");
 assert.deepEqual(placed.hold?.scope?.scope,{case:"allCustomerData",value:true});
 assert.equal((await fixtureRpc(dispatch,privacy.placeLegalHold,admin,holdInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,privacy.getLegalHold,viewer,{holdId})).body.hold?.status,"active");
 assert.equal((await fixtureRpcError(dispatch,privacy.getLegalHold,tenantB,{holdId})).body.code,"not_found");
 assert.equal((await fixtureRpc(dispatch,privacy.listLegalHolds,viewer,{partyId:pagingPersonId,page:{pageSize:1}})).body.holds[0]?.holdId,holdId);
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,admin,{
   ...holdInput,reasonCode:"LEGAL_OBLIGATION"})).body.code,"aborted");
 const secondHoldId="privacy-hold-second-"+randomUUID();
 const secondHold={...holdInput,holdId:secondHoldId,reasonCode:"LEGAL_OBLIGATION",
   scope:{scope:{case:"ownerModuleId" as const,value:"crm.contact-points"}},
   precondition:{idempotencyKey:"privacy-hold-place-"+secondHoldId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,admin,{
   ...secondHold,scope:{scope:{case:"ownerModuleId",value:"crm.unknown"}}})).body.code,"invalid_argument");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,admin,{
   ...secondHold,scope:{scope:{case:"dataClass",value:"unknown"}}})).body.code,"invalid_argument");
 const secondPlaced=(await fixtureRpc(dispatch,privacy.placeLegalHold,admin,secondHold)).body.hold;
 assert.equal(secondPlaced?.version,1n);
 assert.deepEqual(secondPlaced?.scope?.scope,secondHold.scope.scope);
 assert.equal((await fixtureRpcError(dispatch,privacy.placeLegalHold,admin,{
   ...secondHold,scope:{scope:{case:"dataClass",value:"personal"}}})).body.code,"aborted");
 assert.deepEqual((await fixtureRpc(dispatch,privacy.getLegalHold,viewer,{holdId:secondHoldId})).body.hold?.scope?.scope,secondHold.scope.scope);
 const holdReadAuditBefore=(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n;
 const holdPage1=(await fixtureRpc(dispatch,privacy.listLegalHolds,viewer,{partyId:pagingPersonId,page:{pageSize:1}})).body;
 const holdPageToken=holdPage1.pageInfo?.nextPageToken;
 assert.ok(holdPageToken);
 const holdPage2=(await fixtureRpc(dispatch,privacy.listLegalHolds,viewer,{partyId:pagingPersonId,page:{pageSize:1,pageToken:holdPageToken}})).body;
 assert.deepEqual([...holdPage1.holds,...holdPage2.holds].map(h=>h.holdId),[holdId,secondHoldId].sort());
 assert.equal(holdPage2.pageInfo?.nextPageToken??"","");
 assert.equal((await fixtureRpc(dispatch,privacy.listLegalHolds,tenantB,{partyId:pagingPersonId,page:{pageSize:1}})).body.holds.length,0);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"))[0]?.n,holdReadAuditBefore);
 assert.equal((await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body.activeLegalHold,true);
 const twoHoldPreview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body;
 assert.equal(twoHoldPreview.activeHoldCount,2);
 assert.ok(twoHoldPreview.holdEvaluatedAtUnixNanos>0n);
 assert.ok(twoHoldPreview.resources.some(r=>r.ownerModuleId==="crm.contact-points"));
 assert.ok(twoHoldPreview.resources.some(r=>r.ownerModuleId!=="crm.contact-points"));
 for(const resource of twoHoldPreview.resources){
   assert.ok(resource.dataClass);
   assert.equal(resource.matchingActiveHoldCount,resource.ownerModuleId==="crm.contact-points"?2:1);
 }
 const blockedMerge={
   operationId:"privacy-hold-blocked-"+randomUUID(),sourcePartyId:relatedParty,sourcePartyVersion:1n,
   survivorPartyId:pagingPersonId,survivorPartyVersion:1n,reason:"manual_identity_review",
   precondition:{idempotencyKey:"privacy-hold-blocked-"+randomUUID()}};
 assert.equal((await fixtureRpcError(dispatch,IdentityResolutionService.method.mergeParty,admin,blockedMerge)).body.code,"failed_precondition");
 const release={holdId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-hold-release-"+holdId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.releaseLegalHold,viewer,release)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.releaseLegalHold,admin,{...release,precondition:{...release.precondition,expectedVersion:2n}})).body.code,"aborted");
 await sql("CREATE TRIGGER fixture_w8_hold_release_audit_fail BEFORE INSERT ON crm_audit "+
   "WHEN NEW.subject_id='"+holdId+"' AND NEW.action='customer_privacy.legal_hold.release' "+
   "BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try {
   assertUnconfirmed(await fixtureRpcError(dispatch,privacy.releaseLegalHold,admin,release),"PRIVACY_HOLD_WRITE_UNCONFIRMED");
   assert.equal((await fixtureRpc(dispatch,privacy.getLegalHold,admin,{holdId})).body.hold?.version,1n);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_hold_receipts WHERE tenant=? AND key=?","tenant-a",release.precondition.idempotencyKey))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_w8_hold_release_audit_fail");}
 const released=(await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,release)).body;
 assert.equal(released.hold?.status,"released");assert.equal(released.hold?.version,2n);
 assert.equal((await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,release)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,privacy.getLegalHold,viewer,{holdId,receiptIdempotencyKey:holdInput.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
 assert.equal((await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body.activeLegalHold,true,
   "Releasing one hold must not clear a second active hold");
 assert.equal((await fixtureRpcError(dispatch,IdentityResolutionService.method.mergeParty,admin,blockedMerge)).body.code,"failed_precondition");
 const ownerOnlyPreview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body;
 assert.equal(ownerOnlyPreview.activeHoldCount,1);
 for(const resource of ownerOnlyPreview.resources){
   assert.equal(resource.matchingActiveHoldCount,resource.ownerModuleId==="crm.contact-points"?1:0);
 }
 const erasureCaseId="privacy-erasure-review-"+randomUUID();
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:erasureCaseId,kind:4,precondition:{idempotencyKey:"create-"+erasureCaseId}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:erasureCaseId,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+erasureCaseId}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:erasureCaseId,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"verify-"+erasureCaseId}});
 const erasureWithHold=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:erasureCaseId})).body;
 const heldContact=erasureWithHold.resources.find(r=>r.resourceId===r4Contact);
 assert.equal(heldContact?.proposedAction,4);
 assert.equal(heldContact?.retentionAction,1);
 assert.equal(heldContact?.retentionReasonCode,"active_legal_hold");
 assert.equal(erasureWithHold.complete,false);
 const captureId="privacy-scope-capture-"+randomUUID();
 const captureInput={captureId,caseId:erasureCaseId,expectedCaseVersion:3n,
   precondition:{idempotencyKey:"capture-"+captureId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,viewer,captureInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,tenantB,captureInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,admin,{...captureInput,expectedCaseVersion:2n})).body.code,"aborted");
 await sql("CREATE TRIGGER fixture_scope_capture_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+captureId+"' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,admin,captureInput)).body.code,"unavailable");
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_scope_captures WHERE tenant=? AND id=?","tenant-a",captureId))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_scope_capture_fail");}
 const captured=await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,captureInput);
 assert.equal(captured.body.capture?.captureId,captureId);
 assert.equal(captured.body.capture?.preview?.complete,false);
 assert.equal(captured.body.capture?.preview?.resources.find(r=>r.resourceId===r4Contact)?.retentionAction,1);
 assert.equal((await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,captureInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,admin,{...captureInput,expectedCaseVersion:4n})).body.code,"aborted");
 const recoveredCapture=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   captureId,receiptIdempotencyKey:captureInput.precondition.idempotencyKey})).body;
 assert.deepEqual(recoveredCapture.capture,captured.body.capture);
 assert.equal(recoveredCapture.comparison,undefined,"Receipt recovery must not trigger inventory");
 const beforeComparison=await sql("SELECT COUNT(*) AS n FROM crm_audit");
 const sameCapture=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   captureId,compareCurrent:true})).body;
 assert.deepEqual(sameCapture.capture,captured.body.capture);
 assert.equal(sameCapture.comparison?.unchanged,true);
 assert.equal(sameCapture.comparison?.addedResources,0);
 assert.equal(sameCapture.comparison?.removedResources,0);
 assert.equal(sameCapture.comparison?.changedResources,0);
 assert.equal(sameCapture.comparison?.legalHoldsChanged,false);
 assert.equal(sameCapture.comparison?.executionAuthorized,false);
 assert.deepEqual(sameCapture.comparison?.partialOwnerModuleIds,[]);
 assert.match(sameCapture.comparison?.scopeSnapshotCandidateId??"",/^privacy-scope-/);
 assert.equal(sameCapture.comparison?.scopeSnapshotCompletenessDigest.length,32);
 const repeatedComparison=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   captureId,compareCurrent:true})).body.comparison;
 assert.equal(repeatedComparison?.scopeSnapshotCandidateId,sameCapture.comparison?.scopeSnapshotCandidateId);
 assert.deepEqual(repeatedComparison?.scopeSnapshotCompletenessDigest,sameCapture.comparison?.scopeSnapshotCompletenessDigest);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),beforeComparison);
 const finalId="privacy-discovery-"+randomUUID();
 const finalInput={...captureInput,captureId:finalId,finalizeFromCaptureId:captureId,
   precondition:{idempotencyKey:"finalize-"+finalId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,viewer,finalInput)).body.code,"permission_denied");
 const finalized=await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,finalInput);
 assert.equal(finalized.status,200,formatRpcFailure(finalized));
 assert.match(finalized.body.capture?.discoverySnapshotId??"",/^privacy-discovery-scope-/);
 assert.equal(finalized.body.capture?.discoveryBindingDigest.length,32);
 assert.equal(finalized.body.capture?.sourceCaptureId,captureId);
 const submittedState=await sql("SELECT json_extract(state,'$.last_transition_at_unix_nanos') AS submitted_at FROM crm_privacy_case_receipts WHERE tenant=? AND json_extract(state,'$.case_id')=? AND json_extract(state,'$.status.code')='submitted'","tenant-a",erasureCaseId);
 assert.equal(submittedState.length,1);
 assert.equal(finalized.body.capture?.effectiveRequestAtUnixMs,BigInt(String(submittedState[0]?.submitted_at))/1000000n);
 assert.equal((await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,finalInput)).body.receipt?.replayed,true);
 assert.deepEqual((await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   captureId:finalId,receiptIdempotencyKey:finalInput.precondition.idempotencyKey,
 })).body.capture,finalized.body.capture);
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,admin,{
   ...finalInput,finalizeFromCaptureId:finalId,
 })).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,privacy.getOwnPrivacyScopeCapture,viewer,{captureId,compareCurrent:true})).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getOwnPrivacyScopeCapture,tenantB,{captureId,compareCurrent:true})).body.code,"not_found");
 assert.equal(recoveredCapture.confirmedMutation?.originalRequestId,captured.body.receipt?.originalRequestId);
 assert.equal(recoveredCapture.confirmedMutation?.resourceVersion,1n);
 assert.equal((await fixtureRpcError(dispatch,privacy.getOwnPrivacyScopeCapture,viewer,{captureId})).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getOwnPrivacyScopeCapture,tenantB,{captureId})).body.code,"not_found");
 assert.equal((await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   caseId:erasureCaseId})).body.capture?.captureId,finalId);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",captureId))[0]?.n,1);
 const secondRelease={holdId:secondHoldId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-hold-release-"+secondHoldId}};
 assert.equal((await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,secondRelease)).body.hold?.version,2n);
 const classHoldId="privacy-hold-class-"+randomUUID();
 const classScope={scope:{case:"dataClass" as const,value:"personal"}};
 const classHold={...holdInput,holdId:classHoldId,scope:classScope,
   precondition:{idempotencyKey:"privacy-hold-place-"+classHoldId}};
 assert.deepEqual((await fixtureRpc(dispatch,privacy.placeLegalHold,admin,classHold)).body.hold?.scope?.scope,classScope.scope);
 const classPreview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body;
 assert.equal(classPreview.activeLegalHold,true);assert.equal(classPreview.activeHoldCount,1);
 for(const resource of classPreview.resources){
   assert.equal(resource.matchingActiveHoldCount,resource.dataClass==="personal"?1:0);
 }
 const unmatchedId="privacy-hold-unmatched-"+randomUUID();
 const unmatched={...holdInput,holdId:unmatchedId,scope:{scope:{case:"dataClass" as const,value:"credential"}},
   precondition:{idempotencyKey:"privacy-hold-place-"+unmatchedId}};
 assert.equal((await fixtureRpc(dispatch,privacy.placeLegalHold,admin,unmatched)).body.hold?.version,1n);
 const classAndCredential=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body;
 assert.equal(classAndCredential.activeHoldCount,2);
 for(const resource of classAndCredential.resources){
   assert.equal(resource.matchingActiveHoldCount,["personal","credential"].includes(resource.dataClass)?1:0);
 }
 assert.equal((await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{
   holdId:unmatchedId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-hold-release-"+unmatchedId}})).body.hold?.version,2n);
 assert.deepEqual((await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{
   holdId:classHoldId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-hold-release-"+classHoldId}})).body.hold?.scope?.scope,classScope.scope);
 assert.equal((await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body.activeLegalHold,false);
 const erasureWithoutHold=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:erasureCaseId})).body;
 const unheldContact=erasureWithoutHold.resources.find(r=>r.resourceId===r4Contact);
 assert.equal(unheldContact?.proposedAction,4);
 assert.equal(unheldContact?.retentionAction,4);
 assert.equal(unheldContact?.retentionReasonCode,"proposed_action_only");
 assert.equal(erasureWithoutHold.complete,false);
 const historical=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{captureId})).body.capture;
 assert.deepEqual(historical,captured.body.capture,"Historical evidence must not change after hold release");
 assert.equal(historical?.preview?.resources.find(r=>r.resourceId===r4Contact)?.retentionAction,1);
 const beforeChangedScopeComparison=await sql("SELECT COUNT(*) AS n FROM crm_audit");
 const changedCapture=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   captureId,compareCurrent:true})).body;
 assert.deepEqual(changedCapture.capture,captured.body.capture);
 assert.equal(changedCapture.comparison?.unchanged,false);
 assert.equal(changedCapture.comparison?.legalHoldsChanged,true);
 assert.equal(changedCapture.comparison?.executionAuthorized,false);
 assert.equal(changedCapture.comparison?.scopeSnapshotCandidateId,undefined);
 assert.equal(changedCapture.comparison?.scopeSnapshotCompletenessDigest.length,0);
 assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,admin,{
   ...finalInput,captureId:"privacy-stale-"+randomUUID(),
   precondition:{idempotencyKey:"privacy-stale-"+randomUUID()},
 })).body.code,"failed_precondition");
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),beforeChangedScopeComparison);
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:erasureCaseId})).body.privacyCase?.version,3n);
 assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:r4Contact})).body.contactPoint?.contactPointId,r4Contact);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",classHoldId))[0]?.n,2);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",holdId))[0]?.n,2);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",secondHoldId))[0]?.n,2);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-legal-hold",result:"PASS",place_release:true,
   tenant_isolation:true,viewer_denied:true,cas:true,replay:true,active_merge_denied:true,scope_advisory:true,
   canonical_reason:true,audit_failure_atomic:true,independent_active_holds:true,paged_read_only:true,payload_conflict:true,scoped_hold:true,resource_hold_matching:true}));
 const mergeId="privacy-lineage-op-"+randomUUID();
 const lineage=await fixtureRpc(dispatch,IdentityResolutionService.method.mergeParty,admin,{
   operationId:mergeId,sourcePartyId:relatedParty,sourcePartyVersion:1n,
   survivorPartyId:pagingPersonId,survivorPartyVersion:1n,reason:"manual_identity_review",
   precondition:{idempotencyKey:"privacy-lineage-merge-"+randomUUID()}});
 assert.equal(lineage.body.operation?.active,true);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_identity_merge_original_references WHERE tenant=? AND operation_id=? AND resource_kind='legal_hold' AND record_key=? AND observed_version=2","tenant-a",mergeId,holdId))[0]?.n,1);
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId}))
   .body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,ownProof))
   .body.code,"failed_precondition");
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:ownCaseId}))
   .body.privacyCase?.version,3n);
 await fixtureRpc(dispatch,IdentityResolutionService.method.unmergeParty,admin,{
   operationId:mergeId,sourcePartyVersion:1n,survivorPartyVersion:1n,reason:"incorrect_merge",
   precondition:{expectedVersion:1n,idempotencyKey:"privacy-lineage-undo-"+randomUUID()}});
 const afterUndo=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId})).body;
 assert.equal(afterUndo.complete,false);
 assert.deepEqual(afterUndo.resources.filter(x=>x.ownerModuleId!=="crm.identity-resolution"),
   preview.body.resources.filter(x=>x.ownerModuleId!=="crm.identity-resolution"),
   "Undo does not widen original signed subject scope");
 const retainedLineage=afterUndo.resources.filter(x=>x.ownerModuleId==="crm.identity-resolution");
 assert.equal(retainedLineage.length,scopedIdentity.length+1);
 assert.ok(retainedLineage.some(x=>x.resourceId===mergeId&&x.resourceVersion===2n&&
   x.evidenceClass==="immutable_required_evidence"&&
   x.retentionPolicyId==="crm.identity_resolution.merge_lineage"));
 assert.ok(!afterUndo.resources.some(x=>x.resourceId===relatedParty),
   "No counterparty identifier disclosed after unmerge");
 const beforeLineageCompare=await sql("SELECT COUNT(*) AS n FROM crm_audit");
 const lineageCompare=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
   captureId,compareCurrent:true})).body;
 assert.deepEqual(lineageCompare.capture,captured.body.capture);
 assert.equal(lineageCompare.comparison?.unchanged,false);
 assert.equal(lineageCompare.comparison?.addedResources,1);
 assert.ok(lineageCompare.comparison?.changedOwnerModuleIds.includes("crm.identity-resolution"));
 assert.equal(lineageCompare.comparison?.executionAuthorized,false);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),beforeLineageCompare);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-scope-comparison",result:"PASS",
   exact_capture:true,read_only:true,hold_change:true,new_lineage:true,tenant_isolation:true,execution_authorized:false}));
 const r4Cancelled=await fixtureRpc(dispatch,privacy.cancelPrivacyCase,admin,{
   caseId:ownCaseId,
   precondition:{expectedVersion:3n,idempotencyKey:"r4-privacy-cancel-after-verify"}
 });
 assert.equal(r4Cancelled.status,200,formatRpcFailure(r4Cancelled));
 assert.equal(r4Cancelled.body.privacyCase?.status,15);
 assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:ownCaseId}))
   .body.code,"failed_precondition","Cancelled case cannot drive export preview");
 assert.equal(r4Cancelled.body.privacyCase?.subjectVerified,true,
   "Cancelling an authenticated case retains its original verified binding");
 assert.deepEqual((await sql("SELECT action,actor,request_id FROM crm_audit "+
   "WHERE tenant_id='tenant-a' AND subject_id='"+ownCaseId+"' ORDER BY rowid")).map(row=>row.action),
   ["customer_privacy.create","customer_privacy.submit",
     "customer_privacy.subject.verify_own","customer_privacy.cancel"]);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_case_receipts "+
   "WHERE tenant='tenant-a' AND key='r4-privacy-verify-"+ownCaseId+"'"))[0]?.n,1);

 // Audit insertion failure must roll back the new state, receipt and actor
 // together, through the SAME D1 trigger as all other Privacy transitions.
 const failProofId="privacy-own-failure-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:failProofId,kind:1,
   precondition:{idempotencyKey:"r4-privacy-fail-create-"+failProofId}})).status,200);
 assert.equal((await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:failProofId,
   precondition:{expectedVersion:1n,idempotencyKey:"r4-privacy-fail-submit-"+failProofId}
 })).status,200);
 const failVerification={
   caseId:failProofId,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"r4-privacy-fail-verify-"+failProofId}};
 await sql("CREATE TRIGGER fixture_r4_privacy_audit_fail BEFORE INSERT ON crm_audit "+
   "WHEN NEW.subject_id='"+failProofId+"' AND NEW.action='customer_privacy.subject.verify_own' "+
   "BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try {
   assertUnconfirmed(await fixtureRpcError(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,failVerification),"PRIVACY_CASE_WRITE_UNCONFIRMED");
   assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:failProofId}))
     .body.privacyCase?.subjectVerified,false);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_case_receipts "+
     "WHERE tenant='tenant-a' AND key='r4-privacy-fail-verify-"+failProofId+"'"))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_r4_privacy_audit_fail");}
 assert.equal((await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,failVerification)).status,200,
   "Retry after atomic rollback must commit exactly once");
 // Execute only the connected communication control of a verified restriction
 // case. No caller-supplied Party, no full-case completion and no foreign effect.
 const executionCaseId="privacy-restrict-case-"+randomUUID();
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:executionCaseId,kind:3,precondition:{idempotencyKey:"create-"+executionCaseId}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:executionCaseId,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+executionCaseId}});
 const executionId="privacy-restrict-"+randomUUID();
 const execution={restrictionId:executionId,privacyCaseId:executionCaseId,
   expectedPrivacyCaseVersion:3n,precondition:{idempotencyKey:"execute-"+executionId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,execution)).body.code,"aborted");
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:executionCaseId,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"verify-"+executionCaseId}});
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,viewer,execution)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,tenantB,execution)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{...execution,partyId:id})).body.code,"invalid_argument");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{...execution,expectedPrivacyCaseVersion:2n})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{...execution,privacyCaseId:failProofId})).body.code,"failed_precondition");
 await sql("CREATE TRIGGER fixture_case_restriction_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+executionId+"' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try {
   assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,execution)).body.code,"unavailable");
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_communication_restrictions WHERE tenant=? AND id=?","tenant-a",executionId))[0]?.n,0);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_restriction_receipts WHERE tenant=? AND key=?","tenant-a",execution.precondition.idempotencyKey))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_case_restriction_fail");}
 const executed=await fixtureRpc(dispatch,privacy.placeCommunicationRestriction,admin,execution);
 assert.equal(executed.body.restriction?.partyId,pagingPersonId);
 assert.equal(executed.body.restriction?.status,"active");
 assert.equal((await fixtureRpc(dispatch,privacy.placeCommunicationRestriction,admin,execution)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{...execution,expectedPrivacyCaseVersion:4n})).body.code,"aborted");
 const linked=await sql("SELECT party_id,privacy_case_id,privacy_case_version FROM crm_privacy_communication_restrictions WHERE tenant=? AND id=?","tenant-a",executionId);
 assert.deepEqual(linked,[{party_id:pagingPersonId,privacy_case_id:executionCaseId,privacy_case_version:3}]);
 const caseFilter={privacyCaseId:executionCaseId,page:{pageSize:1}};
 const linkedHistory=(await fixtureRpc(dispatch,privacy.listCommunicationRestrictions,viewer,caseFilter)).body;
 assert.deepEqual(linkedHistory.restrictions.map(r=>r.restrictionId),[executionId]);
 assert.equal((await fixtureRpcError(dispatch,privacy.listCommunicationRestrictions,tenantB,caseFilter)).body.code,"not_found");
 const recovered=(await fixtureRpc(dispatch,privacy.getCommunicationRestriction,admin,{
   restrictionId:executionId,receiptIdempotencyKey:execution.precondition.idempotencyKey})).body.confirmedMutation;
 assert.equal(recovered?.originalRequestId,executed.body.receipt?.originalRequestId);
 assert.equal(recovered?.resourceVersion,1n);
 const duplicate={...execution,restrictionId:"duplicate-"+randomUUID(),precondition:{idempotencyKey:"duplicate-"+randomUUID()}};
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,duplicate)).body.code,"aborted");
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:executionCaseId})).body.privacyCase?.status,3);
 await fixtureRpc(dispatch,privacy.releaseCommunicationRestriction,admin,{
   restrictionId:executionId,precondition:{expectedVersion:1n,idempotencyKey:"release-"+executionId}});
 assert.equal((await fixtureRpc(dispatch,privacy.listCommunicationRestrictions,admin,caseFilter)).body.restrictions[0]?.status,"released");
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=?","tenant-a",executionId))[0]?.n,2);
 console.log(JSON.stringify({event:"crm.native-w8-case-communication-execution",result:"PASS",case_cas:true,atomic_audit:true,
   tenant_isolation:true,immutable_case_link:true,receipt_recovery:true,full_case_completed:false}));
 const verifiedCases=await listForSubject(pagingPersonId,viewer);
 assert.ok(verifiedCases.includes(ownCaseId)&&verifiedCases.includes(failProofId));
 assert.deepEqual(verifiedCases,[...verifiedCases].sort());
 const eraseContactId="privacy-erase-contact-"+randomUUID();
 const eraseCreateInput={contactPointId:eraseContactId,partyId:pagingPersonId,kind:2,
   value:"+12025550123",preferred:false,precondition:{idempotencyKey:"create-"+eraseContactId}};
 const eraseCreated=await fixtureRpc(dispatch,contact.createContactPoint,admin,eraseCreateInput);
 assert.equal(eraseCreated.status,200,formatRpcFailure(eraseCreated));
 const eraseUpdateInput={contactPointId:eraseContactId,value:"+12025550124",status:1,preferred:false,
   precondition:{expectedVersion:1n,idempotencyKey:"update-"+eraseContactId}};
 const eraseUpdated=await fixtureRpc(dispatch,contact.updateContactPoint,admin,eraseUpdateInput);
 assert.equal(eraseUpdated.status,200,formatRpcFailure(eraseUpdated));
 const planCaseId="privacy-plan-case-"+randomUUID();
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:planCaseId,kind:4,precondition:{idempotencyKey:"create-"+planCaseId}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:planCaseId,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+planCaseId}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:planCaseId,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"verify-"+planCaseId}});
 const planObservation="privacy-plan-observation-"+randomUUID();
 const planCapture="privacy-plan-discovery-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:planObservation,caseId:planCaseId,expectedCaseVersion:3n,
   precondition:{idempotencyKey:"capture-"+planObservation}})).status,200);
 const discoveryForPlan=await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:planCapture,caseId:planCaseId,expectedCaseVersion:3n,finalizeFromCaptureId:planObservation,
   precondition:{idempotencyKey:"finalize-"+planCapture}});
 assert.equal(discoveryForPlan.status,200,formatRpcFailure(discoveryForPlan));
 const planInput={caseId:planCaseId,discoveryCaptureId:planCapture,jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",
   precondition:{expectedVersion:3n,idempotencyKey:"plan-"+planCaseId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,viewer,planInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,tenantB,planInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   ...planInput,jurisdictionCode:""})).body.code,"invalid_argument");
 assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   ...planInput,discoveryCaptureId:planObservation})).body.code,"failed_precondition");
 await sql("CREATE TRIGGER fixture_plan_audit_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+planCaseId+"' AND NEW.action='customer_privacy.plan.submit_for_approval' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,planInput)).body.code,"unavailable");
   assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:planCaseId})).body.privacyCase?.version,3n);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_action_plans WHERE tenant=? AND case_id=?","tenant-a",planCaseId))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_plan_audit_fail");}
 const planHoldId="privacy-plan-hold-"+randomUUID();
 const planHold={...holdInput,holdId:planHoldId,
   precondition:{idempotencyKey:"privacy-plan-hold-"+planHoldId}};
 assert.equal((await fixtureRpc(dispatch,privacy.placeLegalHold,admin,planHold)).status,200);
 assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,planInput)).body.code,"failed_precondition");
 assert.equal((await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{
   holdId:planHoldId,precondition:{expectedVersion:1n,idempotencyKey:"release-"+planHoldId}})).status,200);
 const submittedPlan=await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,planInput);
 assert.equal(submittedPlan.status,200,formatRpcFailure(submittedPlan));
 assert.equal(submittedPlan.body.privacyCase?.status,7);
 assert.equal(submittedPlan.body.privacyCase?.version,6n);
 assert.equal(submittedPlan.body.privacyCase?.scopeSnapshotId,discoveryForPlan.body.capture?.discoverySnapshotId);
 assert.match(submittedPlan.body.privacyCase?.actionPlanId??"",/^privacy-action-plan-/);
 assert.equal((await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,planInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpcError(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   ...planInput,jurisdictionCode:"US"})).body.code,"aborted");
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{
   caseId:planCaseId,receiptIdempotencyKey:planInput.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,6n);
 assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:r4Contact})).body.contactPoint?.contactPointId,r4Contact);
 const beforePlanRead=await sql("SELECT COUNT(*) AS n FROM crm_audit");
 const planRead=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body;
 assert.equal(planRead.privacyCase?.version,6n);
 assert.equal(planRead.planDigest.length,32);
 assert.equal(planRead.retentionDigest.length,32);
 assert.equal(planRead.jurisdictionCode,"EU");
 assert.equal(planRead.policyAuthorityReference,"fixture-policy-authority");
 assert.ok(planRead.plannedActions.reduce((sum,row)=>sum+row.resourceCount,0)>0);
 assert.equal(planRead.executionAuthorized,false);
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,viewer,{caseId:planCaseId})).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,tenantB,{caseId:planCaseId})).body.code,"not_found");
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit"),beforePlanRead);
 const approveInput={caseId:planCaseId,planId:submittedPlan.body.privacyCase?.actionPlanId??"",
   planDigest:planRead.planDigest,precondition:{expectedVersion:6n,idempotencyKey:"approve-"+planCaseId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,viewer,approveInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,tenantB,approveInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,knownService,approveInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,admin,{
   ...approveInput,planDigest:new Uint8Array(32)})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,admin,{
   ...approveInput,precondition:{...approveInput.precondition,expectedVersion:5n}})).body.code,"aborted");
 const approvalHoldId="privacy-approval-hold-"+randomUUID();
 await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{...holdInput,holdId:approvalHoldId,
   precondition:{idempotencyKey:"place-"+approvalHoldId}});
 assert.equal((await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,admin,approveInput)).body.code,"failed_precondition");
 await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{holdId:approvalHoldId,
   precondition:{expectedVersion:1n,idempotencyKey:"release-"+approvalHoldId}});
 await sql("CREATE TRIGGER fixture_approval_audit_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+planCaseId+"' AND NEW.action='customer_privacy.case.approve' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try{
   assertUnconfirmed(await fixtureRpcError(dispatch,privacy.approvePrivacyPlan,admin,approveInput),"PRIVACY_CASE_WRITE_UNCONFIRMED");
   assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:planCaseId})).body.privacyCase?.version,6n);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_plan_approvals WHERE tenant=? AND case_id=?","tenant-a",planCaseId))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_approval_audit_fail");}
 const approved=await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,approveInput);
 assert.equal(approved.status,200,formatRpcFailure(approved));
 assert.equal(approved.body.privacyCase?.status,6);
 assert.equal(approved.body.privacyCase?.version,7n);
 assert.equal((await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,approveInput)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{
   caseId:planCaseId,receiptIdempotencyKey:approveInput.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,7n);
 const approvedRead=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body;
 assert.equal(approvedRead.executionAuthorized,false);
 assert.equal(approvedRead.approvalRetentionDigest.length,32);
 assert.ok((approvedRead.approvedAtUnixNanos??0n)>0n);
 assert.deepEqual(approvedRead.planDigest,planRead.planDigest);
 assert.deepEqual(approvedRead.retentionActions,planRead.retentionActions);
 assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:r4Contact})).body.contactPoint?.contactPointId,r4Contact);
 // An approved erasure plan cannot authorize a communication restriction.
 const wrongKindRestriction={restrictionId:"restriction-wrong-kind-"+randomUUID(),
   privacyCaseId:planCaseId,expectedPrivacyCaseVersion:7n,
   approvedPlanId:approveInput.planId,approvedPlanDigest:planRead.planDigest,
   precondition:{idempotencyKey:"restriction-wrong-kind-"+randomUUID()}};
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,wrongKindRestriction)).body.code,"failed_precondition");
 // Positive approved restriction: existing consent owner observes the
 // exact deny effect, including on an otherwise permitted communication.
 const planGrantId="privacy-plan-grant-"+randomUUID();
 const grantForPlan=await fixtureRpc(dispatch,consent.grantVerifiedEmailConsent,admin,{
   authorizationId:planGrantId,partyId:pagingPersonId,contactPointId:r4Contact,
   purpose:"privacy.plan.restriction",jurisdiction:"eu",precondition:{idempotencyKey:"grant-"+planGrantId}});
 assert.equal(grantForPlan.status,200,formatRpcFailure(grantForPlan));
 const consentInput={partyId:pagingPersonId,contactPointId:r4Contact,purpose:"privacy.plan.restriction",channel:1};
 assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,admin,consentInput)).body.allowed,true);
 const restrictionObservation="restriction-observation-"+randomUUID();
 const restrictionDiscovery="restriction-discovery-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:restrictionObservation,caseId:executionCaseId,expectedCaseVersion:3n,
   precondition:{idempotencyKey:"capture-"+restrictionObservation}})).status,200);
 const discoveredRestriction=await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:restrictionDiscovery,caseId:executionCaseId,expectedCaseVersion:3n,
   finalizeFromCaptureId:restrictionObservation,precondition:{idempotencyKey:"finalize-"+restrictionDiscovery}});
 assert.equal(discoveredRestriction.status,200,formatRpcFailure(discoveredRestriction));
 const restrictionPlan=await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:executionCaseId,discoveryCaptureId:restrictionDiscovery,jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",
   precondition:{expectedVersion:3n,idempotencyKey:"plan-"+executionCaseId}});
 assert.equal(restrictionPlan.status,200,formatRpcFailure(restrictionPlan));
 const restrictionReview=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:executionCaseId})).body;
 const approvedEffectId="approved-restriction-"+randomUUID();
 const effectInput={restrictionId:approvedEffectId,privacyCaseId:executionCaseId,expectedPrivacyCaseVersion:7n,
   approvedPlanId:restrictionPlan.body.privacyCase?.actionPlanId??"",approvedPlanDigest:restrictionReview.planDigest,
   precondition:{idempotencyKey:"effect-"+approvedEffectId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{
   ...effectInput,expectedPrivacyCaseVersion:6n})).body.code,"failed_precondition");
 const restrictionApproval=await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:executionCaseId,planId:effectInput.approvedPlanId,planDigest:effectInput.approvedPlanDigest,
   precondition:{expectedVersion:6n,idempotencyKey:"approve-"+executionCaseId}});
 assert.equal(restrictionApproval.status,200,formatRpcFailure(restrictionApproval));
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,viewer,effectInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,tenantB,effectInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,knownService,effectInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{
   ...effectInput,approvedPlanDigest:new Uint8Array(32)})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,{
   restrictionId:effectInput.restrictionId,privacyCaseId:effectInput.privacyCaseId,
   expectedPrivacyCaseVersion:effectInput.expectedPrivacyCaseVersion,precondition:effectInput.precondition})).body.code,"failed_precondition");
 const effectHoldId="privacy-effect-hold-"+randomUUID();
 await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{...holdInput,holdId:effectHoldId,
   precondition:{idempotencyKey:"place-"+effectHoldId}});
 assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,effectInput)).body.code,"failed_precondition");
 await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{holdId:effectHoldId,
   precondition:{expectedVersion:1n,idempotencyKey:"release-"+effectHoldId}});
 await sql("CREATE TRIGGER fixture_approved_effect_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+approvedEffectId+"' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.placeCommunicationRestriction,admin,effectInput)).body.code,"unavailable");
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_communication_restrictions WHERE tenant=? AND id=?","tenant-a",approvedEffectId))[0]?.n,0);
   assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,admin,consentInput)).body.allowed,true);
 }finally{await sql("DROP TRIGGER fixture_approved_effect_fail");}
 const approvedEffect=await fixtureRpc(dispatch,privacy.placeCommunicationRestriction,admin,effectInput);
 assert.equal(approvedEffect.status,200,formatRpcFailure(approvedEffect));
 assert.equal(approvedEffect.body.restriction?.status,"active");
 assert.equal((await fixtureRpc(dispatch,privacy.placeCommunicationRestriction,admin,effectInput)).body.receipt?.replayed,true);
 assert.deepEqual(await sql("SELECT approved_plan_id,privacy_case_version FROM crm_privacy_communication_restrictions WHERE tenant=? AND id=?","tenant-a",approvedEffectId),
   [{approved_plan_id:effectInput.approvedPlanId,privacy_case_version:7}]);
 const denied=(await fixtureRpc(dispatch,consent.evaluateConsent,admin,consentInput)).body;
 assert.equal(denied.allowed,false);
 assert.equal(denied.blockingRestrictionId,approvedEffectId);
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:executionCaseId})).body.privacyCase?.status,6,
   "A real communication deny is not completion of the full processing restriction");
 assert.equal((await fixtureRpc(dispatch,privacy.getCommunicationRestriction,admin,{
   restrictionId:approvedEffectId,receiptIdempotencyKey:effectInput.precondition.idempotencyKey})).body.confirmedMutation?.resourceVersion,1n);
 await fixtureRpc(dispatch,privacy.releaseCommunicationRestriction,admin,{restrictionId:approvedEffectId,
   precondition:{expectedVersion:1n,idempotencyKey:"release-"+approvedEffectId}});
 assert.equal((await fixtureRpc(dispatch,consent.evaluateConsent,admin,consentInput)).body.allowed,true);
 // Approved Access and Portability each reuse the actual CSV owner.
 // These are single Party items, never completion of the full manifest.
 const savedDisclosureFiles:string[]=[];
 for(const disclosureKind of [PrivacyCaseKind.ACCESS,PrivacyCaseKind.PORTABILITY_EXPORT]){
 const accessCaseId="privacy-approved-disclosure-"+randomUUID();
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:accessCaseId,kind:disclosureKind,precondition:{idempotencyKey:"create-"+accessCaseId}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:accessCaseId,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+accessCaseId}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:accessCaseId,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"verify-"+accessCaseId}});
 const accessObservation="access-observation-"+randomUUID();
 const accessDiscovery="access-discovery-"+randomUUID();
 assert.equal((await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:accessObservation,caseId:accessCaseId,expectedCaseVersion:3n,
   precondition:{idempotencyKey:"capture-"+accessObservation}})).status,200);
 const accessDiscovered=await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:accessDiscovery,caseId:accessCaseId,expectedCaseVersion:3n,finalizeFromCaptureId:accessObservation,
   precondition:{idempotencyKey:"finalize-"+accessDiscovery}});
 assert.equal(accessDiscovered.status,200,formatRpcFailure(accessDiscovered));
 const accessPlan=await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:accessCaseId,discoveryCaptureId:accessDiscovery,jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",
   precondition:{expectedVersion:3n,idempotencyKey:"plan-"+accessCaseId}});
 assert.equal(accessPlan.status,200,formatRpcFailure(accessPlan));
 const accessReview=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:accessCaseId})).body;
 const contactDisclosureInput={caseId:accessCaseId,contactDisclosure:{
   contactPointId:r4Contact,expectedCaseVersion:7n,planDigest:accessReview.planDigest}};
 assert.equal(accessReview.contactDisclosureTargets.length,0);
 assert.equal(accessReview.contactDisclosure,undefined);
 const consentDisclosureInput={caseId:accessCaseId,consentDisclosure:{
   authorizationId:planGrantId,expectedCaseVersion:7n,planDigest:accessReview.planDigest}};
 assert.equal(accessReview.consentDisclosureTargets.length,0);
 assert.equal(accessReview.consentDisclosure,undefined);
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...consentDisclosureInput,consentDisclosure:{...consentDisclosureInput.consentDisclosure,expectedCaseVersion:6n}})).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...contactDisclosureInput,contactDisclosure:{...contactDisclosureInput.contactDisclosure,expectedCaseVersion:6n}})).body.code,"failed_precondition");
 const bundleInput={caseId:accessCaseId,disclosureBundle:{expectedCaseVersion:7n,planDigest:accessReview.planDigest}};
 assert.equal(accessReview.disclosureBundle,undefined);
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...bundleInput,disclosureBundle:{...bundleInput.disclosureBundle,expectedCaseVersion:6n}})).body.code,"failed_precondition");
 const exportMethods=CustomerDataExportService.method;
 const approvedExportId="approved-party-export-"+randomUUID();
 const accessExportInput={exportJobId:approvedExportId,kindFilter:PartyExportKind.PERSON,maximumResources:1,
   privacyCaseId:accessCaseId,expectedPrivacyCaseVersion:7n,approvedPrivacyPlanDigest:accessReview.planDigest,
   precondition:{idempotencyKey:"export-"+approvedExportId}};
 assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,admin,{
   ...accessExportInput,expectedPrivacyCaseVersion:6n})).body.code,"failed_precondition");
 const accessApproved=await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:accessCaseId,planId:accessPlan.body.privacyCase?.actionPlanId??"",planDigest:accessReview.planDigest,
   precondition:{expectedVersion:6n,idempotencyKey:"approve-"+accessCaseId}});
 assert.equal(accessApproved.status,200,formatRpcFailure(accessApproved));
 const disclosurePlan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:accessCaseId})).body;
 assert.equal(disclosurePlan.contactDisclosure,undefined);
 assert.ok(disclosurePlan.contactDisclosureTargets.some(target=>target.contactPointId===r4Contact&&target.sourceVersion===2n));
 assert.ok(!disclosurePlan.contactDisclosureTargets.some(target=>target.contactPointId===r3Contact));
 const beforeContactDisclosure=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
 const contactDisclosure=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,contactDisclosureInput)).body.contactDisclosure;
 const originalContact=(await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:r4Contact})).body.contactPoint;
 assert.ok(contactDisclosure);
 assert.equal(contactDisclosure.caseId,accessCaseId);
 assert.equal(contactDisclosure.caseVersion,7n);
 assert.equal(contactDisclosure.manifestDigest.length,32);
 assert.equal(contactDisclosure.planItemDigest.length,32);
 assert.deepEqual(contactDisclosure.contactPoint,originalContact);
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,viewer,contactDisclosureInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,tenantB,contactDisclosureInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,knownService,contactDisclosureInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...contactDisclosureInput,contactDisclosure:{...contactDisclosureInput.contactDisclosure,contactPointId:r3Contact}})).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...contactDisclosureInput,contactDisclosure:{...contactDisclosureInput.contactDisclosure,planDigest:new Uint8Array(32)}})).body.code,"aborted");
 assert.equal(disclosurePlan.consentDisclosure,undefined);
 assert.ok(disclosurePlan.consentDisclosureTargets.some(target=>target.authorizationId===planGrantId&&target.sourceVersion===1n));
 const consentDisclosure=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,consentDisclosureInput)).body.consentDisclosure;
 const originalConsent=(await fixtureRpc(dispatch,consent.getConsentAuthorization,admin,{authorizationId:planGrantId})).body.authorization;
 assert.ok(consentDisclosure&&originalConsent);
 assert.equal(consentDisclosure.caseId,accessCaseId);
 assert.equal(consentDisclosure.caseVersion,7n);
 assert.equal(consentDisclosure.manifestId,contactDisclosure.manifestId);
 assert.deepEqual(consentDisclosure.manifestDigest,contactDisclosure.manifestDigest);
 assert.equal(consentDisclosure.planItemDigest.length,32);
 assert.deepEqual(consentDisclosure.authorization,originalConsent);
 for(const actor of [viewer,knownService]){
   assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,actor,consentDisclosureInput)).body.code,"permission_denied");
 }
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,tenantB,consentDisclosureInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...consentDisclosureInput,consentDisclosure:{...consentDisclosureInput.consentDisclosure,authorizationId:"missing-consent"}})).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...consentDisclosureInput,consentDisclosure:{...consentDisclosureInput.consentDisclosure,planDigest:new Uint8Array(32)}})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...consentDisclosureInput,contactDisclosure:contactDisclosureInput.contactDisclosure})).body.code,"invalid_argument");
 const bundle=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,bundleInput)).body.disclosureBundle;
 assert.ok(bundle?.party);
 const originalParty=(await fixtureRpc(dispatch,PartyService.method.getParty,admin,{partyId:pagingPersonId})).body.party;
 assert.deepEqual(bundle.party,originalParty);
 assert.equal(bundle.manifestId,contactDisclosure.manifestId);
 assert.deepEqual(bundle.manifestDigest,contactDisclosure.manifestDigest);
 assert.deepEqual(bundle.planDigest,accessReview.planDigest);
 assert.deepEqual(bundle.approvalRetentionDigest,disclosurePlan.approvalRetentionDigest);
 assert.deepEqual(bundle.contactPoints.find(point=>point.contactPointId===r4Contact),originalContact);
 assert.deepEqual(bundle.authorizations.find(item=>item.authorizationId===planGrantId),originalConsent);
 assert.ok(bundle.contactPoints.every(point=>point.partyId===pagingPersonId&&point.contactPointId!==r3Contact));
 assert.ok(bundle.authorizations.every(item=>item.partyId===pagingPersonId));
 assert.deepEqual(bundle.contactPoints.map(point=>point.contactPointId).sort(),
   disclosurePlan.contactDisclosureTargets.map(item=>item.contactPointId).sort());
 assert.deepEqual(bundle.authorizations.map(item=>item.authorizationId).sort(),
   disclosurePlan.consentDisclosureTargets.map(item=>item.authorizationId).sort());
 const accountProjection=bundle.accountAssociations.find(item=>item.accountId===ownAccountId);
 const originalAccount=(await fixtureRpc(dispatch,AccountService.method.getAccount,admin,{accountId:ownAccountId})).body.account;
 assert.ok(accountProjection&&originalAccount);
 assert.equal(accountProjection.sourceVersion,originalAccount.version);
 assert.equal(accountProjection.status,originalAccount.status);
 assert.deepEqual(accountProjection.association,originalAccount.parties.find(item=>item.partyId===pagingPersonId));
 assert.ok(!JSON.stringify(accountProjection,(_,v)=>typeof v==="bigint"?v.toString():v).includes(originalAccount.name));
 const relationshipProjection=bundle.relationships.find(item=>item.relationshipId===ownRelationshipId);
 const originalRelationship=(await fixtureRpc(dispatch,PartyRelationshipService.method.getPartyRelationship,admin,{
   relationshipId:ownRelationshipId})).body.relationship;
 assert.ok(relationshipProjection&&originalRelationship);
 assert.equal(relationshipProjection.sourceVersion,originalRelationship.version);
 assert.equal(relationshipProjection.subjectIsFrom,false);
 assert.equal(relationshipProjection.subjectRole,originalRelationship.type?.toRole);
 assert.equal(relationshipProjection.relationshipTypeCode,originalRelationship.type?.code);
 assert.equal(relationshipProjection.directionality,originalRelationship.type?.directionality);
 assert.equal(relationshipProjection.status,originalRelationship.status);
 assert.ok(!Object.hasOwn(relationshipProjection,"fromPartyId")&&!Object.hasOwn(relationshipProjection,"toPartyId"));
 assert.ok(bundle.accountAssociations.every(item=>item.association?.partyId===pagingPersonId));
 assert.equal(bundle.disclosedItemCount,1+bundle.contactPoints.length+bundle.authorizations.length+
   bundle.accountAssociations.length+bundle.relationships.length+bundle.identityMerges.length+
   bundle.qualityJobs.length+bundle.qualityInputs.length+bundle.qualityOutcomes.length+
   bundle.qualityResults.length+bundle.qualityFindings.length+bundle.qualityObservations.length+
   bundle.enrichmentRequests.length+bundle.enrichmentRequestHistory.length+bundle.importRows.length+
   bundle.enrichmentResponses.length+bundle.enrichmentSuggestions.length+bundle.enrichmentReviews.length+bundle.enrichmentApplications.length);
 assert.ok(bundle.identityMerges.every(item=>!Object.hasOwn(item,"sourcePartyId")&&!Object.hasOwn(item,"survivorPartyId")));
 assert.ok(bundle.qualityJobs.every(item=>item.partyId===pagingPersonId));
 assert.ok(bundle.qualityResults.every(item=>item.partyId===pagingPersonId));
 assert.ok(bundle.qualityFindings.every(item=>item.partyId===pagingPersonId&&item.assignedActorId===undefined&&item.waiverReason===undefined));
 assert.ok(bundle.qualityObservations.every(item=>item.partyId===pagingPersonId));
 assert.ok(bundle.enrichmentRequests.every(item=>item.partyId===pagingPersonId));
 const qualityInventory=await sql("SELECT COUNT(*) AS n FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=?","tenant-a",pagingPersonId);
 assert.equal(bundle.qualityJobs.length,Number(qualityInventory[0]?.n));
 const identityInventory=await sql("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant=? AND (source_party=? OR survivor_party=?) AND status<>'active'","tenant-a",pagingPersonId,pagingPersonId);
 assert.equal(bundle.identityMerges.length,Number(identityInventory[0]?.n));
 const enrichmentInventory=await sql("SELECT COUNT(*) AS n FROM crm_enrichment_requests WHERE tenant=? AND party_id=?","tenant-a",pagingPersonId);
 assert.equal(bundle.enrichmentRequests.length,Number(enrichmentInventory[0]?.n));
 assert.equal(bundle.manifestItemCount,bundle.disclosedItemCount+bundle.unresolvedItems.length);
 assert.equal(bundle.manifestPayloadComplete,bundle.unresolvedItems.length===0);
 assert.ok(bundle.unresolvedItems.every(item=>item.planItemDigest.length===32));
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,viewer,bundleInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,tenantB,bundleInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,knownService,bundleInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{
   ...bundleInput,contactDisclosure:contactDisclosureInput.contactDisclosure})).body.code,"invalid_argument");
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),beforeContactDisclosure);
 assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,admin,{
   ...accessExportInput,approvedPrivacyPlanDigest:new Uint8Array(32)})).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,admin,{
   exportJobId:accessExportInput.exportJobId,kindFilter:accessExportInput.kindFilter,
   maximumResources:accessExportInput.maximumResources,privacyCaseId:accessExportInput.privacyCaseId,
   expectedPrivacyCaseVersion:accessExportInput.expectedPrivacyCaseVersion,
   precondition:accessExportInput.precondition})).body.code,"invalid_argument");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,viewer,accessExportInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,tenantB,accessExportInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,knownService,accessExportInput)).body.code,"permission_denied");
 const approvedExport=await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,accessExportInput);
 assert.equal(approvedExport.status,200,formatRpcFailure(approvedExport));
 assert.equal(approvedExport.body.exportJob?.privacySubjectPartyId,pagingPersonId);
 assert.equal((await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,accessExportInput)).body.receipt?.replayed,true);
 const exportExecuteInput={exportJobId:approvedExportId,expectedVersion:approvedExport.body.exportJob!.version,
   precondition:{idempotencyKey:"execute-"+approvedExportId}};
 const exportHoldId="approved-export-hold-"+randomUUID();
 await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{...holdInput,holdId:exportHoldId,
   precondition:{idempotencyKey:"place-"+exportHoldId}});
 assert.equal((await fixtureRpcError(dispatch,exportMethods.startPartyExportExecution,admin,exportExecuteInput)).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,contactDisclosureInput)).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,consentDisclosureInput)).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,bundleInput)).body.code,"failed_precondition");
 await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{holdId:exportHoldId,
   precondition:{expectedVersion:1n,idempotencyKey:"release-"+exportHoldId}});
 const exportExecuted=await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,exportExecuteInput);
 assert.equal(exportExecuted.status,200,formatRpcFailure(exportExecuted));
 assert.equal(exportExecuted.body.exportJob?.status,PartyExportJobStatus.COMPLETED);
 assert.equal(exportExecuted.body.exportJob?.selectedResources,1);
 const selectedExportRows=await sql("SELECT party_id,party_resource_version FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?","tenant-a",approvedExportId);
 assert.equal(selectedExportRows.length,1);
 assert.equal(selectedExportRows[0]?.party_id,pagingPersonId);
 assert.equal(Number(selectedExportRows[0]?.party_resource_version),Number((await sql("SELECT version FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",pagingPersonId))[0]?.version));
 const saveInput={caseId:accessCaseId,planDigest:accessReview.planDigest,
   precondition:{expectedVersion:7n,idempotencyKey:"save-export-"+accessCaseId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.savePrivacyExport,viewer,saveInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.savePrivacyExport,tenantB,saveInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.savePrivacyExport,knownService,saveInput)).body.code,"permission_denied");
 const file=(await fixtureRpc(dispatch,privacy.savePrivacyExport,admin,saveInput)).body;
 savedDisclosureFiles.push(file.fileId);
 assert.equal(file.replayed,false);
 assert.equal(file.receipt?.replayed,false);
 assert.equal(file.receipt?.resourceVersion,1n);
 assert.equal(file.receipt?.originalRequestId,file.receipt?.requestId);
 assert.equal(file.disclosedItemCount,bundle.disclosedItemCount);
 assert.equal(file.unresolvedItemCount,bundle.unresolvedItems.length);
 assert.deepEqual(Buffer.from(file.contentSha256),createHash("sha256").update(file.jsonBytes).digest());
 const payload=decodeFixtureJson(PrivacyDisclosureBundleSchema,Buffer.from(file.jsonBytes).toString("utf8"));
 assert.deepEqual(payload,bundle);
 const savedRows=await sql("SELECT id,file_id,payload,size_bytes,content_sha256 FROM crm_customer_data_privacy_exports WHERE tenant=? AND case_id=?","tenant-a",accessCaseId);
 assert.equal(savedRows.length,1);
 assert.equal(savedRows[0]?.file_id,file.fileId);
 assert.equal(savedRows[0]?.payload,Buffer.from(file.jsonBytes).toString("utf8"));
 assert.equal(Number(savedRows[0]?.size_bytes),file.jsonBytes.length);
 const fileAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_data.export.privacy.save'","tenant-a",file.exportJobId);
 assert.equal(fileAudit[0]?.n,1);
 const replayFile=(await fixtureRpc(dispatch,privacy.savePrivacyExport,admin,saveInput)).body;
 assert.equal(replayFile.replayed,true);
 assert.equal(replayFile.receipt?.replayed,true);
 assert.equal(replayFile.receipt?.originalRequestId,file.receipt?.originalRequestId);
 assert.equal((await fixtureRpcError(dispatch,privacy.savePrivacyExport,admin,{
   ...saveInput,precondition:{...saveInput.precondition,idempotencyKey:"other-"+accessCaseId}})).body.code,"aborted");
 assert.deepEqual(replayFile.jsonBytes,file.jsonBytes);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_data.export.privacy.save'","tenant-a",file.exportJobId),fileAudit);
 const accessBytes:Uint8Array[]=[];
 for(let index=0;index<(exportExecuted.body.exportJob?.chunkCount??0);index++){
   const chunk=await fixtureRpc(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{exportJobId:approvedExportId,chunkIndex:index});
   assert.equal(chunk.status,200,formatRpcFailure(chunk));accessBytes.push(chunk.body.chunkBytes);
 }
 const accessCsv=Buffer.concat(accessBytes.map(bytes=>Buffer.from(bytes))).toString("utf8");
 assert.ok(accessCsv.includes(pagingPersonId)&&!accessCsv.includes(r4Contact));
 assert.equal((await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,exportExecuteInput)).body.receipt?.replayed,true);
 const lateExportHold="late-export-hold-"+randomUUID();
 await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{...holdInput,holdId:lateExportHold,
   precondition:{idempotencyKey:"place-"+lateExportHold}});
 assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{
   exportJobId:approvedExportId,chunkIndex:0})).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.startPartyExportExecution,admin,exportExecuteInput)).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.savePrivacyExport,admin,saveInput)).body.code,"failed_precondition");
 await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{holdId:lateExportHold,
   precondition:{expectedVersion:1n,idempotencyKey:"release-"+lateExportHold}});
 assert.equal((await fixtureRpc(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{
   exportJobId:approvedExportId,chunkIndex:0})).status,200);
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:accessCaseId})).body.privacyCase?.status,6);
 assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,viewer,{exportJobId:approvedExportId,chunkIndex:0})).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,tenantB,{exportJobId:approvedExportId,chunkIndex:0})).body.code,"not_found");
 await fixtureRpc(dispatch,privacy.cancelPrivacyCase,admin,{
   caseId:accessCaseId,precondition:{expectedVersion:7n,idempotencyKey:"cancel-"+accessCaseId}});
 assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{exportJobId:approvedExportId,chunkIndex:0})).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,exportMethods.startPartyExportExecution,admin,exportExecuteInput)).body.code,"aborted");
 const cancelledContactDisclosure=await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,contactDisclosureInput);
 assert.ok(cancelledContactDisclosure.body.code==="failed_precondition"||cancelledContactDisclosure.body.code==="aborted");
 const cancelledConsentDisclosure=await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,consentDisclosureInput);
 assert.ok(cancelledConsentDisclosure.body.code==="failed_precondition"||cancelledConsentDisclosure.body.code==="aborted");
 const cancelledFile=await fixtureRpcError(dispatch,privacy.savePrivacyExport,admin,saveInput);
 assert.ok(cancelledFile.body.code==="failed_precondition"||cancelledFile.body.code==="aborted");
 const cancelledBundle=await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,bundleInput);
 assert.ok(cancelledBundle.body.code==="failed_precondition"||cancelledBundle.body.code==="aborted");
 console.log(JSON.stringify({event:"crm.native-w8-approved-disclosure-bundle",result:"PASS",kind:disclosureKind,
   original_owners:true,exact_versions:true,coverage:true,role_tenant_hold_cancel:true,read_only:true,full_privacy_completed:false}));
 console.log(JSON.stringify({event:"crm.native-w8-approved-consent-disclosure",result:"PASS",kind:disclosureKind,
   original_owner:true,exact_version:true,manifest:true,role_tenant_hold_cancel:true,read_only:true,full_privacy_completed:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-approved-disclosure-kind",result:"PASS",
   case_kind:disclosureKind,original_csv_owner:true,exact_party_version:true,download_revocation:true,
   original_contact_disclosure:true,manifest_item_digest:true,contact_read_only:true,whole_case_completed:false}));
 }
 // A separate fresh erasure plan sees the saved files created after the older plan.
 const fileEraseCase="privacy-file-erase-"+randomUUID();
 await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
   caseId:fileEraseCase,kind:PrivacyCaseKind.ERASURE,precondition:{idempotencyKey:"create-"+fileEraseCase}});
 await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
   caseId:fileEraseCase,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+fileEraseCase}});
 await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
   caseId:fileEraseCase,partyId:pagingPersonId,contactPointId:r4Contact,
   precondition:{expectedVersion:2n,idempotencyKey:"verify-"+fileEraseCase}});
 const fileObservation="file-observation-"+randomUUID(),fileDiscovery="file-discovery-"+randomUUID();
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:fileObservation,caseId:fileEraseCase,expectedCaseVersion:3n,
   precondition:{idempotencyKey:"capture-"+fileObservation}});
 await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
   captureId:fileDiscovery,caseId:fileEraseCase,expectedCaseVersion:3n,finalizeFromCaptureId:fileObservation,
   precondition:{idempotencyKey:"finalize-"+fileDiscovery}});
 const filePlan=await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
   caseId:fileEraseCase,discoveryCaptureId:fileDiscovery,jurisdictionCode:"EU",
   policyAuthorityReference:"fixture-policy-authority",
   precondition:{expectedVersion:3n,idempotencyKey:"plan-"+fileEraseCase}});
 const filePlanRead=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:fileEraseCase})).body;
 assert.equal(filePlanRead.exportErasureTargets.length,0);
 await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
   caseId:fileEraseCase,planId:filePlan.body.privacyCase?.actionPlanId??"",planDigest:filePlanRead.planDigest,
   precondition:{expectedVersion:6n,idempotencyKey:"approve-"+fileEraseCase}});
 const fileTargets=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:fileEraseCase})).body.exportErasureTargets;
 assert.equal(savedDisclosureFiles.length,2);
 for(const fileId of savedDisclosureFiles){
   assert.ok(fileTargets.some(target=>target.fileId===fileId&&!target.completed&&target.sourceVersion===1n));
   const eraseFile={caseId:fileEraseCase,fileId,planDigest:filePlanRead.planDigest,
     precondition:{expectedVersion:7n,idempotencyKey:"erase-file-"+fileId}};
   const original=await sql("SELECT file_id,content_sha256,size_bytes,payload,reference_state FROM crm_customer_data_privacy_exports WHERE tenant=? AND file_id=?","tenant-a",fileId);
   assert.equal(original.length,1);
   assert.ok(typeof original[0]?.payload==="string");
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,viewer,eraseFile)).body.code,"permission_denied");
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,tenantB,eraseFile)).body.code,"not_found");
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,knownService,eraseFile)).body.code,"permission_denied");
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,admin,{
     ...eraseFile,planDigest:new Uint8Array(32)})).body.code,"aborted");
   const fileHold="file-erase-hold-"+randomUUID();
   await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{...holdInput,holdId:fileHold,
     precondition:{idempotencyKey:"place-"+fileHold}});
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,admin,eraseFile)).body.code,"failed_precondition");
   await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{holdId:fileHold,
     precondition:{expectedVersion:1n,idempotencyKey:"release-"+fileHold}});
   await sql("CREATE TRIGGER fixture_file_erase_audit_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+fileId+"' AND NEW.action='customer_data.export.privacy.erase' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
   try{
     assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,admin,eraseFile)).body.code,"unavailable");
     assert.deepEqual(await sql("SELECT file_id,content_sha256,size_bytes,payload,reference_state FROM crm_customer_data_privacy_exports WHERE tenant=? AND file_id=?","tenant-a",fileId),original);
   }finally{await sql("DROP TRIGGER fixture_file_erase_audit_fail");}
   const erasedFile=(await fixtureRpc(dispatch,privacy.eraseApprovedPrivacyExport,admin,eraseFile)).body;
   assert.equal(erasedFile.receipt?.resourceVersion,2n);
   assert.equal(erasedFile.receipt?.replayed,false);
   const afterFile=await sql("SELECT file_id,content_sha256,size_bytes,payload,reference_state FROM crm_customer_data_privacy_exports WHERE tenant=? AND file_id=?","tenant-a",fileId);
   assert.deepEqual(afterFile,[{...original[0],payload:null}]);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_customer_data_privacy_export_current WHERE tenant=? AND id IN (SELECT id FROM crm_customer_data_privacy_exports WHERE tenant=? AND file_id=?)","tenant-a","tenant-a",fileId))[0]?.n,0);
   const audit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_data.export.privacy.erase'","tenant-a",fileId);
   assert.equal(audit[0]?.n,1);
   const retry=(await fixtureRpc(dispatch,privacy.eraseApprovedPrivacyExport,admin,eraseFile)).body;
   assert.equal(retry.outcomeId,erasedFile.outcomeId);
   assert.equal(retry.receipt?.replayed,true);
   assert.equal(retry.receipt?.originalRequestId,erasedFile.receipt?.originalRequestId);
   const recovered=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{
     caseId:fileEraseCase,exportErasureReceiptIdempotencyKey:eraseFile.precondition.idempotencyKey})).body;
   assert.equal(recovered.confirmedExportErasure?.resourceVersion,2n);
   assert.ok(recovered.exportErasureTargets.some(target=>target.fileId===fileId&&target.completed&&target.outcomeId===erasedFile.outcomeId));
   assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_data.export.privacy.erase'","tenant-a",fileId),audit);
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedPrivacyExport,admin,{
     ...eraseFile,precondition:{...eraseFile.precondition,idempotencyKey:"different-"+fileId}})).body.code,"aborted");
   await assert.rejects(sql("UPDATE crm_customer_data_privacy_exports SET payload=? WHERE tenant=? AND file_id=?",string(original[0]?.payload),"tenant-a",fileId));
 }
 assert.equal((await fixtureRpcError(dispatch,privacy.cancelPrivacyCase,admin,{
   caseId:fileEraseCase,precondition:{expectedVersion:7n,idempotencyKey:"cancel-"+fileEraseCase}})).body.code,"failed_precondition");
 console.log(JSON.stringify({event:"crm.native-w8-privacy-export-artifact-erasure",result:"PASS",files:savedDisclosureFiles.length,
   payload_removed:true,immutable_evidence:true,audit_rollback:true,role_tenant_hold:true,receipt_recovery:true,whole_case_completed:false}));
 // The approved erasure contains a normal endpoint and the separate ownership proof.
 const eraseTargets=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body.contactErasureTargets;
 assert.ok(eraseTargets.some(target=>target.contactPointId===eraseContactId&&target.sourceVersion===2n&&!target.completed));
 assert.ok(!eraseTargets.some(target=>target.contactPointId===r4Contact));
 const eraseInput={caseId:planCaseId,contactPointId:eraseContactId,planDigest:planRead.planDigest,
   precondition:{expectedVersion:7n,idempotencyKey:"erase-"+eraseContactId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,viewer,eraseInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,tenantB,eraseInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,knownService,eraseInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,admin,{
   ...eraseInput,contactPointId:r4Contact})).body.code,"failed_precondition");
 assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,admin,{
   ...eraseInput,planDigest:new Uint8Array(32)})).body.code,"aborted");
 const redactHoldId="contact-erasure-hold-"+randomUUID();
 await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{...holdInput,holdId:redactHoldId,
   precondition:{idempotencyKey:"place-"+redactHoldId}});
 assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput)).body.code,"failed_precondition");
 await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{holdId:redactHoldId,
   precondition:{expectedVersion:1n,idempotencyKey:"release-"+redactHoldId}});
 const oldReceipts=await sql("SELECT key,digest,state,original_request_id FROM crm_contact_point_receipts WHERE tenant=? AND json_extract(state,'$.contact_point_id')=? ORDER BY key","tenant-a",eraseContactId);
 assert.equal(oldReceipts.length,2);
 await sql("CREATE TRIGGER fixture_contact_redact_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+eraseContactId+"' AND NEW.action='contact_points.privacy.redact' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput)).body.code,"unavailable");
   assert.deepEqual(await sql("SELECT key,digest,state,original_request_id FROM crm_contact_point_receipts WHERE tenant=? AND json_extract(state,'$.contact_point_id')=? ORDER BY key","tenant-a",eraseContactId),oldReceipts);
   assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:eraseContactId})).body.contactPoint?.version,2n);
 }finally{await sql("DROP TRIGGER fixture_contact_redact_fail");}
 await sql("CREATE TRIGGER fixture_contact_history_fail BEFORE UPDATE ON crm_contact_point_receipts WHEN OLD.tenant='tenant-a' AND json_extract(OLD.state,'$.contact_point_id')='"+eraseContactId+"' BEGIN SELECT RAISE(ABORT,'test history failure'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput)).body.code,"unavailable");
   assert.deepEqual(await sql("SELECT key,digest,state,original_request_id FROM crm_contact_point_receipts WHERE tenant=? AND json_extract(state,'$.contact_point_id')=? ORDER BY key","tenant-a",eraseContactId),oldReceipts);
   assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:eraseContactId})).body.contactPoint?.version,2n);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_contact_redactions WHERE tenant=? AND contact_id=?","tenant-a",eraseContactId))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_contact_history_fail");}
 const erased=await fixtureRpc(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput);
 assert.equal(erased.status,200,formatRpcFailure(erased));
 assert.equal(erased.body.receipt?.resourceVersion,3n);
 assert.match(erased.body.attemptId,/^privacy-owner-attempt-/);
 assert.match(erased.body.outcomeId,/^privacy-owner-outcome-/);
 const erasedReplay=await fixtureRpc(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput);
 assert.equal(erasedReplay.body.receipt?.replayed,true);
 assert.equal(erasedReplay.body.outcomeId,erased.body.outcomeId);
 const currentContact=(await fixtureRpc(dispatch,contact.getContactPoint,admin,{
   contactPointId:eraseContactId,receiptIdempotencyKey:eraseCreateInput.precondition.idempotencyKey})).body;
 assert.equal(currentContact.contactPoint?.displayValue,"");
 assert.equal(currentContact.contactPoint?.normalizedValue,"");
 assert.equal(currentContact.contactPoint?.status,2);
 assert.equal(currentContact.contactPoint?.verified,false);
 assert.equal(currentContact.confirmedMutation?.resourceVersion,1n);
 assert.equal(currentContact.confirmedMutation?.originalRequestId,eraseCreated.body.receipt?.originalRequestId);
 const historicalUpdate=(await fixtureRpc(dispatch,contact.getContactPoint,admin,{
   contactPointId:eraseContactId,receiptIdempotencyKey:eraseUpdateInput.precondition.idempotencyKey})).body;
 assert.equal(historicalUpdate.confirmedMutation?.resourceVersion,2n);
 assert.equal(historicalUpdate.confirmedMutation?.originalRequestId,eraseUpdated.body.receipt?.originalRequestId);
 const minimizedReceipts=await sql("SELECT key,digest,state,original_request_id FROM crm_contact_point_receipts WHERE tenant=? AND json_extract(state,'$.contact_point_id')=? ORDER BY key","tenant-a",eraseContactId);
 assert.equal(minimizedReceipts.length,3);
 for(const old of oldReceipts){
   const minimized=minimizedReceipts.find(row=>row.key===old.key);
   assert.equal(minimized?.digest,old.digest);
   assert.equal(minimized?.original_request_id,old.original_request_id);
   assert.equal(record(JSON.parse(String(minimized?.state))).receipt_kind,"privacy_minimized_v1");
   assert.ok(!String(minimized?.state).includes("+1202555"));
 }
 assert.equal((await fixtureRpcError(dispatch,contact.createContactPoint,admin,eraseCreateInput)).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,contact.updateContactPoint,admin,eraseUpdateInput)).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,contact.updateContactPoint,admin,{
   ...eraseUpdateInput,precondition:{expectedVersion:3n,idempotencyKey:"resurrect-"+eraseContactId}})).body.code,"invalid_argument");
 const afterErasure=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body;
 const completedTarget=afterErasure.contactErasureTargets.find(target=>target.contactPointId===eraseContactId);
 assert.ok(completedTarget?.completed);
 assert.equal(completedTarget.attemptId,erased.body.attemptId);
 assert.equal(completedTarget.outcomeId,erased.body.outcomeId);
 assert.equal(completedTarget.resultVersion,3n);
 assert.equal(afterErasure.confirmedContactErasure,undefined);
 const recoveryInput={caseId:planCaseId,contactErasureReceiptIdempotencyKey:eraseInput.precondition.idempotencyKey};
 const recoveryAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
 const recoveredErasure=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,recoveryInput)).body.confirmedContactErasure;
 assert.equal(recoveredErasure?.resourceVersion,3n);
 assert.equal(recoveredErasure?.originalRequestId,erased.body.receipt?.originalRequestId);
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{
   ...recoveryInput,contactErasureReceiptIdempotencyKey:eraseCreateInput.precondition.idempotencyKey})).body.confirmedContactErasure,undefined);
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,viewer,recoveryInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,tenantB,recoveryInput)).body.code,"not_found");
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),recoveryAudit);
 assert.equal(afterErasure.privacyCase?.status,6);
 // A committed irreversible effect cannot be hidden behind cancellation.
 const cancelErasureKey="cancel-after-effect-"+planCaseId;
 const beforeCancelErasure=await sql("SELECT state,version FROM crm_privacy_case_records WHERE tenant=? AND id=?","tenant-a",planCaseId);
 const cancelErasureInput={caseId:planCaseId,precondition:{expectedVersion:7n,idempotencyKey:cancelErasureKey}};
 assert.equal((await fixtureRpcError(dispatch,privacy.cancelPrivacyCase,viewer,cancelErasureInput)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.cancelPrivacyCase,tenantB,cancelErasureInput)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.cancelPrivacyCase,admin,cancelErasureInput)).body.code,"failed_precondition");
 assert.deepEqual(await sql("SELECT state,version FROM crm_privacy_case_records WHERE tenant=? AND id=?","tenant-a",planCaseId),beforeCancelErasure);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_case_receipts WHERE tenant=? AND key=?","tenant-a",cancelErasureKey))[0]?.n,0);
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),recoveryAudit);
 // A superficially minimized receipt with an extra historical payload must
 // invalidate the completed readback and replay, not display false success.
 const minimizedFixture=minimizedReceipts.find(row=>row.key===oldReceipts[0]?.key);
 assert.ok(minimizedFixture);
 const minimizedKey=string(minimizedFixture.key),minimizedState=string(minimizedFixture.state);
 await sql("UPDATE crm_contact_point_receipts SET state=json_set(state,'$.unexpected_payload',?) WHERE tenant=? AND key=?",
   "synthetic-old-payload","tenant-a",minimizedKey);
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body.code,"internal");
   assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,admin,recoveryInput)).body.code,"internal");
   assert.equal((await fixtureRpcError(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput)).body.code,"internal");
 }finally{
   await sql("UPDATE crm_contact_point_receipts SET state=? WHERE tenant=? AND key=?",
     minimizedState,"tenant-a",minimizedKey);
 }
 assert.ok((await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body.contactErasureTargets
   .some(target=>target.contactPointId===eraseContactId&&target.completed));
 assert.equal((await fixtureRpc(dispatch,privacy.eraseApprovedContactPoint,admin,eraseInput)).body.receipt?.replayed,true);
 // Resume remaining authorized original-owner operations after the prior committed effect.
 const pending=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body.contactErasureTargets;
 assert.ok(pending.some(target=>target.contactPointId===eraseContactId&&target.completed&&target.outcomeId===erased.body.outcomeId));
 for(const target of pending.filter(item=>!item.completed)){
   const key="privacy-batch-"+createHash("sha256").update(planCaseId+"|"+target.contactPointId).digest("hex");
   const result=await fixtureRpc(dispatch,privacy.eraseApprovedContactPoint,admin,{
     caseId:planCaseId,contactPointId:target.contactPointId,planDigest:planRead.planDigest,
     precondition:{expectedVersion:7n,idempotencyKey:key}});
   assert.equal(result.status,200,formatRpcFailure(result));
 }
 const bulkAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a");
 const finished=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:planCaseId})).body.contactErasureTargets;
 assert.ok(finished.every(target=>target.completed));
 assert.ok(!finished.some(target=>target.contactPointId===r4Contact));
 assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?","tenant-a"),bulkAudit);
 assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:r4Contact})).body.contactPoint?.verified,true);
 // Completion does not equate supported effects with all-owner erasure.
 const finish={caseId:planCaseId,planDigest:planRead.planDigest,acceptPartial:true,
   precondition:{expectedVersion:7n,idempotencyKey:"finish-"+planCaseId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,viewer,finish)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,tenantB,finish)).body.code,"not_found");
 assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,knownService,finish)).body.code,"permission_denied");
 assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,{
   ...finish,acceptPartial:false})).body.code,"failed_precondition");
 await sql("CREATE TRIGGER fixture_finish_audit_fail BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+planCaseId+"' AND NEW.action='customer_privacy.case.finish' BEGIN SELECT RAISE(ABORT,'test audit failure'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,finish)).body.code,"unavailable");
   assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:planCaseId})).body.privacyCase?.version,7n);
   assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_case_completions WHERE tenant=? AND case_id=?","tenant-a",planCaseId))[0]?.n,0);
 }finally{await sql("DROP TRIGGER fixture_finish_audit_fail");}
 const closed=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish)).body;
 assert.equal(closed.privacyCase?.version,10n);
 assert.equal(closed.receipt?.replayed,false);
 assert.ok(closed.completion&&closed.completion.unresolved.length>0);
 assert.equal(closed.completion.settledCount+closed.completion.unresolved.length,closed.completion.totalCount);
 assert.equal(closed.completion.proofErased,false,"Other verified cases still need their proof");
 assert.equal(closed.completion.partyMinimized,false);
 assert.ok(closed.completion.unresolved.some(item=>item.resourceId===r4Contact&&item.reason==="proof_required_by_open_case"));
 const reread=(await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{
   caseId:planCaseId,receiptIdempotencyKey:finish.precondition.idempotencyKey})).body;
 assert.deepEqual(reread.completion,closed.completion);
 assert.equal(reread.confirmedMutation?.resourceVersion,10n);
 const closedRetry=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish)).body;
 assert.equal(closedRetry.receipt?.replayed,true);
 assert.equal(closedRetry.receipt?.originalRequestId,closed.receipt?.originalRequestId);
 assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,viewer,{caseId:planCaseId})).body.completion,undefined);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_privacy.case.finish'","tenant-a",planCaseId))[0]?.n,1);
 // Isolated subject: exercise the complete lifecycle without borrowing
 // another case's proof, including a prior saved disclosure and final erasure.
 const isolatedParty="privacy-terminal-party-"+randomUUID();
 const isolatedContact="privacy-terminal-contact-"+randomUUID();
 const isolatedName="Terminal private fixture "+randomUUID();
 const isolatedPartyInput={partyId:isolatedParty,kind:PartyKind.PERSON,displayName:isolatedName,
   precondition:{idempotencyKey:"create-"+isolatedParty}};
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,isolatedPartyInput);
 const isolatedContactInput={contactPointId:isolatedContact,partyId:isolatedParty,kind:1,
   value:"native-a@example.test",preferred:false,precondition:{idempotencyKey:"create-"+isolatedContact}};
 await fixtureRpc(dispatch,contact.createContactPoint,admin,isolatedContactInput);
 await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
   contactPointId:isolatedContact,precondition:{expectedVersion:1n,idempotencyKey:"verify-"+isolatedContact}});
 const approveIsolated=(kind:PrivacyCaseKind,subjectParty=isolatedParty,subjectContact=isolatedContact)=>
   approveOwnPrivacyPlan(dispatch,admin,kind,subjectParty,subjectContact);
 const isolatedAccess=await approveIsolated(PrivacyCaseKind.ACCESS);
 const isolatedFinishAccess={caseId:isolatedAccess.caseId,planDigest:isolatedAccess.planDigest,acceptPartial:true,
   precondition:{expectedVersion:7n,idempotencyKey:"finish-"+isolatedAccess.caseId}};
 assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,isolatedFinishAccess)).body.code,"failed_precondition");
 const isolatedFileInput={caseId:isolatedAccess.caseId,planDigest:isolatedAccess.planDigest,
   precondition:{expectedVersion:7n,idempotencyKey:"file-"+isolatedAccess.caseId}};
 const isolatedFile=(await fixtureRpc(dispatch,privacy.savePrivacyExport,admin,isolatedFileInput)).body;
 const isolatedAccessClosed=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,isolatedFinishAccess)).body;
 assert.equal(isolatedAccessClosed.completion?.effectId,isolatedFile.fileId);
 assert.equal(isolatedAccessClosed.privacyCase?.version,10n);
 assert.equal(isolatedAccessClosed.privacyCase?.status,isolatedFile.unresolvedItemCount===0?PrivacyCaseStatus.COMPLETED:PrivacyCaseStatus.PARTIALLY_COMPLETED);
 assert.deepEqual((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:isolatedAccess.caseId})).body.completion,isolatedAccessClosed.completion);
 assert.equal((await fixtureRpcError(dispatch,privacy.savePrivacyExport,admin,isolatedFileInput)).body.code,"failed_precondition");
 const isolatedRelationship="privacy-terminal-relationship-"+randomUUID();
 const isolatedRelationshipInput={relationshipId:isolatedRelationship,fromPartyId:id,toPartyId:isolatedParty,
   type:{code:"employment",directionality:1,fromRole:"employer",toRole:"employee"},
   validFrom:{seconds:1700000000n,nanos:0},validUntil:{seconds:1800000000n,nanos:0},
   precondition:{idempotencyKey:"create-"+isolatedRelationship}};
 await fixtureRpc(dispatch,PartyRelationshipService.method.createPartyRelationship,admin,isolatedRelationshipInput);
 const isolatedErase=await approveIsolated(PrivacyCaseKind.ERASURE);
 const isolatedFinish={caseId:isolatedErase.caseId,planDigest:isolatedErase.planDigest,acceptPartial:true,
   precondition:{expectedVersion:7n,idempotencyKey:"finish-"+isolatedErase.caseId}};
 const isolatedTargets=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:isolatedErase.caseId})).body;
 assert.ok(isolatedTargets.exportErasureTargets.some(target=>target.fileId===isolatedFile.fileId&&!target.completed));
 assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,isolatedFinish)).body.code,"failed_precondition");
 for(const target of isolatedTargets.exportErasureTargets){
   await fixtureRpc(dispatch,privacy.eraseApprovedPrivacyExport,admin,{
     caseId:isolatedErase.caseId,fileId:target.fileId,planDigest:isolatedErase.planDigest,
     precondition:{expectedVersion:7n,idempotencyKey:"erase-file-"+target.fileId}});
 }
 // Capture original current and historical personal data just before the
 // approved terminal minimization. A checksum-valid old archive must not
 // qualify for the bounded recovery path after this later decision.
 const privacyRecoveryRows=async()=>({
   party:await sql("SELECT * FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",isolatedParty),
   partyReceipts:await sql("SELECT * FROM crm_party_receipts WHERE tenant=? AND json_extract(state,'$.party_id')=? ORDER BY key","tenant-a",isolatedParty),
   contact:await sql("SELECT * FROM crm_contact_point_records WHERE tenant=? AND id=?","tenant-a",isolatedContact),
   contactReceipts:await sql("SELECT * FROM crm_contact_point_receipts WHERE tenant=? AND json_extract(state,'$.contact_point_id')=? ORDER BY key","tenant-a",isolatedContact),
 });
 const beforeMinimization=await privacyRecoveryRows();
 const oldPrivacyArchive=Buffer.from(JSON.stringify(beforeMinimization),"utf8");
 const oldPrivacyDigest=createHash("sha256").update(oldPrivacyArchive).digest("hex");
 assert.ok(oldPrivacyArchive.includes(isolatedName),"checkpoint contains original synthetic personal name");
 const priorPartyRows=await sql("SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",isolatedParty);
 const priorContactRows=await sql("SELECT state,version FROM crm_contact_point_records WHERE tenant=? AND id=?","tenant-a",isolatedContact);
 const priorRelationship=await sql("SELECT state,version FROM crm_party_relationship_records WHERE tenant=? AND id=?","tenant-a",isolatedRelationship);
 await sql("CREATE TRIGGER fixture_final_proof_rollback BEFORE INSERT ON crm_audit WHEN NEW.subject_id='"+isolatedErase.caseId+"' AND NEW.action='customer_privacy.case.finish' BEGIN SELECT RAISE(ABORT,'test final rollback'); END");
 try{
   assert.equal((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,isolatedFinish)).body.code,"unavailable");
   assert.deepEqual(await sql("SELECT state,version FROM crm_party_records WHERE tenant=? AND id=?","tenant-a",isolatedParty),priorPartyRows);
   assert.deepEqual(await sql("SELECT state,version FROM crm_contact_point_records WHERE tenant=? AND id=?","tenant-a",isolatedContact),priorContactRows);
   assert.deepEqual(await sql("SELECT state,version FROM crm_party_relationship_records WHERE tenant=? AND id=?","tenant-a",isolatedRelationship),priorRelationship);
 }finally{await sql("DROP TRIGGER fixture_final_proof_rollback");}
 const finalIsolated=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,isolatedFinish)).body;
 assert.equal(finalIsolated.completion?.proofErased,true);
 assert.equal(finalIsolated.completion?.partyMinimized,true);
 assert.equal(finalIsolated.privacyCase?.version,10n);
 const finalParty=(await fixtureRpc(dispatch,PartyService.method.getParty,admin,{
   partyId:isolatedParty,receiptIdempotencyKey:isolatedPartyInput.precondition.idempotencyKey})).body;
 assert.equal(finalParty.party?.version,2n);
 assert.ok(finalParty.party?.displayName.startsWith("minimized person "));
 assert.equal(finalParty.confirmedMutation?.resourceVersion,1n);
 assert.equal((await fixtureRpcError(dispatch,PartyService.method.createParty,admin,isolatedPartyInput)).body.code,"aborted");
 assert.equal((await fixtureRpcError(dispatch,PartyService.method.updateParty,admin,{
   partyId:isolatedParty,displayName:isolatedName,precondition:{expectedVersion:2n,idempotencyKey:"resurrect-"+isolatedParty}})).body.code,"failed_precondition");
 const currentPrivacyRows=await privacyRecoveryRows();
 const oldPrivacyRows=record(JSON.parse(oldPrivacyArchive.toString("utf8")));
 assert.equal(createHash("sha256").update(oldPrivacyArchive).digest("hex"),oldPrivacyDigest);
 assert.throws(()=>requireCurrentRecoveryRows(oldPrivacyRows,currentPrivacyRows),/RECOVERY_CHECKPOINT_STALE/);
 assert.throws(()=>requireCurrentRecoveryRows(oldPrivacyRows,undefined),/RECOVERY_AUTHORITY_UNAVAILABLE/);
 requireCurrentRecoveryRows(record(JSON.parse(JSON.stringify(currentPrivacyRows))),currentPrivacyRows);
 assert.ok(!JSON.stringify(currentPrivacyRows).includes(isolatedName),"current state and receipts must not contain erased name");
 console.log(JSON.stringify({event:"crm.wave11.privacy-recovery-stale-checkpoint",result:"PASS",
   original_approved_minimization:true,old_archive_checksum_valid:true,stale_rows_denied:true,
   missing_current_authority_denied:true,current_rows_minimized:true,source_available_required:true,
   physical_backup_erasure:false,full_tenant_restore:false}));
 const finalRelationship=(await fixtureRpc(dispatch,PartyRelationshipService.method.getPartyRelationship,admin,{
   relationshipId:isolatedRelationship,receiptIdempotencyKey:isolatedRelationshipInput.precondition.idempotencyKey})).body;
 assert.equal(finalRelationship.relationship?.version,2n);
 assert.equal(finalRelationship.relationship?.status,2);
 assert.equal(finalRelationship.relationship?.fromPartyId,id);
 assert.equal(finalRelationship.relationship?.toPartyId,isolatedParty);
 assert.equal(finalRelationship.relationship?.type?.code,"employment");
 assert.equal(finalRelationship.relationship?.validFrom,undefined);
 assert.equal(finalRelationship.relationship?.validUntil,undefined);
 assert.equal(finalRelationship.confirmedMutation?.resourceVersion,1n);
 const relationReplay=(await fixtureRpc(dispatch,PartyRelationshipService.method.createPartyRelationship,admin,isolatedRelationshipInput)).body;
 assert.equal(relationReplay.receipt?.replayed,true);
 assert.equal(relationReplay.relationship?.version,1n);
 assert.equal(relationReplay.relationship?.validFrom,undefined);
 assert.equal(relationReplay.relationship?.validUntil,undefined);
 assert.equal((await fixtureRpcError(dispatch,PartyRelationshipService.method.updatePartyRelationship,admin,{
   relationshipId:isolatedRelationship,status:1,precondition:{expectedVersion:2n,idempotencyKey:"restore-"+isolatedRelationship}})).body.code,"failed_precondition");
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_party_relationship_receipts WHERE tenant=? AND json_extract(state,'$.party_relationship_id')=? AND (json_extract(state,'$.valid_from_unix_nanos') IS NOT NULL OR json_extract(state,'$.valid_until_unix_nanos') IS NOT NULL)","tenant-a",isolatedRelationship))[0]?.n,0);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-relationship-minimization",result:"PASS",topology_preserved:true,temporal_data_removed:true,receipt_version:true,atomic_rollback:true,no_resurrection:true}));
 const finalContact=(await fixtureRpc(dispatch,contact.getContactPoint,admin,{
   contactPointId:isolatedContact,receiptIdempotencyKey:isolatedContactInput.precondition.idempotencyKey})).body;
 assert.equal(finalContact.contactPoint?.verified,false);
 assert.equal(finalContact.confirmedMutation?.resourceVersion,1n);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_party_receipts WHERE tenant=? AND json_extract(state,'$.party_id')=? AND instr(state,?)>0","tenant-a",isolatedParty,isolatedName))[0]?.n,0);
 const proofReread=(await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:isolatedErase.caseId})).body;
 assert.deepEqual(proofReread.completion,finalIsolated.completion);
 assert.equal((await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,isolatedFinish)).body.receipt?.replayed,true);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-final-proof-party",result:"PASS",saved_export_required:true,
   terminal_readback_after_proof:true,party_receipt_minimized:true,proof_erased:true,atomic_rollback:true,
   no_resurrection:true,exact_original_versions:true}));
 // A separate subject with an unresolved shared relationship has no
 // other open case. Its exclusive Account can be minimized but the sole
 // proof must survive the partial terminal result.
 const followParty="privacy-followup-party-"+randomUUID();
 const followContact="privacy-followup-contact-"+randomUUID();
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:followParty,kind:PartyKind.PERSON,displayName:"A",
   precondition:{idempotencyKey:"create-"+followParty}});
 await fixtureRpc(dispatch,contact.createContactPoint,admin,{
   contactPointId:followContact,partyId:followParty,kind:1,value:"native-a@example.test",preferred:false,
   precondition:{idempotencyKey:"create-"+followContact}});
 await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
   contactPointId:followContact,precondition:{expectedVersion:1n,idempotencyKey:"verify-"+followContact}});
 const followAccount="privacy-followup-account-"+randomUUID();
 const followAccountInput={accountId:followAccount,primaryPartyId:followParty,name:"Private follow-up account",
   precondition:{idempotencyKey:"create-"+followAccount}};
 await fixtureRpc(dispatch,AccountService.method.createAccount,admin,followAccountInput);
 const heldCounterparty="privacy-followup-counterparty-"+randomUUID();
 await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
   partyId:heldCounterparty,kind:PartyKind.PERSON,displayName:"Counterparty under hold",
   precondition:{idempotencyKey:"create-"+heldCounterparty}});
 const counterpartyHold="hold-"+heldCounterparty;
 await fixtureRpc(dispatch,privacy.placeLegalHold,admin,{
   ...holdInput,holdId:counterpartyHold,partyId:heldCounterparty,
   precondition:{idempotencyKey:"place-"+counterpartyHold}});
 const followRelationship="privacy-followup-relationship-"+randomUUID();
 await fixtureRpc(dispatch,PartyRelationshipService.method.createPartyRelationship,admin,{
   relationshipId:followRelationship,fromPartyId:heldCounterparty,toPartyId:followParty,
   type:{code:"employment",directionality:1,fromRole:"employer",toRole:"employee"},
   precondition:{idempotencyKey:"create-"+followRelationship}});
 const followQuality=(await fixtureRpc(dispatch,DataQualityEvaluationService.method.requestPartyEvaluation,admin,{
   partyId:followParty,ruleSetVersionRef:rules,completenessProfileVersionRef:profile,
   expectedPartyResourceVersion:1n,precondition:{idempotencyKey:"quality-"+followParty}
 })).body.evaluationJob?.evaluationJobRef?.evaluationJobId;
 assert.ok(followQuality);
 const originalInput=(await sql("SELECT state,privacy_version FROM crm_data_quality_evaluation_inputs WHERE tenant=? AND job_id=?","tenant-a",followQuality))[0];
 assert.equal(originalInput?.privacy_version,1);
 assert.equal(record(JSON.parse(string(originalInput?.state))).display_name,"A");
 const findingService=DataQualityFindingService.method;
 const followFindings=(await fixtureRpc(dispatch,findingService.listDataQualityFindingsByParty,admin,{partyId:followParty})).body.findings;
 const followFinding=followFindings.find(row=>row.finding?.ruleKey==="party.name.minimum.3bytes")?.finding;
 assert.ok(followFinding?.findingRef&&followFinding.currentObservationRef);
 const assigned=(await fixtureRpc(dispatch,findingService.assignDataQualityFinding,admin,{
   findingRef:followFinding.findingRef,assignedActorId:"native-a@example.test",
   precondition:{expectedVersion:followFinding.resourceVersion,idempotencyKey:"assign-"+followParty}
 })).body.finding;
 assert.ok(assigned?.findingRef&&assigned.currentObservationRef);
 const acknowledged=(await fixtureRpc(dispatch,findingService.acknowledgeDataQualityFinding,admin,{
   findingRef:assigned.findingRef,expectedCurrentObservationRef:assigned.currentObservationRef,
   precondition:{expectedVersion:assigned.resourceVersion,idempotencyKey:"acknowledge-"+followParty}
 })).body.finding;
 assert.ok(acknowledged?.findingRef&&acknowledged.currentObservationRef);
 const privateWaiver="Personal waiver text "+randomUUID();
 const waiveInput={findingRef:acknowledged.findingRef,expectedCurrentObservationRef:acknowledged.currentObservationRef,
   reason:privateWaiver,precondition:{expectedVersion:acknowledged.resourceVersion,idempotencyKey:"waive-"+followParty}};
 const waived=(await fixtureRpc(dispatch,findingService.waiveDataQualityFinding,admin,waiveInput)).body.finding;
 assert.equal(waived?.waiverReason,privateWaiver);
 const waiverFindingId=assigned.findingRef.findingId;
 const outcomesBefore=await sql("SELECT state FROM crm_data_quality_rule_outcomes WHERE tenant=? AND job_id=? ORDER BY outcome_id","tenant-a",followQuality);
 const firstFollow=await approveIsolated(PrivacyCaseKind.ERASURE,followParty,followContact);
 const followFinish={caseId:firstFollow.caseId,planDigest:firstFollow.planDigest,acceptPartial:true,
   precondition:{expectedVersion:7n,idempotencyKey:"finish-"+firstFollow.caseId}};
 const firstPartial=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,followFinish)).body;
 assert.equal(firstPartial.privacyCase?.status,PrivacyCaseStatus.PARTIALLY_COMPLETED);
 assert.equal(firstPartial.completion?.proofErased,false);
 assert.equal(firstPartial.completion?.partyMinimized,true);
 const minimizedInput=(await sql("SELECT state,privacy_version FROM crm_data_quality_evaluation_inputs WHERE tenant=? AND job_id=?","tenant-a",followQuality))[0];
 assert.equal(minimizedInput?.privacy_version,2);
 const minimizedInputState=record(JSON.parse(string(minimizedInput?.state)));
 assert.equal(minimizedInputState.receipt_kind,"privacy_minimized_v1");
 assert.equal(minimizedInputState.original_sha256,createHash("sha256").update(string(originalInput?.state)).digest("hex"));
 assert.equal(minimizedInputState.display_name,undefined);
 assert.ok(!firstPartial.completion?.unresolved.some(item=>item.resourceId===followQuality&&item.resourceType==="crm.data-quality.evaluation-input"));
 assert.deepEqual(await sql("SELECT state FROM crm_data_quality_rule_outcomes WHERE tenant=? AND job_id=? ORDER BY outcome_id","tenant-a",followQuality),outcomesBefore);
 await assert.rejects(sql("UPDATE crm_data_quality_evaluation_inputs SET state=?,privacy_version=1 WHERE tenant=? AND job_id=?",string(originalInput?.state),"tenant-a",followQuality));
 assert.ok(!firstPartial.completion?.unresolved.some(item=>item.resourceId===waiverFindingId));
 const minimizedFinding=(await fixtureRpc(dispatch,findingService.getDataQualityFinding,admin,{
   findingRef:assigned.findingRef,receiptIdempotencyKey:waiveInput.precondition.idempotencyKey
 })).body;
 assert.equal(minimizedFinding.finding?.finding?.waiverReason,"privacy_minimized");
 assert.equal(minimizedFinding.finding?.finding?.status,waived?.status);
 assert.equal(minimizedFinding.finding?.finding?.resourceVersion,(waived?.resourceVersion??0n)+1n);
 assert.equal(minimizedFinding.confirmedMutation?.resourceVersion,waived?.resourceVersion);
 assert.deepEqual(minimizedFinding.finding?.finding?.currentObservationRef,waived?.currentObservationRef);
 const [waiverStored]=await sql("SELECT json_type(state,'$.state') AS nested_type FROM crm_data_quality_receipts WHERE tenant=? AND key=?","tenant-a",waiveInput.precondition.idempotencyKey);
 assert.equal(waiverStored?.nested_type,"text","Privacy minimization preserves the original receipt codec");
 const waiverReplay=(await fixtureRpc(dispatch,findingService.waiveDataQualityFinding,admin,waiveInput)).body;
 assert.equal(waiverReplay.receipt?.replayed,true);
 assert.equal(waiverReplay.finding?.waiverReason,"privacy_minimized");
 assert.equal(waiverReplay.finding?.resourceVersion,waived?.resourceVersion);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_receipts WHERE tenant=? AND json_extract(state,'$.finding_id')=? AND instr(state,?)>0","tenant-a",waiverFindingId,privateWaiver))[0]?.n,0);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_data_quality_findings WHERE tenant=? AND id=? AND instr(state,?)>0","tenant-a",waiverFindingId,privateWaiver))[0]?.n,0);
 await assert.rejects(sql("UPDATE crm_data_quality_receipts SET state=json_set(state,'$.state',json_set(json_extract(state,'$.state'),'$.waiver_reason',?)) WHERE tenant=? AND key=?",privateWaiver,"tenant-a",waiveInput.precondition.idempotencyKey));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-quality-finding",result:"PASS",waiver_text_removed:true,decision_preserved:true,original_receipt_version:true,no_resurrection:true}));
 assert.ok(!firstPartial.completion?.unresolved.some(item=>item.resourceId===followAccount));
 assert.ok(firstPartial.completion?.unresolved.some(item=>item.resourceId===followRelationship&&item.reason==="relationship_counterparty_hold"));
 const accountAfter=(await fixtureRpc(dispatch,AccountService.method.getAccount,admin,{
   accountId:followAccount,receiptIdempotencyKey:followAccountInput.precondition.idempotencyKey})).body;
 assert.equal(accountAfter.account?.version,2n);
 assert.equal(accountAfter.confirmedMutation?.resourceVersion,1n);
 assert.ok(accountAfter.account?.name.startsWith("minimized account "));
 assert.deepEqual(accountAfter.account?.parties.map(item=>item.partyId),[followParty]);
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_account_receipts WHERE tenant=? AND json_extract(state,'$.account_id')=? AND instr(state,?)>0",
   "tenant-a",followAccount,followAccountInput.name))[0]?.n,0);
 const minimizedReplay=(await fixtureRpc(dispatch,AccountService.method.createAccount,admin,followAccountInput)).body;
 assert.equal(minimizedReplay.receipt?.replayed,true);
 assert.equal(minimizedReplay.account?.name,accountAfter.account?.name);
 assert.equal(minimizedReplay.account?.version,1n);
 assert.equal((await fixtureRpcError(dispatch,AccountService.method.updateAccount,admin,{
   accountId:followAccount,name:followAccountInput.name,status:1,
   precondition:{expectedVersion:2n,idempotencyKey:"resurrect-"+followAccount}})).body.code,"aborted");
 assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_account_minimizations WHERE tenant=? AND account_id=?",
   "tenant-a",followAccount))[0]?.n,1);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-account-minimization",result:"PASS",
   original_association:true,receipt_version:true,historical_name_removed:true,no_resurrection:true}));
 assert.ok(firstPartial.completion?.unresolved.some(item=>item.resourceId===followContact&&item.reason==="proof_required_for_followup"));
 assert.equal((await fixtureRpc(dispatch,contact.getContactPoint,admin,{contactPointId:followContact})).body.contactPoint?.verified,true);
 assert.equal((await fixtureRpc(dispatch,PartyRelationshipService.method.getPartyRelationship,admin,{relationshipId:followRelationship})).body.relationship?.version,1n);
 await fixtureRpc(dispatch,privacy.releaseLegalHold,admin,{
   holdId:counterpartyHold,precondition:{expectedVersion:1n,idempotencyKey:"release-"+counterpartyHold}});
 const nextFollow=await approveIsolated(PrivacyCaseKind.ERASURE,followParty,followContact);
 assert.notEqual(nextFollow.caseId,firstFollow.caseId);
 assert.notDeepEqual(nextFollow.planDigest,firstFollow.planDigest);
 const followReview=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:nextFollow.caseId})).body;
 assert.equal(followReview.privacyCase?.status,PrivacyCaseStatus.PLANNED);
 assert.deepEqual((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId:firstFollow.caseId})).body.completion,firstPartial.completion);
 console.log(JSON.stringify({event:"crm.native-w8-privacy-partial-followup",result:"PASS",
   sole_proof_preserved:true,new_verification:true,new_approval:true,immutable_previous_report:true}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-terminal-report",result:"PASS",explicit_partial:true,
   exact_plan:true,proof_required_by_open_case:true,atomic_audit:true,replay:true,viewer_no_report:true}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-contact-erasure-batch",result:"PASS",resumed:true,original_outcomes:true,no_duplicate_audit:true,whole_case_completed:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-contact-erasure",result:"PASS",historical_payload_minimized:true,
   original_commit_versions:true,irreversible:true,atomic_audit:true,canonical_outcome:true,proof_contact_preserved:true,whole_case_completed:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-approved-party-disclosure",result:"PASS",
   original_csv_owner:true,plan_digest:true,exact_party_version:true,live_hold:true,download_revocation:true,whole_case_completed:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-approved-communication-effect",result:"PASS",
   original_consent_deny:true,plan_binding:true,audit_rollback:true,replay:true,whole_case_completed:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-plan-approval",result:"PASS",immutable_plan:true,live_hold:true,atomic_audit:true,replay:true,owner_mutation:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-immutable-plan",result:"PASS",approval_required:true,atomic_audit:true,replay:true,owner_mutation:false}));
 console.log(JSON.stringify({event:"crm.native-w8-privacy-verified-case-filter",result:"PASS",
   exact_subject:true,unverified_excluded:true,cancelled_retained:true,paged:true,tenant_isolation:true,read_only:true}));
 console.log(JSON.stringify({event:"crm.native-r4a-privacy-scope-preview",result:"PASS",
   scope_complete:false,covered_owners:10,partial_owners:0,missing_owners:0,
   quality_inventory_matches_d1:true,
   inactive_account:true,retained_unmerged_lineage:true,counterparty_excluded:true,
   versioned_owner_registry:true,owner_digests:true,tenant_isolation:true,
   unauthorized_denied:true,read_only_no_audit:true,not_export_eligible:true}));
 console.log(JSON.stringify({event:"crm.native-r4a-privacy-signed-subject",result:"PASS",
   owner:"crm.customer-privacy",trusted_contact:"access-email",human_self_only:true,
   subject_verified:true,service_denied:true,tenant_isolation:true,
   forged_headers_ignored:true,d1_cas:true,receipt_replay:true,
   old_legacy_runtime:false,audit_failure_atomic:true}));

}
