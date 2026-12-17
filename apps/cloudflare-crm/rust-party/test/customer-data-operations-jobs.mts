import {PartyKind} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {CasePriority,CaseService} from "../../../../packages/client/gen/crm/support/v2/case_pb.js";
import {BusinessReportField,DealService} from "../../../../packages/client/gen/crm/sales/v2/deal_pb.js";
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {AutomationActionKind,AutomationRunStatus,AutomationService,AutomationTrigger} from "../../../../packages/client/gen/crm/activities/v2/automation_pb.js";
import {PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {ContactPointService} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {PrivacyCaseKind,PrivacyCaseStatus,PrivacyCaseService,PrivacyRestrictionScope} from "../../../../packages/client/gen/crm/customer_privacy/v2/case_pb.js";
import {PartyCsvService} from "../../../../packages/client/gen/crm/customer_data_operations/v2/party_csv_pb.js";
import {
  CustomerDataOperationsSourceService,
  CustomerDataOperationsService,
  CustomerDataExportService,
  ImportJobStatus,
  ImportRowStatus,
  PartialExecutionPolicy,
  ImportSourceFormat,
  ImportTextEncoding,
  ImportHeaderMode,
  ImportParserVersion,
  ImportCanonicalizationVersion,
  PartyExportKind,
  PartyExportField,
  PartyExportJobStatus,
} from "../../../../packages/client/gen/crm/customer_data_operations/v2/customer_data_operations_jobs_pb.js";
import {collectFixturePages,fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type {RpcDispatch} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type JobFixture={
  dispatch:RpcDispatch;
  sql:(query:string,...params:(string|number|null|ArrayBuffer)[])=>Promise<Record<string,unknown>[]>;
  admin:string;
  viewer:string;
};

const sha256=(bytes:Uint8Array)=>new Uint8Array(createHash("sha256").update(bytes).digest());
const hex=(bytes:Uint8Array)=>Buffer.from(bytes).toString("hex");
const parserProfile={
  format:ImportSourceFormat.CSV,
  encoding:ImportTextEncoding.UTF8,
  delimiterAscii:44,
  quoteAscii:34,
  headerMode:ImportHeaderMode.REQUIRED_FIRST_ROW,
  parserVersion:ImportParserVersion.CSV_V1,
  canonicalizationVersion:ImportCanonicalizationVersion.V1,
};
const mapping={
  partyKindColumn:"kind",
  displayNameColumn:"display_name",
  sourceExternalIdColumn:"party_id",
};

async function uploadArtifact(dispatch:RpcDispatch,admin:string,bytes:Uint8Array,key:string){
  const created=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.createPartyImportSourceArtifact,admin,{
    expectedSizeBytes:BigInt(bytes.length),
    expectedSha256:sha256(bytes),
    precondition:{idempotencyKey:key+"-create"},
  });
  const artifactId=created.body.sourceArtifact?.artifactId;
  assert.ok(artifactId,"source artifact must return a stable ID");
  const chunkSize=16*1024;
  for(let offset=0,index=1;offset<bytes.length;offset+=chunkSize,index++){
    const chunk=bytes.slice(offset,Math.min(offset+chunkSize,bytes.length));
    const input:{artifactId:string;chunkIndex:number;chunkSha256:Uint8Array;chunkBytes:Uint8Array;precondition:{idempotencyKey:string}}={
      artifactId,chunkIndex:index,chunkSha256:sha256(chunk),chunkBytes:chunk,
      precondition:{idempotencyKey:key+"-chunk-"+index},
    };
    const appended=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,input);
    assert.equal(appended.body.replayed,false);
    if(index===1){
      const replay=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,input);
      assert.equal(replay.body.replayed,true,"identical chunk retry must be a receipt-backed replay");
      assert.equal(replay.body.sourceArtifact?.receivedSizeBytes,BigInt(chunk.length),
        "replaying a chunk must not append its bytes twice");
    }
  }
  const finalized=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.finalizePartyImportSourceArtifact,admin,{
    artifactId,precondition:{idempotencyKey:key+"-finalize"},
  });
  assert.equal(finalized.body.sourceArtifact?.finalized,true);
  assert.equal(finalized.body.sourceArtifact?.receivedSizeBytes,BigInt(bytes.length));
  return artifactId;
}

async function createImportJob(
  dispatch:RpcDispatch,admin:string,artifactId:string,sourceId:string,sourceName:string,jobId:string,key:string,
  selectedMapping=mapping,selectedParserProfile=parserProfile,
){
  const result=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,{
    importJobId:jobId,artifactId,sourceId,sourceName,sourceSystemId:sourceId,
    parserProfile:selectedParserProfile,mapping:selectedMapping,partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    precondition:{idempotencyKey:key},
  });
  assert.ok(result.body.importJob);
  assert.equal(result.body.importJob.sourceSystemId,sourceId);
  assert.equal(result.body.importJob.parserProfile?.delimiterAscii,selectedParserProfile.delimiterAscii);
  assert.equal(result.body.importJob.mapping?.partyKindColumn,selectedMapping.partyKindColumn);
  assert.equal(result.body.importJob.mapping?.displayNameColumn,selectedMapping.displayNameColumn);
  assert.equal(result.body.importJob.mapping?.sourceExternalIdColumn,selectedMapping.sourceExternalIdColumn);
  assert.ok(result.body.importJob.mappingVersionId);
  return result.body.importJob;
}

async function validateAllRows(dispatch:RpcDispatch,admin:string,job:NonNullable<Awaited<ReturnType<typeof createImportJob>>> ,key:string){
  let current=job;
  let start=1;
  while(start<=current.totalRows){
    const result=await fixtureRpc(dispatch,CustomerDataOperationsService.method.validatePartyImportRows,admin,{
      importJobId:current.importJobId,startRowPosition:start,maxRows:20,
      expectedVersion:current.version,precondition:{idempotencyKey:key+"-"+start},
    });
    assert.ok(result.body.importRows.length>0,"validation must advance the bounded cursor");
    assert.ok(result.body.importRows.length<=20,"validation must stay within the server batch cap");
    start+=result.body.importRows.length;
    current=result.body.importJob!;
  }
  return current;
}

async function executeAllRows(dispatch:RpcDispatch,admin:string,job:NonNullable<Awaited<ReturnType<typeof createImportJob>>>,key:string){
  let current=job;
  let attempt=0;
  while(current.checkpointRowPosition<current.totalRows){
    const result=await fixtureRpc(dispatch,CustomerDataOperationsService.method.startPartyImportExecution,admin,{
      importJobId:current.importJobId,expectedVersion:current.version,
      precondition:{idempotencyKey:key+"-"+attempt++},
    });
    current=result.body.importJob!;
    assert.ok(attempt<=Math.ceil(current.totalRows/20)+1,"execution must make bounded checkpoint progress");
  }
  return current;
}

export async function verifyCustomerDataOperationsJobs({dispatch,sql,admin,viewer,tenantB,runScheduled}:JobFixture&{tenantB:string;runScheduled:(offsetMs?:number)=>Promise<unknown>}){
  const count=async(query:string,...params:(string|number|null|ArrayBuffer)[])=>{
    const [row]=await sql(query,...params);
    if(!row||typeof row.n!=="number")throw new Error("D1 count must be numeric");
    return row.n;
  };
  const migration=await count("SELECT COUNT(*) AS n FROM d1_migrations WHERE name LIKE '0049_customer_data_operations_jobs%'");
  assert.equal(migration,1,"Wrangler clean-install migration ledger must include 0049");

  const registered=await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,admin,{
    displayName:"Durable CSV Job Source",
    precondition:{idempotencyKey:"durable-jobs-source-register"},
  });
  const sourceId=registered.body.source?.sourceId;
  assert.ok(sourceId,"existing source registry must own source identity");

  // 64 bounded rows create a >16 KiB source and require two immutable chunks.
  const sourceText="party_id,kind,display_name,resource_version\r\n"+
    Array.from({length:64},(_,index)=>
      "durable-ext-"+String(index+1).padStart(3,"0")+","+(index<21?"organization":"person")+",Durable Party "+index+" "+"x".repeat(220)+",1\r\n"
    ).join("");
  const sourceBytes=new TextEncoder().encode(sourceText);
  assert.ok(sourceBytes.length>16*1024);
  assert.ok(sourceBytes.length<=256*1024);
  const artifactId=await uploadArtifact(dispatch,admin,sourceBytes,"durable-jobs-source-a");

  // Ordered chunks reject gaps; exact per-chunk replay and final size/hash remain deterministic.
  const orderedBytes=new TextEncoder().encode("firstsecond");
  const orderedCreated=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.createPartyImportSourceArtifact,admin,{
    expectedSizeBytes:BigInt(orderedBytes.length),expectedSha256:sha256(orderedBytes),
    precondition:{idempotencyKey:"durable-jobs-order-create"},
  });
  const orderedId=orderedCreated.body.sourceArtifact?.artifactId;
  assert.ok(orderedId);
  const firstChunk=orderedBytes.slice(0,5),secondChunk=orderedBytes.slice(5);
  const outOfOrder=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,{
    artifactId:orderedId,chunkIndex:2,chunkSha256:sha256(secondChunk),chunkBytes:secondChunk,
    precondition:{idempotencyKey:"durable-jobs-order-gap"},
  });
  assert.equal(outOfOrder.body.code,"aborted","source chunks must be appended in order");
  await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,{
    artifactId:orderedId,chunkIndex:1,chunkSha256:sha256(firstChunk),chunkBytes:firstChunk,
    precondition:{idempotencyKey:"durable-jobs-order-1"},
  });
  await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,{
    artifactId:orderedId,chunkIndex:2,chunkSha256:sha256(secondChunk),chunkBytes:secondChunk,
    precondition:{idempotencyKey:"durable-jobs-order-2"},
  });
  const orderedFinal=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.finalizePartyImportSourceArtifact,admin,{
    artifactId:orderedId,precondition:{idempotencyKey:"durable-jobs-order-finalize"},
  });
  assert.equal(orderedFinal.body.sourceArtifact?.finalized,true);

  // The declared whole-artifact digest is independently verified at finalization.
  const mismatchBytes=new TextEncoder().encode("source-hash-mismatch");
  const wrongDigest=sha256(mismatchBytes);wrongDigest[0]=(wrongDigest[0]??0)^0xff;
  const mismatchCreated=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.createPartyImportSourceArtifact,admin,{
    expectedSizeBytes:BigInt(mismatchBytes.length),expectedSha256:wrongDigest,
    precondition:{idempotencyKey:"durable-jobs-mismatch-create"},
  });
  const mismatchId=mismatchCreated.body.sourceArtifact?.artifactId;
  assert.ok(mismatchId);
  await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,{
    artifactId:mismatchId,chunkIndex:1,chunkSha256:sha256(mismatchBytes),chunkBytes:mismatchBytes,
    precondition:{idempotencyKey:"durable-jobs-mismatch-chunk"},
  });
  const digestMismatch=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.finalizePartyImportSourceArtifact,admin,{
    artifactId:mismatchId,precondition:{idempotencyKey:"durable-jobs-mismatch-finalize"},
  });
  assert.equal(digestMismatch.body.code,"aborted","a wrong whole-artifact SHA-256 must not finalize");

  // A partial upload is a client precondition failure, not an internal Worker error.
  const partialBytes=new TextEncoder().encode("partial-source");
  const expectedCompleteBytes=new TextEncoder().encode("partial-source-complete");
  const incompleteCreated=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.createPartyImportSourceArtifact,admin,{
    expectedSizeBytes:BigInt(expectedCompleteBytes.length),expectedSha256:sha256(expectedCompleteBytes),
    precondition:{idempotencyKey:"durable-jobs-incomplete-create"},
  });
  const incompleteId=incompleteCreated.body.sourceArtifact?.artifactId;
  assert.ok(incompleteId);
  await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.appendPartyImportSourceChunk,admin,{
    artifactId:incompleteId,chunkIndex:1,chunkSha256:sha256(partialBytes),chunkBytes:partialBytes,
    precondition:{idempotencyKey:"durable-jobs-incomplete-chunk"},
  });
  const incompleteFinalize=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.finalizePartyImportSourceArtifact,admin,{
    artifactId:incompleteId,precondition:{idempotencyKey:"durable-jobs-incomplete-finalize"},
  });
  assert.equal(incompleteFinalize.body.code,"failed_precondition",
    "an incomplete source artifact must not fail as an internal error");

  // Malformed UTF-8 is rejected by the Rust parser before it can become an import job.
  const malformedArtifact=await uploadArtifact(dispatch,admin,Uint8Array.of(0xff,0xfe,0x0a),"durable-jobs-malformed");
  const malformedBatch=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.validatePartyImportSourceBatch,admin,{
    artifactId:malformedArtifact,startRowPosition:1,maxRows:20,
  });
  assert.equal(malformedBatch.body.code,"invalid_argument");
  const malformedJob=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,{
    importJobId:"durable-import-job-malformed",artifactId:malformedArtifact,sourceId,
    sourceName:"Malformed CSV",sourceSystemId:sourceId,parserProfile,mapping,
    partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    precondition:{idempotencyKey:"durable-import-job-malformed"},
  });
  assert.equal(malformedJob.body.code,"invalid_argument");

  const sourceBatch=await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.validatePartyImportSourceBatch,admin,{
    artifactId,startRowPosition:1,maxRows:20,
  });
  assert.equal(sourceBatch.body.parsedRows,20);
  assert.equal(sourceBatch.body.nextRowPosition,21);
  assert.equal(sourceBatch.body.sourceExhausted,false);
  assert.equal(sourceBatch.body.sourceSha256Hex,hex(sha256(sourceBytes)));

  // Unknown parser versions fail closed before a job can advertise a supported snapshot.
  const badProfile={...parserProfile,parserVersion:999 as ImportParserVersion};
  const unsupported=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,{
    importJobId:"durable-jobs-unsupported-profile",artifactId,sourceId,sourceName:"Durable CSV Job Source",
    sourceSystemId:sourceId,parserProfile:badProfile,mapping,
    partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    precondition:{idempotencyKey:"durable-jobs-unsupported-profile"},
  });
  assert.equal(unsupported.body.code,"invalid_argument");

  // A retry key is bound to the full pinned parser profile, not only the source and mapping.
  const parserBoundJob=await createImportJob(dispatch,admin,artifactId,sourceId,"Durable CSV Job Source",
    "durable-import-job-parser-bound","durable-import-job-parser-bound-create");
  const alternateParserProfile={...parserProfile,delimiterAscii:59};
  const parserProfileConflict=await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,{
    importJobId:parserBoundJob.importJobId,artifactId,sourceId,sourceName:"Durable CSV Job Source",
    sourceSystemId:sourceId,parserProfile:alternateParserProfile,mapping,
    partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    precondition:{idempotencyKey:"durable-import-job-parser-bound-create"},
  });
  assert.equal(parserProfileConflict.body.code,"aborted",
    "reusing a create key with a different parser profile must conflict");

  // Invalid source identifiers and row keys become row diagnostics instead of aborting the batch.
  // Row keys are compared after the same canonicalization used by the domain identity type.
  // Keep the original CustomerDataOperationsService create RPC covered as well as the
  // source-artifact v2 entry point; both must return the same typed mutation receipt.
  const legacyRouteCreated=await fixtureRpc(dispatch,CustomerDataOperationsService.method.createPartyImportJob,admin,{
    importJobId:"durable-import-job-legacy-route",artifactId,sourceId,
    sourceName:"Durable CSV Job Source",sourceSystemId:sourceId,parserProfile,mapping,
    partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    precondition:{idempotencyKey:"durable-import-job-legacy-route-create"},
  });
  assert.ok(legacyRouteCreated.body.importJob);
  assert.equal(legacyRouteCreated.body.receipt?.replayed,false);

  const identityMapping={...mapping,externalRowKeyColumn:"external_row_key"};
  const identityBytes=new TextEncoder().encode([
    "party_id,kind,display_name,external_row_key",
    " ,person,Missing source identifier,missing-key",
    "x".repeat(513)+",person,Overlong source identifier,long-source-key",
    "valid-ext-003,person,Overlong row key,"+"k".repeat(513),
    "valid-ext-004,person,First duplicate key,shared-key",
    "valid-ext-005,person,Second duplicate key, shared-key ",
  ].join("\r\n")+"\r\n");
  const identityArtifact=await uploadArtifact(dispatch,admin,identityBytes,"durable-jobs-invalid-identities");
  let identityJob=await createImportJob(dispatch,admin,identityArtifact,sourceId,"Durable CSV Job Source",
    "durable-import-job-invalid-identities","durable-import-job-invalid-identities-create",identityMapping);
  identityJob=await validateAllRows(dispatch,admin,identityJob,"durable-import-job-invalid-identities-validate");
  assert.equal(identityJob.validRows,2);
  assert.equal(identityJob.invalidRows,3);
  const identityPage=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:identityJob.importJobId,page:{pageSize:20,pageToken:""},
  });
  const identityRows=new Map(identityPage.body.importRows.map(row=>[row.rowPosition,row]));
  assert.ok(identityRows.get(1)?.diagnostics.some(item=>item.code==="IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID"));
  assert.ok(identityRows.get(2)?.diagnostics.some(item=>item.code==="CUSTOMER_DATA_EXTERNAL_PARTY_IDENTIFIER_INVALID"));
  assert.ok(identityRows.get(3)?.diagnostics.some(item=>item.code==="CUSTOMER_DATA_EXTERNAL_ROW_KEY_INVALID"));
  assert.equal(identityRows.get(4)?.status,ImportRowStatus.VALID);
  assert.equal(identityRows.get(5)?.status,ImportRowStatus.VALID,
    "canonical duplicate row keys must fall back to row position without aborting validation");

  // A repeated explicit CRM target across validation batches is a row conflict,
  // not a failure after the first batch has already created the Party.
  const crossBatchBefore=await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'");
  const crossBatchIdentityBefore=await count("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant='tenant-a'");
  const explicitMapping={...mapping,targetPartyIdColumn:"crm_target"};
  const crossBatchBytes=new TextEncoder().encode([
    "party_id,kind,display_name,crm_target",
    ...Array.from({length:21},(_,i)=>
      "cross-batch-ext-"+i+",person,Target fixture "+i+",cross-batch-target-"+(i===20?0:i)),
  ].join("\r\n")+"\r\n");
  const crossBatchArtifact=await uploadArtifact(dispatch,admin,crossBatchBytes,"durable-jobs-cross-batch-target");
  let crossBatchJob=await createImportJob(dispatch,admin,crossBatchArtifact,sourceId,"Durable CSV Job Source",
    "durable-import-job-cross-batch-target","durable-import-job-cross-batch-target-create",explicitMapping);
  crossBatchJob=await validateAllRows(dispatch,admin,crossBatchJob,"durable-import-job-cross-batch-target-validate");
  assert.equal(crossBatchJob.validRows,20);
  assert.equal(crossBatchJob.invalidRows,1);
  const targetConflict=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:crossBatchJob.importJobId,status:ImportRowStatus.INVALID,page:{pageSize:1}});
  assert.equal(targetConflict.body.importRows.length,1);
  assert.equal(targetConflict.body.pageInfo?.nextPageToken??"","");
  assert.equal(targetConflict.body.importRows[0]?.rowPosition,21);
  assert.ok(targetConflict.body.importRows[0]?.diagnostics.some(d=>d.code==="IMPORT_TARGET_PARTY_CONFLICT"));
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'"),crossBatchBefore);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant='tenant-a'"),crossBatchIdentityBefore);
  await fixtureRpc(dispatch,CustomerDataOperationsService.method.cancelPartyImportJob,admin,{
    importJobId:crossBatchJob.importJobId,expectedVersion:crossBatchJob.version,
    precondition:{idempotencyKey:"durable-import-job-cross-batch-target-cancel"}});

  let job=await createImportJob(dispatch,admin,artifactId,sourceId,"Durable CSV Job Source",
    "durable-import-job-primary","durable-import-job-primary-create");
  assert.equal(job.totalRows,64);
  assert.equal(job.status,ImportJobStatus.CREATED);
  const validated=await validateAllRows(dispatch,admin,job,"durable-import-job-primary-validate");
  assert.equal(validated.validRows,64);
  assert.equal(validated.invalidRows,0);
  assert.equal(validated.version,job.version+4n,"64 rows must be validated in four bounded batches");
  const finalized=await fixtureRpc(dispatch,CustomerDataOperationsService.method.finalizePartyImportValidation,admin,{
    importJobId:validated.importJobId,expectedVersion:validated.version,
    precondition:{idempotencyKey:"durable-import-job-primary-finalize"},
  });
  job=finalized.body.importJob!;
  assert.equal(job.status,ImportJobStatus.VALIDATED);
  const stale=await fixtureRpcError(dispatch,CustomerDataOperationsService.method.startPartyImportExecution,admin,{
    importJobId:job.importJobId,expectedVersion:1n,
    precondition:{idempotencyKey:"durable-import-job-primary-stale-version"},
  });
  assert.equal(stale.body.code,"aborted","stale job version must not execute a batch");

  const beforeImport=await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'");
  const firstImportBatch=await fixtureRpc(dispatch,CustomerDataOperationsService.method.startPartyImportExecution,admin,{
    importJobId:job.importJobId,expectedVersion:job.version,
    precondition:{idempotencyKey:"durable-import-job-primary-execute-first"},
  });
  job=firstImportBatch.body.importJob!;
  assert.equal(job.checkpointRowPosition,20,"one execution call must commit only one bounded batch");
  const resumedImport=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.getPartyImportJob,admin,{
    importJobId:job.importJobId,
  })).body.importJob!;
  assert.equal(resumedImport.checkpointRowPosition,20,"reload must preserve the import checkpoint");
  job=await executeAllRows(dispatch,admin,resumedImport,"durable-import-job-primary-execute-resume");
  assert.equal(job.status,ImportJobStatus.COMPLETED);
  assert.equal(job.checkpointRowPosition,64);
  assert.equal(job.succeededRows,64);
  const afterFirstImport=await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'");
  assert.equal(afterFirstImport,beforeImport+64);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant='tenant-a' AND source_id=?",sourceId),64);

  // Reload/readback uses the same durable job, rows, checkpoints and receipts.
  const reloaded=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.getPartyImportJob,admin,{
    importJobId:job.importJobId,
  })).body.importJob!;
  assert.equal(reloaded.status,ImportJobStatus.COMPLETED);
  assert.equal(reloaded.checkpointRowPosition,64);
  const rowPage=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:job.importJobId,page:{pageSize:100,pageToken:""},
  });
  assert.equal(rowPage.body.importRows.length,64);
  assert.ok(rowPage.body.importRows.every(row=>row.status===ImportRowStatus.SUCCEEDED));
  assert.ok(rowPage.body.importRows.every(row=>row.expectedPartyVersion===undefined));
  assert.equal(reloaded.mappingVersionId,job.mappingVersionId);
  assert.equal(reloaded.mapping?.sourceExternalIdColumn,mapping.sourceExternalIdColumn);
  assert.equal(reloaded.parserProfile?.parserVersion,parserProfile.parserVersion);
  const pageA=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:job.importJobId,status:ImportRowStatus.SUCCEEDED,page:{pageSize:32}});
  assert.equal(pageA.body.importRows.length,32);
  assert.equal(pageA.body.pageInfo?.nextPageToken,"32");
  const pageB=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:job.importJobId,status:ImportRowStatus.SUCCEEDED,page:{pageSize:32,pageToken:"32"}});
  assert.equal(pageB.body.importRows.length,32);
  assert.equal(pageB.body.pageInfo?.nextPageToken??"","");
  assert.deepEqual([...pageA.body.importRows,...pageB.body.importRows].map(row=>row.importRowId),
    rowPage.body.importRows.map(row=>row.importRowId));

  // Same source + same external IDs reuses the already bound Parties, never duplicates them.
  let repeated=await createImportJob(dispatch,admin,artifactId,sourceId,"Durable CSV Job Source",
    "durable-import-job-replay","durable-import-job-replay-create");
  repeated=await validateAllRows(dispatch,admin,repeated,"durable-import-job-replay-validate");
  repeated=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.finalizePartyImportValidation,admin,{
    importJobId:repeated.importJobId,expectedVersion:repeated.version,
    precondition:{idempotencyKey:"durable-import-job-replay-finalize"},
  })).body.importJob!;
  repeated=await executeAllRows(dispatch,admin,repeated,"durable-import-job-replay-execute");
  assert.equal(repeated.status,ImportJobStatus.COMPLETED);
  const repeatRows=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:repeated.importJobId,page:{pageSize:100}});
  assert.equal(repeatRows.body.importRows.length,64);
  assert.ok(repeatRows.body.importRows.every(row=>row.expectedPartyVersion===1n),
    "Matched source rows retain the observed original Party version");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'"),afterFirstImport,
    "same source/external ID must reuse the original Party records");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant='tenant-a' AND source_id=?",sourceId),64);

  // An explicitly different target cannot override the source-owner mapping.
  const remapBefore=await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'");
  const remapIdentityBefore=await count("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant='tenant-a'");
  const primarySourceRow=sourceText.split("\r\n")[1]!;
  const remapBytes=new TextEncoder().encode("party_id,kind,display_name,resource_version,crm_target\r\n"+
    primarySourceRow+",unrelated-explicit-target\r\n");
  const remapArtifact=await uploadArtifact(dispatch,admin,remapBytes,"durable-jobs-source-remap");
  let remapJob=await createImportJob(dispatch,admin,remapArtifact,sourceId,"Durable CSV Job Source",
    "durable-import-job-source-remap","durable-import-job-source-remap-create",explicitMapping);
  remapJob=await validateAllRows(dispatch,admin,remapJob,"durable-import-job-source-remap-validate");
  assert.equal(remapJob.invalidRows,1);
  const remapRows=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:remapJob.importJobId,page:{pageSize:1}});
  assert.ok(remapRows.body.importRows[0]?.diagnostics.some(d=>d.code==="IMPORT_SOURCE_TARGET_MAPPING_CONFLICT"));
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'"),remapBefore);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant='tenant-a'"),remapIdentityBefore);
  await fixtureRpc(dispatch,CustomerDataOperationsService.method.cancelPartyImportJob,admin,{
    importJobId:remapJob.importJobId,expectedVersion:remapJob.version,
    precondition:{idempotencyKey:"durable-import-job-source-remap-cancel"}});

  // A changed identity under the same source/external ID is a visible conflict, not an update.
  const conflictBytes=new TextEncoder().encode(
    "party_id,kind,display_name,resource_version\r\ndurable-ext-001,person,Changed source identity,1\r\n");
  const conflictArtifact=await uploadArtifact(dispatch,admin,conflictBytes,"durable-jobs-source-conflict");
  let conflictJob=await createImportJob(dispatch,admin,conflictArtifact,sourceId,"Durable CSV Job Source",
    "durable-import-job-conflict","durable-import-job-conflict-create");
  conflictJob=await validateAllRows(dispatch,admin,conflictJob,"durable-import-job-conflict-validate");
  assert.equal(conflictJob.invalidRows,1);
  const conflictRows=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,admin,{
    importJobId:conflictJob.importJobId,page:{pageSize:20,pageToken:""},
  });
  const conflictRow=conflictRows.body.importRows[0];
  assert.ok(conflictRow);
  assert.ok(conflictRow.diagnostics.some(item=>item.code==="IMPORT_SOURCE_IDENTITY_CONFLICT"));
  const conflictCancelled=await fixtureRpc(dispatch,CustomerDataOperationsService.method.cancelPartyImportJob,admin,{
    importJobId:conflictJob.importJobId,expectedVersion:conflictJob.version,
    precondition:{idempotencyKey:"durable-import-job-conflict-cancel"},
  });
  assert.equal(conflictCancelled.body.importJob?.status,ImportJobStatus.CANCELLED);
  assert.equal((await fixtureRpc(dispatch,CustomerDataOperationsService.method.getPartyImportJob,admin,{
    importJobId:conflictJob.importJobId,
  })).body.importJob?.status,ImportJobStatus.CANCELLED);

  // Cancellation after a committed batch preserves its checkpoint and prevents further Party writes.
  const cancelSourceText="party_id,kind,display_name,resource_version\r\n"+
    Array.from({length:25},(_,index)=>"cancel-ext-"+String(index+1).padStart(3,"0")+",person,Cancel Party "+index+",1\r\n").join("");
  const cancelArtifact=await uploadArtifact(dispatch,admin,new TextEncoder().encode(cancelSourceText),"durable-jobs-cancel-source");
  let cancelJob=await createImportJob(dispatch,admin,cancelArtifact,sourceId,"Durable CSV Job Source",
    "durable-import-job-partial-cancel","durable-import-job-partial-cancel-create");
  cancelJob=await validateAllRows(dispatch,admin,cancelJob,"durable-import-job-partial-cancel-validate");
  cancelJob=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.finalizePartyImportValidation,admin,{
    importJobId:cancelJob.importJobId,expectedVersion:cancelJob.version,
    precondition:{idempotencyKey:"durable-import-job-partial-cancel-finalize"},
  })).body.importJob!;
  const beforePartialCancel=await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'");
  cancelJob=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.startPartyImportExecution,admin,{
    importJobId:cancelJob.importJobId,expectedVersion:cancelJob.version,
    precondition:{idempotencyKey:"durable-import-job-partial-cancel-first"},
  })).body.importJob!;
  assert.equal(cancelJob.checkpointRowPosition,20);
  cancelJob=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.cancelPartyImportJob,admin,{
    importJobId:cancelJob.importJobId,expectedVersion:cancelJob.version,
    precondition:{idempotencyKey:"durable-import-job-partial-cancel-cancel"},
  })).body.importJob!;
  assert.equal(cancelJob.status,ImportJobStatus.CANCELLED);
  assert.equal(cancelJob.succeededRows,20);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant='tenant-a'"),beforePartialCancel+20);
  const cancelledResume=await fixtureRpcError(dispatch,CustomerDataOperationsService.method.startPartyImportExecution,admin,{
    importJobId:cancelJob.importJobId,expectedVersion:cancelJob.version,
    precondition:{idempotencyKey:"durable-import-job-partial-cancel-resume"},
  });
  assert.equal(cancelledResume.body.code,"failed_precondition");

  // A created export job snapshots selection, writes bounded immutable chunks, and is downloadable after reload.
  const exportCreated=await fixtureRpc(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    exportJobId:"durable-export-job-primary",kindFilter:PartyExportKind.ORGANIZATION,maximumResources:100,
    precondition:{idempotencyKey:"durable-export-job-primary-create"},
  });
  let exportJob=exportCreated.body.exportJob!;
  assert.equal(exportJob.status,PartyExportJobStatus.CREATED);
  assert.deepEqual(exportJob.fields,[PartyExportField.PARTY_ID,PartyExportField.KIND,PartyExportField.DISPLAY_NAME,PartyExportField.RESOURCE_VERSION]);
  assert.match(exportJob.specificationVersionId,/^cdo-export-spec-[a-f0-9]{64}$/);
  const firstExportBatch=await fixtureRpc(dispatch,CustomerDataExportService.method.startPartyExportExecution,admin,{
    exportJobId:exportJob.exportJobId,expectedVersion:exportJob.version,
    precondition:{idempotencyKey:"durable-export-job-primary-start-first"},
  });
  exportJob=firstExportBatch.body.exportJob!;
  assert.equal(exportJob.checkpointManifestPosition,20,"export execution must checkpoint one bounded batch");
  const resumedExport=(await fixtureRpc(dispatch,CustomerDataExportService.method.getPartyExportJob,admin,{
    exportJobId:exportJob.exportJobId,
  })).body.exportJob!;
  assert.equal(resumedExport.checkpointManifestPosition,20,"reload must preserve the export checkpoint");
  exportJob=resumedExport;
  for(let attempt=1;exportJob.status!==PartyExportJobStatus.COMPLETED;attempt++){
    const started=await fixtureRpc(dispatch,CustomerDataExportService.method.startPartyExportExecution,admin,{
      exportJobId:exportJob.exportJobId,expectedVersion:exportJob.version,
      precondition:{idempotencyKey:"durable-export-job-primary-resume-"+attempt},
    });
    exportJob=started.body.exportJob!;
    assert.ok(attempt<5,"bounded export execution must reach a terminal state");
    assert.notEqual(exportJob.status,PartyExportJobStatus.CANCELLED);
  }
  assert.ok(exportJob.chunkCount>0);
  assert.ok(exportJob.sizeBytes<=262144n,"export artifact must remain within the 256 KiB per-job cap");
  const exportReloaded=(await fixtureRpc(dispatch,CustomerDataExportService.method.getPartyExportJob,admin,{
    exportJobId:exportJob.exportJobId,
  })).body.exportJob!;
  assert.equal(exportReloaded.contentSha256Hex,exportJob.contentSha256Hex);
  const chunks:Uint8Array[]=[];
  for(let index=0;index<exportReloaded.chunkCount;index++){
    const chunk=await fixtureRpc(dispatch,CustomerDataExportService.method.getPartyExportArtifactChunk,admin,{
      exportJobId:exportReloaded.exportJobId,chunkIndex:index,
    });
    assert.equal(chunk.body.chunkIndex,index);
    assert.equal(hex(sha256(chunk.body.chunkBytes)),hex(chunk.body.chunkSha256));
    chunks.push(chunk.body.chunkBytes);
  }
  const exportedBytes=new Uint8Array(chunks.reduce((sum,chunk)=>sum+chunk.length,0));
  let offset=0;
  for(const chunk of chunks){exportedBytes.set(chunk,offset);offset+=chunk.length;}
  assert.equal(BigInt(exportedBytes.length),exportReloaded.sizeBytes);
  assert.equal(hex(sha256(exportedBytes)),exportReloaded.contentSha256Hex);
  assert.match(new TextDecoder().decode(exportedBytes),/^party_id,kind,display_name,resource_version\n/);

  const projectedInput={
    exportJobId:"durable-export-job-projected",kindFilter:PartyExportKind.ORGANIZATION,maximumResources:100,
    fields:[PartyExportField.DISPLAY_NAME,PartyExportField.PARTY_ID],
    precondition:{idempotencyKey:"durable-export-job-projected-create"}
  };
  const exportCount=await count("SELECT COUNT(*) AS n FROM crm_customer_data_export_jobs WHERE tenant='tenant-a'");
  assert.equal((await fixtureRpcError(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    ...projectedInput,expectedSpecificationVersionId:exportJob.specificationVersionId
  })).body.code,"failed_precondition");
  for(const fields of [[PartyExportField.DISPLAY_NAME],[PartyExportField.PARTY_ID,PartyExportField.PARTY_ID],[PartyExportField.PARTY_ID,99]]){
    assert.equal((await fixtureRpcError(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
      ...projectedInput,fields
    })).body.code,"invalid_argument");
  }
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_export_jobs WHERE tenant='tenant-a'"),exportCount);
  const projected=(await fixtureRpc(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,projectedInput)).body.exportJob!;
  assert.deepEqual(projected.fields,[PartyExportField.PARTY_ID,PartyExportField.DISPLAY_NAME]);
  assert.notEqual(projected.specificationVersionId,exportJob.specificationVersionId);
  const replay=(await fixtureRpc(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    ...projectedInput,fields:[...projectedInput.fields].reverse(),expectedSpecificationVersionId:projected.specificationVersionId
  })).body;
  assert.equal(replay.receipt?.replayed,true);
  assert.equal(replay.exportJob?.specificationVersionId,projected.specificationVersionId);
  assert.equal((await fixtureRpcError(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    ...projectedInput,fields:[PartyExportField.PARTY_ID]
  })).body.code,"aborted");
  const readProjected=(await fixtureRpc(dispatch,CustomerDataExportService.method.getPartyExportJob,admin,{
    exportJobId:projected.exportJobId
  })).body.exportJob!;
  assert.deepEqual(readProjected.fields,projected.fields);
  assert.equal(readProjected.specificationVersionId,projected.specificationVersionId);

  const viewerChunk=await fixtureRpcError(dispatch,CustomerDataExportService.method.getPartyExportArtifactChunk,viewer,{
    exportJobId:exportReloaded.exportJobId,chunkIndex:0,
  });
  assert.equal(viewerChunk.body.code,"permission_denied",
    "Viewer must not retrieve immutable bulk-export artifact chunks");
  const unspecifiedExportKind=await fixtureRpcError(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    exportJobId:"durable-export-job-unspecified-kind",kindFilter:0,maximumResources:100,
    precondition:{idempotencyKey:"durable-export-job-unspecified-kind"},
  });
  assert.equal(unspecifiedExportKind.body.code,"invalid_argument",
    "UNSPECIFIED must not silently mean ALL for an export scope");

  // Bulk export metadata and artifacts are AdminRead, not ordinary record-level Read.
  const viewerRead=await fixtureRpcError(dispatch,CustomerDataExportService.method.getPartyExportJob,viewer,{
    exportJobId:exportJob.exportJobId,
  });
  assert.equal(viewerRead.body.code,"permission_denied",
    "Viewer must not read bulk-export job metadata");
  const cancelledExport=await fixtureRpc(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    exportJobId:"durable-export-job-cancelled",kindFilter:PartyExportKind.ORGANIZATION,maximumResources:100,
    precondition:{idempotencyKey:"durable-export-job-cancelled-create"},
  });
  let cancelledExportJob=cancelledExport.body.exportJob!;
  cancelledExportJob=(await fixtureRpc(dispatch,CustomerDataExportService.method.startPartyExportExecution,admin,{
    exportJobId:cancelledExportJob.exportJobId,expectedVersion:cancelledExportJob.version,
    precondition:{idempotencyKey:"durable-export-job-cancelled-first-batch"},
  })).body.exportJob!;
  assert.equal(cancelledExportJob.checkpointManifestPosition,20);
  const viewerWrite=await fixtureRpcError(dispatch,CustomerDataExportService.method.cancelPartyExportJob,viewer,{
    exportJobId:cancelledExportJob.exportJobId,
    expectedVersion:cancelledExportJob.version,
    precondition:{idempotencyKey:"durable-export-job-cancelled-viewer-cancel"},
  });
  assert.equal(viewerWrite.body.code,"permission_denied","Viewer must not mutate export jobs");
  const cancelled=await fixtureRpc(dispatch,CustomerDataExportService.method.cancelPartyExportJob,admin,{
    exportJobId:cancelledExportJob.exportJobId,
    expectedVersion:cancelledExportJob.version,
    precondition:{idempotencyKey:"durable-export-job-cancelled-cancel"},
  });
  assert.equal(cancelled.body.exportJob?.status,PartyExportJobStatus.CANCELLED);

  // A selected immutable mapping version must match exactly before any job
  // is created. The two existing typed create entrypoints share the guard.
  const pinnedInput={
    importJobId:"durable-import-job-pinned",artifactId,sourceId,sourceName:"Durable CSV Job Source",sourceSystemId:sourceId,
    parserProfile,mapping,partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    expectedMappingVersionId:remapJob.mappingVersionId,precondition:{idempotencyKey:"durable-import-job-pinned"},
  };
  const pinAuditBefore=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  assert.notEqual(job.mappingVersionId,remapJob.mappingVersionId);
  assert.equal((await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,pinnedInput)).body.code,"failed_precondition");
  assert.equal((await fixtureRpcError(dispatch,CustomerDataOperationsService.method.createPartyImportJob,admin,pinnedInput)).body.code,"failed_precondition");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_import_jobs WHERE tenant='tenant-a' AND id=?",pinnedInput.importJobId),0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),pinAuditBefore);
  const pinned=(await fixtureRpc(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,
    {...pinnedInput,expectedMappingVersionId:job.mappingVersionId})).body.importJob;
  assert.equal(pinned?.mappingVersionId,job.mappingVersionId);
  assert.deepEqual(pinned?.mapping,job.mapping);
  // Both jobs use the same content-addressed mapping. Verify every
  // matching job, in owner key order, with a one-row page boundary.
  assert.equal(crossBatchJob.mappingVersionId,remapJob.mappingVersionId);
  const pinnedPage=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportJobs,viewer,{
    sourceId,mappingVersionId:remapJob.mappingVersionId,page:{pageSize:1}})).body;
  assert.deepEqual(pinnedPage.importJobs.map(j=>j.importJobId),[crossBatchJob.importJobId]);
  assert.equal(pinnedPage.importJobs[0]?.mappingVersionId,remapJob.mappingVersionId);
  assert.ok(pinnedPage.pageInfo?.nextPageToken);
  const pinnedNext=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportJobs,viewer,{
    sourceId,mappingVersionId:remapJob.mappingVersionId,page:{pageSize:1,pageToken:pinnedPage.pageInfo.nextPageToken}})).body;
  assert.deepEqual(pinnedNext.importJobs.map(j=>j.importJobId),[remapJob.importJobId]);
  assert.equal(pinnedNext.importJobs[0]?.mappingVersionId,remapJob.mappingVersionId);
  assert.equal(pinnedNext.pageInfo?.nextPageToken??"","");
  assert.equal((await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportJobs,viewer,{
    sourceId:"missing-source",mappingVersionId:job.mappingVersionId,page:{pageSize:1}})).body.importJobs.length,0);
  console.log(JSON.stringify({event:"crm.native-w8-import-mapping-pin",result:"PASS",exact_version:true,mismatch_no_write:true,source_filter_before_limit:true}));
  // F15 internal source cursors: no provider fixture or fake delivery.
  const sync=CustomerDataOperationsService.method;
  const initialSync=await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId});
  assert.equal(initialSync.body.checkpoint?.sequence,0n);
  assert.equal((await fixtureRpcError(dispatch,sync.getInboundSyncCheckpoint,viewer,{sourceId})).body.code,"permission_denied");
  const inbound={sourceId,expectedSequence:0n,previousCursorSha256:"",nextCursorSha256:"a".repeat(64),
    importJobId:job.importJobId,importJobVersion:job.version,mappingVersionId:job.mappingVersionId,
    artifactSha256:job.sourceSha256Hex,precondition:{idempotencyKey:"sync-inbound-native-1"}};
  assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,viewer,inbound)).body.code,"permission_denied");
  assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,admin,{...inbound,importJobId:remapJob.importJobId})).body.code,"failed_precondition");
  assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,admin,{...inbound,mappingVersionId:remapJob.mappingVersionId})).body.code,"failed_precondition");
  await sql("CREATE TRIGGER fixture_fail_sync_in_audit BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.sync.inbound.commit' BEGIN SELECT RAISE(ABORT,'sync audit unavailable'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,admin,inbound)).body.code,"unavailable");
    assert.equal((await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.checkpoint?.sequence,0n);
    assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_sync_receipts WHERE tenant='tenant-a' AND key=?",inbound.precondition.idempotencyKey),0);
  }finally{await sql("DROP TRIGGER fixture_fail_sync_in_audit");}
  const proofInput={sourceId,receiptIdempotencyKey:inbound.precondition.idempotencyKey};
  assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,proofInput)).body.confirmedMutation,undefined);
  const committedSync=await fixtureRpc(dispatch,sync.commitInboundSyncCheckpoint,admin,inbound);
  assert.equal(committedSync.body.checkpoint?.sequence,1n);
  assert.equal(committedSync.body.checkpoint?.cursorSha256,inbound.nextCursorSha256);
  assert.equal((await fixtureRpc(dispatch,sync.commitInboundSyncCheckpoint,admin,inbound)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,admin,{...inbound,nextCursorSha256:"b".repeat(64)})).body.code,"aborted");
  assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,admin,{...inbound,precondition:{idempotencyKey:"sync-stale-native-2"}})).body.code,"aborted");
  assert.equal((await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.checkpoint?.sequence,1n);
  const beforeProofAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  const inboundProof=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,proofInput)).body.confirmedMutation;
  assert.equal(inboundProof?.resourceVersion,1n);
  assert.equal(inboundProof?.originalRequestId,committedSync.body.receipt?.originalRequestId);
  assert.ok(inboundProof?.requestId);
  assert.notEqual(inboundProof.requestId,inboundProof.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,sync.getSyncMutationReceipt,viewer,proofInput)).body.code,"permission_denied");
  assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{...proofInput,sourceId:"missing-source"})).body.confirmedMutation,undefined);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),beforeProofAudit);
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,viewer,{sourceId,page:{pageSize:1}})).body.code,"permission_denied");
  const outboundPage=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,page:{pageSize:1}})).body;
  assert.equal(outboundPage.records.length,1);assert.ok(outboundPage.pageInfo?.nextPageToken);
  const outgoing=outboundPage.records[0];assert.ok(outgoing&&!outgoing.blockedReason);
  const eventProof={sourceId,outboundEnvelopeSha256:outgoing.envelopeSha256};
  const retryPage=()=>fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,page:{pageSize:1}});
  assert.deepEqual((await retryPage()).body.records[0],outgoing);
  const exact={externalIdSha256:outgoing.externalIdSha256,partyId:outgoing.partyId,
    partyVersion:outgoing.partyVersion,envelopeSha256:outgoing.envelopeSha256};
  const retryExact=()=>fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact});
  const exactBeforeAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  assert.deepEqual((await retryExact()).body.records,[outgoing]);
  assert.equal((await retryExact()).body.pageInfo?.nextPageToken,"");
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact:{...exact,envelopeSha256:"0".repeat(64)}})).body.records,[]);
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact:{...exact,partyVersion:exact.partyVersion+1n}})).body.records,[]);
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact,page:{pageSize:2}})).body.code,"invalid_argument");
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact,page:{pageToken:outgoing.externalIdSha256}})).body.code,"invalid_argument");
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact:{...exact,partyVersion:0n}})).body.code,"invalid_argument");
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,viewer,{sourceId,exact})).body.code,"permission_denied");
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,tenantB,{sourceId,exact})).body.code,"not_found");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),exactBeforeAudit);
  assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventProof)).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpcError(dispatch,sync.getSyncMutationReceipt,admin,{...eventProof,receiptIdempotencyKey:"ambiguous-selector"})).body.code,"invalid_argument");
  assert.equal((await fixtureRpcError(dispatch,sync.getSyncMutationReceipt,admin,{...eventProof,outboundEnvelopeSha256:"invalid"})).body.code,"invalid_argument");
  assert.equal((await fixtureRpcError(dispatch,sync.getSyncMutationReceipt,viewer,eventProof)).body.code,"permission_denied");
  const nextOutbound=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,page:{pageSize:1,pageToken:outboundPage.pageInfo.nextPageToken}})).body;
  assert.notEqual(nextOutbound.records[0]?.externalIdSha256,outgoing.externalIdSha256);
  // P225: real producer publication is distinct from the original consumer
  // acknowledgement. The existing source pulls the exact published event.
  const publish={sourceId,coordinate:exact,precondition:{idempotencyKey:"sync-publish-native-1"}};
  const publishedFeed={sourceId,publishedOnly:true,page:{pageSize:1}};
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,publishedFeed)).body.records,[]);
  assert.equal((await fixtureRpcError(dispatch,sync.publishOutboundSyncRecord,viewer,publish)).body.code,"permission_denied");
  assert.equal((await fixtureRpcError(dispatch,sync.publishOutboundSyncRecord,tenantB,publish)).body.code,"not_found");
  await sql("CREATE TRIGGER fixture_fail_sync_publication_audit BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.sync.outbound.publish' BEGIN SELECT RAISE(ABORT,'publication audit unavailable'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,sync.publishOutboundSyncRecord,admin,publish)).body.code,"unavailable");
    assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,publishedFeed)).body.records,[]);
    assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{sourceId,receiptIdempotencyKey:publish.precondition.idempotencyKey})).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_fail_sync_publication_audit");}
  const published=(await fixtureRpc(dispatch,sync.publishOutboundSyncRecord,admin,publish)).body;
  assert.ok(published.event?.eventId&&published.receipt?.originalRequestId);
  assert.equal(published.receipt.replayed,false);
  // Decoded Protobuf messages include their schema type, unlike request initializers.
  assert.deepEqual(published.event.coordinate,{$typeName:"crm.customer_data_operations.v2.OutboundSyncCoordinate",...exact});
  const eventId=published.event.eventId;
  const publishedExact={sourceId,publishedOnly:true,publishedEventId:eventId};
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,publishedFeed)).body.records,[{...outgoing,publicationEventId:eventId}]);
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,publishedExact)).body.records,[{...outgoing,publicationEventId:eventId}]);
  const publicationReplay=(await fixtureRpc(dispatch,sync.publishOutboundSyncRecord,admin,publish)).body;
  assert.deepEqual(publicationReplay.event,published.event);
  assert.equal(publicationReplay.receipt?.replayed,true);
  assert.equal(publicationReplay.receipt?.originalRequestId,published.receipt.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,sync.publishOutboundSyncRecord,admin,{...publish,precondition:{idempotencyKey:"sync-publish-duplicate-event"}})).body.code,"aborted");
  const publicationProof=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{sourceId,receiptIdempotencyKey:publish.precondition.idempotencyKey})).body.confirmedMutation;
  assert.equal(publicationProof?.originalRequestId,published.receipt.originalRequestId);
  assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventProof)).body.confirmedMutation,undefined,"Publication is not consumer confirmation");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_sync_outbound WHERE tenant='tenant-a' AND external_id_sha256=?",outgoing.externalIdSha256),0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action='customer_data.sync.outbound.publish' AND subject_id=?",eventId),1);
  const ack={sourceId,externalIdSha256:outgoing.externalIdSha256,partyId:outgoing.partyId,partyVersion:outgoing.partyVersion,
    envelopeSha256:outgoing.envelopeSha256,precondition:{idempotencyKey:"sync-outbound-native-1"}};
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,viewer,ack)).body.code,"permission_denied");
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{...ack,envelopeSha256:"0".repeat(64)})).body.code,"aborted");
  await sql("CREATE TRIGGER fixture_fail_sync_out_audit BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.sync.outbound.acknowledge' BEGIN SELECT RAISE(ABORT,'sync audit unavailable'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,ack)).body.code,"unavailable");
    assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_sync_outbound WHERE tenant='tenant-a' AND external_id_sha256=?",outgoing.externalIdSha256),0);
    assert.deepEqual((await retryPage()).body.records[0],outgoing);
    assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventProof)).body.confirmedMutation,undefined);
  }finally{await sql("DROP TRIGGER fixture_fail_sync_out_audit");}
  const acknowledged=await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,ack);
  assert.equal(acknowledged.body.acknowledgement?.partyVersion,outgoing.partyVersion);
  assert.deepEqual((await retryExact()).body.records,[]);
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,publishedExact)).body.records,[]);
  assert.deepEqual((await fixtureRpc(dispatch,sync.publishOutboundSyncRecord,admin,publish)).body.event,published.event);
  console.log(JSON.stringify({event:"crm.wave10.p225-source-publication",result:"PASS",original_source:true,stable_event_id:true,producer_audit_rollback:true,consumer_exact_read:true,one_publication:true,separate_consumer_ack:true,physical_provider:false}));
  const eventReceipt=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventProof)).body.confirmedMutation;
  assert.equal(eventReceipt?.originalRequestId,acknowledged.body.receipt?.originalRequestId);
  assert.equal(eventReceipt?.resourceVersion,outgoing.partyVersion);
  const eventKeyProof={sourceId,receiptIdempotencyKey:ack.precondition.idempotencyKey};
  const keyReceipt=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventKeyProof)).body.confirmedMutation;
  assert.equal(keyReceipt?.originalRequestId,eventReceipt?.originalRequestId);
  assert.equal(keyReceipt?.resourceVersion,eventReceipt?.resourceVersion);
  const recoveredWithoutKey=await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,
    {...ack,precondition:{idempotencyKey:"sync-outbound-restarted-consumer"}});
  assert.equal(recoveredWithoutKey.body.code,"aborted");
  const retriedEventReceipt=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventProof)).body.confirmedMutation;
  assert.equal(retriedEventReceipt?.originalRequestId,eventReceipt?.originalRequestId);
  assert.equal(retriedEventReceipt?.resourceVersion,eventReceipt?.resourceVersion);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_sync_receipts WHERE tenant='tenant-a' AND key=?","sync-outbound-restarted-consumer"),0);
  assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{...eventProof,sourceId:"missing-source"})).body.confirmedMutation,undefined);
  assert.equal((await fixtureRpc(dispatch,sync.getSyncMutationReceipt,tenantB,eventProof)).body.confirmedMutation,undefined);
  // Tenant-wide idempotency keys cannot be reinterpreted as a different
  // outbound source or as a new outbound acknowledgement of an inbound key.
  const collisionAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{
    ...ack,sourceId:"missing-source"
  })).body.code,"aborted");
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{
    ...ack,precondition:{idempotencyKey:inbound.precondition.idempotencyKey}
  })).body.code,"aborted");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),collisionAudit);
  const firstReplay=(await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,ack)).body;
  assert.equal(firstReplay.receipt?.replayed,true);
  assert.equal(firstReplay.receipt?.originalRequestId,eventReceipt?.originalRequestId);
  assert.deepEqual(firstReplay.acknowledgement,acknowledged.body.acknowledgement);
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{...ack,envelopeSha256:"0".repeat(64)})).body.code,"aborted");
  assert.notEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,page:{pageSize:1}})).body.records[0]?.externalIdSha256,outgoing.externalIdSha256);
  const changed=await fixtureRpc(dispatch,PartyService.method.updateParty,admin,{partyId:outgoing.partyId,
    displayName:"Locally edited sync participant",precondition:{expectedVersion:outgoing.partyVersion,idempotencyKey:"sync-party-update-native"}});
  assert.equal(changed.body.party?.version,outgoing.partyVersion+1n);
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{...ack,precondition:{idempotencyKey:"sync-outbound-stale-native"}})).body.code,"aborted");
  const renewed=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,page:{pageSize:1}})).body.records[0];
  assert.equal(renewed?.externalIdSha256,outgoing.externalIdSha256);
  assert.equal(renewed?.partyVersion,outgoing.partyVersion+1n);
  assert.notEqual(renewed?.envelopeSha256,outgoing.envelopeSha256);
  assert.deepEqual((await retryExact()).body.records,[]);
  assert.ok(renewed);
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{
    sourceId,exact:{externalIdSha256:renewed.externalIdSha256,partyId:renewed.partyId,
      partyVersion:renewed.partyVersion,envelopeSha256:renewed.envelopeSha256},
  })).body.records,[renewed]);
  const historicalEvent=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,eventProof)).body.confirmedMutation;
  assert.equal(historicalEvent?.originalRequestId,eventReceipt?.originalRequestId);
  assert.equal(historicalEvent?.resourceVersion,eventReceipt?.resourceVersion);
  // A replay of the original committed event never confirms the newer Party.
  const beforeHistoricalReplay=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  const historicalReplay=(await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,ack)).body;
  assert.equal(historicalReplay.receipt?.replayed,true);
  assert.equal(historicalReplay.receipt?.originalRequestId,eventReceipt?.originalRequestId);
  assert.deepEqual(historicalReplay.acknowledgement,acknowledged.body.acknowledgement);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),beforeHistoricalReplay);
  const beforeOutboundProofAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  const outboundProof=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{
    sourceId,receiptIdempotencyKey:ack.precondition.idempotencyKey
  })).body.confirmedMutation;
  assert.equal(outboundProof?.resourceVersion,outgoing.partyVersion);
  assert.equal(outboundProof?.originalRequestId,acknowledged.body.receipt?.originalRequestId);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),beforeOutboundProofAudit);
  const contractRequest={sourceId,schemaVersion:1,state:1,reason:"Pin supported local sync",precondition:{expectedVersion:0n,idempotencyKey:"sync-contract-native-pin"}};
  assert.equal(initialSync.body.contract?.revision,0n);
  assert.equal((await fixtureRpcError(dispatch,sync.changeSyncContract,viewer,contractRequest)).body.code,"permission_denied");
  assert.equal((await fixtureRpcError(dispatch,sync.changeSyncContract,admin,{...contractRequest,schemaVersion:2})).body.code,"invalid_argument");
  await sql("CREATE TRIGGER fixture_fail_contract_audit BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.sync.contract.change' BEGIN SELECT RAISE(ABORT,'fixture contract audit unavailable'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,sync.changeSyncContract,admin,contractRequest)).body.code,"unavailable");
    assert.equal((await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.contract?.revision,0n);
  }finally{await sql("DROP TRIGGER fixture_fail_contract_audit");}
  const pinnedContract=await fixtureRpc(dispatch,sync.changeSyncContract,admin,contractRequest);
  assert.equal(pinnedContract.body.contract?.revision,1n);
  assert.equal(pinnedContract.body.contract?.externalDeliveryAuthorized,false);
  const localProfile=(await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.supportedProfile!;
  assert.equal(localProfile.schemaVersion,1);
  assert.deepEqual(localProfile.operations,[1,2,3,4]);
  assert.equal(localProfile.externalDeliveryAuthorized,false);
  assert.equal((await fixtureRpcError(dispatch,sync.changeSyncContract,admin,{...contractRequest,state:2,importedProfile:{...localProfile,externalDeliveryAuthorized:true},precondition:{expectedVersion:1n,idempotencyKey:"sync-contract-invalid-profile"}})).body.code,"invalid_argument");
  assert.equal((await fixtureRpc(dispatch,sync.changeSyncContract,admin,contractRequest)).body.receipt?.replayed,true);
  const pinnedProof=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{sourceId,receiptIdempotencyKey:contractRequest.precondition.idempotencyKey})).body.confirmedMutation;
  assert.equal(pinnedProof?.originalRequestId,pinnedContract.body.receipt?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId})).body.code,"aborted");
  const pin={contractSchemaVersion:1,contractRevision:1n};
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...pin,contractSchemaVersion:99})).body.code,"invalid_argument");
  const managed=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...pin,page:{pageSize:1}})).body.records[0];
  assert.ok(managed);
  const managedAck={sourceId,externalIdSha256:managed.externalIdSha256,partyId:managed.partyId,partyVersion:managed.partyVersion,envelopeSha256:managed.envelopeSha256,...pin,precondition:{idempotencyKey:"sync-managed-native-ack"}};
  const managedReceipt=(await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,managedAck)).body.receipt;
  assert.equal((await sql("SELECT contract_revision FROM crm_customer_data_sync_outbound WHERE tenant='tenant-a' AND idem_key=?",managedAck.precondition.idempotencyKey))[0]?.contract_revision,1);
  const suspend={...contractRequest,state:2,reason:"Review source",precondition:{expectedVersion:1n,idempotencyKey:"sync-contract-native-suspend"}};
  assert.equal((await fixtureRpc(dispatch,sync.changeSyncContract,admin,suspend)).body.contract?.revision,2n);
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,contractSchemaVersion:1,contractRevision:2n})).body.code,"failed_precondition");
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact,...pin})).body.code,"aborted");
  assert.equal((await fixtureRpcError(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,exact,contractSchemaVersion:1,contractRevision:2n})).body.code,"failed_precondition");
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{...managedAck,contractRevision:2n,precondition:{idempotencyKey:"sync-managed-new-suspended"}})).body.code,"failed_precondition");
  const recovery=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{sourceId,receiptIdempotencyKey:managedAck.precondition.idempotencyKey})).body.confirmedMutation;
  assert.equal(recovery?.originalRequestId,managedReceipt?.originalRequestId);
  const beforeIdentityRecovery=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  const managedEventRecovery=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{sourceId,outboundEnvelopeSha256:managed.envelopeSha256})).body.confirmedMutation;
  assert.equal(managedEventRecovery?.originalRequestId,managedReceipt?.originalRequestId);
  assert.equal(managedEventRecovery?.resourceVersion,managed.partyVersion);
  assert.equal(managedEventRecovery?.resourceVersion,recovery?.resourceVersion);
  // Suspension forbids a new effect but must not hide a prior commit from
  // its authorized operator or relabel it as a commit at the new revision.
  const suspendedReplay=(await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,managedAck)).body;
  assert.equal(suspendedReplay.receipt?.replayed,true);
  assert.equal(suspendedReplay.receipt?.originalRequestId,managedReceipt?.originalRequestId);
  assert.equal(suspendedReplay.acknowledgement?.envelopeSha256,managed.envelopeSha256);
  assert.equal(suspendedReplay.acknowledgement?.partyVersion,managed.partyVersion);
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{...managedAck,contractRevision:2n})).body.code,"aborted");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),beforeIdentityRecovery);
  assert.deepEqual((await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId,contractRevision:1n})).body.contract,pinnedContract.body.contract);
  assert.equal((await fixtureRpcError(dispatch,sync.changeSyncContract,admin,{...suspend,precondition:{expectedVersion:1n,idempotencyKey:"sync-contract-stale-native"}})).body.code,"aborted");
  assert.equal((await fixtureRpc(dispatch,sync.changeSyncContract,admin,{...contractRequest,reason:"Resume",importedProfile:localProfile,precondition:{expectedVersion:2n,idempotencyKey:"sync-contract-native-resume"}})).body.contract?.revision,3n);
  const reconciled=(await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body;
  assert.equal(reconciled.contract?.revision,3n);
  assert.equal(reconciled.reconciliation?.latestInboundSequence,1n);
  assert.equal(reconciled.reconciliation?.latestInboundContractRevision,0n);
  assert.equal(reconciled.reconciliation?.localOutboundAcknowledgements,2n);
  assert.equal(reconciled.reconciliation?.externalOutcome,1);
  assert.equal((await fixtureRpcError(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId:"missing-source"})).body.code,"not_found");
  // Prepare an independent actual import in tenant B before saturating tenant A.
  const registeredB=await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,tenantB,{
    displayName:"Independent sync quota source",precondition:{idempotencyKey:"sync-quota-b-source"}});
  const sourceB=registeredB.body.source?.sourceId;assert.ok(sourceB);
  const bytesB=new TextEncoder().encode("party_id,kind,display_name\r\nquota-tenant-b,person,Independent Quota B\r\n");
  const artifactB=await uploadArtifact(dispatch,tenantB,bytesB,"sync-quota-b-artifact");
  let jobB=await createImportJob(dispatch,tenantB,artifactB,sourceB,"Independent sync quota source","sync-quota-b-job","sync-quota-b-job-create");
  jobB=await validateAllRows(dispatch,tenantB,jobB,"sync-quota-b-validate");
  jobB=(await fixtureRpc(dispatch,sync.finalizePartyImportValidation,tenantB,{importJobId:jobB.importJobId,expectedVersion:jobB.version,precondition:{idempotencyKey:"sync-quota-b-finalize"}})).body.importJob!;
  jobB=await executeAllRows(dispatch,tenantB,jobB,"sync-quota-b-execute");
  assert.equal(jobB.status,ImportJobStatus.COMPLETED);
  const bInput={sourceId:sourceB,expectedSequence:0n,previousCursorSha256:"",nextCursorSha256:"b".repeat(64),importJobId:jobB.importJobId,importJobVersion:jobB.version,mappingVersionId:jobB.mappingVersionId,artifactSha256:jobB.sourceSha256Hex,precondition:{idempotencyKey:"sync-quota-b-commit"}};
  const bBefore=(await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,tenantB,{sourceId:sourceB})).body.quota;
  assert.ok(bBefore);
  assert.equal(bBefore.limit,120);
  const quotaPin={contractSchemaVersion:1,contractRevision:3n};
  const pending=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...quotaPin,page:{pageSize:2}})).body.records;
  assert.equal(pending.length,2);
  const quotaAck=(record:typeof pending[number],idempotencyKey:string)=>({
    sourceId,...quotaPin,externalIdSha256:record.externalIdSha256,partyId:record.partyId,partyVersion:record.partyVersion,envelopeSha256:record.envelopeSha256,precondition:{idempotencyKey}});
  const allowed=quotaAck(pending[0]!,"sync-quota-a-last-allowed"),blocked=quotaAck(pending[1]!,"sync-quota-a-blocked");
  // Fixture-only seed of the counter, not fabricated journal entries. Use a
  // fresh minute if close to the boundary, to avoid a time-dependent test.
  const clock=(await sql("SELECT unixepoch()%60 AS second"))[0]?.second;
  assert.equal(typeof clock,"number");
  if(Number(clock)>=55)await new Promise(resolve=>setTimeout(resolve,(60-Number(clock))*1000+100));
  await sql("INSERT INTO crm_customer_data_sync_quota(tenant,minute,used) VALUES('tenant-a',unixepoch()/60,119) ON CONFLICT(tenant) DO UPDATE SET minute=excluded.minute,used=excluded.used");
  const quotaState=async()=>(await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.quota;
  assert.equal((await quotaState())?.used,119);
  const beforeQuotaAudit=await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  await sql("CREATE TRIGGER fixture_fail_quota_audit BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.sync.outbound.acknowledge' BEGIN SELECT RAISE(ABORT,'quota audit rollback'); END");
  try{
    assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,allowed)).body.code,"unavailable");
    assert.equal((await quotaState())?.used,119);
  }finally{await sql("DROP TRIGGER fixture_fail_quota_audit");}
  assert.equal((await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,allowed)).body.receipt?.replayed,false);
  assert.equal((await quotaState())?.used,120);
  assert.equal((await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,allowed)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,blocked)).body.code,"resource_exhausted");
  const quotaInbound={...inbound,...quotaPin,expectedSequence:1n,previousCursorSha256:inbound.nextCursorSha256,nextCursorSha256:"c".repeat(64),precondition:{idempotencyKey:"sync-quota-a-blocked-inbound"}};
  assert.equal((await fixtureRpcError(dispatch,sync.commitInboundSyncCheckpoint,admin,quotaInbound)).body.code,"resource_exhausted");
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_sync_receipts WHERE tenant='tenant-a' AND key IN (?,?)",blocked.precondition.idempotencyKey,quotaInbound.precondition.idempotencyKey),0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"),beforeQuotaAudit+1);
  assert.equal((await fixtureRpc(dispatch,sync.commitInboundSyncCheckpoint,tenantB,bInput)).body.checkpoint?.sequence,1n);
  assert.equal((await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,tenantB,{sourceId:sourceB})).body.quota?.used,1);
  assert.equal((await quotaState())?.used,120);
  // Expire the fixture window; the next original write resets the bounded row.
  await sql("UPDATE crm_customer_data_sync_quota SET minute=minute-1 WHERE tenant='tenant-a'");
  assert.equal((await quotaState())?.used,0);
  assert.equal((await fixtureRpc(dispatch,sync.acknowledgeOutboundSyncRecord,admin,blocked)).body.receipt?.replayed,false);
  assert.equal((await quotaState())?.used,1);
  console.log(JSON.stringify({event:"crm.wave10.sync-quota",result:"PASS",atomic_rollback:true,committed_only:true,tenant_isolation:true,receipt_replay:true,minute_reset:true}));
  console.log(JSON.stringify({event:"crm.native-sync-contract-lifecycle",result:"PASS",version_pin:true,viewer_denied:true,audit_rollback:true,replay:true,archive:true,suspend_resume:true,stable_envelope_retry:true,identity_receipt_recovery:true,provider_delivery:false}));
  console.log(JSON.stringify({event:"crm.native-w8-internal-sync",result:"PASS",inbound_complete_only:true,cursor_cas:true,replay:true,
    audit_atomic:true,viewer_denied:true,outbound_versioned:true,local_edit_reappears:true,provider_delivery:false}));
  const listedImportJobs=await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportJobs,admin,{
    page:{pageSize:100,pageToken:""},
  });
  assert.ok(listedImportJobs.body.importJobs.some(item=>item.importJobId===job.importJobId),
    "ListPartyImportJobs must return the persisted import job");
  const listedExportJobs=await fixtureRpc(dispatch,CustomerDataExportService.method.listPartyExportJobs,admin,{
    page:{pageSize:100,pageToken:""},
  });
  assert.ok(listedExportJobs.body.exportJobs.some(item=>item.exportJobId===exportJob.exportJobId),
    "ListPartyExportJobs must return the persisted export job");
  const viewerList=await fixtureRpcError(dispatch,CustomerDataExportService.method.listPartyExportJobs,viewer,{
    page:{pageSize:100,pageToken:""},
  });
  assert.equal(viewerList.body.code,"permission_denied",
    "Viewer must not enumerate bulk-export jobs");

  const exportAudit=await sql(
    "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY rowid",
    exportJob.exportJobId,
  );
  const exportAuditActions=exportAudit.map(row=>row.action);
  assert.ok(exportAuditActions.includes("customer_data.export.job.create"));
  assert.ok(exportAuditActions.includes("customer_data.export.execution.start"));
  assert.ok(exportAudit.every(row=>row.actor!=="system"&&typeof row.request_id==="string"&&row.request_id.length>0));

  const cancelledExportAudit=await sql(
    "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY rowid",
    cancelledExportJob.exportJobId,
  );
  assert.ok(cancelledExportAudit.some(row=>row.action==="customer_data.export.job.cancel"));
  assert.ok(cancelledExportAudit.every(row=>row.actor!=="system"&&typeof row.request_id==="string"&&row.request_id.length>0));

  const importAudit=await sql(
    "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY rowid",
    job.importJobId,
  );
  const importAuditActions=importAudit.map(row=>row.action);
  assert.ok(importAuditActions.includes("customer_data.import.job.create"));
  assert.ok(importAuditActions.includes("customer_data.import.rows.validate"));
  assert.ok(importAuditActions.includes("customer_data.import.validation.finalize"));
  assert.ok(importAuditActions.includes("customer_data.import.execution.start"));
  assert.ok(importAudit.every(row=>row.subject_id===job.importJobId));
  assert.ok(importAudit.every(row=>typeof row.request_id==="string"&&row.request_id.length>0));
  assert.ok(importAudit.every(row=>typeof row.actor==="string"&&row.actor.length>0&&row.actor!=="system"),
    "each import audit event must identify the verified caller, not a synthetic system actor");
  assert.equal(await count(
    "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? AND action='customer_data.import.job.create'",
    job.importJobId,
  ),1,"one successful create receipt must produce exactly one audit event");

  const sourceAudit=await sql(
    "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? ORDER BY rowid",
    artifactId,
  );
  assert.equal(sourceAudit.filter(row=>row.action==="customer_data.import.source_artifact.create").length,1);
  assert.equal(sourceAudit.filter(row=>row.action==="customer_data.import.source_chunk.append").length,2);
  assert.equal(sourceAudit.filter(row=>row.action==="customer_data.import.source_artifact.finalize").length,1);
  assert.ok(sourceAudit.every(row=>row.actor!=="system"&&typeof row.request_id==="string"&&row.request_id.length>0));

  // P225: the original Workflow admits a real publication, not a read
  // or a consumer acknowledgement. Create a separate exact source/account.
  const workflowSource=(await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,admin,{
    displayName:"P225 Workflow source",precondition:{idempotencyKey:randomUUID()},
  })).body.source!.sourceId;
  const workflowBytes=new TextEncoder().encode("party_id,kind,display_name,resource_version\r\np225-workflow-1,organization,P225 Workflow Party,1\r\n");
  const workflowArtifact=await uploadArtifact(dispatch,admin,workflowBytes,"p225-workflow-artifact");
  let workflowJob=await createImportJob(dispatch,admin,workflowArtifact,workflowSource,"P225 Workflow source","p225-workflow-job","p225-workflow-import");
  workflowJob=await validateAllRows(dispatch,admin,workflowJob,"p225-workflow-validate");
  workflowJob=(await fixtureRpc(dispatch,sync.finalizePartyImportValidation,admin,{
    importJobId:workflowJob.importJobId,expectedVersion:workflowJob.version,precondition:{idempotencyKey:randomUUID()},
  })).body.importJob!;
  workflowJob=await executeAllRows(dispatch,admin,workflowJob,"p225-workflow-execute");
  assert.equal(workflowJob.status,ImportJobStatus.COMPLETED);
  const candidate=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId:workflowSource,page:{pageSize:1}})).body.records[0];
  assert.ok(candidate&&!candidate.blockedReason);
  const workflowAccount="p225-account-"+randomUUID();
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{
    accountId:workflowAccount,primaryPartyId:candidate.partyId,name:"P225 Workflow account",precondition:{idempotencyKey:randomUUID()},
  });
  const automation=AutomationService.method;
  const scheduledAt=BigInt(Date.now()+120000);
  const publicationTarget={
    accountId:workflowAccount,sourceId:workflowSource,partyId:candidate.partyId,
    externalIdSha256:candidate.externalIdSha256,partyVersion:candidate.partyVersion,
    envelopeSha256:candidate.envelopeSha256,contractRevision:0n,
  };
  const rule={ruleId:"p225-workflow-"+randomUUID(),trigger:AutomationTrigger.SCHEDULE_DUE,
    enabled:true,omitPrimaryTask:true,taskSubject:"Unused primary",assigneeEmail:"native-a@example.test",
    scheduleAccountId:workflowAccount,scheduleStartMillis:scheduledAt,scheduleIntervalSeconds:0n,
    draftActions:[{kind:AutomationActionKind.PUBLISH_OUTBOUND,key:"publish",subject:"",dependsOn:[],publishOutbound:publicationTarget}]};
  const ruleSaved=(await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,precondition:{idempotencyKey:randomUUID()}})).body.rule;
  assert.ok(ruleSaved);
  const preview=(await fixtureRpc(dispatch,automation.simulateAutomationRule,viewer,{ruleId:rule.ruleId,version:1n,scheduleOccurrenceMillis:scheduledAt})).body;
  assert.equal(preview.hypotheticalEffects.length,1);
  assert.equal(preview.hypotheticalEffects[0]?.capabilityMethod,"crm.customer_data_operations.v2.CustomerDataOperationsService/PublishOutboundSyncRecord");
  const feed={sourceId:workflowSource,publishedOnly:true};
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,feed)).body.records,[]);
  await runScheduled(180001);
  await runScheduled(180001);
  const run=(await fixtureRpc(dispatch,automation.listAutomationRuns,viewer,{ruleId:rule.ruleId,page:{pageSize:10}})).body.runs[0];
  assert.equal(run?.status,AutomationRunStatus.COMMITTED);
  const action=run?.actionEvidence.find(node=>node.kind===AutomationActionKind.PUBLISH_OUTBOUND);
  assert.ok(action);
  const publishedEvents=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,feed)).body.records;
  assert.equal(publishedEvents.length,1);
  const publishedEvent=publishedEvents[0]!;
  assert.ok(publishedEvent.publicationEventId);
  assert.deepEqual(publishedEvent,{...candidate,publicationEventId:publishedEvent.publicationEventId});
  const producer=(await fixtureRpc(dispatch,sync.getSyncMutationReceipt,admin,{
    sourceId:workflowSource,receiptIdempotencyKey:action.taskId,
  })).body.confirmedMutation;
  assert.ok(producer?.originalRequestId);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action='customer_data.sync.outbound.publish' AND subject_id=? AND actor='service:crm-automation'",publishedEvent.publicationEventId),1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_customer_data_sync_outbound WHERE tenant='tenant-a' AND source_id=?",workflowSource),0);
  await runScheduled(180001);
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{...feed,publishedEventId:publishedEvent.publicationEventId})).body.records,publishedEvents);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND action='customer_data.sync.outbound.publish' AND subject_id=?",publishedEvent.publicationEventId),1);
  await fixtureRpc(dispatch,automation.putAutomationRule,admin,{...rule,enabled:false,precondition:{idempotencyKey:randomUUID(),expectedVersion:1n}});
  console.log(JSON.stringify({event:"crm.wave10.p225-workflow-publication",result:"PASS",typed_workflow:true,original_producer_receipt:true,exact_consumer_event:true,one_publication:true,consumer_ack_separate:true,physical_provider:false}));
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({
    event:"crm.native-customer-data-operations-jobs",
    result:"PASS",
    source_chunks:true,chunk_replay:true,final_size_sha256:true,
    pinned_parser_profile:true,server_side_validation:true,
    bounded_validation_batches:4,bounded_execution_batches:4,
    stale_version_denied:true,cancel_persisted:true,
    stable_source_identity_reuse:true,identity_conflict_visible:true,
    export_selection_snapshot:true,immutable_chunk_download_after_reload:true,
    viewer_denied:true,migration_0049:true,
  }));
}

/** A separate disposable tenant proves that shared CSV jobs do not widen a
 * verified subject's scope to the second imported person's rows or artifacts. */
export async function verifyPrivacyDataOperations({dispatch,sql,admin,viewer}:JobFixture){
  const tenant="tenant-privacy-data";
  const registered=await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,admin,{
    displayName:"Privacy scoped source",precondition:{idempotencyKey:"privacy-data-source-register"},
  });
  const sourceId=registered.body.source?.sourceId;
  assert.ok(sourceId);
  const bytes=new TextEncoder().encode("party_id,kind,display_name\r\n"+
    "privacy-person-one,person,Privacy Person One\r\n"+
    "privacy-person-two,person,Privacy Person Two\r\n");
  const artifactId=await uploadArtifact(dispatch,admin,bytes,"privacy-data-source");
  let job=await createImportJob(dispatch,admin,artifactId,sourceId,"Privacy scoped source",
    "privacy-data-import","privacy-data-import-create");
  job=await validateAllRows(dispatch,admin,job,"privacy-data-validate");
  job=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.finalizePartyImportValidation,admin,{
    importJobId:job.importJobId,expectedVersion:job.version,
    precondition:{idempotencyKey:"privacy-data-finalize"},
  })).body.importJob!;
  job=await executeAllRows(dispatch,admin,job,"privacy-data-execute");
  assert.equal(job.succeededRows,2);
  const rows=await sql("SELECT row_id,version,json_extract(state,'$.target_party_id') AS party_id "+
    "FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? ORDER BY row_position",tenant,job.importJobId);
  assert.equal(rows.length,2);
  const own=rows[0],other=rows[1];
  assert.ok(own&&other&&typeof own.party_id==="string"&&typeof other.party_id==="string");
  const ownParty=own.party_id;
  assert.notEqual(ownParty,other.party_id);
  const pin={contractSchemaVersion:1,contractRevision:1n};
  const contractRequest={sourceId,schemaVersion:1,state:1,reason:"Pin privacy evidence source",precondition:{expectedVersion:0n,idempotencyKey:"privacy-data-contract-pin"}};
  assert.equal((await fixtureRpc(dispatch,CustomerDataOperationsService.method.changeSyncContract,admin,contractRequest)).body.contract?.revision,1n);
  const inboundKey="privacy-data-inbound-checkpoint";
  const inbound=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.commitInboundSyncCheckpoint,admin,{
    sourceId,...pin,expectedSequence:0n,previousCursorSha256:"",nextCursorSha256:"d".repeat(64),
    importJobId:job.importJobId,importJobVersion:job.version,mappingVersionId:job.mappingVersionId,
    artifactSha256:job.sourceSha256Hex,precondition:{idempotencyKey:inboundKey},
  })).body.checkpoint;
  assert.equal(inbound?.sequence,1n);
  assert.equal((await sql("SELECT contract_revision FROM crm_customer_data_sync_inbound WHERE tenant=? AND idem_key=?",tenant,inboundKey))[0]?.contract_revision,1);
  const contact=ContactPointService.method,privacy=PrivacyCaseService.method;
  const contactPointId="privacy-data-contact";
  await fixtureRpc(dispatch,contact.createContactPoint,admin,{
    contactPointId,partyId:ownParty,kind:1,value:"privacy-data-admin@example.test",preferred:false,
    precondition:{idempotencyKey:"privacy-data-contact-create"},
  });
  await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
    contactPointId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-data-contact-verify"},
  });
  const caseId="privacy-data-case";
  await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
    caseId,kind:2,precondition:{idempotencyKey:"privacy-data-case-create"},
  });
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
    caseId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-data-case-submit"},
  });
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
    caseId,partyId:ownParty,contactPointId,
    precondition:{expectedVersion:2n,idempotencyKey:"privacy-data-case-verify"},
  });
  const knownScope=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
  assert.equal(knownScope.owners.find(o=>o.ownerModuleId==="crm.customer-data-operations")?.partial,false,
    "Fully attributed local source rows and receipts prove owner scope");
  assert.equal(knownScope.complete,false,"Owner completeness is not an approved global snapshot");
  const disclosureCase="privacy-data-approved-row-disclosure";
  await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
    caseId:disclosureCase,kind:PrivacyCaseKind.ACCESS,precondition:{idempotencyKey:disclosureCase+"-create"}});
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
    caseId:disclosureCase,precondition:{expectedVersion:1n,idempotencyKey:disclosureCase+"-submit"}});
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
    caseId:disclosureCase,partyId:ownParty,contactPointId,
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
  const disclosureAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant);
  const disclosure=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,disclosureInput)).body.disclosureBundle;
  assert.ok(disclosure);
  assert.equal(disclosure.importRows.length,1);
  const disclosedRow=disclosure.importRows[0];
  assert.equal(disclosedRow?.row?.importRowId,own.row_id);
  assert.equal(disclosedRow?.row?.targetPartyId,ownParty);
  assert.equal(disclosedRow?.row?.displayName,"Privacy Person One");
  assert.equal(disclosedRow?.row?.version,BigInt(Number(own.version)));
  assert.equal(disclosedRow?.row?.sourceExternalIdSha256,"");
  assert.equal(disclosedRow?.importJobId,job.importJobId);
  assert.equal(disclosedRow?.sourceId,sourceId);
  assert.ok(!disclosure.importRows.some(item=>item.row?.importRowId===other.row_id));
  assert.ok(!disclosure.unresolvedItems.some(item=>item.resourceId===own.row_id));
  assert.equal(disclosure.manifestItemCount,disclosure.disclosedItemCount+disclosure.unresolvedItems.length);
  assert.equal((await fixtureRpcError(dispatch,privacy.getPrivacyPlan,viewer,disclosureInput)).body.code,"permission_denied");
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant),disclosureAudit);
  console.log(JSON.stringify({event:"crm.native-w8-privacy-import-row-disclosure",result:"PASS",exact_subject:true,exact_version:true,shared_artifact_excluded:true,read_only:true}));
  const createdExport=await fixtureRpc(dispatch,CustomerDataExportService.method.createPartyExportJob,admin,{
    exportJobId:"privacy-data-export",kindFilter:PartyExportKind.PERSON,maximumResources:2,
    precondition:{idempotencyKey:"privacy-data-export-create"},
  });
  const exportJob=(await fixtureRpc(dispatch,CustomerDataExportService.method.startPartyExportExecution,admin,{
    exportJobId:"privacy-data-export",expectedVersion:createdExport.body.exportJob!.version,
    precondition:{idempotencyKey:"privacy-data-export-execute"},
  })).body.exportJob!;
  assert.equal(exportJob.status,PartyExportJobStatus.COMPLETED);
  const ordinaryExportMethods=CustomerDataExportService.method;
  const ordinaryDownload={exportJobId:exportJob.exportJobId,chunkIndex:1};
  const priorExportChunk=(await fixtureRpc(dispatch,ordinaryExportMethods.getPartyExportArtifactChunk,admin,ordinaryDownload)).body.chunkBytes;
  assert.ok(priorExportChunk.length>0);
  // Approved processing restriction suppresses only the original subject's
  // outbound envelope; the other source-bound person remains available.
  const sync=CustomerDataOperationsService.method;
  const beforeRestriction=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...pin,page:{pageSize:25}})).body.records;
  const originalEnvelope=beforeRestriction.find(row=>row.partyId===ownParty);
  assert.ok(originalEnvelope?.envelopeSha256);
  const restrictionCase="privacy-data-sync-restriction";
  const observation=restrictionCase+"-observation",discovery=restrictionCase+"-discovery";
  await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
    caseId:restrictionCase,kind:PrivacyCaseKind.RESTRICT_PROCESSING,precondition:{idempotencyKey:"create-"+restrictionCase}});
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
    caseId:restrictionCase,precondition:{expectedVersion:1n,idempotencyKey:"submit-"+restrictionCase}});
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
    caseId:restrictionCase,partyId:ownParty,contactPointId,
    precondition:{expectedVersion:2n,idempotencyKey:"verify-"+restrictionCase}});
  await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
    captureId:observation,caseId:restrictionCase,expectedCaseVersion:3n,precondition:{idempotencyKey:"capture-"+observation}});
  await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
    captureId:discovery,caseId:restrictionCase,expectedCaseVersion:3n,finalizeFromCaptureId:observation,
    precondition:{idempotencyKey:"capture-"+discovery}});
  await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
    caseId:restrictionCase,discoveryCaptureId:discovery,jurisdictionCode:"EU",policyAuthorityReference:"fixture-policy-authority",
    precondition:{expectedVersion:3n,idempotencyKey:"plan-"+restrictionCase}});
  const restrictionPlan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId:restrictionCase})).body;
  await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
    caseId:restrictionCase,planId:restrictionPlan.privacyCase?.actionPlanId??"",planDigest:restrictionPlan.planDigest,
    precondition:{expectedVersion:6n,idempotencyKey:"approve-"+restrictionCase}});
  const restrictionId=restrictionCase+"-effect";
  // C298: the first actual owner requests after the confirmed restriction
  // must already enforce it, without a cache refresh, retry or sleep.
  // This is a proposed native fixture budget, not a production latency SLO.
  const nativeObservationBudgetMs=2000;
  const restrictionStarted=performance.now();
  const placed=await fixtureRpc(dispatch,privacy.placeCommunicationRestriction,admin,{
    restrictionId,privacyCaseId:restrictionCase,expectedPrivacyCaseVersion:7n,
    approvedPlanId:restrictionPlan.privacyCase?.actionPlanId??"",approvedPlanDigest:restrictionPlan.planDigest,
    scope:PrivacyRestrictionScope.PROCESSING_AND_COMMUNICATION,precondition:{idempotencyKey:"place-"+restrictionId}});
  const restrictionConfirmed=performance.now();
  assert.equal(placed.body.restriction?.status,"active");
  assert.ok(placed.body.receipt);
  const [firstOutbound,firstDownload]=await Promise.all([
    fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...pin,page:{pageSize:25}})
      .then(response=>({response,observedAt:performance.now()})),
    fixtureRpcError(dispatch,ordinaryExportMethods.getPartyExportArtifactChunk,admin,ordinaryDownload)
      .then(response=>({response,observedAt:performance.now()})),
  ]);
  const firstRecords=firstOutbound.response.body.records;
  const firstBlocked=firstRecords.find(row=>row.partyId===ownParty);
  assert.equal(firstBlocked?.blockedReason,"PRIVACY_PROCESSING_RESTRICTED");
  assert.equal(firstBlocked?.displayName,"");
  assert.equal(firstBlocked?.envelopeSha256,"");
  assert.equal(firstBlocked?.kind,0);
  const exactBlocked=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{
    sourceId,...pin,exact:{externalIdSha256:originalEnvelope.externalIdSha256,partyId:originalEnvelope.partyId,
      partyVersion:originalEnvelope.partyVersion,envelopeSha256:originalEnvelope.envelopeSha256},
  })).body.records;
  assert.deepEqual(exactBlocked,[firstBlocked]);
  assert.deepEqual(firstRecords.find(row=>row.partyId===other.party_id),beforeRestriction.find(row=>row.partyId===other.party_id));
  assert.equal(firstDownload.response.body.code,"not_found");
  const outboundObservedMs=firstOutbound.observedAt-restrictionConfirmed;
  const downloadObservedMs=firstDownload.observedAt-restrictionConfirmed;
  const maximumObservedMs=Math.max(outboundObservedMs,downloadObservedMs);
  const metric={event:"crm.native-w10c-privacy-restriction-freshness",
    result:maximumObservedMs<=nativeObservationBudgetMs?"PASS":"FAIL",
    native_budget_ms:nativeObservationBudgetMs,placement_ms:Math.ceil(restrictionConfirmed-restrictionStarted),
    outbound_after_confirmation_ms:Math.ceil(outboundObservedMs),download_after_confirmation_ms:Math.ceil(downloadObservedMs),
    end_to_end_ms:Math.ceil(Math.max(firstOutbound.observedAt,firstDownload.observedAt)-restrictionStarted),
    first_read_enforced:true,other_subject_unchanged:true,external_delivery:false};
  console.log(JSON.stringify(metric));
  assert.ok(maximumObservedMs<=nativeObservationBudgetMs,"First signed restriction observation exceeded the native fixture budget");
  // A second validation-only job has the same authoritative source identity
  // for two existing subjects and a third as-yet-unresolved identifier.
  const secondBytes=new TextEncoder().encode("party_id,kind,display_name\r\n"+
    "privacy-person-one,person,Privacy Person One\r\n"+
    "privacy-person-two,person,Privacy Person Two\r\n"+
    "privacy-unresolved,person,Privacy Person One\r\n");
  const secondArtifact=await uploadArtifact(dispatch,admin,secondBytes,"privacy-data-source-second");
  let preparedJob=await createImportJob(dispatch,admin,secondArtifact,sourceId,"Privacy scoped source",
    "privacy-data-prepared","privacy-data-prepared-create");
  preparedJob=await validateAllRows(dispatch,admin,preparedJob,"privacy-data-prepared-validate");
  const preparedRows=await sql("SELECT row_id,version,status,json_extract(state,'$.prepared_party.party_id') AS party_id "+
    "FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? ORDER BY row_position",tenant,preparedJob.importJobId);
  assert.equal(preparedRows.length,3);
  assert.ok(preparedRows.every(row=>row.status==="valid"));
  const preparedOwn=preparedRows.find(row=>row.party_id===ownParty);
  assert.ok(preparedOwn);
  assert.equal(preparedRows.filter(row=>row.party_id===other.party_id).length,1);
  assert.equal(preparedRows.filter(row=>row.party_id!==ownParty&&row.party_id!==other.party_id).length,1);
  preparedJob=(await fixtureRpc(dispatch,sync.finalizePartyImportValidation,admin,{
    importJobId:preparedJob.importJobId,expectedVersion:preparedJob.version,
    precondition:{idempotencyKey:"privacy-data-prepared-finalize"},
  })).body.importJob!;
  const restrictedExecution={importJobId:preparedJob.importJobId,expectedVersion:preparedJob.version,
    precondition:{idempotencyKey:"privacy-data-restricted-import-execute"}};
  const importBefore=await sql("SELECT version,status,state FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",
    tenant,preparedJob.importJobId);
  const rowsBefore=await sql("SELECT row_id,version,status FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? ORDER BY row_position",
    tenant,preparedJob.importJobId);
  const importReceiptsBefore=await sql("SELECT COUNT(*) AS n FROM crm_party_import_receipts WHERE tenant=?",tenant);
  const observationsBefore=await sql("SELECT COUNT(*) AS n FROM crm_party_source_field_observations WHERE tenant=?",tenant);
  const partiesBefore=await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",tenant);
  const blockedExport=(await fixtureRpc(dispatch,ordinaryExportMethods.createPartyExportJob,admin,{
    exportJobId:"privacy-data-restricted-export",kindFilter:PartyExportKind.PERSON,maximumResources:2,
    precondition:{idempotencyKey:"privacy-data-restricted-export-create"},
  })).body.exportJob!;
  const restrictedExportExecution={exportJobId:blockedExport.exportJobId,expectedVersion:blockedExport.version,
    precondition:{idempotencyKey:"privacy-data-restricted-export-execute"}};
  const exportBefore=await sql("SELECT version,status,state FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
    tenant,blockedExport.exportJobId);
  const blockedAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant);
  assert.equal((await fixtureRpcError(dispatch,ordinaryExportMethods.startPartyExportExecution,admin,
    restrictedExportExecution)).body.code,"failed_precondition");
  assert.deepEqual(await sql("SELECT version,status,state FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
    tenant,blockedExport.exportJobId),exportBefore);
  assert.deepEqual(await sql("SELECT party_id FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?",
    tenant,blockedExport.exportJobId),[]);
  assert.deepEqual(await sql("SELECT chunk_index FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",
    tenant,blockedExport.exportJobId),[]);
  assert.deepEqual(await sql("SELECT key FROM crm_customer_data_operation_receipts WHERE tenant=? AND key=?",
    tenant,restrictedExportExecution.precondition.idempotencyKey),[]);
  for(const chunkIndex of [0,1]){
    assert.equal((await fixtureRpcError(dispatch,ordinaryExportMethods.getPartyExportArtifactChunk,admin,
      {...ordinaryDownload,chunkIndex})).body.code,"not_found");
  }
  assert.equal((await fixtureRpcError(dispatch,sync.startPartyImportExecution,admin,restrictedExecution)).body.code,"failed_precondition");
  assert.deepEqual(await sql("SELECT version,status,state FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",
    tenant,preparedJob.importJobId),importBefore);
  assert.deepEqual(await sql("SELECT row_id,version,status FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? ORDER BY row_position",
    tenant,preparedJob.importJobId),rowsBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_party_import_receipts WHERE tenant=?",tenant),importReceiptsBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_party_source_field_observations WHERE tenant=?",tenant),observationsBefore);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",tenant),partiesBefore);
  assert.deepEqual(await sql("SELECT key FROM crm_customer_data_operation_receipts WHERE tenant=? AND key=?",
    tenant,restrictedExecution.precondition.idempotencyKey),[]);

  const blocked=(await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...pin,page:{pageSize:25}})).body.records;
  const blockedSubject=blocked.find(row=>row.partyId===ownParty);
  assert.equal(blockedSubject?.blockedReason,"PRIVACY_PROCESSING_RESTRICTED");
  assert.equal(blockedSubject?.displayName,"");
  assert.equal(blockedSubject?.envelopeSha256,"");
  assert.equal(blockedSubject?.kind,0);
  const blockedReconciliation=(await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.reconciliation;
  assert.ok(blockedReconciliation);
  assert.equal(blockedReconciliation.currentUnacknowledgedBindings,BigInt(blocked.length));
  assert.equal(blockedReconciliation.indexedPrivacyBlockedBindings,1n);
  assert.equal(blockedReconciliation.indexedLineageBlockedBindings,0n);
  assert.equal(blockedReconciliation.bindingsWithoutIndexedBlock,BigInt(blocked.length-1));
  assert.equal(blockedReconciliation.externalOutcome,1);
  assert.deepEqual(blocked.find(row=>row.partyId===other.party_id),beforeRestriction.find(row=>row.partyId===other.party_id));
  assert.equal((await fixtureRpcError(dispatch,sync.acknowledgeOutboundSyncRecord,admin,{
    sourceId,...pin,externalIdSha256:originalEnvelope.externalIdSha256,partyId:ownParty,partyVersion:originalEnvelope.partyVersion,
    envelopeSha256:originalEnvelope.envelopeSha256,precondition:{idempotencyKey:"privacy-data-sync-restricted-ack"}
  })).body.code,"failed_precondition");
  assert.deepEqual(await sql("SELECT party_id FROM crm_customer_data_sync_outbound WHERE tenant=?",tenant),[]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant),blockedAudit);
  await fixtureRpc(dispatch,privacy.releaseCommunicationRestriction,admin,{
    restrictionId,precondition:{expectedVersion:1n,idempotencyKey:"release-"+restrictionId}});
  assert.deepEqual((await fixtureRpc(dispatch,sync.listOutboundSyncRecords,admin,{sourceId,...pin,page:{pageSize:25}})).body.records,beforeRestriction);
  const releasedReconciliation=(await fixtureRpc(dispatch,sync.getInboundSyncCheckpoint,admin,{sourceId})).body.reconciliation;
  assert.ok(releasedReconciliation);
  assert.equal(releasedReconciliation.indexedPrivacyBlockedBindings,0n);
  assert.equal(releasedReconciliation.indexedLineageBlockedBindings,0n);
  assert.equal(releasedReconciliation.bindingsWithoutIndexedBlock,BigInt(beforeRestriction.length));
  assert.equal(releasedReconciliation.externalOutcome,1);
  assert.deepEqual((await fixtureRpc(dispatch,ordinaryExportMethods.getPartyExportArtifactChunk,admin,ordinaryDownload)).body.chunkBytes,
    priorExportChunk);
  console.log(JSON.stringify({event:"crm.native-w8-processing-restriction-outbound-sync",result:"PASS",subject_only:true,values_withheld:true,ack_denied:true,read_only:true,released:true,external_delivery:false}));
  // Invalid values do not establish identity. Only the original source
  // binding addresses a diagnostic to a known subject; a similar name does not.
  const conflictBytes=new TextEncoder().encode("party_id,kind,display_name\r\n"+
    "privacy-person-one,person,Conflicting name for subject\r\n"+
    "privacy-person-two,person,Conflicting name for other\r\n"+
    "privacy-unresolved,unknown,Privacy Person One\r\n");
  const conflictArtifact=await uploadArtifact(dispatch,admin,conflictBytes,"privacy-data-conflicts");
  // A tenant-wide operation key already belongs to source artifact creation.
  // Cross-operation reuse must fail without creating a job or another audit.
  const collisionAudit=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant);
  assert.equal((await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.createPartyImportJobFromSourceArtifact,admin,{
    importJobId:"privacy-data-conflicts",artifactId:conflictArtifact,sourceId,sourceName:"Privacy scoped source",sourceSystemId:sourceId,
    parserProfile,mapping,partialExecutionPolicy:PartialExecutionPolicy.ALL_VALID_ROWS,
    precondition:{idempotencyKey:"privacy-data-conflicts-create"},
  })).body.code,"aborted");
  assert.deepEqual(await sql("SELECT id FROM crm_customer_data_import_jobs WHERE tenant=? AND id=?",tenant,"privacy-data-conflicts"),[]);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant),collisionAudit);
  let conflictJob=await createImportJob(dispatch,admin,conflictArtifact,sourceId,"Privacy scoped source",
    "privacy-data-conflicts","privacy-data-conflicts-job-create");
  conflictJob=await validateAllRows(dispatch,admin,conflictJob,"privacy-data-conflicts-validate");
  assert.equal(conflictJob.invalidRows,3);
  const conflictRows=await sql("SELECT row_id,version,status FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? ORDER BY row_position",
    tenant,conflictJob.importJobId);
  assert.equal(conflictRows.length,3);
  assert.ok(conflictRows.every(row=>row.status==="invalid"));
  const ownConflict=conflictRows[0]!;
  const selection=await sql("SELECT party_id,json_extract(state,'$.item_id') AS id "+
    "FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?",tenant,exportJob.exportJobId);
  assert.equal(selection.length,2);
  const ownSelection=selection.find(row=>row.party_id===ownParty);
  const otherSelection=selection.find(row=>row.party_id===other.party_id);
  assert.ok(ownSelection&&otherSelection);
  const outbound=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.listOutboundSyncRecords,admin,{sourceId,...pin,page:{pageSize:25}})).body.records;
  const ownOutbound=outbound.find(record=>record.partyId===ownParty);
  const otherOutbound=outbound.find(record=>record.partyId===other.party_id);
  assert.ok(ownOutbound&&otherOutbound);
  for(const [index,record] of [ownOutbound,otherOutbound].entries()){
    assert.equal((await fixtureRpc(dispatch,CustomerDataOperationsService.method.acknowledgeOutboundSyncRecord,admin,{
      sourceId,...pin,externalIdSha256:record.externalIdSha256,partyId:record.partyId,partyVersion:record.partyVersion,
      envelopeSha256:record.envelopeSha256,precondition:{idempotencyKey:"privacy-data-sync-ack-"+index}
    })).body.acknowledgement?.partyId,record.partyId);
  }
  assert.deepEqual((await sql("SELECT contract_revision FROM crm_customer_data_sync_outbound WHERE tenant=? ORDER BY idem_key",tenant)).map(row=>row.contract_revision),[1,1]);
  // Archived contract evidence must remain verifiable after suspension.
  assert.equal((await fixtureRpc(dispatch,CustomerDataOperationsService.method.changeSyncContract,admin,{...contractRequest,state:2,reason:"Suspend after sync",precondition:{expectedVersion:1n,idempotencyKey:"privacy-data-contract-suspend"}})).body.contract?.revision,2n);
  // Created but unvalidated: exact original source binding is sufficient
  // for reference discovery; a same-name unresolved source remains excluded.
  const unvalidatedArtifact=await uploadArtifact(dispatch,admin,secondBytes,"privacy-data-source-unvalidated");
  const unvalidatedJob=await createImportJob(dispatch,admin,unvalidatedArtifact,sourceId,"Privacy scoped source",
    "privacy-data-unvalidated","privacy-data-unvalidated-create");
  assert.deepEqual(await sql("SELECT row_id FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=?",tenant,unvalidatedJob.importJobId),[]);
  const before=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant);
  const preview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
  assert.equal(preview.complete,false);
  const owner=preview.owners.find(o=>o.ownerModuleId==="crm.customer-data-operations");
  assert.ok(owner?.partial);
  // Exact counts include independently checked shared references and receipts below.
  assert.ok(owner.resourceCount>13);
  assert.ok(!preview.missingOwnerModuleIds.includes("crm.customer-data-operations"));
  // Source evidence belongs to the original Parties owner, not the shared
  // CSV artifact. Independently derive opaque references from native D1 keys.
  const sourceBindings=await sql("SELECT party_id,source_id,external_id_sha256,party_version "+
    "FROM crm_party_source_identities WHERE tenant=? ORDER BY party_id,source_id,external_id_sha256",tenant);
  const sourceObservations=await sql("SELECT party_id,operation_key,source_id,external_id_sha256,field_path "+
    "FROM crm_party_source_field_observations WHERE tenant=? ORDER BY party_id,operation_key,field_path",tenant);
  assert.equal(sourceBindings.length,2);
  assert.equal(sourceObservations.length,4);
  const opaque=(parts:unknown[])=>"source-evidence-"+createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const expectedEvidence=[
    ...sourceBindings.map(row=>({party:row.party_id,type:"crm.parties.source-identity",
      id:opaque(["crm.parties.source-identity/v1",tenant,row.party_id,row.source_id,row.external_id_sha256]),
      version:Number(row.party_version),evidence:"retain_minimized_evidence"})),
    ...sourceObservations.map(row=>({party:row.party_id,type:"crm.parties.source-field-observation",
      id:opaque(["crm.parties.source-field-observation/v1",tenant,row.party_id,row.operation_key,
        row.field_path,row.source_id,row.external_id_sha256]),
      version:1,evidence:"immutable_required_evidence"})),
  ];
  const ownEvidence=expectedEvidence.filter(row=>row.party===ownParty).map(({party,...row})=>row);
  const key=(row:{type:string;id:string})=>row.type+":"+row.id;
  const sortEvidence=(a:{type:string;id:string},b:{type:string;id:string})=>key(a)<key(b)?-1:key(a)>key(b)?1:0;
  const projectedEvidence=preview.resources.filter(row=>row.ownerModuleId==="crm.parties"&&
    row.resourceType.startsWith("crm.parties.source-"));
  assert.deepEqual(projectedEvidence.map(row=>({type:row.resourceType,id:row.resourceId,
    version:Number(row.resourceVersion),evidence:row.evidenceClass})).sort(sortEvidence),ownEvidence.sort(sortEvidence));
  assert.ok(projectedEvidence.every(row=>row.retentionPolicyId==="crm.parties.business_record"));
  assert.ok(!preview.resources.some(row=>expectedEvidence.some(e=>e.party===other.party_id&&e.id===row.resourceId)));
  assert.ok(!preview.resources.some(row=>sourceBindings.some(b=>b.external_id_sha256===row.resourceId)||
    sourceObservations.some(o=>o.operation_key===row.resourceId)));
  const resources=preview.resources.filter(row=>row.ownerModuleId==="crm.customer-data-operations");
  const executions=await sql("SELECT s.party_id,s.manifest_position,json_extract(o.state,'$.outcome_id') AS outcome_id,"+
    "json_extract(e.state,'$.stage_id') AS stage_id,json_extract(o.state,'$.artifact_chunk_index') AS chunk_index "+
    "FROM crm_customer_data_export_selection s JOIN crm_customer_data_export_outcomes o "+
    "ON o.tenant=s.tenant AND o.job_id=s.job_id AND o.manifest_position=s.manifest_position "+
    "JOIN crm_customer_data_export_stages e ON e.tenant=s.tenant AND e.job_id=s.job_id AND e.manifest_position=s.manifest_position "+
    "WHERE s.tenant=? AND s.job_id=?",tenant,exportJob.exportJobId);
  assert.equal(executions.length,2);
  const ownExecution=executions.find(row=>row.party_id===ownParty);
  const otherExecution=executions.find(row=>row.party_id===other.party_id);
  assert.ok(ownExecution&&otherExecution);
  const chunkRef=(row:typeof ownExecution)=>"export-row-chunk-"+createHash("sha256").update(JSON.stringify([
    "customer-data-export-row-chunk/v1",tenant,exportJob.exportJobId,row.manifest_position,row.chunk_index])).digest("hex");
  assert.ok(!resources.some(row=>[otherExecution.outcome_id,otherExecution.stage_id,chunkRef(otherExecution)].includes(row.resourceId)));
  const sourceRowRef=(jobId:string,position:number)=>"import-source-row-"+createHash("sha256").update(JSON.stringify([
    "customer-data-import-source-row/v1",tenant,jobId,position])).digest("hex");
  const sourceJobs=[job.importJobId,preparedJob.importJobId,conflictJob.importJobId,unvalidatedJob.importJobId];
  const rawRows=resources.filter(row=>row.resourceType==="crm.customer-data-operations.import-source-row");
  assert.deepEqual(rawRows.map(row=>row.resourceId).sort(),sourceJobs.map(id=>sourceRowRef(id,1)).sort());
  assert.ok(!rawRows.some(row=>sourceJobs.some(id=>[2,3].some(position=>sourceRowRef(id,position)===row.resourceId))));
  assert.ok(!preview.resources.some(row=>[unvalidatedArtifact,unvalidatedJob.importJobId].includes(row.resourceId)));
  const sharedRef=(party:string,kind:string,identity:string)=>"data-evidence-"+createHash("sha256").update(JSON.stringify([
    "customer-data-subject-shared-reference/v1",tenant,party,kind,identity
  ])).digest("hex");
  const sourceArtifacts=[artifactId,secondArtifact,conflictArtifact,unvalidatedArtifact];
  const receiptRows=await sql("SELECT key,operation,json_extract(result_state,'$.job_id') AS job_id,"+
    "json_extract(result_state,'$.artifact_id') AS artifact_id FROM crm_customer_data_operation_receipts WHERE tenant=?",tenant);
  const ownReceipts=receiptRows.filter(row=>
    (String(row.operation).startsWith("source.")&&sourceArtifacts.includes(String(row.artifact_id)))||
    (String(row.operation).startsWith("import.")&&sourceJobs.includes(String(row.job_id)))||
    (String(row.operation).startsWith("export.")&&row.job_id===exportJob.exportJobId));
  assert.ok(ownReceipts.length>0);
  assert.equal(owner.resourceCount,15+sourceJobs.length+sourceArtifacts.length+ownReceipts.length);
  assert.deepEqual(resources.map(row=>({type:row.resourceType,id:row.resourceId,version:Number(row.resourceVersion)})).sort(sortEvidence),[
    ...[job,preparedJob,conflictJob,unvalidatedJob].map(j=>({type:"crm.customer-data-operations.import-job-reference",
      id:sharedRef(ownParty,"import-job-reference",j.importJobId),version:Number(j.version)})),
    ...sourceArtifacts.map(id=>({type:"crm.customer-data-operations.source-artifact-reference",
      id:sharedRef(ownParty,"source-artifact-reference",id),version:1})),
    ...ownReceipts.map(row=>({type:"crm.customer-data-operations.operation-receipt-reference",
      id:sharedRef(ownParty,"operation-receipt-reference",String(row.key)),version:1})),
    {type:"crm.customer-data-operations.export-job-reference",
      id:sharedRef(ownParty,"export-job-reference",exportJob.exportJobId),version:Number(exportJob.version)},
    {type:"crm.customer-data-operations.export-artifact-reference",
      id:sharedRef(ownParty,"export-artifact-reference",exportJob.artifactId),version:1},
    ...sourceJobs.map(id=>({type:"crm.customer-data-operations.import-source-row",id:sourceRowRef(id,1),version:1})),
    {type:"crm.customer-data-operations.export-execution-outcome",id:String(ownExecution.outcome_id),version:1},
    {type:"crm.customer-data-operations.export-execution-stage",id:String(ownExecution.stage_id),version:1},
    {type:"crm.customer-data-operations.export-row-chunk",id:chunkRef(ownExecution),version:1},
    {type:"crm.customer-data-operations.export-selection-item",id:String(ownSelection.id),version:1},
    {type:"crm.customer-data-operations.import-row",id:String(own.row_id),version:Number(own.version)},
    {type:"crm.customer-data-operations.import-row",id:String(preparedOwn.row_id),version:Number(preparedOwn.version)},
    {type:"crm.customer-data-operations.import-row",id:String(ownConflict.row_id),version:Number(ownConflict.version)},
    {type:"crm.customer-data-operations.sync-inbound-subject-reference",id:"sync-evidence-"+createHash("sha256").update(JSON.stringify([
      "customer-data-sync-inbound-subject/v1",tenant,ownParty,sourceId,1,job.importJobId
    ])).digest("hex"),version:1},
    {type:"crm.customer-data-operations.sync-outbound-acknowledgement",id:"sync-evidence-"+createHash("sha256").update(JSON.stringify([
      "customer-data-sync-ack/v1",tenant,ownParty,sourceId,ownOutbound.externalIdSha256,Number(ownOutbound.partyVersion)
    ])).digest("hex"),version:Number(ownOutbound.partyVersion)},
  ].sort(sortEvidence));
  assert.ok(!resources.some(row=>ownReceipts.some(receipt=>row.resourceId===receipt.key||
    row.resourceId===sharedRef(String(other.party_id),"operation-receipt-reference",String(receipt.key)))));
  assert.ok(resources.filter(row=>row.resourceType.endsWith("-reference")).every(row=>row.evidenceClass==="immutable_required_evidence"));
  assert.ok(!resources.some(row=>preparedRows.some(p=>p.party_id!==ownParty&&p.row_id===row.resourceId)));
  assert.ok(!resources.some(row=>conflictRows.slice(1).some(p=>p.row_id===row.resourceId)));
  assert.ok(!preview.resources.some(row=>[conflictArtifact,conflictJob.importJobId].includes(row.resourceId)));
  assert.ok(!resources.some(row=>row.resourceId==="sync-evidence-"+createHash("sha256").update(JSON.stringify([
    "customer-data-sync-ack/v1",tenant,other.party_id,sourceId,otherOutbound.externalIdSha256,Number(otherOutbound.partyVersion)
  ])).digest("hex")));
  assert.ok(!resources.some(row=>row.resourceId==="sync-evidence-"+createHash("sha256").update(JSON.stringify([
    "customer-data-sync-inbound-subject/v1",tenant,other.party_id,sourceId,1,job.importJobId
  ])).digest("hex")));
  assert.ok(!preview.resources.some(row=>[inboundKey,"d".repeat(64),preparedJob.importJobId,secondArtifact].includes(row.resourceId)));
  assert.ok(!preview.resources.some(row=>[other.row_id,otherSelection.id,artifactId,job.importJobId,
    exportJob.exportJobId,exportJob.artifactId,other.party_id].includes(row.resourceId)));
  const repeated=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
  assert.ok(preview.holdEvaluatedAtUnixNanos>0n);
  assert.ok(repeated.holdEvaluatedAtUnixNanos>=preview.holdEvaluatedAtUnixNanos);
  assert.deepEqual({...repeated,holdEvaluatedAtUnixNanos:preview.holdEvaluatedAtUnixNanos},preview);
  assert.equal((await fixtureRpcError(dispatch,privacy.previewOwnPrivacyScope,viewer,{caseId})).body.code,"permission_denied");
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant),before);
  // A byte-verified copy of a bound source must be discovered through
  // opaque evidence, even before a new import job exists. It is not a new
  // row attribution and must not expose the shared artifact ID.
  const aliasArtifact=await uploadArtifact(dispatch,admin,bytes,"privacy-data-known-alias");
  const withAlias=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
  const aliasRef=sharedRef(ownParty,"source-artifact-reference",aliasArtifact);
  const aliasEvidence=withAlias.resources.filter(row=>row.resourceId===aliasRef);
  assert.equal(aliasEvidence.length,1);
  assert.equal(aliasEvidence[0]?.evidenceClass,"immutable_required_evidence");
  assert.ok(!withAlias.resources.some(row=>row.resourceId===aliasArtifact||
    row.resourceId===sharedRef(String(other.party_id),"source-artifact-reference",aliasArtifact)));
  assert.deepEqual(withAlias.resources.filter(row=>row.resourceType==="crm.customer-data-operations.import-source-row"),rawRows);
  // Different content, even with the same display name, cannot establish
  // subject identity without an original mapping; discovery stays partial.
  const unknownBytes=new TextEncoder().encode("party_id,kind,display_name\r\n"+
    "unclassified-person,person,Privacy Person One\r\n");
  const unboundArtifact=await uploadArtifact(dispatch,admin,unknownBytes,"privacy-data-unbound");
  const beforeUnboundRead=await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant);
  const withUnbound=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
  assert.equal(withUnbound.owners.find(o=>o.ownerModuleId==="crm.customer-data-operations")?.partial,true);
  assert.ok(!withUnbound.resources.some(row=>row.resourceId===unboundArtifact||
    row.resourceId===sharedRef(ownParty,"source-artifact-reference",unboundArtifact)));
  assert.deepEqual(withUnbound.resources,withAlias.resources);
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",tenant),beforeUnboundRead);
  console.log(JSON.stringify({event:"crm.native-w10c-privacy-alias-classification",result:"PASS",
    verified_alias_opaque:true,unknown_content_excluded:true,no_duplicate_rows:true,read_only:true}));
  const partialCaptureId="privacy-data-partial-capture";
  const partialCapture=await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
    captureId:partialCaptureId,caseId,expectedCaseVersion:3n,
    precondition:{idempotencyKey:"privacy-data-partial-capture"},
  });
  assert.equal(partialCapture.status,200);
  const partialComparison=(await fixtureRpc(dispatch,privacy.getOwnPrivacyScopeCapture,admin,{
    captureId:partialCaptureId,compareCurrent:true,
  })).body.comparison;
  assert.equal(partialComparison?.unchanged,true);
  assert.ok(partialComparison?.partialOwnerModuleIds.includes("crm.customer-data-operations"));
  assert.equal(partialComparison?.scopeSnapshotCandidateId,undefined);
  assert.equal(partialComparison?.scopeSnapshotCompletenessDigest.length,0);
  assert.equal(partialComparison?.executionAuthorized,false);
  assert.equal((await fixtureRpcError(dispatch,privacy.captureOwnPrivacyScope,admin,{
    captureId:"privacy-data-incomplete-finalization",caseId,expectedCaseVersion:3n,
    finalizeFromCaptureId:partialCaptureId,precondition:{idempotencyKey:"privacy-data-incomplete-finalization"},
  })).body.code,"failed_precondition");
  // Reuse the durable export owner, but select only the verified Party.
  const scopeExport={exportJobId:"privacy-data-own-export",kindFilter:PartyExportKind.PERSON,maximumResources:1,
    privacyCaseId:caseId,expectedPrivacyCaseVersion:3n,precondition:{idempotencyKey:"privacy-data-own-export-create"}};
  const exportMethods=CustomerDataExportService.method;
  assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,viewer,scopeExport)).body.code,"permission_denied");
  assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,admin,{...scopeExport,maximumResources:2})).body.code,"invalid_argument");
  assert.equal((await fixtureRpcError(dispatch,exportMethods.createPartyExportJob,admin,{...scopeExport,expectedPrivacyCaseVersion:2n})).body.code,"aborted");
  const ownExportCreated=await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,scopeExport);
  assert.equal(ownExportCreated.body.exportJob?.privacySubjectPartyId,ownParty);
  assert.equal(ownExportCreated.body.exportJob?.privacyCaseId,caseId);
  assert.notEqual(ownExportCreated.body.exportJob?.specificationVersionId,createdExport.body.exportJob?.specificationVersionId);
  const createProof=(await fixtureRpc(dispatch,exportMethods.getPartyExportJob,admin,{
    exportJobId:scopeExport.exportJobId,receiptIdempotencyKey:scopeExport.precondition.idempotencyKey})).body.confirmedMutation;
  assert.equal(createProof?.resourceVersion,1n);
  assert.equal(createProof?.originalRequestId,ownExportCreated.body.receipt?.originalRequestId);
  const ownExport=(await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,{
    exportJobId:scopeExport.exportJobId,expectedVersion:ownExportCreated.body.exportJob!.version,
    precondition:{idempotencyKey:"privacy-data-own-export-execute"}})).body.exportJob!;
  assert.equal(ownExport.status,PartyExportJobStatus.COMPLETED);
  assert.equal(ownExport.selectedResources,1);
  assert.deepEqual(await sql("SELECT party_id FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?",tenant,ownExport.exportJobId),[{party_id:ownParty}]);
  const ownChunks:Uint8Array[]=[];
  for(let index=0;index<ownExport.chunkCount;index++){
    ownChunks.push((await fixtureRpc(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{
      exportJobId:ownExport.exportJobId,chunkIndex:index})).body.chunkBytes);
  }
  const ownCsv=Buffer.concat(ownChunks.map(bytes=>Buffer.from(bytes))).toString("utf8");
  assert.ok(ownCsv.includes(ownParty)&&ownCsv.includes("Privacy Person One"));
  assert.ok(!ownCsv.includes("Privacy Person Two")&&!ownCsv.includes(String(other.party_id)));
  const postExport=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId})).body;
  const postResources=postExport.resources.filter(row=>row.ownerModuleId==="crm.customer-data-operations");
  assert.ok(postResources.some(row=>row.resourceType==="crm.customer-data-operations.subject-export-job"&&row.resourceId===ownExport.exportJobId));
  assert.ok(postResources.some(row=>row.resourceType==="crm.customer-data-operations.subject-export-artifact"&&row.resourceId===ownExport.artifactId));
  assert.ok(!postResources.some(row=>[exportJob.exportJobId,exportJob.artifactId].includes(row.resourceId)));
  assert.equal(postExport.complete,false,"Unbound uploads and unresolved source identities still prevent a complete scope");
  const filtered=(await fixtureRpc(dispatch,exportMethods.listPartyExportJobs,admin,{
    privacyCaseId:caseId,page:{pageSize:10}})).body.exportJobs;
  assert.deepEqual(filtered.map(j=>j.exportJobId),[ownExport.exportJobId]);
  assert.equal((await fixtureRpc(dispatch,privacy.getPrivacyCase,admin,{caseId})).body.privacyCase?.version,3n);
  const staleExport={...scopeExport,exportJobId:"privacy-data-stale-export",precondition:{idempotencyKey:"privacy-data-stale-export-create"}};
  const staleCreated=await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,staleExport);
  await fixtureRpc(dispatch,privacy.cancelPrivacyCase,admin,{
    caseId,precondition:{expectedVersion:3n,idempotencyKey:"privacy-data-case-cancel"}});
  assert.equal((await fixtureRpcError(dispatch,exportMethods.startPartyExportExecution,admin,{
    exportJobId:staleExport.exportJobId,expectedVersion:staleCreated.body.exportJob!.version,
    precondition:{idempotencyKey:"privacy-data-stale-export-start"}})).body.code,"aborted");
  assert.deepEqual(await sql("SELECT chunk_index FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",tenant,staleExport.exportJobId),[]);
  console.log(JSON.stringify({event:"crm.native-w8-privacy-party-export",result:"PASS",exact_subject:true,
    case_version_pinned:true,creation_receipt:true,artifact_bytes:true,full_privacy_completed:false}));
  // Only after the exact scope assertions: retry the same uncommitted
  // request after release, and prove that the original owner can proceed.
  const resumedExport=(await fixtureRpc(dispatch,ordinaryExportMethods.startPartyExportExecution,admin,
    restrictedExportExecution)).body.exportJob!;
  assert.equal(resumedExport.status,PartyExportJobStatus.COMPLETED);
  assert.equal(resumedExport.selectedResources,2);
  console.log(JSON.stringify({event:"crm.native-w8-processing-restriction-export",result:"PASS",
    new_export_denied:true,prior_artifact_withheld:true,original_bytes_restored:true,released_retry:true}));
  const resumed=(await fixtureRpc(dispatch,sync.startPartyImportExecution,admin,restrictedExecution)).body.importJob!;
  assert.equal(resumed.status,ImportJobStatus.COMPLETED);
  assert.equal(resumed.succeededRows,3);
  assert.equal(resumed.checkpointRowPosition,3);
  console.log(JSON.stringify({event:"crm.native-w8-processing-restriction-import",result:"PASS",
    blocked_batch:true,unchanged_job_rows_receipts_audit:true,released_retry:true}));
  console.log(JSON.stringify({event:"crm.native-w8-privacy-data-operations",result:"PASS",
    partial_owner:true,subject_bound_import:true,subject_bound_prepared_row:true,unresolved_prepared_excluded:true,
    subject_bound_export_selection:true,subject_bound_sync_ack:true,subject_bound_invalid_diagnostic:true,
    mixed_artifact_excluded:true,counterparty_excluded:true,source_provenance_matches_d1:true,
    read_only_no_audit:true}));
}

/** Verify terminal import-row redaction independently of shared artifact erasure. */
export async function verifyPrivacyImportMinimization({dispatch,sql,admin,viewer}:JobFixture){
  const tenant="tenant-privacy-import-min";
  const source=(await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,admin,{
    displayName:"Privacy minimization source",precondition:{idempotencyKey:"privacy-min-import-source"}
  })).body.source;
  assert.ok(source);
  const bytes=new TextEncoder().encode("party_id,kind,display_name\r\n"+
    "erase-subject,person,Personal import name\r\n"+
    "keep-subject,person,Other customer name\r\n");
  const artifactId=await uploadArtifact(dispatch,admin,bytes,"privacy-min-import-artifact");
  let job=await createImportJob(dispatch,admin,artifactId,source.sourceId,"Privacy minimization source",
    "privacy-min-import","privacy-min-import-create");
  job=await validateAllRows(dispatch,admin,job,"privacy-min-import-validate");
  job=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.finalizePartyImportValidation,admin,{
    importJobId:job.importJobId,expectedVersion:job.version,precondition:{idempotencyKey:"privacy-min-import-finalize"}
  })).body.importJob!;
  job=await executeAllRows(dispatch,admin,job,"privacy-min-import-execute");
  assert.equal(job.succeededRows,2);
  const rows=()=>sql("SELECT row_id,state,version,status,json_extract(state,'$.target_party_id') AS party_id FROM crm_customer_data_import_rows WHERE tenant=? AND job_id=? ORDER BY row_position",tenant,job.importJobId);
  const before=await rows();
  const own=before[0],other=before[1];
  assert.ok(own&&other&&typeof own.party_id==="string"&&typeof own.row_id==="string");
  const contact=ContactPointService.method,privacy=PrivacyCaseService.method;
  const contactPointId="privacy-min-import-proof";
  await fixtureRpc(dispatch,contact.createContactPoint,admin,{
    contactPointId,partyId:own.party_id,kind:1,value:"privacy-import-min-admin@example.test",preferred:false,
    precondition:{idempotencyKey:"privacy-min-import-contact"}});
  await fixtureRpc(dispatch,contact.verifyOwnEmailContactPoint,admin,{
    contactPointId,precondition:{expectedVersion:1n,idempotencyKey:"privacy-min-import-verify"}});
  const exportMethods=CustomerDataExportService.method;
  const exportId="privacy-min-shared-export";
  const createdExport=(await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,{
    exportJobId:exportId,kindFilter:PartyExportKind.PERSON,maximumResources:2,
    precondition:{idempotencyKey:exportId+"-create"}
  })).body.exportJob;
  assert.ok(createdExport);
  const oldExportStart={exportJobId:exportId,expectedVersion:createdExport.version,
    precondition:{idempotencyKey:exportId+"-start"}};
  const oldExport=(await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,oldExportStart)).body.exportJob;
  assert.equal(oldExport?.status,PartyExportJobStatus.COMPLETED);
  assert.equal(oldExport?.privacyStale,false);
  const readCsv=async(exportJobId:string,chunkCount:number)=>{
    const chunks:Buffer[]=[];
    for(let chunkIndex=0;chunkIndex<chunkCount;chunkIndex++){
      const row=(await fixtureRpc(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{exportJobId,chunkIndex})).body;
      chunks.push(Buffer.from(row.chunkBytes));
    }
    return Buffer.concat(chunks).toString("utf8");
  };
  assert.ok(oldExport);
  const oldCsv=await readCsv(exportId,oldExport.chunkCount);
  assert.ok(oldCsv.includes("Personal import name")&&oldCsv.includes("Other customer name"));
  const oldExportBytes=await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=? ORDER BY chunk_index",tenant,exportId);
  const oldExportStages=await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=? ORDER BY manifest_position",tenant,exportId);
  const oldExportOutcomes=await sql("SELECT * FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=? ORDER BY manifest_position",tenant,exportId);
  const [ownExportRow]=await sql("SELECT s.manifest_position,json_extract(e.state,'$.stage_id') AS stage_id,json_extract(o.state,'$.artifact_chunk_index') AS chunk_index FROM crm_customer_data_export_selection s JOIN crm_customer_data_export_stages e ON e.tenant=s.tenant AND e.job_id=s.job_id AND e.manifest_position=s.manifest_position JOIN crm_customer_data_export_outcomes o ON o.tenant=s.tenant AND o.job_id=s.job_id AND o.manifest_position=s.manifest_position WHERE s.tenant=? AND s.job_id=? AND s.party_id=?",tenant,exportId,own.party_id);
  assert.ok(ownExportRow);
  assert.ok(typeof ownExportRow.chunk_index==="number"&&Number.isSafeInteger(ownExportRow.chunk_index));
  const ownChunkRef="export-row-chunk-"+createHash("sha256").update(JSON.stringify([
    "customer-data-export-row-chunk/v1",tenant,exportId,ownExportRow.manifest_position,ownExportRow.chunk_index])).digest("hex");
  await assert.rejects(sql("DELETE FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=? AND chunk_index=?",tenant,exportId,ownExportRow.chunk_index),/CUSTOMER_DATA_EXPORT_CHUNK_IMMUTABLE/);
  // A duplicate stored before the approved decision and an unfinished
  // duplicate must also respect the content fence after that decision.
  const sourceMethods=CustomerDataOperationsSourceService.method;
  const duplicate=await uploadArtifact(dispatch,admin,bytes,"privacy-min-existing-duplicate");
  const pendingInput={expectedSizeBytes:BigInt(bytes.length),expectedSha256:sha256(bytes),
    precondition:{idempotencyKey:"privacy-min-pending-create"}};
  const pending=(await fixtureRpc(dispatch,sourceMethods.createPartyImportSourceArtifact,admin,pendingInput)).body.sourceArtifact;
  assert.ok(pending);
  const pendingChunk={artifactId:pending.artifactId,chunkIndex:1,chunkSha256:sha256(bytes),chunkBytes:bytes,
    precondition:{idempotencyKey:"privacy-min-pending-chunk"}};

  // A verified, subsequently cancelled access case owns a separate exact
  // subject CSV. Its payload is not the shared export above.
  const accessCase="privacy-min-bound-access";
  await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
    caseId:accessCase,kind:PrivacyCaseKind.ACCESS,precondition:{idempotencyKey:accessCase+"-create"}});
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
    caseId:accessCase,precondition:{expectedVersion:1n,idempotencyKey:accessCase+"-submit"}});
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
    caseId:accessCase,partyId:own.party_id,contactPointId,precondition:{expectedVersion:2n,idempotencyKey:accessCase+"-verify"}});
  const incompleteAliasPreview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:accessCase})).body;
  assert.equal(incompleteAliasPreview.owners.find(owner=>owner.ownerModuleId==="crm.customer-data-operations")?.partial,true,
    "A declared digest without its complete bytes is not attribution proof");
  await fixtureRpc(dispatch,sourceMethods.appendPartyImportSourceChunk,admin,pendingChunk);
  const split=(await fixtureRpc(dispatch,sourceMethods.createPartyImportSourceArtifact,admin,{
    expectedSizeBytes:BigInt(bytes.length),expectedSha256:sha256(bytes),
    precondition:{idempotencyKey:"privacy-min-split-create"}})).body.sourceArtifact;
  assert.ok(split);
  const splitAt=40;
  for(const [index,chunk] of [bytes.slice(0,splitAt),bytes.slice(splitAt)].entries()){
    await fixtureRpc(dispatch,sourceMethods.appendPartyImportSourceChunk,admin,{
      artifactId:split.artifactId,chunkIndex:index+1,chunkSha256:sha256(chunk),chunkBytes:chunk,
      precondition:{idempotencyKey:"privacy-min-split-"+index}});
  }
  await fixtureRpc(dispatch,sourceMethods.finalizePartyImportSourceArtifact,admin,{
    artifactId:split.artifactId,precondition:{idempotencyKey:"privacy-min-split-finalize"}});
  const knownAliasPreview=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:accessCase})).body;
  assert.equal(knownAliasPreview.owners.find(owner=>owner.ownerModuleId==="crm.customer-data-operations")?.partial,false,
    "Complete verified aliases of the known bound source do not hide rows");
  const sharedSourceRef=(id:string)=>"data-evidence-"+createHash("sha256").update(JSON.stringify([
    "customer-data-subject-shared-reference/v1",tenant,own.party_id,"source-artifact-reference",id])).digest("hex");
  for(const id of [artifactId,duplicate,pending.artifactId,split.artifactId]){
    assert.ok(knownAliasPreview.resources.some(resource=>
      resource.resourceType==="crm.customer-data-operations.source-artifact-reference"&&resource.resourceId===sharedSourceRef(id)));
    assert.ok(!knownAliasPreview.resources.some(resource=>resource.resourceId===id),"Raw source artifact ID is not a subject reference");
  }
  const boundExportId="privacy-min-bound-export";
  const boundCreated=(await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,{
    exportJobId:boundExportId,kindFilter:PartyExportKind.PERSON,maximumResources:1,
    privacyCaseId:accessCase,expectedPrivacyCaseVersion:3n,precondition:{idempotencyKey:boundExportId+"-create"}})).body.exportJob;
  assert.ok(boundCreated);
  const boundExport=(await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,{
    exportJobId:boundExportId,expectedVersion:boundCreated.version,
    precondition:{idempotencyKey:boundExportId+"-start"}})).body.exportJob;
  assert.ok(boundExport);
  assert.equal(boundExport.status,PartyExportJobStatus.COMPLETED);
  assert.equal(boundExport.chunkCount,2);
  assert.ok((await readCsv(boundExportId,boundExport.chunkCount)).includes("Personal import name"));
  const boundChunks=await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=? ORDER BY chunk_index",tenant,boundExportId);
  const boundStages=await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=?",tenant,boundExportId);
  const boundOutcomes=await sql("SELECT * FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=?",tenant,boundExportId);
  // Historical durable input for the rare exclusion between selection and
  // execution. Seed a separate canonical completed job; no existing job,
  // trigger, receipt or source row is modified. Read it through the real owner
  // before performing the normal Privacy discovery and completion RPCs.
  const headerOnlyId="privacy-min-bound-header-only";
  const headerOnlyArtifact="cdo-export-artifact-"+createHash("sha256").update(headerOnlyId).digest("hex");
  const headerRecord=boundChunks[0];assert.ok(headerRecord);
  assert.ok(typeof headerRecord.chunk_sha256==="string"&&typeof headerRecord.chunk_hex==="string"&&typeof headerRecord.size_bytes==="number");
  assert.ok(Number.isSafeInteger(headerRecord.size_bytes)&&headerRecord.size_bytes>0);
  const [selected]=await sql("SELECT party_resource_version FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?",tenant,boundExportId);
  assert.ok(selected&&typeof selected.party_resource_version==="number"&&Number.isSafeInteger(selected.party_resource_version));
  const u64=(value:bigint)=>{const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(value);return bytes;};
  const u32=(value:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(value);return bytes;};
  const domainDigest=(domain:string,...parts:Buffer[])=>{
    const hash=createHash("sha256").update(domain);
    for(const part of parts)hash.update(u64(BigInt(part.length))).update(part);
    return hash.digest("hex");
  };
  const idBytes=Buffer.from(headerOnlyId);
  const selectionId="cdo-export-selection-"+domainDigest("crm.customer-data-operations.party-export-selection-item/v1",idBytes,u32(1));
  const outcomeId="cdo-export-outcome-"+domainDigest("crm.customer-data-operations.party-export-execution-outcome/v1",idBytes,u32(1));
  const manifest=domainDigest("crm.customer-data-operations.party-export-selection-manifest/v1",
    idBytes,u64(1n),u32(1),Buffer.from(own.party_id),u64(BigInt(selected.party_resource_version)));
  await sql("INSERT INTO crm_customer_data_export_jobs(tenant,id,state,status,version,actor,idem_key,idem_digest,request_id) "+
    "SELECT tenant,?,json_set(state,'$.job_id',?,'$.selection.manifest_sha256',?,'$.artifact.file_id',?,'$.artifact.content_sha256',?,'$.artifact.size_bytes',CAST(? AS INTEGER),'$.reconciliation.emitted_rows',0,'$.reconciliation.excluded_version_changed',1,'$.reconciliation.redacted_fields',0),status,version,actor,?,?,? FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",
    headerOnlyId,headerOnlyId,manifest,headerOnlyArtifact,headerRecord.chunk_sha256,headerRecord.size_bytes,
    headerOnlyId+"-historical",createHash("sha256").update(headerOnlyId+"-historical").digest("hex"),headerOnlyId+"-historical",tenant,boundExportId);
  await sql("INSERT INTO crm_customer_data_export_selection(tenant,job_id,manifest_position,party_id,party_resource_version,state) "+
    "SELECT tenant,?,manifest_position,party_id,party_resource_version,json_set(state,'$.item_id',?,'$.export_job_id',?) FROM crm_customer_data_export_selection WHERE tenant=? AND job_id=?",
    headerOnlyId,selectionId,headerOnlyId,tenant,boundExportId);
  await sql("INSERT INTO crm_customer_data_export_outcomes(tenant,job_id,manifest_position,state) "+
    "SELECT tenant,?,manifest_position,json_set(state,'$.outcome_id',?,'$.export_job_id',?,'$.outcome_kind','excluded_version_changed','$.artifact_chunk_index',NULL,'$.chunk_sha256',NULL,'$.chunk_size_bytes',NULL,'$.redacted_fields',0) FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=?",
    headerOnlyId,outcomeId,headerOnlyId,tenant,boundExportId);
  await sql("INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)",
    tenant,headerOnlyId,0,headerRecord.chunk_sha256,headerRecord.chunk_hex,headerRecord.size_bytes);
  // D1 binds JavaScript numbers as numeric values; JSON persistence requires
  // a canonical integer token, not a REAL such as 42.0. Keep nanosecond
  // timestamps in SQL, avoiding a lossy JS JSON parse/stringify round trip.
  const [headerState]=await sql("SELECT json_type(state,'$.artifact.size_bytes') AS size_type,"+
    "json_extract(state,'$.artifact.size_bytes') AS size_bytes,"+
    "json_extract(state,'$.reconciliation.emitted_rows') AS emitted,"+
    "json_extract(state,'$.reconciliation.excluded_version_changed') AS excluded,"+
    "json_extract(state,'$.reconciliation.redacted_fields') AS redacted "+
    "FROM crm_customer_data_export_jobs WHERE tenant=? AND id=?",tenant,headerOnlyId);
  assert.deepEqual(headerState,{size_type:"integer",size_bytes:headerRecord.size_bytes,emitted:0,excluded:1,redacted:0});
  console.log(JSON.stringify({event:"crm.native-w10c-header-only-fixture",canonical_integer:true,reconciled:true}));
  const headerJob=(await fixtureRpc(dispatch,exportMethods.getPartyExportJob,admin,{exportJobId:headerOnlyId})).body.exportJob;
  assert.ok(headerJob);assert.equal(headerJob.artifactId,headerOnlyArtifact);assert.equal(headerJob.chunkCount,1);
  assert.equal(await readCsv(headerOnlyId,1),Buffer.from(headerRecord.chunk_hex,"hex").toString("utf8"));
  const headerOutcomes=await sql("SELECT * FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=?",tenant,headerOnlyId);
  const headerChunks=await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",tenant,headerOnlyId);
  await fixtureRpc(dispatch,privacy.cancelPrivacyCase,admin,{
    caseId:accessCase,precondition:{expectedVersion:3n,idempotencyKey:accessCase+"-cancel"}});
  const caseId="privacy-min-import-case";
  await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
    caseId,kind:PrivacyCaseKind.ERASURE,precondition:{idempotencyKey:caseId+"-create"}});
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
    caseId,precondition:{expectedVersion:1n,idempotencyKey:caseId+"-submit"}});
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
    caseId,partyId:own.party_id,contactPointId,precondition:{expectedVersion:2n,idempotencyKey:caseId+"-verify"}});
  await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
    caseId,captureId:caseId+"-observation",expectedCaseVersion:3n,precondition:{idempotencyKey:caseId+"-capture"}});
  await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
    caseId,captureId:caseId+"-discovery",expectedCaseVersion:3n,finalizeFromCaptureId:caseId+"-observation",
    precondition:{idempotencyKey:caseId+"-finalize"}});
  await fixtureRpc(dispatch,privacy.submitOwnPrivacyPlanForApproval,admin,{
    caseId,discoveryCaptureId:caseId+"-discovery",jurisdictionCode:"EU",
    policyAuthorityReference:"fixture-policy-authority",precondition:{expectedVersion:3n,idempotencyKey:caseId+"-plan"}});
  const plan=(await fixtureRpc(dispatch,privacy.getPrivacyPlan,admin,{caseId})).body;
  await fixtureRpc(dispatch,privacy.approvePrivacyPlan,admin,{
    caseId,planId:plan.privacyCase?.actionPlanId??"",planDigest:plan.planDigest,
    precondition:{expectedVersion:6n,idempotencyKey:caseId+"-approve"}});
  const finish={caseId,planDigest:plan.planDigest,acceptPartial:true,
    precondition:{expectedVersion:7n,idempotencyKey:caseId+"-finish"}};
  const sourceRows=()=>sql("SELECT * FROM crm_customer_data_source_chunks WHERE tenant=? ORDER BY artifact_id,chunk_index",tenant);
  const sourceBefore=await sourceRows();
  const originalSourceRef="import-source-row-"+createHash("sha256").update(JSON.stringify([
    "customer-data-import-source-row/v1",tenant,job.importJobId,1])).digest("hex");
  // The original Privacy retention codec stores resource versions as decimal
  // strings. JSON extraction has no SQLite column affinity: a numeric literal
  // does not match the canonical text. Both source and export guards use text.
  const approvedEvidence=await sql("SELECT json_extract(i.value,'$.resource_id') AS resource_id,"+
    "json_extract(i.value,'$.resource_type') AS resource_type,json_type(i.value,'$.resource_version') AS version_type,"+
    "json_extract(i.value,'$.resource_version') AS resource_version,"+
    "json_extract(i.value,'$.resource_version')=1 AS numeric_match,"+
    "json_extract(i.value,'$.resource_version')='1' AS canonical_match "+
    "FROM crm_privacy_plan_approvals v JOIN json_each(v.retention_state,'$.items') i "+
    "WHERE v.tenant=? AND v.case_id=? AND json_extract(i.value,'$.owner_module_id')='crm.customer-data-operations' "+
    "AND json_extract(i.value,'$.resource_type') IN ('crm.customer-data-operations.import-source-row','crm.customer-data-operations.export-execution-stage','crm.customer-data-operations.export-row-chunk','crm.customer-data-operations.subject-export-artifact') "+
    "AND json_extract(i.value,'$.final_action') IN ('anonymize','delete') AND json_extract(i.value,'$.legal_hold') IS NULL",
    tenant,caseId);
  assert.ok(approvedEvidence.some(row=>row.resource_id===originalSourceRef));
  assert.ok(approvedEvidence.some(row=>row.resource_type==="crm.customer-data-operations.export-row-chunk"));
  assert.ok(approvedEvidence.some(row=>row.resource_type==="crm.customer-data-operations.subject-export-artifact"));
  for(const item of approvedEvidence){
    assert.equal(item.version_type,"text");
    assert.equal(item.resource_version,"1");
    assert.equal(item.numeric_match,0);
    assert.equal(item.canonical_match,1);
  }
  console.log(JSON.stringify({event:"crm.native-w10c-privacy-canonical-version",text_version:true,source_and_export:true}));
  const receiptsBefore=await sql("SELECT * FROM crm_customer_data_operation_receipts WHERE tenant=? ORDER BY key",tenant);
  await sql("CREATE TRIGGER fixture_fail_import_minimize BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.import.row.privacy.minimize' BEGIN SELECT RAISE(ABORT,'FIXTURE_IMPORT_MINIMIZE_ABORT'); END");
  try{
    assert.ok((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,finish)).status>=400);
    assert.deepEqual(await rows(),before);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_import_row_minimizations WHERE tenant=?",tenant))[0]?.n,0);
    assert.equal(await readCsv(exportId,oldExport.chunkCount),oldCsv,"Rollback must not withdraw a still-authorized artifact");
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_privacy_export_row_dispositions WHERE tenant=?",tenant))[0]?.n,0);
    assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=? ORDER BY manifest_position",tenant,exportId),oldExportStages);
    assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=? ORDER BY chunk_index",tenant,boundExportId),boundChunks);
    assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=?",tenant,boundExportId),boundStages);
  }finally{await sql("DROP TRIGGER fixture_fail_import_minimize");}
  assert.deepEqual(await sourceRows(),sourceBefore);
  assert.deepEqual(await sql("SELECT * FROM crm_privacy_source_dispositions WHERE tenant=?",tenant),[]);
  // Fault at the new original source owner audit must roll back *all* effects.
  await sql("CREATE TRIGGER fixture_fail_source_minimize BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.import.source_row.privacy.minimize' BEGIN SELECT RAISE(ABORT,'FIXTURE_SOURCE_MINIMIZE_ABORT'); END");
  try{
    assert.ok((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,finish)).status>=400);
    assert.deepEqual(await sourceRows(),sourceBefore);
    assert.deepEqual(await rows(),before);
    assert.deepEqual(await sql("SELECT * FROM crm_privacy_source_dispositions WHERE tenant=?",tenant),[]);
    assert.deepEqual(await sql("SELECT * FROM crm_privacy_source_row_dispositions WHERE tenant=?",tenant),[]);
    assert.deepEqual(await sql("SELECT * FROM crm_privacy_export_row_dispositions WHERE tenant=?",tenant),[]);
  }finally{await sql("DROP TRIGGER fixture_fail_source_minimize");}
  await sql("CREATE TRIGGER fixture_fail_header_dispose BEFORE INSERT ON crm_audit WHEN NEW.action='customer_data.export.header.privacy.dispose' BEGIN SELECT RAISE(ABORT,'FIXTURE_HEADER_DISPOSE_ABORT'); END");
  try{
    assert.ok((await fixtureRpcError(dispatch,privacy.finishPrivacyCase,admin,finish)).status>=400);
    assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",tenant,headerOnlyId),headerChunks);
    assert.deepEqual(await sql("SELECT * FROM crm_privacy_export_row_dispositions WHERE tenant=?",tenant),[]);
    assert.deepEqual(await sourceRows(),sourceBefore);
    assert.deepEqual(await rows(),before);
  }finally{await sql("DROP TRIGGER fixture_fail_header_dispose");}
  const completed=(await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish)).body;
  assert.equal(completed.privacyCase?.status,PrivacyCaseStatus.PARTIALLY_COMPLETED);
  assert.ok(!completed.completion?.unresolved.some(item=>item.resourceId===own.row_id));
  assert.ok(!completed.completion?.unresolved.some(item=>item.resourceId===originalSourceRef));
  const after=await rows();
  assert.deepEqual(after[1],other);
  assert.equal(after[0]?.version,Number(own.version)+1);
  assert.equal(after[0]?.status,own.status);
  assert.equal(after[0]?.party_id,own.party_id);
  assert.ok(!String(after[0]?.state).includes("Personal import name"));
  assert.ok(String(after[0]?.state).includes("privacy_minimized"));
  const sourceAfter=await sourceRows();
  const allAliases=[artifactId,duplicate,pending.artifactId,split.artifactId];
  const header="party_id,kind,display_name\r\n";
  const otherLine="keep-subject,person,Other customer name\r\n";
  const aliasBytes=(id:string)=>Buffer.concat(sourceAfter.filter(row=>row.artifact_id===id)
    .map(row=>Buffer.from(String(row.chunk_hex),"hex")));
  const minimized=aliasBytes(artifactId);
  assert.equal(minimized.length,bytes.length);
  assert.ok(minimized.toString("utf8").startsWith(header));
  assert.ok(minimized.toString("utf8").endsWith(otherLine));
  assert.ok(!minimized.toString("utf8").includes("erase-subject"));
  assert.ok(!minimized.toString("utf8").includes("Personal import name"));
  for(const id of allAliases)assert.deepEqual(aliasBytes(id),minimized);
  for(const chunk of sourceAfter){
    assert.equal(hex(sha256(Buffer.from(String(chunk.chunk_hex),"hex"))),chunk.chunk_sha256);
    assert.equal(chunk.size_bytes,Buffer.from(String(chunk.chunk_hex),"hex").length);
  }
  const [disposition]=await sql("SELECT state,revision FROM crm_privacy_source_dispositions WHERE tenant=?",tenant);
  assert.ok(disposition);
  assert.equal(disposition.revision,1);
  const evidence=JSON.parse(String(disposition.state));
  assert.equal(evidence.original_sha256,hex(sha256(bytes)));
  assert.equal(evidence.result_sha256,hex(sha256(minimized)));
  assert.equal(evidence.aliases.length,allAliases.length);
  assert.ok(!String(disposition.state).includes("Personal import name"));
  assert.ok(!String(disposition.state).includes("Other customer name"));
  assert.deepEqual(await sql("SELECT row_id,row_position,party_id,case_id FROM crm_privacy_source_row_dispositions WHERE tenant=?",tenant),
    [{row_id:originalSourceRef,row_position:1,party_id:own.party_id,case_id:caseId}]);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND action='customer_data.import.source_row.privacy.minimize' AND subject_id=?",tenant,originalSourceRef))[0]?.n,1);
  const originalChunk=sourceBefore.find(row=>row.artifact_id===artifactId);
  assert.ok(originalChunk);
  await assert.rejects(sql("UPDATE crm_customer_data_source_chunks SET chunk_hex=?,chunk_sha256=? WHERE tenant=? AND artifact_id=? AND chunk_index=?",
    String(originalChunk.chunk_hex),String(originalChunk.chunk_sha256),tenant,artifactId,Number(originalChunk.chunk_index)),
    /CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE/);
  await assert.rejects(sql("DELETE FROM crm_privacy_source_dispositions WHERE tenant=?",tenant),/SOURCE_PRIVACY_EVIDENCE_IMMUTABLE/);
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_operation_receipts WHERE tenant=? ORDER BY key",tenant),receiptsBefore);
  assert.equal((await fixtureRpc(dispatch,privacy.finishPrivacyCase,admin,finish)).body.receipt?.replayed,true);
  await assert.rejects(sql("UPDATE crm_customer_data_import_rows SET state=json_set(state,'$.prepared_party.display_name','Personal import name','$.version',version+1),version=version+1 WHERE tenant=? AND job_id=? AND row_id=?",tenant,job.importJobId,own.row_id));
  const read=(await fixtureRpc(dispatch,CustomerDataOperationsService.method.listPartyImportRows,viewer,{
    importJobId:job.importJobId,page:{pageSize:10}})).body;
  assert.ok(read.importRows.some(row=>row.importRowId===own.row_id&&row.displayName==="privacy_minimized"));
  assert.ok(read.importRows.some(row=>row.importRowId===other.row_id&&row.displayName==="Other customer name"));
  assert.equal(completed.completion?.partyMinimized,true);
  const stale=(await fixtureRpc(dispatch,exportMethods.getPartyExportJob,admin,{exportJobId:exportId})).body.exportJob;
  assert.equal(stale?.privacyStale,true);
  assert.equal(stale?.status,PartyExportJobStatus.COMPLETED,"Historical execution outcome must not be rewritten");
  assert.equal(stale?.contentSha256Hex,oldExport.contentSha256Hex);
  for(let chunkIndex=0;chunkIndex<oldExport.chunkCount;chunkIndex++){
    assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{exportJobId:exportId,chunkIndex})).body.code,"not_found");
  }
  const replay=(await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,oldExportStart)).body;
  assert.equal(replay.receipt?.replayed,true);assert.equal(replay.exportJob?.privacyStale,true);
  assert.equal((await fixtureRpcError(dispatch,exportMethods.startPartyExportExecution,admin,{
    exportJobId:exportId,expectedVersion:oldExport.version,precondition:{idempotencyKey:exportId+"-stale"}
  })).body.code,"failed_precondition");
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=? ORDER BY chunk_index",tenant,exportId),oldExportBytes.filter(row=>row.chunk_index!==ownExportRow.chunk_index));
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=? ORDER BY manifest_position",tenant,exportId),oldExportStages.filter(row=>row.manifest_position!==ownExportRow.manifest_position));
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=? ORDER BY manifest_position",tenant,exportId),oldExportOutcomes);
  assert.ok(!completed.completion?.unresolved.some(item=>item.resourceId===ownChunkRef||item.resourceId===ownExportRow.stage_id));
  const dispositions=await sql("SELECT * FROM crm_privacy_export_row_dispositions WHERE tenant=? AND job_id=?",tenant,exportId);
  assert.equal(dispositions.length,1);
  assert.equal(dispositions[0]?.case_id,caseId);
  assert.equal(dispositions[0]?.chunk_index,ownExportRow.chunk_index);
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",tenant,boundExportId),[]);
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=?",tenant,boundExportId),[]);
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=?",tenant,boundExportId),boundOutcomes);
  assert.ok(!completed.completion?.unresolved.some(item=>item.resourceId===boundExport.artifactId));
  const [boundDisposition]=await sql("SELECT state FROM crm_privacy_export_row_dispositions WHERE tenant=? AND job_id=?",tenant,boundExportId);
  assert.ok(boundDisposition);
  const boundEvidence=JSON.parse(String(boundDisposition.state));
  assert.equal(boundEvidence.artifact_id,boundExport.artifactId);
  assert.equal(boundEvidence.artifact_sha256,boundExport.contentSha256Hex);
  assert.equal(boundEvidence.effects.length,3);
  assert.ok(!String(boundDisposition.state).includes("Personal import name"));
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?",tenant,headerOnlyId),[]);
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_stages WHERE tenant=? AND job_id=?",tenant,headerOnlyId),[]);
  assert.deepEqual(await sql("SELECT * FROM crm_customer_data_export_outcomes WHERE tenant=? AND job_id=?",tenant,headerOnlyId),headerOutcomes);
  assert.ok(!completed.completion?.unresolved.some(item=>item.resourceId===headerOnlyArtifact));
  const [headerDisposition]=await sql("SELECT state,chunk_index FROM crm_privacy_export_row_dispositions WHERE tenant=? AND job_id=?",tenant,headerOnlyId);
  assert.ok(headerDisposition);assert.equal(headerDisposition.chunk_index,0);
  const headerEvidence=JSON.parse(String(headerDisposition.state));
  assert.equal(headerEvidence.artifact_id,headerOnlyArtifact);assert.equal(headerEvidence.outcome_id,outcomeId);
  assert.equal(headerEvidence.effects.length,1);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND action='customer_data.export.header.privacy.dispose' AND subject_id=?",tenant,headerOnlyArtifact))[0]?.n,1);
  assert.equal((await fixtureRpc(dispatch,exportMethods.getPartyExportJob,admin,{exportJobId:headerOnlyId})).body.exportJob?.privacyStale,true);
  assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{exportJobId:headerOnlyId,chunkIndex:0})).body.code,"not_found");
  await assert.rejects(sql("INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)",
    tenant,headerOnlyId,0,headerRecord.chunk_sha256,headerRecord.chunk_hex,headerRecord.size_bytes),/EXPORT_ROW_PRIVACY_DISPOSED/);
  assert.equal((await fixtureRpcError(dispatch,exportMethods.getPartyExportArtifactChunk,admin,{
    exportJobId:boundExportId,chunkIndex:0})).body.code,"not_found");
  const boundHeader=boundChunks[0];
  assert.ok(boundHeader);
  assert.ok(typeof boundHeader.chunk_sha256==="string"&&typeof boundHeader.chunk_hex==="string"&&typeof boundHeader.size_bytes==="number"&&Number.isSafeInteger(boundHeader.size_bytes));
  await assert.rejects(sql("INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)",
    tenant,boundExportId,0,boundHeader.chunk_sha256,boundHeader.chunk_hex,boundHeader.size_bytes),/EXPORT_ROW_PRIVACY_DISPOSED/);
  assert.ok(!String(dispositions[0]?.state).includes("Personal import name"));
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND action='customer_data.export.row.privacy.dispose' AND subject_id=?",tenant,ownChunkRef))[0]?.n,1);
  await assert.rejects(sql("DELETE FROM crm_privacy_export_row_dispositions WHERE tenant=? AND job_id=?",tenant,exportId),/EXPORT_ROW_PRIVACY_EVIDENCE_IMMUTABLE/);
  const oldChunk=oldExportBytes.find(row=>row.chunk_index===ownExportRow.chunk_index);
  assert.ok(oldChunk);
  assert.ok(typeof oldChunk.chunk_index==="number"&&Number.isSafeInteger(oldChunk.chunk_index)&&typeof oldChunk.chunk_sha256==="string"&&typeof oldChunk.chunk_hex==="string"&&typeof oldChunk.size_bytes==="number"&&Number.isSafeInteger(oldChunk.size_bytes));
  await assert.rejects(sql("INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)",
    tenant,exportId,oldChunk.chunk_index,oldChunk.chunk_sha256,oldChunk.chunk_hex,oldChunk.size_bytes),/EXPORT_ROW_PRIVACY_DISPOSED|CUSTOMER_DATA_EXPORT_CHUNK_ORDER_CONFLICT/);
  assert.equal((await fixtureRpcError(dispatch,CustomerDataOperationsSourceService.method.validatePartyImportSourceBatch,admin,{
    artifactId,startRowPosition:1,maxRows:10
  })).body.code,"failed_precondition");
  await assert.rejects(sql("UPDATE crm_customer_data_import_jobs SET status=status WHERE tenant=? AND id=?",tenant,job.importJobId),/CUSTOMER_DATA_SOURCE_PRIVACY_STALE/);
  assert.equal((await fixtureRpcError(dispatch,sourceMethods.validatePartyImportSourceBatch,admin,{
    artifactId:duplicate,startRowPosition:1,maxRows:10
  })).body.code,"failed_precondition");
  const staleCounts=await sql("SELECT COUNT(*) AS n FROM crm_customer_data_source_artifacts WHERE tenant=?",tenant);
  assert.equal((await fixtureRpcError(dispatch,sourceMethods.createPartyImportSourceArtifact,admin,{
    ...pendingInput,precondition:{idempotencyKey:"privacy-min-reupload-create"}
  })).body.code,"failed_precondition");
  assert.deepEqual(await sql("SELECT COUNT(*) AS n FROM crm_customer_data_source_artifacts WHERE tenant=?",tenant),staleCounts);
  assert.equal((await fixtureRpc(dispatch,sourceMethods.createPartyImportSourceArtifact,admin,pendingInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpc(dispatch,sourceMethods.appendPartyImportSourceChunk,admin,pendingChunk)).body.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,sourceMethods.appendPartyImportSourceChunk,admin,{
    ...pendingChunk,precondition:{idempotencyKey:"privacy-min-pending-new-chunk"}
  })).body.code,"failed_precondition");
  assert.equal((await fixtureRpcError(dispatch,sourceMethods.finalizePartyImportSourceArtifact,admin,{
    artifactId:pending.artifactId,precondition:{idempotencyKey:"privacy-min-pending-finalize"}
  })).body.code,"failed_precondition");
  await assert.rejects(sql("UPDATE crm_customer_data_source_artifacts SET finalized=1 WHERE tenant=? AND id=?",tenant,pending.artifactId),/CUSTOMER_DATA_SOURCE_PRIVACY_STALE/);
  const freshId="privacy-min-current-export";
  const fresh=(await fixtureRpc(dispatch,exportMethods.createPartyExportJob,admin,{
    exportJobId:freshId,kindFilter:PartyExportKind.PERSON,maximumResources:2,precondition:{idempotencyKey:freshId+"-create"}
  })).body.exportJob;
  assert.ok(fresh);
  const current=(await fixtureRpc(dispatch,exportMethods.startPartyExportExecution,admin,{
    exportJobId:freshId,expectedVersion:fresh.version,precondition:{idempotencyKey:freshId+"-start"}
  })).body.exportJob;
  assert.ok(current);assert.equal(current.privacyStale,false);
  const newCsv=await readCsv(freshId,current.chunkCount);
  assert.ok(!newCsv.includes("Personal import name")&&newCsv.includes("Other customer name"));
  // A later original-owner discovery validates the minimized evidence at v2,
  // not a fabricated live payload. Other retained evidence is not erased.
  const nextCase=caseId+"-followup";
  await fixtureRpc(dispatch,privacy.createPrivacyCase,admin,{
    caseId:nextCase,kind:PrivacyCaseKind.ERASURE,precondition:{idempotencyKey:nextCase+"-create"}});
  await fixtureRpc(dispatch,privacy.submitPrivacyCase,admin,{
    caseId:nextCase,precondition:{expectedVersion:1n,idempotencyKey:nextCase+"-submit"}});
  await fixtureRpc(dispatch,privacy.verifyOwnPrivacyCaseSubject,admin,{
    caseId:nextCase,partyId:own.party_id,contactPointId,precondition:{expectedVersion:2n,idempotencyKey:nextCase+"-verify"}});
  await fixtureRpc(dispatch,privacy.captureOwnPrivacyScope,admin,{
    caseId:nextCase,captureId:nextCase+"-observation",expectedCaseVersion:3n,precondition:{idempotencyKey:nextCase+"-capture"}});
  const followup=(await fixtureRpc(dispatch,privacy.previewOwnPrivacyScope,admin,{caseId:nextCase})).body;
  assert.ok(followup.resources.some(row=>row.resourceType==="crm.customer-data-operations.import-source-row"&&
    row.resourceId===originalSourceRef&&row.resourceVersion===2n&&row.evidenceClass==="immutable_required_evidence"));
  assert.ok(followup.resources.some(row=>row.resourceType==="crm.customer-data-operations.subject-export-artifact"&&
    row.resourceId===boundExport.artifactId&&row.resourceVersion===2n&&row.evidenceClass==="immutable_required_evidence"));
  assert.ok(followup.resources.some(row=>row.resourceType==="crm.customer-data-operations.subject-export-artifact"&&
    row.resourceId===headerOnlyArtifact&&row.resourceVersion===2n&&row.evidenceClass==="immutable_required_evidence"));
  assert.ok(followup.resources.some(row=>row.resourceType==="crm.customer-data-operations.export-row-chunk"&&
    row.resourceId===ownChunkRef&&row.resourceVersion===2n&&row.evidenceClass==="immutable_required_evidence"));


  assert.equal((await fixtureRpc(dispatch,exportMethods.getPartyExportJob,admin,{exportJobId:exportId})).body.exportJob?.privacyStale,true);
  console.log(JSON.stringify({event:"crm.native-w10c-privacy-shared-artifacts",result:"PASS",old_export_access_withdrawn:true,
    same_digest_source_denied:true,new_upload_denied:true,pending_upload_fenced:true,actual_other_subject_preserved:true,source_payload_minimized:true,all_verified_aliases_minimized:true,
    fresh_export_safe:true,original_receipt_replay:true,atomic_rollback:true}));
  console.log(JSON.stringify({event:"crm.native-w8-privacy-import-minimization",result:"PASS",original_result_preserved:true,atomic_rollback:true,other_subject_unchanged:true,shared_source_exact_row_minimized:true,no_resurrection:true}));
}


// W11D: immutable engineering profiles; these are local baselines, not production SLOs.
const mixedProfiles={
  "bounded-v1":{rows:64,rounds:4,controlReads:false},
  "local-scale-v1":{rows:2000,rounds:100,controlReads:true},
} as const;
type MixedProfile=keyof typeof mixedProfiles;
const localScaleTargets={p95_ms:2000,p99_ms:5000,rows_per_second:20} as const;
export async function verifyMixedOwnerWorkload({dispatch,sql,admin,viewer,tenantB,tenant,adminEmail,sourceSha,profile="bounded-v1"}:JobFixture&{
  tenantB:string;tenant:string;adminEmail:string;sourceSha:string;profile?:MixedProfile;
}){
  const {rows,rounds,controlReads}=mixedProfiles[profile];
  assert.equal(rounds,Math.ceil(rows/20));
  const invalidRows=Math.floor(rows/16),validRows=rows-invalidRows;
  const prefix=profile==="bounded-v1"?"wave11d-mixed":"wave11d-scale";
  const pre=(key:string,expectedVersion?:bigint)=>({idempotencyKey:prefix+"-"+key,...(expectedVersion===undefined?{}:{expectedVersion})});
  const control=async()=>({
    parties:await sql("SELECT * FROM crm_party_records WHERE tenant=? ORDER BY id","tenant-b"),
    receipts:await sql("SELECT * FROM crm_customer_data_operation_receipts WHERE tenant=? ORDER BY key","tenant-b"),
    audit:await sql("SELECT * FROM crm_audit WHERE tenant_id=? ORDER BY rowid","tenant-b"),
    members:await sql("SELECT * FROM crm_users WHERE tenant_id=? ORDER BY email","tenant-b"),
  });
  // A nonempty signed control record prevents a vacuous tenant-isolation proof.
  const controlPartyId=prefix+"-control";
  const controlCreated=(await fixtureRpc(dispatch,PartyService.method.createParty,tenantB,{
    partyId:controlPartyId,kind:PartyKind.ORGANIZATION,displayName:"Control tenant customer",precondition:pre("control-party")
  })).body;
  assert.ok(controlCreated.receipt);
  const controlBefore=await control();
  assert.ok(controlBefore.parties.some(row=>row.id===controlPartyId&&row.version===1));
  assert.ok(controlBefore.audit.length>0);
  const cases=CaseService.method, jobs=CustomerDataOperationsService.method;
  const partyId=prefix+"-party",accountId=prefix+"-account",teamId=prefix+"-team",queueId=prefix+"-queue";
  await fixtureRpc(dispatch,PartyService.method.createParty,admin,{partyId,kind:PartyKind.ORGANIZATION,displayName:"Mixed workload customer",precondition:pre("party")});
  await fixtureRpc(dispatch,AccountService.method.createAccount,admin,{accountId,primaryPartyId:partyId,name:"Mixed workload account",precondition:pre("account")});
  await fixtureRpc(dispatch,MemberService.method.createTeam,admin,{teamId,name:"Mixed workload team",description:"Isolated workload",roster:{memberEmails:[adminEmail]},precondition:pre("team")});
  await fixtureRpc(dispatch,cases.createQueue,admin,{queueId,teamId,name:"Mixed workload queue",precondition:pre("queue")});
  const caseIds=Array.from({length:rounds},(_,i)=>prefix+"-case-"+i);
  for(const caseId of caseIds)await fixtureRpc(dispatch,cases.createCase,admin,{
    caseId,partyId,accountId,queueId,subject:caseId,description:"Mixed workload",priority:CasePriority.NORMAL,precondition:pre(caseId)
  });
  const source=(await fixtureRpc(dispatch,PartyCsvService.method.registerPartyImportSource,admin,{
    displayName:"Mixed workload CSV",precondition:pre("source")
  })).body.source;
  assert.ok(source?.sourceId);
  const sourceId=source.sourceId;
  const bytes=new TextEncoder().encode(["party_id,kind,display_name",
    ...Array.from({length:rows},(_,i)=>(i%16===15?" ":"mixed-ext-"+i)+",person,Mixed customer "+i)
  ].join("\r\n")+"\r\n");
  const artifact=await uploadArtifact(dispatch,admin,bytes,prefix+"-artifact");
  let job=await createImportJob(dispatch,admin,artifact,sourceId,"Mixed workload CSV",prefix+"-job",prefix+"-create");
  job=await validateAllRows(dispatch,admin,job,prefix+"-validate");
  assert.equal(job.totalRows,rows);
  assert.equal(job.validRows,validRows);
  assert.equal(job.invalidRows,invalidRows);
  job=(await fixtureRpc(dispatch,jobs.finalizePartyImportValidation,admin,{
    importJobId:job.importJobId,expectedVersion:job.version,precondition:pre("finalize")
  })).body.importJob!;
  assert.equal(job.status,ImportJobStatus.VALIDATED);
  const partyCount=async()=> (await sql("SELECT COUNT(*) AS n FROM crm_party_records WHERE tenant=?",tenant))[0]?.n;
  const before=await partyCount();
  assert.equal(typeof before,"number");
  const end=BigInt(Math.floor(Date.now()/1000)),start=end-2n*86400n;
  const selection={accountId,startUnixSeconds:start,endExclusiveUnixSeconds:end,fields:[BusinessReportField.SERVICE_BACKLOG]};
  const report=()=>fixtureRpc(dispatch,DealService.method.getBusinessReport,viewer,selection);
  const originalReport=await report();
  assert.equal(originalReport.body.metrics.find(m=>m.field===BusinessReportField.SERVICE_BACKLOG)?.exactValue,String(rounds));
  const samples:{import:number[];queue:number[];report:number[];control:number[]}={import:[],queue:[],report:[],control:[]};
  const controlRead=()=>fixtureRpc(dispatch,PartyService.method.getParty,tenantB,{partyId:controlPartyId});
  const timed=async<T,>(kind:keyof typeof samples,operation:()=>Promise<T>):Promise<T>=>{
    const start=performance.now();
    const result=await operation();
    samples[kind].push(Math.round(performance.now()-start));
    return result;
  };
  const elapsed=performance.now();
  for(let i=0;i<caseIds.length;i++){
    const caseId=caseIds[i]!;
    const input={importJobId:job.importJobId,expectedVersion:job.version,precondition:pre("execute-"+i)};
    const assignment={caseId,queueId,assigneeIdentity:adminEmail,precondition:pre("assign-"+i,1n)};
    const [imported,assigned,reported,controlResult]=await Promise.all([
      timed("import",()=>fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,input)),
      timed("queue",()=>fixtureRpc(dispatch,cases.assignCase,admin,assignment)),
      timed("report",report),
      controlReads?timed("control",controlRead):undefined,
    ]);
    if(controlReads){
      assert.deepEqual(controlResult?.body.party,controlCreated.party);
    }
    assert.ok(imported.body.receipt);
    assert.ok(imported.body.importJob);
    job=imported.body.importJob;
    assert.equal(job.checkpointRowPosition,Math.min((i+1)*20,rows));
    assert.equal(assigned.body.case?.assigneeIdentity,adminEmail);
    assert.equal(assigned.body.case?.version,2n);
    assert.ok(assigned.body.receipt);
    assert.equal(reported.body.metrics.find(m=>m.field===BusinessReportField.SERVICE_BACKLOG)?.exactValue,String(rounds));
    const replay=await fixtureRpc(dispatch,jobs.startPartyImportExecution,admin,input);
    assert.equal(replay.body.receipt?.replayed,true);
    assert.equal(replay.body.receipt?.originalRequestId,imported.body.receipt.originalRequestId??imported.body.receipt.requestId);
    assert.equal(replay.body.importJob?.version,job.version);
    const assignedReplay=(await fixtureRpc(dispatch,cases.assignCase,admin,assignment)).body.receipt;
    assert.equal(assignedReplay?.replayed,true);
    assert.equal(assignedReplay?.originalRequestId,assigned.body.receipt.originalRequestId??assigned.body.receipt.requestId);
  }
  const elapsedMs=Math.round(performance.now()-elapsed);
  assert.equal(job.status,ImportJobStatus.COMPLETED);
  assert.equal(job.succeededRows,validRows);
  assert.equal(job.invalidRows,invalidRows);
  assert.equal(await partyCount(),Number(before)+validRows);
  assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_party_source_identities WHERE tenant=? AND source_id=?",tenant,sourceId))[0]?.n,validRows);
  const read=await collectFixturePages(async pageToken=>{
    const result=(await fixtureRpc(dispatch,jobs.listPartyImportRows,viewer,{
      importJobId:job.importJobId,page:{pageSize:100,pageToken}
    })).body;
    return {items:result.importRows,nextPageToken:result.pageInfo?.nextPageToken};
  },100);
  assert.equal(read.length,rows);
  assert.equal(new Set(read.map(row=>row.importRowId)).size,rows);
  assert.deepEqual(read.map(row=>row.rowPosition),Array.from({length:rows},(_,i)=>i+1));
  for(const row of read){
    const invalid=row.rowPosition%16===0;
    assert.equal(row.status,invalid?ImportRowStatus.INVALID:ImportRowStatus.SUCCEEDED);
    if(invalid)assert.ok(row.diagnostics.some(d=>d.code==="IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID"));
    else assert.ok(row.targetPartyId);
  }
  for(const caseId of caseIds){
    const current=(await fixtureRpc(dispatch,cases.getCase,viewer,{caseId})).body.case;
    assert.equal(current?.version,2n);
    assert.equal(current?.assigneeIdentity,adminEmail);
    assert.equal((await fixtureRpcError(dispatch,cases.getCase,tenantB,{caseId})).status,404);
  }
  assert.equal((await fixtureRpcError(dispatch,DealService.method.getBusinessReport,tenantB,selection)).status,404);
  assert.equal((await fixtureRpcError(dispatch,jobs.getPartyImportJob,tenantB,{importJobId:job.importJobId})).status,404);
  assert.deepEqual(await control(),controlBefore);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  assert.equal(samples.import.length,rounds);
  assert.equal(samples.queue.length,rounds);
  assert.equal(samples.report.length,rounds);
  assert.equal(samples.control.length,controlReads?rounds:0);
  // Nearest-rank percentiles. Do not extrapolate four smoke samples or claim
  // a production SLO from a single local CI runner. Compare but do not gate
  // correctness on these provisional timing targets.
  const timings=controlReads?Object.fromEntries(Object.entries(samples).map(([lane,values])=>{
    const sorted=[...values].sort((a,b)=>a-b);
    const p95=sorted[Math.ceil(sorted.length*0.95)-1]!;
    const p99=sorted[Math.ceil(sorted.length*0.99)-1]!;
    return [lane,{n:sorted.length,p95_ms:p95,p99_ms:p99,
      within_provisional_target:p95<=localScaleTargets.p95_ms&&p99<=localScaleTargets.p99_ms}];
  })):undefined;
  const rowsPerSecond=Math.round(rows*1000/Math.max(1,elapsedMs)*100)/100;
  console.log(JSON.stringify({event:"crm.wave11.mixed-owner-baseline",result:"PASS",source_sha:sourceSha,
    profile,rows,valid_rows:validRows,invalid_rows:invalidRows,queue_assignments:caseIds.length,
    concurrent_lanes:controlReads?4:3,elapsed_ms:elapsedMs,samples_ms:samples,exact_row_outcomes:true,
    ...(timings?{nearest_rank:timings,processed_rows_per_second:rowsPerSecond,
      provisional_targets:localScaleTargets,throughput_within_provisional_target:rowsPerSecond>=localScaleTargets.rows_per_second}:{}),
    receipt_replay:true,control_tenant_unchanged:true,foreign_keys_clean:true,production_slo:false}));
}
