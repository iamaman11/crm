// Preserve frozen populated D1 while applying the writer's only reserved migration.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Statement={bind(...values:string[]):Statement;all():Promise<{success:boolean;results:Record<string,unknown>[]}>};
type Database={prepare(query:string):Statement};

export async function verifyExternalCalendarUpgrade(cwd:string){
  const root=mkdtempSync(join(tmpdir(),"crm-569-d1-"));
  const migrations=join(root,"migrations"),source=join(cwd,"../migrations");
  const target="0089_external_channel_exchange.sql";
  const names=readdirSync(source).filter(name=>name.endsWith(".sql")).sort();
  assert.ok(names.includes(target));
  const frozen=names.filter(name=>/^\d{4}_/.test(name)&&Number(name.slice(0,4))<=85);
  assert.equal(frozen.at(-1)?.slice(0,4),"0085");
  mkdirSync(migrations);
  for(const name of frozen)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc"),workerName="crm-calendar-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({name:workerName,main:"./index.js",compatibility_date:"2026-11-07",workers_dev:false,preview_urls:false,
    d1_databases:[{binding:"DB",database_name:workerName,database_id:"00000000-0000-4000-8000-000000000089",migrations_dir:"./migrations"}]}));
  const harness=createTestHarness({root,workers:[{configPath}]});
  try{
    await harness.listen();
    const worker=harness.getWorker<{DB:Database}>(workerName);
    await worker.applyD1Migrations("DB");
    const {DB:db}=await worker.getEnv();
    const sql=async(query:string,...values:string[])=>{
      const stmt=db.prepare(query);const result=await (values.length?stmt.bind(...values):stmt).all();
      assert.equal(result.success,true);return result.results.map(row=>({...row}));
    };
    await sql("INSERT INTO crm_tenants(id,name) VALUES('t','Calendar migration fixture')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('admin@calendar.test','t','admin',1),('service:calendar-fixture','t','admin',1)");
    const party=JSON.stringify({party_id:"party",kind:"organization",display_name:"Calendar migration fixture",created_at_unix_nanos:10,updated_at_unix_nanos:10,version:1});
    await sql("INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES('t','party',?,1,'party-key','party-digest','party-request','admin@calendar.test','Calendar migration fixture')",party);
    const tables=["crm_tenants","crm_users","crm_party_records","crm_party_receipts","crm_audit"];
    const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>{
      const rows=await sql("SELECT * FROM "+table);rows.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));return [table,rows] as const;
    })));
    const before=await snapshot();
    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before);
    const newTables=await sql("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('crm_call_media_authorizations','crm_call_media_observations') ORDER BY name");
    assert.deepEqual(newTables.map(row=>row.name),['crm_call_media_authorizations','crm_call_media_observations']);
    assert.ok((await sql("PRAGMA table_info(crm_web_chat_events)")).some(row=>row.name==='attachments_json'));
    assert.ok((await sql("PRAGMA table_info(crm_web_chat_timeline)")).some(row=>row.name==='attachments_json'));
    assert.deepEqual((await sql("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('crm_message_templates','crm_employee_signatures','crm_message_composition_receipts') ORDER BY name")).map(row=>row.name),['crm_employee_signatures','crm_message_composition_receipts','crm_message_templates']);
    assert.deepEqual((await sql("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('crm_contact_preferences','crm_contact_preference_receipts') ORDER BY name")).map(row=>row.name),['crm_contact_preference_receipts','crm_contact_preferences']);
    assert.deepEqual((await sql("SELECT name FROM sqlite_master WHERE name IN ('crm_email_draft_revisions','crm_email_current_drafts','crm_email_all_mutation_receipts') ORDER BY name")).map(row=>row.name),['crm_email_all_mutation_receipts','crm_email_current_drafts','crm_email_draft_revisions']);
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...frozen,target]);
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.native-external-calendar-migration",result:"PASS",populated_preserved:true,reapply:true,foreign_keys:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
