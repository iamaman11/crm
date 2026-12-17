// W8C: a populated isolated workerd D1 with the exact frozen migrations.
// Use genuine owner rows from the signed native test, project the old schema,
// then apply 0084 on the same local binding. Never open a remote D1.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createTestHarness} from "wrangler";
import type {HarnessScenario} from "./native-harness.mts";

type Binding=string|number|null;
type Row=Record<string,unknown>;
type SourceSql=(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Row>>;
type Result={success:boolean;results:Row[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifyAutomationUpgrade(sourceSql:SourceSql,ruleId:string,taskId:string){
 const source=fileURLToPath(new URL("../../migrations/",import.meta.url));
 const target="0084_activity_automation_authority.sql";
 const allNames=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)).sort();
 const names=allNames.filter(name=>Number(name.slice(0,4))<84);
 assert.equal(names.length,81);
 const root=mkdtempSync(join(tmpdir(),"crm-562-d1-"));
 const migrations=join(root,"migrations");
 mkdirSync(migrations);
 for(const name of names)copyFileSync(join(source,name),join(migrations,name));
 const configPath=join(root,"wrangler.jsonc"),workerName="crm-automation-upgrade-local";
 writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
 writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",
  workers_dev:false,preview_urls:false,d1_databases:[{binding:"DB",database_name:workerName,
   database_id:"00000000-0000-4000-8000-000000000084",migrations_dir:"./migrations"}]}));
 const harness=createTestHarness({root,workers:[{configPath}]});
 try{
  await harness.listen();
  const worker=harness.getWorker<{DB:Database}>(workerName);
  await worker.applyD1Migrations("DB");
  const {DB:db}=await worker.getEnv();
  const sql=async(query:string,...values:Binding[])=>{
   const statement=db.prepare(query);const result=await (values.length?statement.bind(...values):statement).all();
   assert.equal(result.success,true);return result.results.map(row=>({...row}));
  };
  const tenant="tenant-a";
  const field=(row:Row,name:string):Binding=>{
   const value=row[name];assert.ok(value===null||typeof value==="string"||typeof value==="number",name);return value;
  };
  const oldColumns=async(table:string)=>{
   assert.match(table,/^crm_[a-z0-9_]+$/);
   return (await sql("PRAGMA table_info("+table+")")).map(row=>String(row.name));
  };
  const insert=async(table:string,row:Row)=>{
   const columns=await oldColumns(table);
   assert.ok(columns.length);
   await sql("INSERT INTO "+table+"("+columns.join(",")+") VALUES("+columns.map(()=>"?").join(",")+")",...columns.map(name=>field(row,name)));
  };
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names);
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,'Upgrade'),('tenant-b','Foreign')",tenant);
  const rule=(await sourceSql("SELECT * FROM crm_activity_automation_rules WHERE tenant=? AND id=?",tenant,ruleId))[0];
  const task=(await sourceSql("SELECT * FROM crm_activity_task_records WHERE tenant=? AND id=?",tenant,taskId))[0];
  const run=(await sourceSql("SELECT * FROM crm_activity_automation_runs WHERE tenant=? AND task_id=?",tenant,taskId))[0];
  assert.ok(rule&&task&&run);
  for(const email of new Set([String(rule.actor),String(rule.assignee_email)])){
   const member=(await sourceSql("SELECT * FROM crm_users WHERE tenant_id=? AND email=?",tenant,email))[0];
   assert.ok(member);await insert("crm_users",member);
  }
  const account=(await sourceSql("SELECT * FROM crm_account_records WHERE tenant=? AND id=?",tenant,String(task.account_id)))[0];
  assert.ok(account);
  const party=(await sourceSql("SELECT * FROM crm_party_records WHERE tenant=? AND id=?",tenant,String(account.primary_party)))[0];
  assert.ok(party);
  await insert("crm_party_records",party);
  await insert("crm_account_records",account);
  await insert("crm_activity_automation_rules",rule);
  // Import the actual previously committed Task through the old owner table.
  // Its existing trigger reconstructs the authentic receipt and audit.
  await insert("crm_activity_task_records",task);
  await insert("crm_activity_automation_runs",{...run,status:"pending",task_request_id:null,completed_at_unix_millis:null});
  await sql("UPDATE crm_activity_automation_runs SET status='committed',task_request_id=?,completed_at_unix_millis=? WHERE tenant=? AND task_id=?",
   field(run,"task_request_id"),field(run,"completed_at_unix_millis"),tenant,taskId);
  for(const [index,label] of ["pending","cancelled"].entries()){
   const sourceId="upgrade-"+label,otherTask="automation-upgrade-"+label;
   await insert("crm_activity_automation_runs",{...run,seq:Number(run.seq)+index+1,source_event_id:sourceId,source_id:sourceId,
    interaction_id:sourceId,task_id:otherTask,task_intent:JSON.stringify({...JSON.parse(String(run.task_intent)),id:otherTask}),
    run_request_key:"upgrade-run-"+label,status:"pending",original_request_id:"upgrade-claim-"+label,
    task_request_id:null,completed_at_unix_millis:null,attempt_count:0,lease_request_id:null,lease_actor:null,
    lease_until_unix_millis:0,next_attempt_at_unix_millis:0,cancel_key:null,cancel_digest:null,cancel_request_id:null,
    cancelled_by:null,cancelled_at_unix_millis:null,last_error_code:null});
   if(label==="cancelled")await sql("UPDATE crm_activity_automation_runs SET cancel_key=?,cancel_digest=?,cancel_request_id=?,cancelled_by=?,cancelled_at_unix_millis=? WHERE tenant=? AND task_id=?",
    "upgrade-cancel-key","c".repeat(64),"upgrade-cancel-request",field(rule,"actor"),Date.now(),tenant,otherTask);
  }
  // Populate genuine pre-0084 approval tables using the frozen guards.
  // Synthetic history in this isolated migration fixture is not a signed live vote.
  const firstApprover=String(rule.actor);
  const candidates=await sourceSql("SELECT * FROM crm_users WHERE tenant_id=? AND role='admin' AND active=1 AND email<>? AND email NOT LIKE 'service:%' ORDER BY email LIMIT 1",tenant,firstApprover);
  const secondMember=candidates[0];assert.ok(secondMember,"historical chain needs two active admins");
  const secondApprover=String(secondMember.email);
  if(secondApprover!==String(rule.assignee_email))await insert("crm_users",secondMember);
  const approvalRunIds:string[]=[];
  for(const [index,mode] of ["serial","parallel"].entries()){
   const approvalRule="upgrade-"+mode+"-rule",sourceId="upgrade-"+mode+"-deal",otherTask="automation-upgrade-"+mode;
   await insert("crm_activity_automation_rules",{...rule,id:approvalRule,version:1,enabled:1,
    trigger_kind:"deal_created",approval_mode:mode,first_approver:firstApprover,second_approver:secondApprover,
    approval_delay_seconds:0,approval_expiry_seconds:3600,idem_key:"upgrade-"+mode+"-rule-key",
    request_id:"upgrade-"+mode+"-publish"});
   const seq=Number(run.seq)+index+3,created=Date.now()-1000;
   await insert("crm_activity_automation_runs",{...run,seq,rule_id:approvalRule,rule_version:1,
    source_type:"deal_created",source_event_id:sourceId,source_id:sourceId,source_version:1,interaction_id:null,
    task_id:otherTask,task_intent:JSON.stringify({...JSON.parse(String(run.task_intent)),id:otherTask}),
    run_request_key:"upgrade-"+mode+"-run-key",status:"pending",requested_by:"service:crm-automation",
    original_request_id:"upgrade-"+mode+"-claim",created_at_unix_millis:created,
    task_request_id:null,completed_at_unix_millis:null,attempt_count:0,lease_request_id:null,lease_actor:null,
    lease_until_unix_millis:0,next_attempt_at_unix_millis:0,cancel_key:null,cancel_digest:null,cancel_request_id:null,
    cancelled_by:null,cancelled_at_unix_millis:null,last_error_code:null});
   const slot=mode==="serial"?1:2;
   await insert("crm_activity_automation_approval_decisions",{tenant,run_seq:seq,slot,
    actor:slot===1?firstApprover:secondApprover,decision:"approve",idem_key:"upgrade-"+mode+"-vote",
    digest:"d".repeat(64),request_id:"upgrade-"+mode+"-decision",decided_at_unix_millis:created+1});
   approvalRunIds.push(otherTask);
  }
  const approvalState=()=>sql("SELECT a.task_id,g.mode,g.first_decision,g.second_decision,g.gate_status FROM crm_activity_automation_approval_state g JOIN crm_activity_automation_runs a ON a.tenant=g.tenant AND a.seq=g.run_seq WHERE a.tenant=? ORDER BY a.task_id",tenant);
  const historicalApprovals=await approvalState();
  assert.equal(historicalApprovals.length,2);
  assert.deepEqual(historicalApprovals.map(row=>[row.mode,row.first_decision,row.second_decision,row.gate_status]),
   [["parallel",null,"approve","waiting_approval"],["serial","approve",null,"waiting_approval"]]);
  const tables=["crm_activity_automation_rules","crm_activity_automation_rule_versions","crm_activity_automation_rule_receipts",
   "crm_activity_automation_runs","crm_activity_automation_run_requests","crm_activity_automation_approval_gates",
   "crm_activity_automation_approval_decisions","crm_activity_task_records","crm_activity_task_receipts","crm_audit","crm_users"];
  const projections=await Promise.all(tables.map(oldColumns));
  const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async(table,index)=>[
   table,(await sql("SELECT "+projections[index]?.join(",")+" FROM "+table)).map(row=>JSON.stringify(row)).sort()
  ] as const)));
  const before=await snapshot();
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs"))[0]?.n,5);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_approval_gates"))[0]?.n,2);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_approval_decisions"))[0]?.n,2);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenant,taskId))[0]?.n,1);
  copyFileSync(join(source,target),join(migrations,target));
  await worker.applyD1Migrations("DB");
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await approvalState(),historicalApprovals);
  for(const id of approvalRunIds)assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_task_receipts WHERE tenant=? AND key=?",tenant,id))[0]?.n,0);
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...names,target]);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_rule_authority WHERE tenant=? AND rule_id=?",tenant,ruleId))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_step_history"))[0]?.n,0);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE condition_evidence_json=''"))[0]?.n,5);
  await assert.rejects(sql("UPDATE crm_activity_automation_runs SET condition_evidence_json='[]' WHERE tenant=? AND task_id=?",tenant,taskId));
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE condition_evidence_json=''"))[0]?.n,5);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE condition_outcome='matched' AND wait_until_unix_millis=0 AND failure_kind=''"))[0]?.n,5);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  // Upgrade the same populated frozen automation FK family through W10.
  // Snapshot every original column including the 0084 additions and sequences.
  const wave10="0090_wave10_process_admin.sql";
  for(const name of allNames.filter(name=>name>target&&name<wave10))copyFileSync(join(source,name),join(migrations,name));
  await worker.applyD1Migrations("DB");
  const family=[...tables,"crm_activity_automation_approval_delegations","crm_activity_automation_approval_escalations","crm_activity_automation_step_history"];
  const columns=await Promise.all(family.map(oldColumns));
  const familySnapshot=async()=>Object.fromEntries(await Promise.all(family.map(async(table,index)=>[
   table,(await sql("SELECT "+columns[index]?.join(",")+" FROM "+table)).map(row=>JSON.stringify(row)).sort()
  ] as const)));
  const beforeWave10=await familySnapshot();
  const sequence=()=>sql("SELECT name,seq FROM sqlite_sequence WHERE name IN ('crm_activity_automation_runs','crm_activity_automation_step_history') ORDER BY name");
  const beforeSequence=await sequence();
  copyFileSync(join(source,wave10),join(migrations,wave10));
  await worker.applyD1Migrations("DB");
  assert.deepEqual(await familySnapshot(),beforeWave10);
  assert.deepEqual(await sequence(),beforeSequence);
  assert.deepEqual(await approvalState(),historicalApprovals);
  for(const name of ["gates","decisions","delegations","escalations"]){
   assert.deepEqual(await sql("SELECT action_number FROM crm_activity_automation_approval_"+name+" WHERE action_number<>0"),[]);
  }
  assert.deepEqual(await sql("SELECT action_number FROM crm_activity_automation_step_history WHERE action_number<>0"),[]);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  assert.deepEqual(await sql("SELECT name FROM sqlite_schema WHERE name LIKE '%_w10_old'"),[]);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_action_confirmations"))[0]?.n,1);
  assert.equal((await sql("SELECT COUNT(*) n FROM crm_activity_automation_runs WHERE graph_task_intents_json='[]'"))[0]?.n,5);
  await assert.rejects(sql("UPDATE crm_activity_automation_runs SET attempt_count=6 WHERE tenant=? AND task_id=?",tenant,taskId));
  console.log(JSON.stringify({event:"crm.native-w10-populated-round-budget-upgrade",result:"PASS",preserved_tables:family.length,original_receipt:true,approval_history:true,sequences:true,foreign_keys:true}));
  console.log(JSON.stringify({event:"crm.automation.populated-d1-upgrade",result:"PASS",prior_migrations:names.length,
   preserved_tables:tables.length,legacy_runs:5,legacy_approval_gates:2,legacy_approval_decisions:2,
   partial_serial_parallel_preserved:true,legacy_evidence_not_invented:true,condition_evidence_immutable:true,committed_receipt:true,cancelled_receipt:true,foreign_key_check:true}));
  // Continue the same populated database through the actual pre-0118 schema.
  // Never downgrade the already upgraded signed integration fixture.
  const ownerUpgrade="0118_wave10_cadence_workflow.sql";
  const beforeNames=allNames.filter(name=>name<ownerUpgrade);
  for(const name of beforeNames.filter(name=>name>wave10))copyFileSync(join(source,name),join(migrations,name));
  await worker.applyD1Migrations("DB");
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),beforeNames);
  const oldKinds=["create_task","update_task","schedule_reminder","complete_task","advance_stage","enroll_cadence","escalate_sla","apply_project_template","approve_quote"];
  const addedKinds=["change_cadence","create_document","issue_document","cancel_document_draft","void_document","queue_purpose_contact","publish_outbound","send_web_chat"];
  const intentKinds=async()=>{
   const schema=String((await sql("SELECT sql FROM sqlite_master WHERE type='table' AND name='crm_activity_automation_action_intents'"))[0]?.sql);
   const check=schema.match(/action_kind IN \(([^)]+)\)/);
   assert.ok(check?.[1],"original action kind CHECK");
   return [...check[1].matchAll(/'([^']+)'/g)].map(match=>match[1]).sort();
  };
  assert.deepEqual(await intentKinds(),[...oldKinds].sort());
  const intentTables=["crm_activity_automation_action_intents","crm_activity_automation_action_execution",
   "crm_activity_automation_action_admissions","crm_activity_automation_action_confirmations",
   "crm_activity_automation_action_failures","crm_activity_automation_approval_gates",
   "crm_activity_automation_approval_decisions","crm_activity_automation_approval_delegations",
   "crm_activity_automation_approval_escalations","crm_activity_automation_step_history"] as const;
  const intentSnapshot=async()=>Object.fromEntries(await Promise.all(intentTables.map(async table=>[
   table,await sql("SELECT rowid AS original_rowid,* FROM "+table+" ORDER BY rowid")
  ] as const)));
  const beforeOwnerUpgrade=await intentSnapshot();
  for(const table of [intentTables[0],intentTables[1],intentTables[3],intentTables[5],intentTables[6]])
   assert.ok(table&&beforeOwnerUpgrade[table]?.length,table);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  copyFileSync(join(source,ownerUpgrade),join(migrations,ownerUpgrade));
  await worker.applyD1Migrations("DB");
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...beforeNames,ownerUpgrade]);
  assert.deepEqual(await intentKinds(),[...oldKinds,...addedKinds].sort());
  assert.deepEqual(await intentSnapshot(),beforeOwnerUpgrade,"actual 0118 migration must retain original immutable history");
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  assert.deepEqual(await approvalState(),historicalApprovals);
  console.log(JSON.stringify({event:"crm.wave10.automation-populated-0118-upgrade",result:"PASS",rows_preserved:true,child_foreign_keys:true,original_rowids:true,old_kind_check:true,new_kind_check:true,actual_migration_ledger:true}));

  // Prove the actual additive W11 migration on the same populated history.
  const orderUpgrade="0123_wave11_order_automation.sql";
  const beforeOrderNames=allNames.filter(name=>name<orderUpgrade);
  for(const name of beforeOrderNames.filter(name=>name>ownerUpgrade))copyFileSync(join(source,name),join(migrations,name));
  await worker.applyD1Migrations("DB");
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),beforeOrderNames);
  assert.deepEqual(await intentKinds(),[...oldKinds,...addedKinds].sort());
  const beforeOrderUpgrade=await intentSnapshot();
  copyFileSync(join(source,orderUpgrade),join(migrations,orderUpgrade));
  await worker.applyD1Migrations("DB");
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...beforeOrderNames,orderUpgrade]);
  assert.deepEqual(await intentKinds(),[...oldKinds,...addedKinds,"create_order"].sort());
  assert.deepEqual(await intentSnapshot(),beforeOrderUpgrade,"0123 must retain every original row, rowid and child");
  assert.deepEqual(await approvalState(),historicalApprovals);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.wave11.automation-populated-0123-upgrade",result:"PASS",rows_preserved:true,child_foreign_keys:true,original_rowids:true,old_kind_check:true,new_kind_check:true,actual_migration_ledger:true}));
 }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}

// Preserve populated signed graph rows, including both Web Chat and Orders
// in core. Historical 0118 and actual 0123 upgrade proofs remain above.
export async function verifyPopulatedAutomationRebuild({sql,statement,batch}:Pick<HarnessScenario,"sql"|"statement"|"batch">,requiredKinds:readonly ("send_web_chat"|"create_task"|"create_order")[]){
 // Replay only the current intent-table rebuild on the populated current
 // schema. Replaying a historical CHECK would silently remove CreateOrder.
 const intentUpgrade=readFileSync(new URL("../../migrations/0123_wave11_order_automation.sql",import.meta.url),"utf8");
 const intentTables=["crm_activity_automation_action_intents","crm_activity_automation_action_execution",
   "crm_activity_automation_action_admissions","crm_activity_automation_action_confirmations",
   "crm_activity_automation_action_failures","crm_activity_automation_approval_gates"];
 const intentSnapshot=async()=>Object.fromEntries(await Promise.all(intentTables.map(async table=>[
   table,await sql("SELECT rowid AS original_rowid,* FROM "+table+" ORDER BY rowid")
 ] as const)));
 const beforeIntentUpgrade=await intentSnapshot();
 for(const table of intentTables.slice(0,4))assert.ok(beforeIntentUpgrade[table]?.length,table);
 for(const kind of requiredKinds)assert.ok(beforeIntentUpgrade.crm_activity_automation_action_intents?.some(row=>row.action_kind===kind),`signed ${kind} action must be preserved`);
 const boundary=intentUpgrade.indexOf("DROP TRIGGER crm_activity_automation_serial_rule_insert;");
 assert.ok(boundary>0);
 const rebuildStatements=intentUpgrade.slice(0,boundary).split("\n").filter(line=>!line.trimStart().startsWith("--"))
   .join("\n").split(/\n(?=CREATE |DROP |INSERT |PRAGMA )/).map(chunk=>chunk.trim()).filter(Boolean);
 await batch(rebuildStatements.map(query=>statement(query)));
 assert.deepEqual(await intentSnapshot(),beforeIntentUpgrade,"populated action rebuild must retain original immutable history");
 assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
 console.log(JSON.stringify({event:"crm.wave11.automation-populated-0123-rebuild",result:"PASS",rows_preserved:true,child_foreign_keys:true,original_rowids:true,signed_graph_rows:true,required_kinds:requiredKinds}));

}
