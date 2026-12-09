// Apply every frozen migration through 0085, populate a live Support tenant,
// then apply 0087 to that SAME D1. Existing Support rows must not be rewritten.
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createTestHarness} from "wrangler";

type Binding=string|number|null;
type Result={success:boolean;results:Record<string,unknown>[]};
type Statement={bind(...values:Binding[]):Statement;all():Promise<Result>};
type Database={prepare(query:string):Statement};

export async function verifyServicePublicRepliesUpgrade(cwd:string){
  const root=mkdtempSync(join(tmpdir(),"crm-567-d1-"));
  const migrations=join(root,"migrations");
  const source=join(cwd,"../migrations");
  const target="0087_service_customer_outcomes.sql";
  const names=readdirSync(source).filter(name=>name.endsWith(".sql")).sort();
  assert.ok(names.includes(target),"reserved migration 0087 must exist");
  // Select only the frozen base even when sibling migrations are present in an
  // integration checkout. The fixture must not apply any other writer's DDL.
  const frozenNames=names.filter(name=>/^\d{4}_/.test(name)&&Number(name.slice(0,4))>=1&&Number(name.slice(0,4))<=85);
  assert.deepEqual(frozenNames.map(name=>Number(name.slice(0,4))),Array.from({length:85},(_,i)=>i+1).filter(n=>n!==62&&n!==81),
    "all 83 frozen migrations 0001–0085 (0062 and 0081 unused) must be present exactly once");
  mkdirSync(migrations);
  for(const name of frozenNames)copyFileSync(join(source,name),join(migrations,name));
  const configPath=join(root,"wrangler.jsonc");
  const workerName="crm-service-public-replies-upgrade-local";
  writeFileSync(join(root,"index.js"),"export default { fetch() { return new Response('local migration test'); } };\n");
  writeFileSync(configPath,JSON.stringify({
    name:workerName,main:"./index.js",compatibility_date:"2026-11-07",workers_dev:false,preview_urls:false,
    d1_databases:[{binding:"DB",database_name:"crm-service-public-replies-upgrade-local",
      database_id:"00000000-0000-4000-8000-000000000087",migrations_dir:"./migrations"}],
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

    await sql("INSERT INTO crm_tenants(id,name) VALUES('t','Analytics upgrade'),('b','Foreign')");
    await sql("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('admin@analytics-upgrade.test','t','admin',1),('reviewer@analytics-upgrade.test','t','admin',1),('viewer@analytics-upgrade.test','t','viewer',1),('foreign@analytics-upgrade.test','b','admin',1)");
    const actor="admin@analytics-upgrade.test";
    const team=JSON.stringify({name:"Analytics upgrade team",active:true,member_emails:[actor]});
    await sql("INSERT INTO crm_access_teams(tenant,id,state,version,idem_key,idem_digest,request_id,actor) VALUES('t','team',?,1,'team-key','team-digest','team-request',?)",team,actor);
    const party=JSON.stringify({party_id:"party",kind:"organization",display_name:"Analytics upgrade",created_at_unix_nanos:10,updated_at_unix_nanos:10,version:1});
    await sql("INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES('t','party',?,1,'party-key','party-digest','party-request',?,'Analytics upgrade')",party,actor);
    await sql("INSERT INTO crm_support_queues VALUES('t','queue','Analytics upgrade queue',1,'team',1,'queue-key','queue-digest','queue-request',?)",actor);
    for(const id of ["one","two"]){
      await sql("INSERT INTO crm_support_cases(tenant,id,party_id,subject,description,priority,status,queue_id,team_id,version,created_at,updated_at,event_kind,idem_key,idem_digest,request_id,actor) VALUES('t',?,'party',?,'','normal','open','queue','team',1,10,10,'create',?,'case-digest',?,?)",id,id,"case-"+id,"case-request-"+id,actor);
    }
    const weekly=JSON.stringify(Array.from({length:7},(_,i)=>i<5?[{start_minute:540,end_minute:1020}]:[]));
    const calculation="business-seconds-v1/jiff-0.2.46/tzdb-0.1.10";
    await sql("INSERT INTO crm_support_calendar_versions VALUES('t','cal',1,1,'Europe/Warsaw',?,?,'{}',?,10,'cal-key','cal-digest','cal-request')",calculation,weekly,actor);
    await sql("INSERT INTO crm_support_sla_policy_versions(tenant,id,version,active,queue_id,priority,calendar_id,calendar_version,first_response_seconds,resolution_seconds,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','policy',1,1,'queue','normal','cal',1,3600,7200,?,10,'policy-key','policy-digest','policy-request')",actor);
    await sql("INSERT INTO crm_support_case_relationship_events(tenant,case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','one','two','parent',1,1,1,1,'Existing relationship',?,11,'depth-key','depth-digest','depth-request')",actor);
    await sql("UPDATE crm_support_cases SET status='resolved',version=2,updated_at=12,event_kind='resolve',reason='Completed',idem_key='resolve-one',idem_digest='resolve-digest',request_id='resolve-request',actor=? WHERE tenant='t' AND id='one'",actor);
    await sql("INSERT INTO crm_support_survey_versions(tenant,survey_id,version,kind,question,active,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','survey',1,'csat','Question',1,?,13,'survey-key','survey-digest','survey-request')",actor);
    await sql("INSERT INTO crm_support_feedback_responses(tenant,survey_id,survey_version,case_id,case_version,respondent_key,score,comment,consent_evidence,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','survey',1,'one',2,'legacy',4,'Legacy answer','Recorded consent',?,14,'legacy-key','legacy-digest','legacy-request')",actor);
    // Populate a real published Knowledge revision and its case feedback history
    // through the existing guarded SQL, including separate reviewer and receipts.
    const reviewer="reviewer@analytics-upgrade.test";
    const knowledgeState={article_id:"article",revision_id:"revision",locale:"en",revision_number:1,
      version:1,status:"draft",author_identity:actor,created_at:10,content:{title:"Upgrade article",body:"Existing knowledge"}};
    const digest="a".repeat(64);
    await sql("INSERT INTO crm_knowledge_revisions(tenant,article_id,revision_id,locale,revision_number,version,status,state,actor,action,idem_key,idem_digest,request_id) VALUES('t','article','revision','en',1,1,'draft',?,?,'create','knowledge-create',?,'knowledge-create-request')",JSON.stringify(knowledgeState),actor,digest);
    await sql("UPDATE crm_knowledge_revisions SET version=2,status='in_review',state=?,actor=?,action='submit',idem_key='knowledge-submit',idem_digest=?,request_id='knowledge-submit-request' WHERE tenant='t' AND revision_id='revision'",JSON.stringify({...knowledgeState,version:2,status:"in_review"}),actor,digest);
    await sql("UPDATE crm_knowledge_revisions SET version=3,status='published',state=?,actor=?,action='publish',idem_key='knowledge-publish',idem_digest=?,request_id='knowledge-publish-request' WHERE tenant='t' AND revision_id='revision'",JSON.stringify({...knowledgeState,version:3,status:"published",reviewer_identity:reviewer,published_at:14}),reviewer,digest);
    for(const [version,outcome] of [[1,"suggested"],[2,"helpful"],[3,"solved"]] as const){
      await sql("INSERT INTO crm_support_suggestion_events(tenant,case_id,suggestion_id,version,case_version,article_id,revision_id,locale,title,outcome,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','one','suggestion',?,2,'article','revision','en','Upgrade article',?,?,15,?,'knowledge-feedback-digest',?)",version,outcome,actor,"knowledge-feedback-"+version,"knowledge-feedback-request-"+version);
    }
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_suggestion_events"))[0]?.n,3);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_knowledge_revisions WHERE status='published'"))[0]?.n,1);
    const tableNames=(await sql("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'crm_support_%' OR name LIKE 'crm_knowledge_%' OR name IN ('crm_tenants','crm_users','crm_access_teams','crm_party_records','crm_audit')) ORDER BY name")).map(row=>String(row.name));
    const originalColumns=Object.fromEntries(await Promise.all(tableNames.map(async table=>[table,(await sql("PRAGMA table_info("+table+")")).map(row=>String(row.name)).join(",")] as const)));
    const snapshot=async()=>Object.fromEntries(await Promise.all(tableNames.map(async table=>{
      const rows=await sql("SELECT "+originalColumns[table]+" FROM "+table);
      rows.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return [table,rows] as const;
    })));
    const before=await snapshot();

    copyFileSync(join(source,target),join(migrations,target));
    await worker.applyD1Migrations("DB");
    assert.deepEqual(await snapshot(),before,"0087 must not rewrite existing Support records");
    assert.deepEqual((await sql("SELECT name FROM d1_migrations ORDER BY name")).map(row=>row.name),[...frozenNames,target]);

    const insert="INSERT INTO crm_support_public_replies(tenant,case_id,version,case_version,body,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t','one',?,2,'Public answer',?,21,?,?,?)";
    await sql(insert,1,actor,"reply-key-1",digest,"reply-request-1");
    await fails("SUPPORT_PUBLIC_REPLY_CONFLICT",insert,3,actor,"reply-key-3",digest,"reply-request-3");
    await fails("SUPPORT_PUBLIC_REPLY_CONFLICT",insert,2,"viewer@analytics-upgrade.test","reply-viewer",digest,"reply-viewer-request");
    await fails("SUPPORT_IMMUTABLE","UPDATE crm_support_public_replies SET body='changed'");
    await fails("SUPPORT_IMMUTABLE","DELETE FROM crm_support_public_replies");
    assert.deepEqual(await sql("SELECT version,case_version,body FROM crm_support_public_replies"),[{version:1,case_version:2,body:"Public answer"}]);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_audit WHERE action='support.case.public_reply'"))[0]?.n,1);
    await sql("INSERT INTO crm_support_reply_template_versions(tenant,template_id,version,name,body,steps,active,occurred_at,actor,idem_key,idem_digest,request_id) VALUES('t','template',1,'Reply','Body','[\"Check\"]',1,22,?,'template-key',?,'template-request')",actor,digest);
    await fails("SUPPORT_IMMUTABLE","UPDATE crm_support_reply_template_versions SET body='changed'");
    await worker.applyD1Migrations("DB");
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_reply_template_versions"))[0]?.n,1);
    assert.equal((await sql("SELECT COUNT(*) n FROM crm_support_public_replies"))[0]?.n,1);
    assert.deepEqual(await sql("PRAGMA foreign_key_check"),[]);
    console.log(JSON.stringify({event:"crm.service.public-replies.populated-d1-upgrade",result:"PASS",prior_migrations:frozenNames.length,preserved_tables:tableNames.length,immutable:true,role_guard:true,reapply:true}));
  }finally{try{await harness.close();}finally{rmSync(root,{recursive:true,force:true});}}
}
