// W11D bounded logical recovery drill. Synthetic Party/Access/Account/Task data, two
// independent local D1 bindings, exact original rows. Not a general tenant
// backup/restore tool, remote Time Travel, or a production recovery SLO.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {PartyKind,PartyService} from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {MemberRole,MemberService} from "../../../../packages/client/gen/crm/access/v2/member_pb.js";
import {AccountService} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import {TaskPriority,TaskService,TaskStatus} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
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
  {table:"crm_account_records",tenantColumn:"tenant",order:"id"},
  {table:"crm_account_receipts",tenantColumn:"tenant",order:"key"},
  {table:"crm_activity_task_records",tenantColumn:"tenant",order:"id"},
  {table:"crm_activity_task_receipts",tenantColumn:"tenant",order:"key"},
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

// This fixture has a quiescent, available source. A valid checksum proves
// archive integrity, not current authorization. Until independent durable
// post-checkpoint authority exists, refuse stale or unverifiable snapshots.
// Do not include archived personal data in a rejection message.
export function requireCurrentRecoveryRows(archived:unknown,current:unknown){
  assert.ok(current!==undefined&&current!==null,"RECOVERY_AUTHORITY_UNAVAILABLE");
  assert.ok(isDeepStrictEqual(archived,current),"RECOVERY_CHECKPOINT_STALE");
}

type RecoveryTarget=Awaited<ReturnType<HarnessScenario["openRecoveryTarget"]>>;

async function restoreBoundedCheckpoint(target:RecoveryTarget,schema:readonly Record<string,unknown>[],
  tenant:string,archived:Record<string,unknown>,current:unknown){
  requireCurrentRecoveryRows(archived,current);
  // Only for the offline, isolated local target. Prepare and validate the
  // complete batch before any mutation. D1 commits schema and row changes
  // together or rolls them all back; no partially restored tenant is exposed.
  const triggers=schema.filter(row=>row.type==="trigger"&&scope.some(item=>item.table===row.tbl_name));
  const statements=triggers.map(row=>target.statement("DROP TRIGGER "+identifier(row.name)));
  for(const item of scope){
    const columns=(await target.sql("PRAGMA table_info("+item.table+")")).map(row=>String(row.name));
    assert.ok(columns.length>0);
    for(const row of records(archived[item.table])){
      assert.equal(row[item.tenantColumn],tenant);
      statements.push(target.statement("INSERT INTO "+item.table+"("+columns.map(identifier).join(",")+") VALUES("+columns.map(()=>"?").join(",")+")",
        ...columns.map(column=>scalar(row[column]))));
    }
  }
  for(const row of triggers){
    assert.equal(typeof row.sql,"string");
    statements.push(target.statement(String(row.sql)));
  }
  await target.batch(statements);
}

export async function verifyBoundedTenantRecovery({sql,rpcFetch,jwt,sourceSha,openRecoveryTarget}:HarnessScenario){
  const tenant="tenant-wave11d-recovery",adminEmail="wave11d-recovery-admin@example.test",
    revokedEmail="wave11d-recovery-revoked@example.test",controlTenant="tenant-wave11d-recovery-control",
    controlEmail="wave11d-recovery-control@example.test";
  const partyId="wave11d-recovery-party",controlId="wave11d-recovery-control-party";
  const admin=jwt(adminEmail),revoked=jwt(revokedEmail),control=jwt(controlEmail);
  const pre=(key:string,expectedVersion?:bigint)=>({idempotencyKey:"wave11d-recovery-"+key,
    ...(expectedVersion===undefined?{}:{expectedVersion})});
  const party=PartyService.method,member=MemberService.method,account=AccountService.method,task=TaskService.method;
  const accountId="wave11d-recovery-account",taskId="wave11d-recovery-task",
    controlAccountId="wave11d-recovery-control-account",controlTaskId="wave11d-recovery-control-task";
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,?)",tenant,"Recovery source");
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",adminEmail,tenant,"admin");
  await fixtureRpc(rpcFetch,member.provisionMember,admin,{email:revokedEmail,role:MemberRole.VIEWER,precondition:pre("member")});
  const create={partyId,kind:PartyKind.ORGANIZATION,displayName:"Recovery original",precondition:pre("create")};
  await fixtureRpc(rpcFetch,party.createParty,admin,create);
  assert.equal((await fixtureRpc(rpcFetch,party.getParty,revoked,{partyId})).body.party?.version,1n);
  const update={partyId,displayName:"Recovery updated",precondition:pre("update",1n)};
  const changed=(await fixtureRpc(rpcFetch,party.updateParty,admin,update)).body;
  assert.equal(changed.party?.version,2n);
  const accountCreate={accountId,primaryPartyId:partyId,name:"Recovery account",precondition:pre("account")};
  await fixtureRpc(rpcFetch,account.createAccount,admin,accountCreate);
  const taskCreate={taskId,accountId,subject:"Recovery task",priority:TaskPriority.NORMAL,
    assigneeEmail:revokedEmail,precondition:pre("task")};
  await fixtureRpc(rpcFetch,task.createTask,admin,taskCreate);
  const taskEdit={taskId,priority:TaskPriority.HIGH,precondition:pre("task-edit",1n)};
  const edited=(await fixtureRpc(rpcFetch,task.updateTask,admin,taskEdit)).body;
  assert.equal(edited.task?.version,2n);
  assert.equal(edited.task?.assigneeIdentity,revokedEmail);
  assert.equal((await fixtureRpc(rpcFetch,task.getTask,revoked,{taskId})).body.task?.version,2n);
  // A genuine checkpoint taken while the member still had signed access.
  const beforeRevocation=await snapshot(sql,tenant);
  const oldBytes=Buffer.from(JSON.stringify({sourceSha,tenant,rows:beforeRevocation}),"utf8");
  const oldChecksum=digest(oldBytes);
  const revoke={email:revokedEmail,active:false,precondition:pre("revoke",1n)};
  const revokedResult=(await fixtureRpc(rpcFetch,member.updateMember,admin,revoke)).body;
  assert.equal(revokedResult.member?.active,false);
  assert.equal((await fixtureRpcError(rpcFetch,party.getParty,revoked,{partyId})).status,401);
  const partyRead={partyId,receiptIdempotencyKey:update.precondition.idempotencyKey};
  const memberRead={email:revokedEmail,receiptIdempotencyKey:revoke.precondition.idempotencyKey};
  const originalParty=(await fixtureRpc(rpcFetch,party.getParty,admin,partyRead)).body;
  const originalMember=(await fixtureRpc(rpcFetch,member.getMember,admin,memberRead)).body;
  const accountRead={accountId,receiptIdempotencyKey:accountCreate.precondition.idempotencyKey};
  const taskRead={taskId,receiptIdempotencyKey:taskEdit.precondition.idempotencyKey};
  const originalAccount=(await fixtureRpc(rpcFetch,account.getAccount,admin,accountRead)).body;
  const originalTask=(await fixtureRpc(rpcFetch,task.getTask,admin,taskRead)).body;
  assert.ok(originalAccount.confirmedMutation?.originalRequestId);
  assert.ok(originalTask.confirmedMutation?.originalRequestId);
  assert.ok(originalParty.confirmedMutation?.originalRequestId);
  assert.ok(originalMember.confirmedMutation?.originalRequestId);
  const sourceSchema=await sql(crmSchemaInventorySql);
  const sourceMigrations=await sql("SELECT name FROM d1_migrations ORDER BY name");
  // No concurrent source writes or scheduler in this dedicated fixture.
  const sourceRows=await snapshot(sql,tenant);
  assert.equal(sourceRows.crm_party_records?.length,1);
  assert.equal(sourceRows.crm_party_receipts?.length,2);
  assert.equal(sourceRows.crm_member_receipts?.length,2);
  assert.equal(sourceRows.crm_account_records?.length,1);
  assert.equal(sourceRows.crm_account_receipts?.length,1);
  assert.equal(sourceRows.crm_activity_task_records?.length,1);
  assert.equal(sourceRows.crm_activity_task_receipts?.length,2);
  assert.ok((sourceRows.crm_audit?.length??0)>=7);
  const root=mkdtempSync(join(tmpdir(),"crm-wave11d-recovery-"));
  try{
    const oldArchive=join(root,"before-revocation.json");
    writeFileSync(oldArchive,oldBytes,{mode:0o600});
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
      await fixtureRpc(target.rpcFetch,account.createAccount,control,{
        accountId:controlAccountId,primaryPartyId:controlId,name:"Independent control account",precondition:pre("control-account")});
      await fixtureRpc(target.rpcFetch,task.createTask,control,{
        taskId:controlTaskId,accountId:controlAccountId,subject:"Independent control task",
        priority:TaskPriority.NORMAL,precondition:pre("control-task")});
      const controlBefore=await snapshot(target.sql,controlTenant);
      assert.equal(controlBefore.crm_account_records?.length,1);
      assert.equal(controlBefore.crm_activity_task_records?.length,1);
      assert.equal(controlBefore.crm_party_records?.length,1);
      assert.deepEqual(await snapshot(target.sql,tenant),Object.fromEntries(scope.map(item=>[item.table,[]])));
      const disk=readFileSync(archive);
      assert.equal(digest(disk),checksum);
      const manifest=record(JSON.parse(disk.toString("utf8")));
      assert.equal(manifest.tenant,tenant);
      assert.equal(manifest.sourceSha,sourceSha);
      assert.deepEqual(manifest.migrations,sourceMigrations);
      const archived=record(manifest.rows);
      const empty=await snapshot(target.sql,tenant);
      const oldDisk=readFileSync(oldArchive);
      assert.equal(digest(oldDisk),oldChecksum);
      const oldManifest=record(JSON.parse(oldDisk.toString("utf8")));
      assert.equal(oldManifest.tenant,tenant);
      assert.equal(oldManifest.sourceSha,sourceSha);
      const oldRows=record(oldManifest.rows);
      const currentAtHandoff=await snapshot(sql,tenant);
      assert.deepEqual(currentAtHandoff,sourceRows);
      // Correctly checksummed, but predates a real committed revocation.
      // Refuse before any target schema or business-state changes.
      await assert.rejects(restoreBoundedCheckpoint(target,sourceSchema,tenant,oldRows,currentAtHandoff),
        /RECOVERY_CHECKPOINT_STALE/);
      await assert.rejects(restoreBoundedCheckpoint(target,sourceSchema,tenant,archived,undefined),
        /RECOVERY_AUTHORITY_UNAVAILABLE/);
      assert.deepEqual(await snapshot(target.sql,tenant),empty);
      assert.deepEqual(await snapshot(target.sql,controlTenant),controlBefore);
      assert.deepEqual(await target.sql(crmSchemaInventorySql),sourceSchema);
      // Exercise a real D1 constraint failure after the restore statements.
      // The failed batch must roll back every row AND trigger change, not
      // merely reject before writing. The ordinary restore then succeeds.
      const failingTarget:RecoveryTarget={...target,batch:statements=>target.batch([
        ...statements,target.statement("INSERT INTO crm_tenants(id,name) VALUES(?,?)",tenant,"Duplicate restore fault"),
      ])};
      await assert.rejects(restoreBoundedCheckpoint(failingTarget,sourceSchema,tenant,archived,currentAtHandoff),
        /UNIQUE constraint failed|SQLITE_CONSTRAINT/i);
      assert.deepEqual(await snapshot(target.sql,tenant),empty);
      assert.deepEqual(await snapshot(target.sql,controlTenant),controlBefore);
      assert.deepEqual(await target.sql(crmSchemaInventorySql),sourceSchema);
      assert.deepEqual(await target.sql("PRAGMA foreign_key_check"),[]);
      await restoreBoundedCheckpoint(target,sourceSchema,tenant,archived,currentAtHandoff);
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
      const recoveredAccount=(await fixtureRpc(target.rpcFetch,account.getAccount,admin,accountRead)).body;
      const recoveredTask=(await fixtureRpc(target.rpcFetch,task.getTask,admin,taskRead)).body;
      assert.deepEqual(recoveredAccount.account,originalAccount.account);
      assert.deepEqual(recoveredTask.task,originalTask.task);
      assert.equal(recoveredAccount.confirmedMutation?.originalRequestId,originalAccount.confirmedMutation.originalRequestId);
      assert.equal(recoveredAccount.confirmedMutation?.resourceVersion,1n);
      assert.equal(recoveredTask.confirmedMutation?.originalRequestId,originalTask.confirmedMutation.originalRequestId);
      assert.equal(recoveredTask.confirmedMutation?.resourceVersion,2n);
      assert.equal(recoveredTask.task?.accountId,accountId);
      assert.equal((await fixtureRpcError(target.rpcFetch,task.getTask,revoked,{taskId})).status,401);
      assert.equal((await fixtureRpcError(target.rpcFetch,task.updateTask,revoked,{
        taskId,priority:TaskPriority.LOW,precondition:pre("revoked-next-task",2n)})).status,401);
      assert.equal((await fixtureRpcError(target.rpcFetch,account.getAccount,control,{accountId})).status,404);
      assert.equal((await fixtureRpcError(target.rpcFetch,task.getTask,control,{taskId})).status,404);
      assert.equal((await fixtureRpcError(target.rpcFetch,party.getParty,revoked,{partyId})).status,401);
      assert.equal((await fixtureRpcError(target.rpcFetch,party.getParty,control,{partyId})).status,404);
      assert.equal((await fixtureRpcError(target.rpcFetch,party.getParty,admin,{partyId:controlId})).status,404);
      const replay=(await fixtureRpc(target.rpcFetch,party.updateParty,admin,update)).body;
      assert.equal(replay.receipt?.replayed,true);
      assert.equal(replay.receipt?.originalRequestId,originalParty.confirmedMutation.originalRequestId);
      const taskReplay=(await fixtureRpc(target.rpcFetch,task.updateTask,admin,taskEdit)).body;
      assert.equal(taskReplay.receipt?.replayed,true);
      assert.equal(taskReplay.receipt?.originalRequestId,originalTask.confirmedMutation.originalRequestId);
      assert.deepEqual(await snapshot(target.sql,tenant),sourceRows);
      assert.deepEqual(await snapshot(target.sql,controlTenant),controlBefore);
      assert.deepEqual(await snapshot(sql,tenant),sourceRows);
      assert.equal((await target.sql("SELECT COUNT(*) n FROM crm_tenants"))[0]?.n,2);
      const checkpointToVerifiedMs=Date.now()-checkpoint;
      // A fresh signed write after restoration proves the original owner and
      // restored receipt/audit triggers still operate. Reassign the task away
      // from its inactive previous assignee before completing it.
      const reassign={taskId,assigneeEmail:adminEmail,precondition:pre("recovered-reassign",2n)};
      const reassigned=(await fixtureRpc(target.rpcFetch,task.updateTask,admin,reassign)).body;
      assert.equal(reassigned.task?.version,3n);
      assert.equal(reassigned.task?.assigneeIdentity,adminEmail);
      const complete={taskId,precondition:pre("recovered-complete",3n)};
      const completed=(await fixtureRpc(target.rpcFetch,task.completeTask,admin,complete)).body;
      assert.equal(completed.changed,true);
      assert.equal(completed.task?.version,4n);
      assert.equal(completed.task?.status,TaskStatus.COMPLETED);
      const replayComplete=(await fixtureRpc(target.rpcFetch,task.completeTask,admin,complete)).body;
      assert.equal(replayComplete.receipt?.replayed,true);
      assert.equal(replayComplete.receipt?.originalRequestId,completed.receipt?.originalRequestId??completed.receipt?.requestId);
      const after=await snapshot(target.sql,tenant);
      for(const item of scope){
        if(item.table==="crm_activity_task_records")continue;
        if(item.table==="crm_activity_task_receipts"||item.table==="crm_audit"){
          assert.equal(after[item.table]?.length,(sourceRows[item.table]?.length??0)+2);
          for(const row of sourceRows[item.table]??[])assert.ok(after[item.table]?.some(candidate=>
            JSON.stringify(candidate)===JSON.stringify(row)),"original receipt/audit must survive resumed writes");
        }else assert.deepEqual(after[item.table],sourceRows[item.table]);
      }
      const historical=(await fixtureRpc(target.rpcFetch,task.getTask,admin,taskRead)).body;
      assert.equal(historical.task?.version,4n);
      assert.equal(historical.confirmedMutation?.originalRequestId,originalTask.confirmedMutation.originalRequestId);
      assert.equal(historical.confirmedMutation?.resourceVersion,2n);
      assert.deepEqual(await snapshot(target.sql,controlTenant),controlBefore);
      assert.deepEqual(await snapshot(sql,tenant),sourceRows);
      assert.deepEqual(await target.sql("PRAGMA foreign_key_check"),[]);
      console.log(JSON.stringify({event:"crm.wave11.bounded-tenant-recovery",result:"PASS",source_sha:sourceSha,
        scope:"party-access-account-task-ten-tables",archive_sha256:checksum,archive_bytes:disk.length,
        checkpoint_to_verified_ms:checkpointToVerifiedMs,checkpoint_row_loss:0,resumed_original_task_owner:true,
        original_receipts:true,original_audit:true,revoked_access_denied:true,control_tenant_unchanged:true,
        pre_revocation_archive_denied:true,missing_current_authority_denied:true,stale_import_zero_writes:true,
        source_available_required:true,atomic_restore_batch:true,failed_restore_rolled_back:true,
        source_unchanged:true,schema_and_foreign_keys_verified:true,local_only:true,production_rpo_rto:false}));
    }finally{await target.close();}
  }finally{rmSync(root,{recursive:true,force:true});}
}
