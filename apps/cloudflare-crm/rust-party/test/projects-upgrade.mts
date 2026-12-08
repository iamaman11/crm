// #568: apply 0088 to a populated local workerd D1 with the exact frozen
// migration set. Populate from real signed owner rows, not parallel models.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Row=Record<string,unknown>;
type Sql=(statement:string,...bindings:(string|number)[])=>Promise<ReadonlyArray<Row>>;
type Statement={bind(...values:Binding[]):Statement;all():Promise<{success:boolean;results:Row[]}>};
type Database={prepare(query:string):Statement};

export async function verifyProjectsUpgrade(sourceSql:Sql,ids:{actor:string;partyId:string;accountId:string;taskId:string;teamId:string;queueId:string;caseId:string;projectId:string}){
 const source=fileURLToPath(new URL("../../migrations/",import.meta.url));
 const target="0088_projects_field_work.sql";
 const names=readdirSync(source).filter(name=>/^\d{4}.*\.sql$/.test(name)&&Number(name.slice(0,4))<=85).sort();
 assert.equal(names.length,83,"exact W9 frozen migrations through 0085");
 const root=mkdtempSync(join(tmpdir(),"crm-568-d1-")),migrations=join(root,"migrations");
 mkdirSync(migrations);
 for(const name of names)copyFileSync(join(source,name),join(migrations,name));
 const configPath=join(root,"wrangler.jsonc"),workerName="crm-projects-upgrade-local";
 writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
 writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",
  workers_dev:false,preview_urls:false,d1_databases:[{binding:"DB",database_name:workerName,
   database_id:"00000000-0000-4000-8000-000000000088",migrations_dir:"./migrations"}]}));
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
  const columns=async(table:string)=>{
   assert.match(table,/^crm_[a-z0-9_]+$/);
   return (await sql("PRAGMA table_info("+table+")")).map(row=>String(row.name));
  };
  const insert=async(table:string,row:Row)=>{
   const fields=await columns(table);assert.ok(fields.length);
   await sql("INSERT INTO "+table+"("+fields.join(",")+") VALUES("+fields.map(()=>"?").join(",")+")",...fields.map(name=>field(row,name)));
  };
  const copy=async(table:string,id:string)=>{
   assert.match(table,/^crm_[a-z0-9_]+$/);
   const row=(await sourceSql("SELECT * FROM "+table+" WHERE tenant=? AND id=?",tenant,id))[0];
   assert.ok(row,table);await insert(table,row);
  };
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names);
  await sql("INSERT INTO crm_tenants(id,name) VALUES(?,'Upgrade'),('tenant-b','Foreign')",tenant);
  // A bootstrap member avoids replaying its own provision receipt; owner rows
  // below reconstruct the original receipts and event history via SQL guards.
  await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,'admin',1)",ids.actor,tenant);
  await copy("crm_party_records",ids.partyId);
  await copy("crm_account_records",ids.accountId);
  await copy("crm_activity_task_records",ids.taskId);
  await copy("crm_access_teams",ids.teamId);
  await copy("crm_support_queues",ids.queueId);
  await copy("crm_support_cases",ids.caseId);
  const tables=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_%' ORDER BY name")).map(row=>String(row.name));
  const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>[
   table,(await sql("SELECT * FROM "+table)).map(row=>JSON.stringify(row)).sort()
  ] as const)));
  const before=await snapshot();
  for(const table of ["crm_activity_task_records","crm_activity_task_receipts","crm_support_cases","crm_support_case_events","crm_support_receipts","crm_audit"])assert.ok(before[table]?.length,table);
  copyFileSync(join(source,target),join(migrations,target));
  await worker.applyD1Migrations("DB");
  assert.deepEqual(await snapshot(),before,"0088 may not change any frozen owner rows");
  assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...names,target]);
  await worker.applyD1Migrations("DB");
  assert.deepEqual(await snapshot(),before,"reapply must not rewrite owner data");
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  assert.equal((await sql("SELECT count(*) n FROM crm_projects_receipts"))[0]?.n,0);
  // After upgrade, prove a real W9 project row with its original receipt and
  // atomic audit is writable against the preserved Account and member.
  const project=(await sourceSql("SELECT * FROM crm_projects_project_versions WHERE tenant=? AND id=? AND version=1",tenant,ids.projectId))[0];
  assert.ok(project);
  await insert("crm_projects_project_versions",project);
  assert.equal((await sql("SELECT count(*) n FROM crm_projects_project_current WHERE tenant=? AND id=?",tenant,ids.projectId))[0]?.n,1);
  assert.equal((await sql("SELECT original_request_id FROM crm_projects_receipts WHERE tenant=? AND resource_id=?",tenant,ids.projectId))[0]?.original_request_id,project.request_id);
  assert.equal((await sql("SELECT count(*) n FROM crm_audit WHERE tenant_id=? AND request_id=? AND action='projects.project.create'",tenant,field(project,"request_id")))[0]?.n,1);
  for(const table of tables.filter(t=>t!=="crm_audit"))assert.deepEqual((await sql("SELECT * FROM "+table)).map(row=>JSON.stringify(row)).sort(),before[table],table);
  assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
  console.log(JSON.stringify({event:"crm.projects.populated-d1-upgrade",result:"PASS",prior_migrations:names.length,
   preserved_tables:tables.length,original_task_receipt:true,support_history:true,reapply:true,new_project_receipt_audit:true,foreign_key_check:true}));
 }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
