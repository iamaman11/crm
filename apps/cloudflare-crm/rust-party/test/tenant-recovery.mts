// W11D bounded logical recovery drill. Only synthetic Party/Access data, two
// independent local D1 bindings, exact original rows. Not a general tenant
// backup/restore tool, remote Time Travel, or a production recovery SLO.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {fixtureRpc,fixtureRpcError} from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import {crmSchemaInventorySql} from "../../scripts/schema-inventory.mts";
import {record,records} from "../../scripts/json-boundary.mts";
import type {HarnessScenario} from "./native-harness.mts";

type Sql=HarnessScenario["sql"];
// Parent rows first; all data belongs to the explicit tenant. Retain historical
// receipts and audit rows, rather than replaying commands to invent new history.
const scope=[
  {table:"crm_tenants",tenantColumn:"id",order:"id"},
  {table:"crm_users",tenantColumn:"tenant_id",order:"email"},
  {table:"crm_party_records",tenantColumn:"tenant",order:"id"},
  {table:"crm_party_receipts",tenantColumn:"tenant",order:"key"},
  {table:"crm_member_receipts",tenantColumn:"tenant",order:"key"},
  {table:"crm_audit",tenantColumn:"tenant_id",order:"rowid"},
] as const;
const digest=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
async function snapshot(sql:Sql,tenant:string){
  const result:Record<string,Record<string,unknown>[]>={};
  for(const item of scope)result[item.table]=await sql(
    "SELECT * FROM "+item.table+" WHERE "+item.tenantColumn+"=? ORDER BY "+item.order,tenant);
  return result;
}
const scalar=(value:unknown):string|number|null=>{
  assert.ok(value===null||typeof value==="string"||(typeof value==="number"&&Number.isSafeInteger(value)),
    "bounded recovery refuses unsupported or lossy D1 values");
  return value;
};
const identifier=(value:unknown)=>{
  assert.equal(typeof value,"string");
  assert.match(value as string,/^[a-zA-Z_][a-zA-Z0-9_]*$/);
  return '"'+value+'"';
};

export async function verifyBoundedTenantRecovery({sql,rpcFetch,jwt,sourceSha,openRecoveryTarget}:HarnessScenario){
  const tenant="tenant-wave11d-recovery",adminEmail="wave11d-recovery-admin@example.test",
    revokedEmail="wave11d-recovery-revoked@example.test",controlTenant="tenant-wave11d-recovery-control",
    controlEmail="wave11d-recovery-control@example.test";
  const partyId="wave11d-recovery-party",controlId="wave11d-recovery-control-party";
  const admin=jwt(adminEmail),revoked=jwt(revokedEmail),control=jwt(controlEmail);
  const pre=(key:string,expectedVersion?:bigint)=>({idempotencyKey:"wave11d-recovery-"+key,
    ...(expectedVersion===undefined?{}:{expectedVersion})});
  const party=PartyService.method,member=MemberService.method;
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",tenant,"Recovery source");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",adminEmail,tenant,"admin");
  await fixtureRpc(rpcFetch,member.provisionMember,admin,{email:revokedEmail,role:MemberRole.VIEWER,precondition:pre("member")});
  const create={partyId,kind:PartyKind.ORGANIZATION,displayName:"Recovery original",precondition:pre("create")};
  await fixtureRpc(rpcFetch,party.createParty,admin,create);
  assert.equal((await fixtureRpc(rpcFetch,party.getParty,revoked,{partyId})).body.party?.version,1n);
  const update={partyId,displayName:"Recovery updated",precondition:pre("update",1n)};
  const changed=(await fixtureRpc(rpcFetch,party.updateParty,admin,update)).body;
  assert.equal(changed.party?.version,2n);
  const revoke={email:revokedEmail,active:false,precondition:pre("revoke",1n)};
  const revokedResult=(await fixtureRpc(rpcFetch,member.updateMember,admin,revoke)).body;
  assert.equal(revokedResult.member?.active,false);
  assert.equal((await fixtureRpcError(rpcFetch,party.getParty,revoked,{partyId})).status,401);
  const partyRead={partyId,receiptIdempotencyKey:update.precondition.idempotencyKey};
  const memberRead={email:revokedEmail,receiptIdempotencyKey:revoke.precondition.idempotencyKey};
  const originalParty=(await fixtureRpc(rpcFetch,party.getParty,admin,partyRead)).body;
  const originalMember=(await fixtureRpc(rpcFetch,member.getMember,admin,memberRead)).body;
  assert.ok(originalParty.confirmedMutation?.originalRequestId);
  assert.ok(originalMember.confirmedMutation?.originalRequestId);
  const sourceSchema=await sql(crmSchemaInventorySql);
  const sourceMigrations=await sql("SELECT name FROM d1_migrations ORDER BY name");
  // No concurrent source writes or scheduler in this dedicated fixture.
  const sourceRows=await snapshot(sql,tenant);
  assert.equal(sourceRows.crm_party_records?.length,1);
  assert.equal(sourceRows.crm_party_receipts?.length,2);
  assert.equal(sourceRows.crm_member_receipts?.length,2);
  assert.ok((sourceRows.crm_audit?.length??0)>=4);
  const root=mkdtempSync(join(tmpdir(),"crm-wave11d-recovery-"));
  try{
    const archive=join(root,"bounded-tenant.json");
    const bytes=Buffer.from(JSON.stringify({sourceSha,tenant,migrations:sourceMigrations,rows:sourceRows}),"utf8");
    writeFileSync(archive,bytes,{mode:0o600});
    const checksum=digest(bytes),checkpoint=Date.now();
    const target=await openRecoveryTarget();
    try{
      assert.deepEqual(await target.sql(crmSchemaInventorySql),sourceSchema);
      assert.deepEqual(await target.sql("SELECT name FROM d1_migrations ORDER BY name"),sourceMigrations);
      await target.sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",controlTenant,"Recovery control");
      await target.sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",controlEmail,controlTenant,"admin");
      await fixtureRpc(target.rpcFetch,party.createParty,control,{
        partyId:controlId,kind:PartyKind.ORGANIZATION,displayName:"Independent control",precondition:pre("control")});
      const controlBefore=await snapshot(target.sql,controlTenant);
      assert.equal(controlBefore.crm_party_records?.length,1);
      assert.deepEqual(await snapshot(target.sql,tenant),Object.fromEntries(scope.map(item=>[item.table,[]])));
      const disk=readFileSync(archive);
      assert.equal(digest(disk),checksum);
      const manifest=record(JSON.parse(disk.toString("utf8")));
      assert.equal(manifest.tenant,tenant);
      assert.equal(manifest.sourceSha,sourceSha);
      assert.deepEqual(manifest.migrations,sourceMigrations);
      const archived=record(manifest.rows);
      // Restore only the six named tables into the isolated, offline target.
      // Original INSERT triggers generate NEW receipts/audit IDs and therefore
      // must not run while restoring historical bytes. Restore exact schema
      // immediately before any signed business access. No remote D1 involved.
      const triggers=sourceSchema.filter(row=>row.type==="trigger"&&scope.some(item=>item.table===row.tbl_name));
      for(const row of triggers)await target.sql("DROP TRIGGER "+identifier(row.name));
      try{
        for(const item of scope){
          const columns=(await target.sql("PRAGMA table_info("+item.table+")")).map(row=>String(row.name));
          assert.ok(columns.length>0);
          for(const row of records(archived[item.table])){
            assert.equal(row[item.tenantColumn],tenant);
            await target.sql("INSERT INTO "+item.table+"("+columns.map(identifier).join(",")+") VALUES("+columns.map(()=>"?").join(",")+")",
              ...columns.map(column=>scalar(row[column])));
          }
        }
      }finally{
        for(const row of triggers){
          assert.equal(typeof row.sql,"string");
          await target.sql(String(row.sql));
        }
      }
      assert.deepEqual(await target.sql(crmSchemaInventorySql),sourceSchema);
      assert.deepEqual(await target.sql("PRAGMA foreign_key_check"),[]);
      assert.deepEqual(await snapshot(target.sql,tenant),sourceRows);
      assert.deepEqual(await snapshot(target.sql,controlTenant),controlBefore);
      const recoveredParty=(await fixtureRpc(target.rpcFetch,party.getParty,admin,partyRead)).body;
      const recoveredMember=(await fixtureRpc(target.rpcFetch,member.getMember,admin,memberRead)).body;
      assert.deepEqual(recoveredParty.party,originalParty.party);
      assert.deepEqual(recoveredMember.member,originalMember.member);
      assert.equal(recoveredParty.confirmedMutation?.originalRequestId,originalParty.confirmedMutation.originalRequestId);
      assert.equal(recoveredParty.confirmedMutation?.resourceVersion,2n);
      assert.equal(recoveredMember.confirmedMutation?.originalRequestId,originalMember.confirmedMutation.originalRequestId);
      assert.equal(recoveredMember.confirmedMutation?.resourceVersion,2n);
      assert.equal((await fixtureRpcError(target.rpcFetch,party.getParty,revoked,{partyId})).status,401);
      assert.equal((await fixtureRpcError(target.rpcFetch,party.getParty,control,{partyId})).status,404);
      assert.equal((await fixtureRpcError(target.rpcFetch,party.getParty,admin,{partyId:controlId})).status,404);
      const replay=(await fixtureRpc(target.rpcFetch,party.updateParty,admin,update)).body;
      assert.equal(replay.receipt?.replayed,true);
      assert.equal(replay.receipt?.originalRequestId,originalParty.confirmedMutation.originalRequestId);
      assert.deepEqual(await snapshot(target.sql,tenant),sourceRows);
      assert.deepEqual(await snapshot(target.sql,controlTenant),controlBefore);
      assert.deepEqual(await snapshot(sql,tenant),sourceRows);
      assert.equal((await target.sql("SELECT COUNT(*) n FROM crm_tenants"))[0]?.n,2);
      console.log(JSON.stringify({event:"crm.wave11.bounded-tenant-recovery",result:"PASS",source_sha:sourceSha,
        scope:"party-access-six-tables",archive_sha256:checksum,archive_bytes:disk.length,
        checkpoint_to_verified_ms:Date.now()-checkpoint,checkpoint_row_loss:0,
        original_receipts:true,original_audit:true,revoked_access_denied:true,control_tenant_unchanged:true,
        source_unchanged:true,schema_and_foreign_keys_verified:true,local_only:true,production_rpo_rto:false}));
    }finally{await target.close();}
  }finally{rmSync(root,{recursive:true,force:true});}
}
