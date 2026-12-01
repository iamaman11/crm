// An isolated workerd D1 with the exact base migrations, then the reserved
// migration on the SAME database. No CRM binding, account or remote resources.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifyServiceDepthUpgrade(cwd:string){
  const root=mkdtempSync(join(tmpdir(),"crm-535-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0056_service_knowledge_feedback.sql";
  const names=readdirSync(source).filter(name=>name.endsWith(".sql")).sort();
  const index=names.indexOf(target);
  assert.ok(index>=0);
  mkdirSync(migrations);
  for(const name of names.slice(0,index))copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc");
  const workerName="crm-service-depth-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({
    name:workerName,main:"./index.js",compatibility_date:"2026-11-07",workers_dev:false,preview_urls:false,
    d1_databases:[{binding:"DB",database_name:"crm-service-depth-upgrade-local",
      database_id:"00000000-0000-4000-8000-000000000056",migrations_dir:"./migrations"}],
  }));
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
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names.slice(0,index));
    await sql("INSERT INTO crm_tenants(id,name) VALUES('t','Upgrade'),('b','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('admin@upgrade.test','t','admin',1),('viewer@upgrade.test','t','viewer',1),('foreign@upgrade.test','b','admin',1)");
    const actor="admin@upgrade.test";
    const team=JSON.stringify({name:"Upgrade team",active:true,member_emails:[actor]});
    await sql("INSERT INTO crm_access_teams(tenant,id,state,version,idem_key,idem_digest,request_id,actor) VALUES('t','team',?,1,'team-key','digest','team-request',?)",team,actor);
    const party=JSON.stringify({party_id:"party",kind:"organization",display_name:"Upgrade",created_at_unix_nanos:10,updated_at_unix_nanos:10,version:1});
    await sql("INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES('t','party',?,1,'party-key','digest','party-request',?,'Upgrade')",party,actor);
    await sql("INSERT INTO crm_support_queues VALUES('t','queue','Upgrade queue',1,'team',1,'queue-key','digest','queue-request',?)",actor);
    for(const id of ["one","two"]){
      await sql("INSERT INTO crm_support_cases(tenant,id,party_id,subject,description,priority,status,queue_id,team_id,version,created_at,updated_at,event_kind,idem_key,idem_digest,request_id,actor) VALUES('t',?,'party',?,'','normal','open','queue','team',1,10,10,'create',?,'digest',?,?)",id,id,"case-"+id,"request-"+id,actor);
    }
    const weekly=JSON.stringify(Array.from({length:7},(_,i)=>i<5?[{start_minute:540,end_minute:1020}]:[]));
    const calculation="business-seconds-v1/jiff-0.2.46/tzdb-0.1.10";
    await sql("INSERT INTO crm_support_calendar_versions VALUES('t','cal',1,1,'Europe/Warsaw',?,?,'{}',?,10,'cal-key','digest','cal-request')",calculation,weekly,actor);
    await sql("INSERT INTO crm_support_sla_policy_versions VALUES('t','policy',1,1,'queue','normal','cal',1,3600,7200,?,10,'policy-key','digest','policy-request')",actor);
    const tables=["crm_tenants","crm_users","crm_access_teams","crm_party_records","crm_support_queues","crm_support_cases",
      "crm_support_case_events","crm_support_receipts","crm_support_calendar_versions","crm_support_sla_policy_versions","crm_support_sla_receipts","crm_audit"];
    const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async table=>[table,await sql("SELECT * FROM "+table+" ORDER BY rowid")] as const)));
    const before=await snapshot();
    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),names.slice(0,index+1));
    await sql("INSERT INTO crm_support_case_relationship_events(tenant,case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','one','two','parent',1,1,1,1,'Upgrade relationship',?,11,'depth-key','digest','depth-request')",actor);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_depth_receipts WHERE tenant='t'"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE request_id='depth-request'"))[0]?.n,1);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.service-depth.populated-d1-upgrade",result:"PASS",prior_migrations:index,
      preserved_tables:tables.length,receipt_and_audit:true,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
