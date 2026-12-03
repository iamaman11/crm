// Apply every frozen migration before 0060, populate a live Support tenant,
// then apply 0060 to that SAME D1. Existing Support rows must not be rewritten.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifyServiceRoutingUpgrade(cwd:string){
  const root=mkdtempSync(join(tmpdir(),"crm-548-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0060_support_skill_routing.sql";
  const names=readdirSync(source).filter(name=>name.endsWith(".sql")).sort();
  assert.ok(names.includes(target),"reserved migration 0060 must exist");
  // Select only the frozen base even when sibling migrations are present in an
  // integration checkout. The fixture must not apply any other writer's DDL.
  const frozenNames=names.filter(name=>/^\d{4}_/.test(name)&&Number(name.slice(0,4))>=1&&Number(name.slice(0,4))<=57);
  assert.deepEqual(frozenNames.map(name=>Number(name.slice(0,4))),Array.from({length:57},(_,i)=>i+1),
    "all frozen migrations 0001–0057 must be present exactly once");
  mkdirSync(migrations);
  for(const name of frozenNames)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc");
  const workerName="crm-service-routing-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({
    name:workerName,main:"./index.js",compatibility_date:"2026-11-07",workers_dev:false,preview_urls:false,
    d1_databases:[{binding:"DB",database_name:"crm-service-routing-upgrade-local",
      database_id:"00000000-0000-4000-8000-000000000060",migrations_dir:"./migrations"}],
  }));
  const harness=createTestHarness({root,workers:[{configPath}]});
  try{
    await harness.listen();
    const worker=harness.getWorker<{DB:Database}>(workerName);
    await worker.applyD1Migrations("DB");
    const {DB:db}=await worker.getEnv();
    const sql=async(query:string,...values:Binding[])=>{
      const statement=db.prepare(query);const result=await (values.length?statement.bind(...values):statement).all();
      assert.equal(result.success,true,query);return result.results.map(row=>({...row}));
    };
    // workerd D1 rejects the promise on SQL constraint violations. Check the
    // specific guard, not merely that any error (including transport) occurred.
    const fails=async(expectedCode:string,query:string,...values:Binding[])=>{
      const statement=db.prepare(query);
      await assert.rejects(async()=>{await (values.length?statement.bind(...values):statement).all();},
        (error:unknown)=>error instanceof Error&&error.message.includes(expectedCode)&&
          error.message.includes("SQLITE_CONSTRAINT"),"expected SQL constraint "+expectedCode);
    };
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),frozenNames);

    await sql("INSERT INTO crm_tenants(id,name) VALUES('t','Routing upgrade'),('b','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('admin@routing-upgrade.test','t','admin',1),('viewer@routing-upgrade.test','t','viewer',1),('foreign@routing-upgrade.test','b','admin',1)");
    const actor="admin@routing-upgrade.test";
    const team=JSON.stringify({name:"Routing upgrade team",active:true,member_emails:[actor]});
    await sql("INSERT INTO crm_access_teams(tenant,id,state,version,idem_key,idem_digest,request_id,actor) VALUES('t','team',?,1,'team-key','team-digest','team-request',?)",team,actor);
    const party=JSON.stringify({party_id:"party",kind:"organization",display_name:"Routing upgrade",created_at_unix_nanos:10,updated_at_unix_nanos:10,version:1});
    await sql("INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES('t','party',?,1,'party-key','party-digest','party-request',?,'Routing upgrade')",party,actor);
    await sql("INSERT INTO crm_support_queues VALUES('t','queue','Routing upgrade queue',1,'team',1,'queue-key','queue-digest','queue-request',?)",actor);
    for(const id of ["one","two"]){
      await sql("INSERT INTO crm_support_cases(tenant,id,party_id,subject,description,priority,status,queue_id,team_id,version,created_at,updated_at,event_kind,idem_key,idem_digest,request_id,actor) VALUES('t',?,'party',?,'','normal','open','queue','team',1,10,10,'create',?,'case-digest',?,?)",id,id,"case-"+id,"case-request-"+id,actor);
    }
    const weekly=JSON.stringify(Array.from({length:7},(_,i)=>i<5?[{start_minute:540,end_minute:1020}]:[]));
    const calculation="business-seconds-v1/jiff-0.2.46/tzdb-0.1.10";
    await sql("INSERT INTO crm_support_calendar_versions VALUES('t','cal',1,1,'Europe/Warsaw',?,?,'{}',?,10,'cal-key','cal-digest','cal-request')",calculation,weekly,actor);
    await sql("INSERT INTO crm_support_sla_policy_versions VALUES('t','policy',1,1,'queue','normal','cal',1,3600,7200,?,10,'policy-key','policy-digest','policy-request')",actor);
    await sql("INSERT INTO crm_support_case_relationship_events(tenant,case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','one','two','parent',1,1,1,1,'Existing relationship',?,11,'depth-key','depth-digest','depth-request')",actor);
    const tableNames=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'crm_support_%' OR name IN ('crm_tenants','crm_users','crm_access_teams','crm_party_records','crm_audit')) ORDER BY name")).map(row=>String(row.name));
    const snapshot=async()=>Object.fromEntries(await Promise.all(tableNames.map(async table=>{
      const rows=await sql("SELECT * FROM "+table);
      rows.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return [table,rows] as const;
    })));
    const before=await snapshot();

    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before,"0060 must not rewrite existing Support records");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...frozenNames,target]);

    await sql("INSERT INTO crm_support_skill_versions(tenant,skill_id,version,name,description,active,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','billing',1,'Billing','',1,?,20,'skill-key-0060','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','skill-request-0060')",actor);
    await sql("INSERT INTO crm_support_member_routing_profile_versions(tenant,member_email,version,active,skill_assignments_json,max_open_cases,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t',?,1,1,'[{\"skill_id\":\"billing\",\"skill_version\":1}]',1,?,21,'profile-key-0060','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','profile-request-0060')",actor,actor);
    await sql("INSERT INTO crm_support_routing_policy_versions(tenant,queue_id,version,active,required_skills_json,strategy,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','queue',1,1,'[{\"skill_id\":\"billing\",\"skill_version\":1}]','least_utilized_v1',?,22,'policy-key-0060','cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc','policy-request-0060')",actor);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_receipts WHERE tenant='t'"))[0]?.n,3);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='t' AND action LIKE 'support.routing.%'"))[0]?.n,3);

    const required='[{\"skill_id\":\"billing\",\"skill_version\":1}]';
    const candidate='[{\"member_email\":\"admin@routing-upgrade.test\",\"eligible\":true,\"open_case_count\":0,\"capacity\":1,\"remaining_capacity\":1,\"matched_skill_ids\":[\"billing\"],\"missing_skill_ids\":[],\"stale_skill_ids\":[],\"exclusion_reason\":null,\"profile_version\":1}]';
    await sql("UPDATE crm_support_cases SET assignee=?,version=2,updated_at=23,event_kind='assign',reason='',note_text='',idem_key='route-key-0060',idem_digest='dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',request_id='route-request-0060',actor=? WHERE tenant='t' AND id='one' AND version=1",actor,actor);
    await sql("INSERT INTO crm_support_routing_decisions(tenant,decision_id,case_id,case_version,queue_id,team_id,policy_version,profile_version,selected_member_email,selected_open_case_count,selected_capacity,case_priority,case_status,required_skills_json,candidates_json,strategy,actor,occurred_at,request_id,idem_key,idem_digest) VALUES('t','one:2','one',2,'queue','team',1,1,?,0,1,'normal','open',?,?,'least_utilized_v1',?,23,'route-request-0060','route-key-0060','dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd')",actor,required,candidate,actor);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_decisions WHERE tenant='t' AND case_id='one'"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_receipts WHERE tenant='t' AND key='route-key-0060' AND resource_id='one'"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='t' AND request_id='route-request-0060' AND subject_id='one' AND action='support.routing.dispatch'"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_receipts WHERE tenant='b'"))[0]?.n,0);

    // Manual assignment remains the original Support operation and may exceed
    // automatic capacity; the limit is enforced only by a routing decision.
    await sql("UPDATE crm_support_cases SET assignee=?,version=2,updated_at=24,event_kind='assign',reason='',note_text='',idem_key='manual-key-0060',idem_digest='eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',request_id='manual-request-0060',actor=? WHERE tenant='t' AND id='two' AND version=1",actor,actor);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_cases WHERE tenant='t' AND assignee=? AND status IN ('open','in_progress')",actor))[0]?.n,2);
    assert.equal((await sql("SELECT COUNT(*) AS n FROM crm_support_routing_decisions WHERE tenant='t' AND case_id='two'"))[0]?.n,0);

    await fails("SUPPORT_ROUTING_POLICY_INVALID","INSERT INTO crm_support_routing_policy_versions(tenant,queue_id,version,active,required_skills_json,strategy,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','queue',2,1,'[{\"skill_id\":\"billing\",\"skill_version\":99}]','least_utilized_v1',?,25,'stale-policy-0060','ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff','stale-policy-request')",actor);
    await fails("SUPPORT_ROUTING_PROFILE_INVALID","INSERT INTO crm_support_member_routing_profile_versions(tenant,member_email,version,active,skill_assignments_json,max_open_cases,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t',?,2,1,'[{\"skill_id\":\"missing\",\"skill_version\":1}]',1,?,25,'bad-profile-0060','ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff','bad-profile-request')",actor,actor);
    await fails("SUPPORT_IMMUTABLE","UPDATE crm_support_routing_decisions SET selected_capacity=0 WHERE tenant='t' AND case_id='one'");
    await fails("SUPPORT_IMMUTABLE","DELETE FROM crm_support_routing_decisions WHERE tenant='t' AND case_id='one'");
    await fails("SUPPORT_IMMUTABLE","UPDATE crm_support_skill_versions SET name='mutated' WHERE tenant='t' AND skill_id='billing'");
    await fails("SUPPORT_IMMUTABLE","DELETE FROM crm_support_routing_receipts WHERE tenant='t' AND key='skill-key-0060'");
    await fails("SUPPORT_ROUTING_SKILL_INVALID","INSERT INTO crm_support_skill_versions(tenant,skill_id,version,name,description,active,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','another',1,'Another','',1,?,26,'case-one','ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff','collision-request')",actor);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.service-routing.populated-d1-upgrade",result:"PASS",
      prior_migrations:frozenNames.length,preserved_tables:tableNames.length,versioned_configuration:true,
      immutable_decision_and_receipts:true,manual_assignment_unchanged:true,
      case_receipt_audit_atomicity:true,tenant_isolation:true,foreign_key_check:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
