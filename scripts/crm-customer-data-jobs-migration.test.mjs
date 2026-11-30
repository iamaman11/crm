import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync,readdirSync} from "node:fs";
import {join} from "node:path";

const migrationDirectory="apps/cloudflare-crm/migrations";
const migrationFiles=readdirSync(migrationDirectory)
  .filter(name=>/^\d{4}_.+\.sql$/.test(name))
  .sort();
const migrationSql=new Map(migrationFiles.map(name=>[
  Number(name.slice(0,4)),
  readFileSync(join(migrationDirectory,name),"utf8"),
]));
assert.ok(migrationSql.has(48),"migration 0048 must be present");
assert.ok(migrationSql.has(49),"migration 0049 must be present");
const jobsMigration=migrationSql.get(49);
if(jobsMigration===undefined)throw new Error('migration 0049 is missing');
const expectedTables=[
  "crm_customer_data_source_artifacts",
  "crm_customer_data_source_chunks",
  "crm_customer_data_operation_receipts",
  "crm_customer_data_import_jobs",
  "crm_customer_data_import_rows",
  "crm_customer_data_export_jobs",
  "crm_customer_data_export_selection",
  "crm_customer_data_export_stages",
  "crm_customer_data_export_outcomes",
  "crm_customer_data_export_chunks",
];

function databaseThrough(last){
  const database=new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys=ON;");
  for(const [version,sql] of migrationSql){
    if(version>last)break;
    database.exec(sql);
  }
  return database;
}
function seedExistingParty(database){
  database.exec("INSERT INTO crm_tenants(id,name) VALUES('tenant-upgrade','Upgrade tenant')");
  database.prepare(
    "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?)"
  ).run("tenant-upgrade","party-before-0049",'{"display_name":"Preserved"}',1,
    "upgrade-party-create","a".repeat(64),"upgrade-party-request","migration-test@example.test","Preserved");
}
function snapshotExistingParty(database){
  return {
    party:database.prepare("SELECT * FROM crm_party_records WHERE tenant='tenant-upgrade' ORDER BY id").all(),
    receipts:database.prepare("SELECT * FROM crm_party_receipts WHERE tenant='tenant-upgrade' ORDER BY rowid").all(),
    audit:database.prepare("SELECT * FROM crm_audit WHERE tenant_id='tenant-upgrade' ORDER BY rowid").all(),
  };
}
function assertJobsSchema(database){
  const tables=database.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_customer_data_%' ORDER BY name"
  ).all().map(row=>row.name);
  assert.deepEqual(tables.sort(),[...expectedTables].sort());
  assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(),[]);
}
function verifyBoundedImmutableSourceArtifact(database){
  const insertArtifact=database.prepare(
    "INSERT INTO crm_customer_data_source_artifacts(tenant,id,expected_size_bytes,expected_sha256,created_by,request_id) VALUES(?,?,?,?,?,?)"
  );
  insertArtifact.run("tenant-upgrade","artifact-valid",3,"a".repeat(64),"migration-test@example.test","artifact-create");
  assert.throws(()=>insertArtifact.run("tenant-upgrade","artifact-too-large",262145,"a".repeat(64),
    "migration-test@example.test","artifact-too-large"),/CHECK constraint failed/i);
  const insertChunk=database.prepare(
    "INSERT INTO crm_customer_data_source_chunks(tenant,artifact_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)"
  );
  assert.throws(()=>insertChunk.run("tenant-upgrade","artifact-valid",2,"b".repeat(64),"616263",3),
    /CUSTOMER_DATA_SOURCE_CHUNK_ORDER_CONFLICT/);
  insertChunk.run("tenant-upgrade","artifact-valid",1,"b".repeat(64),"616263",3);
  const progress=database.prepare(
    "SELECT received_size_bytes,next_chunk_index,finalized FROM crm_customer_data_source_artifacts WHERE tenant=? AND id=?"
  ).get("tenant-upgrade","artifact-valid");
  assert.equal(progress?.received_size_bytes,3);
  assert.equal(progress?.next_chunk_index,2);
  assert.equal(progress?.finalized,0);
  insertArtifact.run("tenant-upgrade","artifact-large-chunk",16385,"c".repeat(64),
    "migration-test@example.test","artifact-large-chunk-create");
  assert.throws(()=>insertChunk.run("tenant-upgrade","artifact-large-chunk",1,"d".repeat(64),"00".repeat(16385),16385),
    /CHECK constraint failed/i);
  database.prepare(
    "UPDATE crm_customer_data_source_artifacts SET finalized=1 WHERE tenant=? AND id=?"
  ).run("tenant-upgrade","artifact-valid");
  assert.equal(database.prepare(
    "SELECT finalized FROM crm_customer_data_source_artifacts WHERE tenant=? AND id=?"
  ).get("tenant-upgrade","artifact-valid")?.finalized,1);
  assert.throws(()=>database.prepare(
    "UPDATE crm_customer_data_source_chunks SET chunk_hex='00' WHERE tenant=? AND artifact_id=?"
  ).run("tenant-upgrade","artifact-valid"),/CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE/);
  assert.throws(()=>database.prepare(
    "DELETE FROM crm_customer_data_source_chunks WHERE tenant=? AND artifact_id=?"
  ).run("tenant-upgrade","artifact-valid"),/CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE/);
  const insertReceipt=database.prepare(
    "INSERT INTO crm_customer_data_operation_receipts(tenant,key,operation,digest,result_state,original_request_id,actor) VALUES(?,?,?,?,?,?,?)"
  );
  insertReceipt.run("tenant-upgrade","artifact-create-receipt","source.artifact.create","a".repeat(64),
    JSON.stringify({artifact_id:"artifact-valid"}),"artifact-create","creator@example.test");
  insertReceipt.run("tenant-upgrade","artifact-chunk-receipt","source.chunk.append","b".repeat(64),
    JSON.stringify({artifact_id:"artifact-valid"}),"chunk-append-request","uploader@example.test");
  insertReceipt.run("tenant-upgrade","artifact-finalize-receipt","source.artifact.finalize","c".repeat(64),
    JSON.stringify({artifact_id:"artifact-valid"}),"artifact-finalize-request","finalizer@example.test");
  const audit=database.prepare(
    "SELECT action,subject_id,request_id,actor FROM crm_audit WHERE subject_id='artifact-valid' ORDER BY rowid"
  ).all().map(row=>({...row}));
  assert.deepEqual(audit,[
    {action:"customer_data.import.source_artifact.create",subject_id:"artifact-valid",
      request_id:"artifact-create",actor:"creator@example.test"},
    {action:"customer_data.import.source_chunk.append",subject_id:"artifact-valid",
      request_id:"chunk-append-request",actor:"uploader@example.test"},
    {action:"customer_data.import.source_artifact.finalize",subject_id:"artifact-valid",
      request_id:"artifact-finalize-request",actor:"finalizer@example.test"},
  ]);

  database.prepare(
    "INSERT INTO crm_customer_data_export_jobs(tenant,id,state,status,version,actor,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?)"
  ).run("tenant-upgrade","export-cap-job",'{"version":1}',"created",1,"migration-test@example.test",
    "export-cap-job-key","e".repeat(64),"export-cap-job-request");
  const insertExportChunk=database.prepare(
    "INSERT INTO crm_customer_data_export_chunks(tenant,job_id,chunk_index,chunk_sha256,chunk_hex,size_bytes) VALUES(?,?,?,?,?,?)"
  );
  const maximumChunkHex="00".repeat(16384);
  assert.throws(()=>insertExportChunk.run("tenant-upgrade","export-cap-job",1,"f".repeat(64),"00",1),
    /CUSTOMER_DATA_EXPORT_CHUNK_ORDER_CONFLICT/);
  for(let index=0;index<16;index++){
    insertExportChunk.run("tenant-upgrade","export-cap-job",index,"f".repeat(64),maximumChunkHex,16384);
  }
  const exportSize=database.prepare(
    "SELECT SUM(size_bytes) AS n FROM crm_customer_data_export_chunks WHERE tenant=? AND job_id=?"
  ).get("tenant-upgrade","export-cap-job");
  assert.equal(exportSize?.n,262144,"the per-job export byte cap is exactly 256 KiB");
  assert.throws(()=>insertExportChunk.run("tenant-upgrade","export-cap-job",16,"f".repeat(64),"00",1),
    /CUSTOMER_DATA_EXPORT_ARTIFACT_SIZE_LIMIT/);
}

test("0049 installs cleanly and enforces bounded immutable source chunks",()=>{
  const database=databaseThrough(49);
  try{
    database.exec("INSERT INTO crm_tenants(id,name) VALUES('tenant-upgrade','Upgrade tenant')");
    assertJobsSchema(database);
    verifyBoundedImmutableSourceArtifact(database);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{database.close();}
});

test("0049 upgrades a populated 0048 tenant without changing existing Party state, receipts or audit",()=>{
  const database=databaseThrough(48);
  try{
    seedExistingParty(database);
    const before=snapshotExistingParty(database);
    database.exec(jobsMigration);
    assertJobsSchema(database);
    assert.deepEqual(snapshotExistingParty(database),before,
      "adding customer-data job tables must preserve the complete 0048 Party snapshot");
    verifyBoundedImmutableSourceArtifact(database);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{database.close();}
});
