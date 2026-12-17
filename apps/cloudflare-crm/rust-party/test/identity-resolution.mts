import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { MemberService } from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import { AccountService } from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import { CaseService, CasePriority } from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import { IdentityResolutionService, SharedContactKind, UnmergeLinkKind } from "../../../../packages/client/gen/crm/identity_resolution/v2/identity_pb.js";
import { ContactPointKind, ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { PartyKind, PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { DomainErrorDetailSchema, MutationCommitOutcome } from "../../../../packages/client/gen/crm/core/v2/operation_pb.js";
import { collectFixturePages, decodeFixtureDetail, fixtureRpc, fixtureRpcRace, fixtureRpcPath, sendFixtureRpc } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import { record, records } from "../../scripts/json-boundary.mts";

type Sql = (statement: string, ...bindings: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;

export async function verifyIdentityResolution(
 dispatch: RpcDispatch, sql: Sql, id: string, pagingPersonId: string,
 admin: string, viewer: string, tenantB: string,
) {
 const methods = IdentityResolutionService.method;
 const count = async (statement: string, ...bindings: string[]) => {
   const [row] = await sql(statement, ...bindings);
   assert.ok(typeof row?.n === "number", "Expected a D1 count");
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
 const beforeCandidates=await fixtureRpc(dispatch, methods.findSharedEmailCandidates,viewer,{page:{pageSize:1}});
 assert.equal(beforeCandidates.body.candidates.length,0);
 const auditBefore=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
 for(const [index,partyId] of [pagingPersonId,"binary-rpc-proof-01"].entries()){
   const contact=await fixtureRpc(dispatch, ContactPointService.method.createContactPoint, admin,{
     contactPointId:"shared-email-"+index+"-"+randomUUID(),
     partyId,kind:ContactPointKind.EMAIL,value:"later-timestamps@example.org",preferred:false,
     precondition:{idempotencyKey:"shared-email-create-"+index}});
   assert.equal(contact.body.contactPoint?.verified,false);
 }
 const auditAfter=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
 assert.equal(auditAfter,auditBefore+2);
 await sendFixtureRpc(dispatch, methods.findSharedEmailCandidates,null,{},401);
 await sendFixtureRpc(dispatch, methods.findSharedEmailCandidates,viewer,{page:{pageSize:101}},400);
 await sendFixtureRpc(dispatch, methods.findSharedEmailCandidates,viewer,{
   page:{pageSize:1,pageToken:"invalid"}},400);
 assert.equal((await fixtureRpc(dispatch, methods.findSharedEmailCandidates,tenantB,{
   page:{pageSize:1}})).body.candidates.length,0);
 const matches = await collectFixturePages(async pageToken => {
   const { body } = await fixtureRpc(dispatch, methods.findSharedEmailCandidates, viewer, {
     page: { pageSize: 1, pageToken },
   });
   return { items: body.candidates, nextPageToken: body.pageInfo?.nextPageToken };
 });
 assert.equal(matches.length,3,"three canonical pair observations");
 assert.ok(matches.every(c=>!c.bothContactsVerified));
 const pairs=matches.map(c=>[c.firstParty?.partyId,c.secondParty?.partyId].join("|"));
 assert.equal(new Set(pairs).size,3);
 for (const candidate of matches) {
   assert.ok(candidate.firstParty && candidate.secondParty);
   assert.ok(candidate.firstParty.partyId < candidate.secondParty.partyId);
 }
 const compare={firstPartyId:pagingPersonId,secondPartyId:id};
 await sendFixtureRpc(dispatch, methods.compareParties,null,compare,401);
 await sendFixtureRpc(dispatch, methods.compareParties,tenantB,compare,404);
 await sendFixtureRpc(dispatch, methods.compareParties,viewer,{
   firstPartyId:id,secondPartyId:id},400);
 await sendFixtureRpc(dispatch, methods.compareParties,viewer,{
   firstPartyId:id,secondPartyId:"missing-party"},404);
 // Independently query each original owner on this actual migrated D1 before
 // calling the Worker; a schema error identifies the exact owner projection.
 const expectedReferences:{partyId:string;resourceKind:string;referenceCount:bigint}[]=[];
 const ownerQueries=[
   ["account","SELECT COUNT(*) AS n FROM crm_account_records WHERE tenant=? AND (primary_party=? OR EXISTS (SELECT 1 FROM json_each(state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=?))",true],
   ["account_case","SELECT COUNT(*) AS n FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_case'",false],
   ["account_contract","SELECT COUNT(*) AS n FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_contract'",false],
   ["account_deal","SELECT COUNT(*) AS n FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_deal'",false],
   ["account_document","SELECT COUNT(*) AS n FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_document'",false],
   ["account_order","SELECT COUNT(*) AS n FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_order'",false],
   ["contact_point","SELECT COUNT(*) AS n FROM crm_contact_point_records WHERE tenant=? AND party_id=?",false],
   ["relationship","SELECT COUNT(*) AS n FROM crm_party_relationship_records WHERE tenant=? AND (from_party=? OR to_party=?)",true],
   ["consent","SELECT COUNT(*) AS n FROM crm_consent_records WHERE tenant=? AND party_id=?",false],
   ["source_identity","SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant=? AND party_id=?",false],
   ["source_field_observation","SELECT COUNT(*) AS n FROM crm_party_source_field_observations WHERE tenant=? AND party_id=?",false],
   ["candidate_case","SELECT COUNT(*) AS n FROM crm_identity_candidate_cases WHERE tenant=? AND (left_party=? OR right_party=?)",true],
   ["lead","SELECT COUNT(*) AS n FROM crm_sales_lead_records WHERE tenant=? AND original_party_id=?",false],
   ["lead_history","SELECT COUNT(*) AS n FROM crm_sales_lead_events WHERE tenant=? AND original_party_id=?",false],
   ["support_case","SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant=? AND party_id=?",false],
   ["quality_evaluation","SELECT COUNT(*) AS n FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=?",false],
   ["quality_finding","SELECT COUNT(*) AS n FROM crm_data_quality_findings WHERE tenant=? AND party_id=?",false],
   ["export_selection","SELECT COUNT(*) AS n FROM crm_customer_data_export_selection WHERE tenant=? AND party_id=?",false],
   ["import_row","SELECT COUNT(*) AS n FROM crm_customer_data_import_rows WHERE tenant=? AND json_extract(state,'$.prepared_party.party_id')=?",false],
   ["privacy_case","SELECT COUNT(*) AS n FROM crm_privacy_case_records WHERE tenant=? AND (json_extract(state,'$.subject_binding.submitted_party_id')=? OR json_extract(state,'$.subject_binding.canonical_party_id')=?)",true],
   ["legal_hold","SELECT COUNT(*) AS n FROM crm_privacy_legal_holds WHERE tenant=? AND party_id=?",false],
   ["communication_restriction","SELECT COUNT(*) AS n FROM crm_privacy_communication_restrictions WHERE tenant=? AND party_id=?",false],
   ["sync_outbound_ack","SELECT COUNT(*) AS n FROM crm_customer_data_sync_outbound WHERE tenant=? AND party_id=?",false],
   ["enrichment_request","SELECT COUNT(*) AS n FROM crm_enrichment_requests WHERE tenant=? AND party_id=?",false],
   ["telegram_conversation","SELECT COUNT(*) AS n FROM crm_telegram_conversations WHERE tenant=? AND party_id=?",false],
 ] as const;
 for(const partyId of [compare.firstPartyId,compare.secondPartyId]){
   for(const [resourceKind,query,repeat] of ownerQueries){
     let referenceCount:number;
     try {
       referenceCount=await count(query,"tenant-a",partyId,...(repeat?[partyId]:[]));
     } catch(error) {
       throw new Error("Identity reference inventory failed for "+resourceKind,{cause:error});
     }
     if(referenceCount>0)expectedReferences.push({partyId,resourceKind,referenceCount:BigInt(referenceCount)});
   }
 }
 expectedReferences.sort((a,b)=>a.partyId<b.partyId?-1:a.partyId>b.partyId?1:a.resourceKind<b.resourceKind?-1:a.resourceKind>b.resourceKind?1:0);
 const compared=await fixtureRpc(dispatch, methods.compareParties,viewer,compare);
 assert.deepEqual(compared.body.originalReferences.map(r=>({partyId:r.partyId,
   resourceKind:r.resourceKind,referenceCount:r.referenceCount})),expectedReferences);
 assert.equal(compared.body.firstParty?.partyId,pagingPersonId);
 assert.equal(compared.body.secondParty?.partyId,id);
 assert.equal(compared.body.samePartyId,false);
 assert.equal(compared.body.identityConfirmed,false);
 assert.equal(compared.body.operatorConfirmed,false);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),
   auditAfter,"read-only identity operations must not write audit");
 console.log(JSON.stringify({event:"crm.native-g3-identity-resolution-v2",
   result:"PASS",rpc_methods:["FindSharedEmailCandidates","CompareParties"],
   generated_binary:true,original_owner:"crm.identity-resolution",
   tenant_ab:true,viewer_read:true,pagination:true,no_identity_verdict:true,
   no_writes:true,published_active:true}));

 // L-03: a governed canonical merge is reversible lineage, not data reparenting.
 // The unchanged downstream D1 owner tables prove no Account/Contact/Deal/Task loss.
 const mergeSourceId="native-merge-source-"+randomUUID();
 const mergeSurvivorId="native-merge-survivor-"+randomUUID();
 for(const [p,name] of [[mergeSourceId,"Merge source"],[mergeSurvivorId,"Merge survivor"]] as const){
   await fixtureRpc(dispatch, PartyService.method.createParty, admin,{
     partyId:p,kind:PartyKind.PERSON,displayName:name,
     precondition:{idempotencyKey:"identity-l03-party-"+randomUUID()}});
 }
 const originalContactId="merge-original-contact-"+randomUUID();
 await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
   contactPointId:originalContactId,partyId:mergeSourceId,kind:ContactPointKind.EMAIL,
   value:"merge-"+randomUUID()+"@example.test",preferred:false,
   precondition:{idempotencyKey:"merge-contact-"+randomUUID()}});
 const previewPair={firstPartyId:mergeSourceId,secondPartyId:mergeSurvivorId};
 const referencePreview=await fixtureRpc(dispatch,methods.compareParties,viewer,previewPair);
 assert.ok(referencePreview.body.originalReferences.some(r=>r.partyId===mergeSourceId&&
   r.resourceKind==="contact_point"&&r.referenceCount===1n),"original ContactPoint counted before merge");
 const mergeOpId="native-merge-"+randomUUID();
 const mergeKey="identity-l03-merge-"+randomUUID();
 const intent={
   operationId:mergeOpId,sourcePartyId:mergeSourceId,sourcePartyVersion:1n,
   survivorPartyId:mergeSurvivorId,survivorPartyVersion:1n,
   reason:"manual_identity_review",precondition:{idempotencyKey:mergeKey}
 };
 const mergeBefore=async()=>({
   operation:await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant=? AND id=?",
     "tenant-a",mergeOpId),
   receipt:await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant=? AND key=?",
     "tenant-a",mergeKey),
   audit:await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='identity_resolution.merge'",
     "tenant-a",mergeOpId)
 });
 // W11C: malformed binary/typed requests cannot produce an owner effect.
 // Use the generated method coordinate, but deliberately invalid protobuf:
 // field 1 is length-delimited and declares four bytes with only one present.
 const deniedState=()=>Promise.all([
   sql("SELECT * FROM crm_identity_merge_records WHERE tenant=? ORDER BY id","tenant-a"),
   sql("SELECT * FROM crm_identity_merge_receipts WHERE tenant=? ORDER BY key","tenant-a"),
   sql("SELECT id,version,state FROM crm_party_records WHERE tenant=? AND id IN (?,?) ORDER BY id","tenant-a",mergeSourceId,mergeSurvivorId),
   sql("SELECT COUNT(*) AS n FROM crm_audit")
 ]);
 const beforeMalformed=await deniedState();
 const malformed=await dispatch(fixtureRpcPath(methods.mergeParty),{
   method:"POST",headers:{"content-type":"application/proto","connect-protocol-version":"1","cf-access-jwt-assertion":admin},
   body:Uint8Array.of(10,4,97)
 });
 assert.equal(malformed.status,400);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{...intent,displayNameRule:"unregistered_rule"},400);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{...intent,sourcePartyVersion:0n},409);
 assert.deepEqual(await deniedState(),beforeMalformed);
 console.log(JSON.stringify({event:"crm.wave11.identity-typed-command-fence",result:"PASS",
   malformed_protobuf:true,invalid_rule:true,invalid_version:true,zero_owner_receipts:true,zero_audit_writes:true}));
 const beforeMergeAdapterFailure=await mergeBefore();
 await sql("ALTER TABLE crm_identity_merge_receipts RENAME TO fixture_unavailable_identity_merge_receipts");
 try {
   const failed=await sendFixtureRpc(dispatch,methods.mergeParty,admin,intent,503);
   await assertUnconfirmed(failed,"IDENTITY_MERGE_WRITE_UNAVAILABLE");
   assert.match(failed.headers.get("x-request-id")??"",/^[a-f0-9-]{36}$/i);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant=? AND id=?",
     "tenant-a",mergeOpId),beforeMergeAdapterFailure.operation);
   assert.equal(await count("SELECT COUNT(*) AS n FROM fixture_unavailable_identity_merge_receipts WHERE tenant=? AND key=?",
     "tenant-a",mergeKey),beforeMergeAdapterFailure.receipt);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='identity_resolution.merge'",
     "tenant-a",mergeOpId),beforeMergeAdapterFailure.audit);
 } finally {
   await sql("ALTER TABLE fixture_unavailable_identity_merge_receipts RENAME TO crm_identity_merge_receipts");
 }
 const downstreamTables=["crm_account_records","crm_contact_point_records",
   "crm_party_relationship_records","crm_sales_deal_records",
   "crm_activity_task_records","crm_consent_records"];
 const beforeDownstream=await Promise.all(downstreamTables.map(async table=>
   await count("SELECT COUNT(*) AS n FROM "+table)));
 const beforeLineageAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
 await sendFixtureRpc(dispatch, methods.mergeParty,viewer,intent,403);
 await sendFixtureRpc(dispatch, methods.mergeParty,tenantB,intent,404);
 await sendFixtureRpc(dispatch, methods.mergeParty,admin,{
   ...intent,sourcePartyVersion:2n,
   precondition:{idempotencyKey:"l03-stale-"+randomUUID()}
 },409);
 await sql("CREATE TRIGGER fixture_identity_rollback BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='identity_resolution.merge' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
 try {
   await assertUnconfirmed(await sendFixtureRpc(dispatch, methods.mergeParty, admin, intent, 503), "IDENTITY_MERGE_COMMIT_UNCONFIRMED");
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant=? AND key=?",
     "tenant-a",intent.precondition.idempotencyKey),0);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_reference_snapshots WHERE tenant=? AND operation_id=?",
     "tenant-a",mergeOpId),0);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_original_references WHERE tenant=? AND operation_id=?",
     "tenant-a",mergeOpId),0);
 } finally {await sql("DROP TRIGGER fixture_identity_rollback");}
 const merged=await fixtureRpc(dispatch, methods.mergeParty,admin,intent);
 assert.equal(merged.body.operation?.active,true);
 assert.equal(merged.body.operation?.version,1n);
 assert.equal(merged.body.operation?.survivorship.length,2);
 assert.equal(merged.body.operation?.survivorship[0]?.fieldPath,"display_name");
 assert.equal(merged.body.operation?.survivorship[0]?.sourcePartyId,mergeSurvivorId);
 assert.equal(merged.body.operation?.survivorship[0]?.sourcePartyVersion,1n);
 assert.equal(merged.body.operation?.survivorship[0]?.evidenceRef,"operator_selected_survivor_v1");
 assert.equal(merged.body.operation?.survivorship[1]?.fieldPath,"kind");
 assert.equal(merged.body.operation?.survivorship[1]?.sourcePartyId,mergeSurvivorId);
 assert.equal(merged.body.operation?.survivorship[1]?.sourcePartyVersion,1n);
 assert.equal(merged.body.operation?.survivorship[1]?.evidenceRef,"same_kind_owner_v1");
 const [kindProof]=await sql("SELECT json_extract(state,'$.survivorship[1].source_value_sha256') AS digest FROM crm_identity_merge_records WHERE tenant=? AND id=?",
   "tenant-a",mergeOpId);
 assert.equal(kindProof?.digest,createHash("sha256").update("person").digest("hex"));
 // The new exact-review fence must reject an incomplete unmerge first.
 await assert.rejects(async()=>sql("UPDATE crm_identity_merge_records SET status='unmerged',version=2 WHERE tenant=? AND id=?",
   "tenant-a",mergeOpId),/IDENTITY_UNMERGE_LINK_REVIEW_CHANGED/);
 // Supply the exact current review so the independent original selection
 // immutability guard is exercised, not masked by the new BEFORE trigger.
 const [reviewForTamper]=await sql("SELECT json_group_array(json_object('resource_kind',resource_kind,'resource_id',resource_id,'party_id',party_id,'account_id',account_id,'resource_version',resource_version,'account_version',account_version)) AS review FROM crm_identity_unmerge_link_review WHERE tenant=? AND operation_id=?",
   "tenant-a",mergeOpId);
 assert.equal(typeof reviewForTamper?.review,"string");
 await assert.rejects(async()=>sql("UPDATE crm_identity_merge_records SET state=json_set(state,'$.survivorship[1].evidence_ref','forged'),unmerge_link_review=?,status='unmerged',version=2 WHERE tenant=? AND id=?",
   String(reviewForTamper?.review),"tenant-a",mergeOpId),/IDENTITY_MERGE_SELECTION_IMMUTABLE/);
 const mergedComparison=await fixtureRpc(dispatch,methods.compareParties,viewer,{
   firstPartyId:mergeSourceId,secondPartyId:mergeSurvivorId});
 assert.equal(mergedComparison.body.operatorConfirmed,true);
 assert.equal(mergedComparison.body.identityConfirmed,false);
 assert.equal(mergedComparison.body.firstParty?.displayName,"Merge source");
 assert.equal(mergedComparison.body.secondParty?.displayName,"Merge survivor");
 assert.deepEqual(mergedComparison.body.originalReferences,referencePreview.body.originalReferences);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_contact_point_records WHERE tenant=? AND id=? AND party_id=?",
   "tenant-a",originalContactId,mergeSourceId),1,"actual original reference preserved");
 assert.equal(merged.body.receipt?.replayed,false);
 assert.equal(merged.body.receipt?.resourceVersion,1n);
 assert.equal((await fixtureRpc(dispatch, methods.mergeParty,admin,intent)).body.receipt?.replayed,true);
 await sendFixtureRpc(dispatch, methods.mergeParty,admin,{...intent,
   reason:"different_reason"},409);
 // active source cannot be merged twice
 await sendFixtureRpc(dispatch, methods.mergeParty,admin,{...intent,
   operationId:"l03-double-"+randomUUID(),
   precondition:{idempotencyKey:"identity-l03-duplicate-"+randomUUID()}
 },409);
 // cycle or redirected survivor must fail
 await sendFixtureRpc(dispatch, methods.mergeParty,admin,{
   ...intent,operationId:"l03-reverse-"+randomUUID(),
   sourcePartyId:mergeSurvivorId,survivorPartyId:mergeSourceId,
   precondition:{idempotencyKey:"identity-l03-reverse-"+randomUUID()}
 },409);
 const got=await fixtureRpc(dispatch, methods.getMergeOperation,viewer,{
   operationId:mergeOpId,receiptIdempotencyKey:mergeKey
 });
 assert.equal(got.body.operation?.operationId,mergeOpId);
 assert.equal(got.body.confirmedMutation?.resourceVersion,1n);
 assert.ok(got.body.confirmedMutation?.originalRequestId);
 const committedSnapshot=got.body.originalReferenceSnapshot;
 assert.ok(committedSnapshot);
 assert.equal(committedSnapshot.scopeVersion,2);
 assert.deepEqual(committedSnapshot.references,referencePreview.body.originalReferences);
 const exactReferences=await sql("SELECT party_id,resource_kind,record_key,observed_version "+
   "FROM crm_identity_merge_original_references WHERE tenant=? AND operation_id=? ORDER BY party_id,resource_kind,record_key",
   "tenant-a",mergeOpId);
 assert.deepEqual(exactReferences,[{party_id:mergeSourceId,resource_kind:"contact_point",record_key:originalContactId,observed_version:1}]);
 await assert.rejects(async()=>sql("UPDATE crm_identity_merge_original_references SET observed_version=2 WHERE tenant=? AND operation_id=?",
   "tenant-a",mergeOpId),/IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE/);
 await assert.rejects(async()=>sql("INSERT INTO crm_identity_merge_original_references(tenant,operation_id,party_id,resource_kind,record_key,observed_version) VALUES(?,?,?,?,?,1)",
   "tenant-a",mergeOpId,mergeSourceId,"contact_point","fixture-forbidden"),/IDENTITY_REFERENCE_SNAPSHOT_IMMUTABLE/);
 await sendFixtureRpc(dispatch, methods.getMergeOperation,tenantB,{operationId:mergeOpId},404);
 const history=await fixtureRpc(dispatch, methods.listMergeOperationsByParty,viewer,{
   partyId:mergeSourceId,page:{pageSize:10}
 });
 assert.equal(history.body.operations.length,1);
 assert.equal(history.body.operations[0]?.operationId,mergeOpId);
 await sendFixtureRpc(dispatch, methods.listMergeOperationsByParty,tenantB,{
   partyId:mergeSourceId,page:{pageSize:10}
 },404);
 const resolved=await fixtureRpc(dispatch, methods.resolveCanonicalParty,viewer,{partyId:mergeSourceId});
 assert.equal(resolved.body.canonicalPartyId,mergeSurvivorId);
 assert.deepEqual(resolved.body.partyPath,[mergeSourceId,mergeSurvivorId]);
 assert.deepEqual(resolved.body.mergeOperationPath,[mergeOpId]);
 await sendFixtureRpc(dispatch, methods.resolveCanonicalParty,tenantB,{
   partyId:mergeSourceId
 },404);
 const unmergeKey="identity-l03-unmerge-"+randomUUID();
 const undo={operationId:mergeOpId,sourcePartyVersion:1n,survivorPartyVersion:1n,
   reason:"incorrect_merge",precondition:{expectedVersion:1n,idempotencyKey:unmergeKey}};
 await sendFixtureRpc(dispatch, methods.unmergeParty,viewer,undo,403);
 await sendFixtureRpc(dispatch, methods.unmergeParty,admin,{
   ...undo,precondition:{expectedVersion:2n,idempotencyKey:"l03-undo-stale-"+randomUUID()}
 },409);
 const unmergeBefore=async()=>({
   operation:await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant=? AND id=? AND status='active' AND version=1",
     "tenant-a",mergeOpId),
   receipt:await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant=? AND key=?",
     "tenant-a",unmergeKey),
   audit:await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='identity_resolution.unmerge'",
     "tenant-a",mergeOpId)
 });
 const beforeUnmergeAdapterFailure=await unmergeBefore();
 await sql("ALTER TABLE crm_identity_merge_receipts RENAME TO fixture_unavailable_identity_merge_receipts");
 try {
   const failed=await sendFixtureRpc(dispatch,methods.unmergeParty,admin,undo,503);
   await assertUnconfirmed(failed,"IDENTITY_UNMERGE_WRITE_UNAVAILABLE");
   assert.match(failed.headers.get("x-request-id")??"",/^[a-f0-9-]{36}$/i);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant=? AND id=? AND status='active' AND version=1",
     "tenant-a",mergeOpId),beforeUnmergeAdapterFailure.operation);
   assert.equal(await count("SELECT COUNT(*) AS n FROM fixture_unavailable_identity_merge_receipts WHERE tenant=? AND key=?",
     "tenant-a",unmergeKey),beforeUnmergeAdapterFailure.receipt);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='identity_resolution.unmerge'",
     "tenant-a",mergeOpId),beforeUnmergeAdapterFailure.audit);
 } finally {
   await sql("ALTER TABLE fixture_unavailable_identity_merge_receipts RENAME TO crm_identity_merge_receipts");
 }
 await sql("CREATE TRIGGER fixture_identity_rollback BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='identity_resolution.unmerge' BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END;");
 try {
   await assertUnconfirmed(await sendFixtureRpc(dispatch, methods.unmergeParty, admin, undo, 503), "IDENTITY_UNMERGE_COMMIT_UNCONFIRMED");
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant=? AND key=?",
     "tenant-a",undo.precondition.idempotencyKey),0);
 } finally {await sql("DROP TRIGGER fixture_identity_rollback");}
 const undone=await fixtureRpc(dispatch, methods.unmergeParty,admin,undo);
 assert.equal(undone.body.operation?.active,false);
 assert.equal(undone.body.operation?.version,2n);
 assert.deepEqual(undone.body.operation?.survivorship,merged.body.operation?.survivorship);
 assert.equal((await fixtureRpc(dispatch,methods.compareParties,viewer,{
   firstPartyId:mergeSourceId,secondPartyId:mergeSurvivorId})).body.operatorConfirmed,false);
 assert.equal((await fixtureRpc(dispatch, methods.unmergeParty,admin,undo)).body.receipt?.replayed,true);
 const reverted=await fixtureRpc(dispatch, methods.resolveCanonicalParty,viewer,{partyId:mergeSourceId});
 assert.equal(reverted.body.canonicalPartyId,mergeSourceId);
 assert.deepEqual(reverted.body.partyPath,[mergeSourceId]);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records "+
   "WHERE tenant='tenant-a' AND id='"+mergeOpId+"' AND status='unmerged' AND version=2"),1);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts "+
   "WHERE tenant='tenant-a'"),2,"one immutable receipt per original mutation");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),
   beforeLineageAudit+2,"one merge and one unmerge audit, reads and replays do not write");
 const afterDownstream=await Promise.all(downstreamTables.map(async table=>
   await count("SELECT COUNT(*) AS n FROM "+table)));
 assert.deepEqual(afterDownstream,beforeDownstream,"canonical lineage never rewires other owners");
 assert.deepEqual((await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId:mergeOpId})).body.originalReferenceSnapshot,
   committedSnapshot,"Unmerge preserves the original reference snapshot");
 // C374/P519: the compensated operation retains both exact original
 // request IDs, not a second fabricated merge or reparented business data.
 const undoProof=(await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{
   operationId:mergeOpId,receiptIdempotencyKey:unmergeKey
 })).body;
 assert.equal(undoProof.confirmedMutation?.resourceVersion,2n);
 assert.equal(undoProof.confirmedMutation?.originalRequestId,undone.body.receipt?.requestId);
 assert.equal(undoProof.operation?.active,false);
 assert.equal((await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{
   operationId:mergeOpId,receiptIdempotencyKey:mergeKey
 })).body.confirmedMutation?.originalRequestId,merged.body.receipt?.requestId);
 assert.deepEqual(await sql("SELECT action,actor,request_id FROM crm_audit WHERE tenant_id=? AND subject_id=? ORDER BY rowid","tenant-a",mergeOpId),[
   {action:"identity_resolution.merge",actor:"native-a@example.test",request_id:merged.body.receipt?.requestId},
   {action:"identity_resolution.unmerge",actor:"native-a@example.test",request_id:undone.body.receipt?.requestId}
 ]);
 console.log(JSON.stringify({event:"crm.wave11.identity-compensation-lineage",result:"PASS",
   same_operation:true,original_merge_receipt:true,original_unmerge_receipt:true,authenticated_human_actor:true,original_references_preserved:true}));
 // Create a subsequent source-side reference; current comparison changes,
 // but historical inventory and original receipt must remain byte-stable.
 const laterContactId="merge-later-contact-"+randomUUID();
 await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
   contactPointId:laterContactId,partyId:mergeSourceId,kind:ContactPointKind.EMAIL,
   value:"merge-later-"+randomUUID()+"@example.test",preferred:false,
   precondition:{idempotencyKey:"merge-later-"+randomUUID()}});
 const changedComparison=await fixtureRpc(dispatch,methods.compareParties,viewer,previewPair);
 assert.ok(changedComparison.body.originalReferences.some(r=>r.partyId===mergeSourceId&&
   r.resourceKind==="contact_point"&&r.referenceCount===2n));
 assert.deepEqual((await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId:mergeOpId})).body.originalReferenceSnapshot,
   committedSnapshot);
 // Two different companies sharing a recorded switchboard remain distinct.
 const phoneSuffix=randomUUID();
 const phoneParties=["phone-company-a-"+phoneSuffix,"phone-company-b-"+phoneSuffix] as const;
 for(const [index,partyId] of phoneParties.entries()){
   await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.ORGANIZATION,
     displayName:"Different company "+index,precondition:{idempotencyKey:"phone-party-"+partyId}});
   await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
     contactPointId:"phone-contact-"+partyId,partyId,kind:ContactPointKind.PHONE,
     value:index===0?"+1 (202) 555-0198":"+12025550198",preferred:false,
     precondition:{idempotencyKey:"phone-contact-"+partyId}});
 }
 const phoneAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
 const readPhoneMatches=()=>collectFixturePages(async pageToken=>{
   const {body}=await fixtureRpc(dispatch,methods.findSharedEmailCandidates,viewer,{
     contactKind:SharedContactKind.PHONE,page:{pageSize:1,pageToken}});
   return {items:body.candidates,nextPageToken:body.pageInfo?.nextPageToken};
 });
 const phoneMatches=await readPhoneMatches();
 assert.deepEqual(await readPhoneMatches(),phoneMatches,"Repeated discovery must preserve the complete ordered candidate evidence");
 const phonePair=phoneMatches.find(c=>c.firstParty?.partyId===phoneParties[0]&&c.secondParty?.partyId===phoneParties[1]);
 assert.ok(phonePair?.firstParty&&phonePair.secondParty);
 assert.equal(phonePair.contactKind,SharedContactKind.PHONE);
 assert.equal(phonePair.bothContactsVerified,false);
 const foreignPhone=(await fixtureRpc(dispatch,methods.findSharedEmailCandidates,tenantB,{
   contactKind:SharedContactKind.PHONE,page:{pageSize:100}})).body;
 assert.ok(!foreignPhone.candidates.some(c=>phoneParties.some(p=>p===c.firstParty?.partyId||p===c.secondParty?.partyId)));
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),phoneAudit);
 const phoneReview={leftPartyId:phonePair.firstParty.partyId,rightPartyId:phonePair.secondParty.partyId,
   leftPartyVersion:phonePair.firstParty.version,rightPartyVersion:phonePair.secondParty.version,
   leftContactPointId:phonePair.firstContactPointId,rightContactPointId:phonePair.secondContactPointId,
   leftContactVersion:phonePair.firstContactVersion,rightContactVersion:phonePair.secondContactVersion,
   action:"register",precondition:{idempotencyKey:"phone-register-"+phoneSuffix}};
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,viewer,phoneReview,403);
 const registeredPhone=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,phoneReview)).body;
 assert.equal(registeredPhone.candidateCase?.status,"open");
 assert.deepEqual(registeredPhone.candidateCase?.evidenceHistory[0]?.signalKinds,["shared_recorded_phone_observation"]);
 assert.equal((await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,phoneReview)).body.receipt?.replayed,true);
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{...phoneReview,action:"confirm",
   precondition:{expectedVersion:1n,idempotencyKey:"phone-confirm-"+phoneSuffix}},409);
 const rejectedPhone=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{...phoneReview,action:"dismiss",
   precondition:{expectedVersion:1n,idempotencyKey:"phone-dismiss-"+phoneSuffix}})).body;
 assert.equal(rejectedPhone.candidateCase?.status,"dismissed");
 const phoneComparison=(await fixtureRpc(dispatch,methods.compareParties,viewer,{
   firstPartyId:phoneParties[0],secondPartyId:phoneParties[1]})).body;
 assert.equal(phoneComparison.identityConfirmed,false);
 assert.equal(phoneComparison.operatorConfirmed,false);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{
   operationId:"phone-invalid-merge-"+phoneSuffix,sourcePartyId:phoneParties[0],survivorPartyId:phoneParties[1],
   sourcePartyVersion:1n,survivorPartyVersion:1n,reason:"manual_identity_review",
   precondition:{idempotencyKey:"phone-invalid-merge-"+phoneSuffix}},409);
 console.log(JSON.stringify({event:"crm.native-w10c-shared-phone-review",result:"PASS",distinct_companies:true,
   original_candidate_owner:true,unverified_confirmation_denied:true,dismissed_merge_denied:true,tenant_isolation:true,read_only_discovery:true,replay:true,repeat_order_and_evidence:true}));
 console.log(JSON.stringify({event:"crm.native-l03-merge-lineage",result:"PASS",
   generated_binary:true,role_policy:true,tenant_isolation:true,stale_party_guard:true,
   replay_receipt:true,immutable_history:true,canonical_resolve:true,
   reversible:true,downstream_unchanged:true,audit_atomic:true,
   adapter_failure_unconfirmed:true,same_key_recovery:true,
   original_reference_snapshot:true,reference_snapshot_immutable:true,history_after_later_write:true}));
}

/** Separate disposable tenant keeps scale rows away from legacy bounded CSV
 * and browser fixture datasets. No production identity or Access change. */
export async function verifyIdentityCandidateScale(
 dispatch: RpcDispatch, sql: Sql, admin: string, viewer: string, foreignViewer: string,
) {
 const methods=IdentityResolutionService.method;
 const count=async(statement:string,...bindings:string[])=>{
   const [row]=await sql(statement,...bindings);
   assert.ok(typeof row?.n==="number","Expected a D1 count");
   return row.n;
 };
 // Seed a group of distinct same-name Parties using the original typed owner.
 // Names alone must not create candidate evidence. With 16 shared-email
 // contacts there are 120 pairs, exceeding the former 100-pair cap.
 const scalePrefix="w8-identity-scale-"+randomUUID()+"-";
 const scaleParties=Array.from({length:16},(_,i)=>scalePrefix+String(i).padStart(2,"0"));
 for(const partyId of scaleParties){
   await fixtureRpc(dispatch,PartyService.method.createParty,admin,{
     partyId,kind:PartyKind.PERSON,displayName:"Same name fixture",
     precondition:{idempotencyKey:"w8-scale-party-"+partyId}});
 }
 const distinct=await fixtureRpc(dispatch,methods.compareParties,viewer,{
   firstPartyId:scaleParties[0]!,secondPartyId:scaleParties[1]!});
 assert.equal(distinct.body.firstParty?.displayName,distinct.body.secondParty?.displayName);
 assert.equal(distinct.body.operatorConfirmed,false);
 assert.equal(distinct.body.identityConfirmed,false);
 const nameOnly=await collectFixturePages(async pageToken=>{
   const {body}=await fixtureRpc(dispatch,methods.findSharedEmailCandidates,viewer,
     {page:{pageSize:25,pageToken}});
   return {items:body.candidates,nextPageToken:body.pageInfo?.nextPageToken};
 },25);
 assert.equal(nameOnly.length,0,"Names alone do not add email candidates");
 const seedId=scalePrefix+"contact-0";
 for(const [index,partyId] of scaleParties.entries()){
   await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
     contactPointId:scalePrefix+"contact-"+index,partyId,kind:ContactPointKind.EMAIL,
     value:scalePrefix+"@example.test",preferred:false,
     precondition:{idempotencyKey:"w8-scale-contact-"+partyId}});
 }
 // Disposable D1-only scale padding cloned from a real typed owner snapshot.
 // Every clone has a unique valid ID/email and passes existing D1 triggers.
 // These are synthetic data, not verified or external-source evidence.
 await sql("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<301), "+
   "ids(id,email) AS (SELECT ?||'pad-'||i,'padding-'||i||'@example.test' FROM seq) "+
   "INSERT INTO crm_contact_point_records(tenant,id,party_id,state,version,idem_key,idem_digest,request_id,actor) "+
   "SELECT r.tenant,ids.id,r.party_id,json_set(r.state,'$.contact_point_id',ids.id,'$.normalized_value',ids.email,'$.display_value',ids.email),"+
   "r.version,ids.id||'-key',lower(hex(randomblob(32))),lower(hex(randomblob(16))),r.actor "+
   "FROM ids CROSS JOIN crm_contact_point_records r WHERE r.tenant='tenant-identity-scale' AND r.id=?",
   scalePrefix,seedId);
 const totalContacts=await count("SELECT COUNT(*) AS n FROM crm_contact_point_records WHERE tenant='tenant-identity-scale'");
 assert.ok(totalContacts>300);
 const scaleAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 const started=performance.now();
 const scaled=await collectFixturePages(async pageToken=>{
   const {body}=await fixtureRpc(dispatch,methods.findSharedEmailCandidates,viewer,
     {page:{pageSize:25,pageToken}});
   assert.ok(body.candidates.length<=25);
   return {items:body.candidates,nextPageToken:body.pageInfo?.nextPageToken};
 },25);
 const elapsed=Math.round(performance.now()-started);
 const scalePairs=scaled.map(c=>[c.firstParty?.partyId,c.secondParty?.partyId].join("|"));
 assert.equal(scalePairs.length,120);
 assert.equal(new Set(scalePairs).size,scalePairs.length);
 const pairKeys=scaled.map(c=>[c.firstParty?.partyId??"",c.secondParty?.partyId??""] as const);
 for(let k=1;k<pairKeys.length;k++){
   const [a,b]=pairKeys[k-1]!,[c,d]=pairKeys[k]!;
   assert.ok(a<c||(a===c&&b<d),"candidate pages follow strict pair order");
 }
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),scaleAudit);
 await sendFixtureRpc(dispatch,methods.compareParties,foreignViewer,{
   firstPartyId:scaleParties[0]!,secondPartyId:scaleParties[1]!},404);
 const foreignPage=await fixtureRpc(dispatch,methods.findSharedEmailCandidates,foreignViewer,
   {page:{pageSize:25}});
 assert.ok(foreignPage.body.candidates.every(c=>!c.firstParty?.partyId.startsWith(scalePrefix)&&
   !c.secondParty?.partyId.startsWith(scalePrefix)));
 console.log(JSON.stringify({event:"crm.native-w8-identity-candidate-scale",result:"PASS",
   contacts:totalContacts,pairs:scalePairs.length,page_size:25,elapsed_ms:elapsed,
   no_name_only_match:true,no_read_audit:true,tenant_isolation:true}));

 // Establish one real owner-written active merge as the seed of a synthetic
 // disconnected wide component. All clones preserve the exact owner state
 // format, source/survivor version and the same selected survivor evidence.
 const wideSurvivor=scaleParties[15]!;
 const seedSource=scaleParties[14]!;
 const seedMerge=scalePrefix+"seed-merge";
 await fixtureRpc(dispatch,methods.mergeParty,admin,{
   operationId:seedMerge,sourcePartyId:seedSource,sourcePartyVersion:1n,
   survivorPartyId:wideSurvivor,survivorPartyVersion:1n,
   reason:"manual_identity_review",precondition:{idempotencyKey:seedMerge+"-key"}});
 for(let batch=0;batch<4;batch++){
   const prefix=scalePrefix+"wide-"+batch+"-";
   await sql("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<250), "+
     "ids(id) AS (SELECT ?||i FROM seq) "+
     "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) "+
     "SELECT r.tenant,ids.id,json_set(r.state,'$.party_id',ids.id),r.version,ids.id||'-party-key',"+
     "lower(hex(randomblob(32))),lower(hex(randomblob(16))),r.actor,r.search_name "+
     "FROM ids CROSS JOIN crm_party_records r WHERE r.tenant='tenant-identity-scale' AND r.id=?",
     prefix,seedSource);
   // Use exact generated IDs, not a long LIKE pattern: workerd SQLite has
   // a deliberately small LIKE/GLOB pattern-complexity limit.
   await sql("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<250), "+
     "ids(id) AS (SELECT ?||i FROM seq) "+
     "INSERT INTO crm_identity_merge_records(tenant,id,source_party,survivor_party,state,version,status,idem_key,idem_digest,request_id,actor) "+
     "SELECT r.tenant,p.id||'-merge',p.id,r.survivor_party,"+
     "json_set(r.state,'$.operation_id',p.id||'-merge','$.source_party_id',p.id,'$.decision_ref',p.id||'-merge'),"+
     "r.version,r.status,p.id||'-merge-key',lower(hex(randomblob(32))),lower(hex(randomblob(16))),r.actor "+
     "FROM ids JOIN crm_party_records p ON p.tenant='tenant-identity-scale' AND p.id=ids.id "+
     "JOIN crm_identity_merge_records r ON r.tenant=p.tenant AND r.id=?",
     prefix,seedMerge);
 }
 const activeCount=await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale' AND status='active'");
 assert.equal(activeCount,1001);
 const isolated=[scaleParties[0]!,scaleParties[1]!,scaleParties[2]!] as const;
 const topologyAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 const topologyStarted=performance.now();
 const unrelated=await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:isolated[0]});
 assert.deepEqual(unrelated.body.partyPath,[isolated[0]]);
 const widePath=await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:scalePrefix+"wide-3-250"});
 assert.deepEqual(widePath.body.partyPath,[scalePrefix+"wide-3-250",wideSurvivor]);
 assert.equal((await fixtureRpc(dispatch,methods.compareParties,viewer,{
   firstPartyId:isolated[0],secondPartyId:isolated[1]})).body.operatorConfirmed,false);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),topologyAudit);
 const firstMerge=scalePrefix+"isolated-first";
 const secondMerge=scalePrefix+"isolated-second";
 for(const [operationId,sourcePartyId,survivorPartyId] of [
   [firstMerge,isolated[0],isolated[1]],[secondMerge,isolated[1],isolated[2]],
 ] as const){
   await fixtureRpc(dispatch,methods.mergeParty,admin,{
     operationId,sourcePartyId,sourcePartyVersion:1n,survivorPartyId,survivorPartyVersion:1n,
     reason:"manual_identity_review",precondition:{idempotencyKey:operationId+"-key"}});
 }
 const chain=await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:isolated[0]});
 assert.deepEqual(chain.body.partyPath,[...isolated]);
 assert.deepEqual(chain.body.mergeOperationPath,[firstMerge,secondMerge]);
 await fixtureRpc(dispatch,methods.unmergeParty,admin,{
   operationId:secondMerge,sourcePartyVersion:1n,survivorPartyVersion:1n,
   reason:"incorrect_merge",precondition:{expectedVersion:1n,idempotencyKey:secondMerge+"-undo"}});
 assert.deepEqual((await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:isolated[0]})).body.partyPath,
   [isolated[0],isolated[1]]);
 await sendFixtureRpc(dispatch,methods.resolveCanonicalParty,foreignViewer,{partyId:isolated[0]},404);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale' AND status='active'"),activeCount+1);
 console.log(JSON.stringify({event:"crm.native-w8-local-canonical-topology",result:"PASS",
   unrelated_active_edges:activeCount,elapsed_ms:Math.round(performance.now()-topologyStarted),
   chain:true,reversible:true,no_read_audit:true,tenant_isolation:true}));

 // Prove the existing owner depth bound and the new atomic guard independently
 // of unrelated tenant size. Use exact owner-state clones only for the 63-edge
 // historical seed; the boundary and race are exercised through typed RPCs.
 const depthPrefix=scalePrefix+"depth-";
 const depthId=(n:number)=>depthPrefix+String(n).padStart(3,"0");
 await sql("WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<65), "+
   "ids(id) AS (SELECT ?||printf('%03d',i) FROM seq) "+
   "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) "+
   "SELECT r.tenant,ids.id,json_set(r.state,'$.party_id',ids.id),r.version,ids.id||'-party-key',"+
   "lower(hex(randomblob(32))),lower(hex(randomblob(16))),r.actor,r.search_name "+
   "FROM ids CROSS JOIN crm_party_records r WHERE r.tenant='tenant-identity-scale' AND r.id=?",
   depthPrefix,seedSource);
 // Each clone retains the seed's value digest because all synthetic Parties
 // have the same display name, but pins its own survivor ID and version.
 const seedDepthInsert="INSERT INTO crm_identity_merge_records(tenant,id,source_party,survivor_party,state,version,status,idem_key,idem_digest,request_id,actor) "+
   "SELECT r.tenant,ids.src||'-seed',ids.src,ids.dst,"+
   "json_set(r.state,'$.operation_id',ids.src||'-seed','$.source_party_id',ids.src,"+
   "'$.survivor_party_id',ids.dst,'$.decision_ref',ids.src||'-seed','$.survivorship[0].provenance_party_id',ids.dst,'$.survivorship[1].provenance_party_id',ids.dst),"+
   "r.version,r.status,ids.src||'-seed-key',lower(hex(randomblob(32))),lower(hex(randomblob(16))),r.actor "+
   "FROM ids CROSS JOIN crm_identity_merge_records r WHERE r.tenant='tenant-identity-scale' AND r.id=?";
 await sql("WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM seq WHERE i<62), "+
   "ids(src,dst) AS (SELECT ?||printf('%03d',i),?||printf('%03d',i+1) FROM seq) "+
   seedDepthInsert+" ORDER BY ids.src",depthPrefix,depthPrefix,seedMerge);
 const historical=await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:depthId(0)});
 assert.deepEqual(historical.body.partyPath,Array.from({length:64},(_,i)=>depthId(i)));
 assert.equal(historical.body.mergeOperationPath.length,63);
 const boundaryIntent=(operationId:string,sourcePartyId:string,survivorPartyId:string)=>({
   operationId,sourcePartyId,sourcePartyVersion:1n,survivorPartyId,survivorPartyVersion:1n,
   reason:"manual_identity_review",precondition:{idempotencyKey:operationId+"-key"}
 });
 const atLimit=boundaryIntent(depthPrefix+"accepted",depthId(63),depthId(64));
 const overLimit=boundaryIntent(depthPrefix+"rejected",depthId(64),depthId(65));
 const boundary=await fixtureRpc(dispatch,methods.mergeParty,admin,atLimit);
 assert.equal(boundary.body.operation?.active,true);
 const fullPath=await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:depthId(0)});
 assert.equal(fullPath.body.canonicalPartyId,depthId(64));
 assert.equal(fullPath.body.mergeOperationPath.length,64);
 const boundaryAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 const rejected=await sendFixtureRpc(dispatch,methods.mergeParty,admin,overLimit,409);
 const rejectedDetail=decodeFixtureDetail(DomainErrorDetailSchema,records(record(await rejected.json()).details));
 assert.equal(rejectedDetail.domainCode,"IDENTITY_RESOLUTION_MERGE_GRAPH_DEPTH_EXCEEDED");
 assert.equal(rejectedDetail.commitOutcome,MutationCommitOutcome.REJECTED);
 assert.ok(rejectedDetail.requestId);
 assert.equal(rejectedDetail.requestId,rejected.headers.get("x-request-id"));
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale' AND id=?",
   overLimit.operationId),0);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_reference_snapshots WHERE tenant='tenant-identity-scale' AND operation_id=?",
   overLimit.operationId),0);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant='tenant-identity-scale' AND key=?",
   overLimit.precondition.idempotencyKey),0);
 // Bypass application preflight in the disposable D1 fixture to prove
 // that the atomic trigger itself refuses an otherwise valid root insert.
 await assert.rejects(async()=>sql("WITH ids(src,dst) AS (SELECT ?,?) "+seedDepthInsert,
   depthId(64),depthId(65),seedMerge),/IDENTITY_RESOLUTION_MERGE_GRAPH_DEPTH_EXCEEDED/);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale' AND source_party=?",
   depthId(64)),0);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant='tenant-identity-scale' AND key=?",
   depthId(64)+"-seed-key"),0);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),boundaryAudit);
 // Reset to 63 hops, then race two otherwise admissible root merges.
 // In either commit order, the other command must lose: the survivor has
 // redirected, or the source's incoming chain would reach 65 hops.
 await fixtureRpc(dispatch,methods.unmergeParty,admin,{
   operationId:atLimit.operationId,sourcePartyVersion:1n,survivorPartyVersion:1n,
   reason:"incorrect_merge",precondition:{expectedVersion:1n,idempotencyKey:depthPrefix+"undo"}});
 const raceInputs=[
   boundaryIntent(depthPrefix+"race-left",depthId(63),depthId(64)),
   boundaryIntent(depthPrefix+"race-right",depthId(64),depthId(65))
 ] as const;
 const raceAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 const race=await Promise.all(raceInputs.map(input=>fixtureRpcRace(dispatch,methods.mergeParty,admin,input)));
 assert.equal(race.filter(x=>x.status===200).length,1,"Only one competing root merge can commit");
 assert.ok(race.every(x=>x.status===200||x.status===409||x.status===503));
 for(const [index,input] of raceInputs.entries()){
   const committed=race[index]?.status===200;
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale' AND id=? AND status='active'",input.operationId),committed?1:0);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant='tenant-identity-scale' AND key=?",input.precondition.idempotencyKey),committed?1:0);
 }
 const racedPath=await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId:depthId(0)});
 assert.ok(racedPath.body.mergeOperationPath.length===63||racedPath.body.mergeOperationPath.length===64);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),raceAudit+1);
 console.log(JSON.stringify({event:"crm.native-w8-canonical-depth-guard",result:"PASS",
   accepted_hops:64,rejected_hops:65,d1_trigger_rejection:true,concurrent_single_commit:true,
   receipt_and_audit_atomic:true}));
 // Separate governed candidate review never creates canonical edges.
 const observed=scaled.find(c=>c.firstParty?.partyId===scaleParties[3]&&c.secondParty?.partyId===scaleParties[4]);
 assert.ok(observed?.firstParty&&observed.secondParty);
 const pairRequest={firstPartyId:observed.firstParty.partyId,secondPartyId:observed.secondParty.partyId};
 const empty=(await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,pairRequest)).body;
 assert.ok(empty.caseId&&!empty.candidateCase);
 assert.equal(empty.reviewFreshness,"absent");
 const intent={
   leftPartyId:pairRequest.firstPartyId,rightPartyId:pairRequest.secondPartyId,
   leftPartyVersion:observed.firstParty.version,rightPartyVersion:observed.secondParty.version,
   leftContactPointId:observed.firstContactPointId,rightContactPointId:observed.secondContactPointId,
   leftContactVersion:observed.firstContactVersion,rightContactVersion:observed.secondContactVersion,
   action:"register",precondition:{idempotencyKey:scalePrefix+"review-register"}
 };
 const beforeReview=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,viewer,intent,403);
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{...intent,leftContactVersion:99n},409);
 const registered=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,intent)).body;
 assert.equal(registered.candidateCase?.caseId,empty.caseId);
 assert.equal(registered.candidateCase?.status,"open");
 assert.equal(registered.candidateCase?.version,1n);
 assert.equal((await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,intent)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,{
   caseId:empty.caseId,receiptIdempotencyKey:intent.precondition.idempotencyKey
 })).body.confirmedMutation?.resourceVersion,1n);
 await sendFixtureRpc(dispatch,methods.getDuplicateCandidateCase,foreignViewer,{caseId:empty.caseId},404);
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{
   ...intent,action:"confirm",precondition:{expectedVersion:1n,idempotencyKey:scalePrefix+"review-no-proof"}
 },409);
 const dismissed=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{
   ...intent,action:"dismiss",precondition:{expectedVersion:1n,idempotencyKey:scalePrefix+"review-dismiss"}
 })).body;
 assert.equal(dismissed.candidateCase?.status,"dismissed");
 assert.equal(dismissed.candidateCase?.version,2n);
 assert.equal((await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,pairRequest)).body.reviewFreshness,"not_confirmed");
 assert.deepEqual(dismissed.candidateCase?.evidenceHistory,registered.candidateCase?.evidenceHistory);
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{
   ...intent,action:"confirm",precondition:{expectedVersion:2n,idempotencyKey:scalePrefix+"review-terminal"}
 },409);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_candidate_cases WHERE tenant='tenant-identity-scale' AND id=?",empty.caseId),1);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_candidate_receipts WHERE tenant='tenant-identity-scale'"),2);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeReview+2);
 assert.equal((await fixtureRpc(dispatch,methods.compareParties,viewer,pairRequest)).body.operatorConfirmed,false);
 // Verify the exact shared-email witnesses, then explicitly refresh.
 const verifiedPair=[scaleParties[5]!,scaleParties[6]!] as const;
 const verifiedContacts=verifiedPair.map((_,i)=>scalePrefix+"review-contact-"+i);
 for(const [i,partyId] of verifiedPair.entries()){
   await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{
     contactPointId:verifiedContacts[i]!,partyId,kind:ContactPointKind.EMAIL,
     value:"identity-scale-admin@example.test",preferred:false,
     precondition:{idempotencyKey:scalePrefix+"review-contact-create-"+i}
   });
 }
 const verifiedIntent={
   leftPartyId:verifiedPair[0],rightPartyId:verifiedPair[1],leftPartyVersion:1n,rightPartyVersion:1n,
   leftContactPointId:verifiedContacts[0]!,rightContactPointId:verifiedContacts[1]!,
   leftContactVersion:1n,rightContactVersion:1n,action:"register",
   precondition:{idempotencyKey:scalePrefix+"review-positive-register"}
 };
 const independentPair=()=>sql("SELECT id,version,state FROM crm_party_records WHERE tenant=? AND id IN (?,?) ORDER BY id",
   "tenant-identity-scale",verifiedPair[0],verifiedPair[1]);
 const beforeProposal=await independentPair();
 assert.equal(beforeProposal.length,2);
 const mergeCountBeforeProposal=await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale'");
 const positive=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,verifiedIntent)).body;
 const positiveId=positive.candidateCase?.caseId;
 assert.ok(positiveId);
 for(const [i,contactPointId] of verifiedContacts.entries()){
   await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{
     contactPointId,precondition:{expectedVersion:1n,idempotencyKey:scalePrefix+"review-verify-"+i}
   });
 }
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{
   ...verifiedIntent,action:"confirm",precondition:{expectedVersion:1n,idempotencyKey:scalePrefix+"review-stale"}
 },409);
 const refreshIntent={...verifiedIntent,leftContactVersion:2n,rightContactVersion:2n,action:"refresh",
   precondition:{expectedVersion:1n,idempotencyKey:scalePrefix+"review-refresh"}};
 const beforeRefresh=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 await sql("CREATE TRIGGER fixture_fail_candidate_refresh BEFORE INSERT ON crm_audit "+
   "WHEN NEW.action='identity_resolution.candidate.refresh' BEGIN SELECT RAISE(ABORT,'fixture candidate audit failure'); END;");
 try {
   await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,refreshIntent,503);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_candidate_cases WHERE tenant='tenant-identity-scale' AND id=? AND version=1",positiveId),1);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_candidate_receipts WHERE tenant='tenant-identity-scale' AND key=?",refreshIntent.precondition.idempotencyKey),0);
   assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeRefresh);
 } finally {await sql("DROP TRIGGER fixture_fail_candidate_refresh");}
 const refreshed=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,refreshIntent)).body;
 assert.equal(refreshed.candidateCase?.version,2n);
 assert.equal(refreshed.candidateCase?.evidenceHistory.length,2);
 assert.deepEqual(refreshed.candidateCase?.evidenceHistory[0],positive.candidateCase?.evidenceHistory[0]);
 assert.deepEqual(refreshed.candidateCase?.evidenceHistory[1]?.signalKinds,["shared_verified_email_observation"]);
 const confirmIntent={...refreshIntent,action:"confirm",
   precondition:{expectedVersion:2n,idempotencyKey:scalePrefix+"review-positive-confirm"}};
 const confirmed=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,confirmIntent)).body;
 assert.equal(confirmed.candidateCase?.status,"confirmed_duplicate");
 assert.equal(confirmed.candidateCase?.version,3n);
 assert.deepEqual(confirmed.candidateCase?.evidenceHistory,refreshed.candidateCase?.evidenceHistory);
 assert.equal((await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,confirmIntent)).body.receipt?.replayed,true);
 assert.equal((await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,{
   caseId:positiveId,receiptIdempotencyKey:verifiedIntent.precondition.idempotencyKey
 })).body.confirmedMutation?.resourceVersion,1n);
 const stillDistinct=(await fixtureRpc(dispatch,methods.compareParties,viewer,{
   firstPartyId:verifiedPair[0],secondPartyId:verifiedPair[1]
 })).body;
 assert.equal(stillDistinct.identityConfirmed,false);
 assert.equal(stillDistinct.operatorConfirmed,false);
 assert.deepEqual(await independentPair(),beforeProposal);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale'"),mergeCountBeforeProposal);
 for(const partyId of verifiedPair){
   const canonical=(await fixtureRpc(dispatch,methods.resolveCanonicalParty,viewer,{partyId})).body;
   assert.equal(canonical.canonicalPartyId,partyId);
   assert.deepEqual(canonical.mergeOperationPath,[]);
 }
 console.log(JSON.stringify({event:"crm.wave11.identity-suggestion-no-merge",result:"PASS",
   original_pair_unchanged:true,verified_evidence:true,review_only:true,no_canonical_edge:true}));
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_candidate_receipts WHERE tenant='tenant-identity-scale'"),5);
 console.log(JSON.stringify({event:"crm.native-w8-candidate-review",result:"PASS",
   original_case:true,tenant_isolation:true,viewer_denied:true,source_cas:true,
   no_unverified_confirmation:true,terminal_history:true,receipt_replay:true,no_merge:true,
   contact_version_refresh:true,audit_rollback:true,verified_operator_confirmation:true}));
 const linkedMerge=boundaryIntent(scalePrefix+"review-linked-merge",verifiedPair[0],verifiedPair[1]);
 const beforeLinked=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,linkedMerge,409);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{
   ...linkedMerge,reviewedCandidate:{caseId:positiveId,caseVersion:2n}
 },409);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{
   ...linkedMerge,reviewedCandidate:{caseId:empty.caseId,caseVersion:3n}
 },409);
 const rejectedDismissed=boundaryIntent(scalePrefix+"review-dismissed-merge",pairRequest.firstPartyId,pairRequest.secondPartyId);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,rejectedDismissed,409);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeLinked);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant='tenant-identity-scale' AND key=?",linkedMerge.precondition.idempotencyKey),0);
 const beforeFreshness=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 assert.equal((await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,{caseId:positiveId})).body.reviewFreshness,"current");
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeFreshness);
 // Bypass application preflight using the existing disposable seed helper.
 await assert.rejects(async()=>sql("WITH ids(src,dst) AS (SELECT ?,?) "+seedDepthInsert,
   verifiedPair[0],verifiedPair[1],seedMerge),/IDENTITY_MERGE_REVIEW_STALE_OR_REQUIRED/);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeFreshness);
 const linkedIntent={...linkedMerge,reviewedCandidate:{caseId:positiveId,caseVersion:3n}};
 const linked=(await fixtureRpc(dispatch,methods.mergeParty,admin,linkedIntent)).body;
 assert.equal(linked.operation?.reviewedCandidate?.caseId,positiveId);
 assert.equal(linked.operation?.reviewedCandidate?.caseVersion,3n);
 assert.equal((await fixtureRpc(dispatch,methods.mergeParty,admin,linkedIntent)).body.receipt?.replayed,true);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_records WHERE tenant='tenant-identity-scale' AND id=? AND json_extract(state,'$.decision_ref')=?",linkedMerge.operationId,"candidate-review-v1/"+positiveId+"/3"),1);
 const undone=(await fixtureRpc(dispatch,methods.unmergeParty,admin,{
   operationId:linkedMerge.operationId,sourcePartyVersion:1n,survivorPartyVersion:1n,
   reason:"incorrect_merge",precondition:{expectedVersion:1n,idempotencyKey:scalePrefix+"review-linked-undo"}
 })).body;
 assert.deepEqual(undone.operation?.reviewedCandidate,linked.operation?.reviewedCandidate);
 assert.deepEqual((await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId:linkedMerge.operationId})).body.operation?.reviewedCandidate,linked.operation?.reviewedCandidate);
 assert.equal((await fixtureRpc(dispatch,methods.mergeParty,admin,linkedIntent)).body.receipt?.replayed,true);
 // A new version of an original witness must invalidate even an immutable
 // confirmed case. Historical receipts remain recoverable.
 await fixtureRpc(dispatch,ContactPointService.method.updateContactPoint,admin,{
   contactPointId:verifiedContacts[0]!,value:"identity-scale-changed@example.test",status:1,
   preferred:false,precondition:{expectedVersion:2n,idempotencyKey:scalePrefix+"review-change-witness"}
 });
 const afterWitness=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 const stale=(await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,{caseId:positiveId})).body;
 assert.equal(stale.candidateCase?.status,"confirmed_duplicate");
 assert.equal(stale.reviewFreshness,"witness_changed");
 const staleMerge=boundaryIntent(scalePrefix+"review-stale-witness-merge",verifiedPair[0],verifiedPair[1]);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{...staleMerge,reviewedCandidate:linkedIntent.reviewedCandidate},409);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_identity_merge_receipts WHERE tenant='tenant-identity-scale' AND key=?",staleMerge.precondition.idempotencyKey),0);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),afterWitness);
 assert.equal((await fixtureRpc(dispatch,methods.mergeParty,admin,linkedIntent)).body.receipt?.replayed,true);
 // Restore the original shared address through its owner and verify again.
 await fixtureRpc(dispatch,ContactPointService.method.updateContactPoint,admin,{
   contactPointId:verifiedContacts[0]!,value:"identity-scale-admin@example.test",status:1,
   preferred:false,precondition:{expectedVersion:3n,idempotencyKey:scalePrefix+"review-restore-witness"}
 });
 await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{
   contactPointId:verifiedContacts[0]!,precondition:{expectedVersion:4n,idempotencyKey:scalePrefix+"review-reverify-witness"}
 });
 const reopenIntent={...confirmIntent,action:"reopen",leftContactVersion:5n,
   precondition:{expectedVersion:3n,idempotencyKey:scalePrefix+"review-reopen"}};
 await sendFixtureRpc(dispatch,methods.reviewDuplicateCandidate,viewer,reopenIntent,403);
 const reopened=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,reopenIntent)).body;
 assert.equal(reopened.candidateCase?.version,4n);
 assert.equal(reopened.candidateCase?.status,"open");
 assert.equal(reopened.candidateCase?.supersededDecisions[0]?.version,3n);
 assert.equal(reopened.candidateCase?.supersededDecisions[0]?.status,"confirmed_duplicate");
 assert.equal(reopened.candidateCase?.supersededDecisions[0]?.evidenceCount,2);
 assert.deepEqual(reopened.candidateCase?.evidenceHistory.slice(0,2),confirmed.candidateCase?.evidenceHistory);
 assert.equal((await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,reopenIntent)).body.receipt?.replayed,true);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{...staleMerge,reviewedCandidate:linkedIntent.reviewedCandidate},409);
 const reconfirmed=(await fixtureRpc(dispatch,methods.reviewDuplicateCandidate,admin,{
   ...reopenIntent,action:"confirm",precondition:{expectedVersion:4n,idempotencyKey:scalePrefix+"review-reconfirm"}
 })).body;
 assert.equal(reconfirmed.candidateCase?.version,5n);
 assert.deepEqual(reconfirmed.candidateCase?.supersededDecisions,reopened.candidateCase?.supersededDecisions);
 assert.equal((await fixtureRpc(dispatch,methods.getDuplicateCandidateCase,viewer,{caseId:positiveId})).body.reviewFreshness,"current");
 assert.equal((await fixtureRpc(dispatch,methods.mergeParty,admin,linkedIntent)).body.receipt?.replayed,true);
 const nextMerge=boundaryIntent(scalePrefix+"review-new-round-merge",verifiedPair[0],verifiedPair[1]);
 await sendFixtureRpc(dispatch,methods.mergeParty,admin,{...nextMerge,reviewedCandidate:linkedIntent.reviewedCandidate},409);
 const nextLinked=(await fixtureRpc(dispatch,methods.mergeParty,admin,{
   ...nextMerge,reviewedCandidate:{caseId:positiveId,caseVersion:5n}
 })).body;
 assert.equal(nextLinked.operation?.reviewedCandidate?.caseVersion,5n);
 assert.equal((await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId:linkedMerge.operationId})).body.operation?.reviewedCandidate?.caseVersion,3n);
 console.log(JSON.stringify({event:"crm.native-w8-superseding-review",result:"PASS",
   original_evidence_preserved:true,terminal_decision_preserved:true,version_cas:true,
   replay:true,viewer_denied:true,old_merge_reference_preserved:true,new_merge_version:true}));
 console.log(JSON.stringify({event:"crm.native-w8-reviewed-merge",result:"PASS",review_required:true,
   stale_review_denied:true,dismissed_denied:true,immutable_decision:true,replay_after_unmerge:true,
   direct_trigger_denial:true,read_freshness:true,changed_witness_denied:true,read_only:true}));

 // The 101 real Case creations exercise the production keyset and full
 // reviewed-set commit, isolated from the legacy tenant-A fixtures.
 const suffix=randomUUID(),sourcePartyId="scale-link-source-"+suffix,survivorPartyId="scale-link-target-"+suffix;
 const accountId="scale-link-account-"+suffix,teamId="scale-link-team-"+suffix,queueId="scale-link-queue-"+suffix;
 const operationId="scale-link-merge-"+suffix;
 const pre=()=>({idempotencyKey:randomUUID()});
 for(const partyId of [sourcePartyId,survivorPartyId]){
   await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.ORGANIZATION,
     displayName:"Independent scale organization "+partyId,precondition:pre()});
 }
 const identity=(await fixtureRpc(dispatch,MemberService.method.getMyMembership,admin,{})).body.member?.email;
 assert.ok(identity);
 await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{teamId,name:"Review scale team",roster:{memberEmails:[identity]},precondition:pre()});
 await fixtureRpc(dispatch,CaseService.method.createQueue,admin,{queueId,teamId,name:"Review scale queue",precondition:pre()});
 await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:sourcePartyId,name:"Scale account",precondition:pre()});
 await fixtureRpc(dispatch,methods.mergeParty,admin,{operationId,sourcePartyId,survivorPartyId,
   sourcePartyVersion:1n,survivorPartyVersion:1n,reason:"manual_identity_review",precondition:pre()});
 const ids=Array.from({length:101},(_,i)=>"scale-link-"+suffix+"-"+String(i).padStart(3,"0"));
 for(const caseId of ids){
   await fixtureRpc(dispatch,CaseService.method.createCase,admin,{caseId,accountId,queueId,
     subject:"Scale Case "+caseId,description:"Synthetic original Account association",priority:CasePriority.NORMAL,precondition:pre()});
 }
 const beforeScaleReview=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'");
 const firstRead=(await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId,page:{pageSize:100}})).body;
 const firstPage=firstRead.linkReview;
 assert.ok(firstPage&&!firstPage.complete&&firstRead.pageInfo?.nextPageToken);
 assert.equal(firstPage.links.length,100);
 const lastPage=(await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId,page:{pageSize:100,pageToken:firstRead.pageInfo.nextPageToken}})).body.linkReview;
 assert.ok(lastPage?.complete&&lastPage.links.length===1);
 const links=[...firstPage.links,...lastPage.links];
 assert.deepEqual(links.map(link=>link.resourceId),ids);
 assert.ok(links.every(link=>link.kind===UnmergeLinkKind.ACCOUNT_CASE&&link.partyId===sourcePartyId&&link.accountId===accountId&&link.resourceVersion===1n&&link.accountVersion===1n));
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeScaleReview);
 const undoScale={operationId,sourcePartyVersion:1n,survivorPartyVersion:1n,reason:"incorrect_merge",
   precondition:{expectedVersion:1n,idempotencyKey:randomUUID()}};
 await sendFixtureRpc(dispatch,methods.unmergeParty,admin,{...undoScale,reviewedLinks:firstPage.links},409);
 await sendFixtureRpc(dispatch,methods.unmergeParty,viewer,{...undoScale,reviewedLinks:links},403);
 await sendFixtureRpc(dispatch,methods.getMergeOperation,foreignViewer,{operationId},404);
 const scaleUndo={...undoScale,reviewedLinks:links};
 assert.equal((await fixtureRpc(dispatch,methods.unmergeParty,admin,scaleUndo)).body.operation?.active,false);
 assert.equal((await fixtureRpc(dispatch,methods.unmergeParty,admin,scaleUndo)).body.receipt?.replayed,true);
 const history=await collectFixturePages(async pageToken=>{
   const read=(await fixtureRpc(dispatch,methods.getMergeOperation,viewer,{operationId,page:{pageSize:100,pageToken}})).body;
   const value=read.linkReview;
   assert.ok(value?.committed);
   return {items:value.links,nextPageToken:read.pageInfo?.nextPageToken};
 },100);
 assert.deepEqual(history,links);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant='tenant-identity-scale' AND account_id=?",accountId),101);
 assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-identity-scale'"),beforeScaleReview+1);
 console.log(JSON.stringify({event:"crm.native-w10c-unmerge-link-scale",result:"PASS",links:101,
   stable_keyset:true,partial_commit_denied:true,receipt_replay:true,immutable_history:true,no_owner_rewrite:true}));
}

