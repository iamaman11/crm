import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync,readdirSync} from "node:fs";
import {join} from "node:path";

const dir=join(process.cwd(),"apps/cloudflare-crm/migrations");
const names=readdirSync(dir).filter(n=>n.endsWith(".sql")).sort();
const target="0056_service_knowledge_feedback.sql";
const index=names.indexOf(target);
assert.ok(index>=0);
const apply=(db,files)=>{for(const name of files)db.exec(readFileSync(join(dir,name),"utf8"));};
const snapshot=(db)=>Object.fromEntries([
  "crm_tenants","crm_users","crm_access_teams","crm_party_records","crm_support_queues","crm_support_cases",
  "crm_support_case_events","crm_support_receipts","crm_support_sla_receipts","crm_audit",
].map(t=>[t,db.prepare("SELECT * FROM "+t+" ORDER BY rowid").all()]));
const seed=db=>{
  db.exec("INSERT INTO crm_tenants(id,name) VALUES('t','Test'),('b','Foreign')");
  db.exec("INSERT INTO crm_users(email,tenant_id,role,active) VALUES('a@example.test','t','admin',1),('v@example.test','t','viewer',1),('b@example.test','b','admin',1)");
  const team=JSON.stringify({name:"Team",active:true,member_emails:["a@example.test"]});
  db.prepare("INSERT INTO crm_access_teams(tenant,id,state,version,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?)").run("t","team",team,1,"team-key","digest","team-request","a@example.test");
  const party=JSON.stringify({party_id:"party",kind:"organization",display_name:"Preserved",created_at_unix_nanos:10,updated_at_unix_nanos:10,version:1});
  db.prepare("INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?)").run("t","party",party,1,"party-key","digest","party-request","a@example.test","Preserved");
  db.exec("INSERT INTO crm_support_queues VALUES('t','q','Queue',1,'team',1,'q-key','digest','q-request','a@example.test')");
  for(const id of ["one","two","three"]){
    db.prepare("INSERT INTO crm_support_cases(tenant,id,party_id,subject,description,priority,status,queue_id,team_id,version,created_at,updated_at,event_kind,idem_key,idem_digest,request_id,actor) VALUES('t',?,'party',?,'','normal','open','q','team',1,10,10,'create',?,'digest',?,'a@example.test')").run(id,id,"case-"+id,"request-"+id);
  }
};
test("0056 clean schema and populated upgrade preserve predecessor data and integrity",()=>{
  const clean=new DatabaseSync(":memory:");const upgrade=new DatabaseSync(":memory:");
  try{
    clean.exec("PRAGMA foreign_keys=ON");upgrade.exec("PRAGMA foreign_keys=ON");
    apply(clean,names);apply(upgrade,names.slice(0,index));seed(upgrade);
    const before=snapshot(upgrade);apply(upgrade,[target]);
    assert.deepEqual(snapshot(upgrade),before);
    for(const table of ["case_relationship_events","swarm_events","suggestion_events","survey_versions","feedback_responses","depth_receipts"]){
      assert.deepEqual(clean.prepare("SELECT COUNT(*) n FROM crm_support_"+table).get().n,0);
      assert.deepEqual(upgrade.prepare("SELECT COUNT(*) n FROM crm_support_"+table).get().n,0);
    }
    const link=upgrade.prepare("INSERT INTO crm_support_case_relationship_events(tenant,case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,idem_key,idem_digest,request_id) VALUES('t',?,?, 'parent',?,1,1,?,'reason',?,11,?,'digest',?)");
    link.run("one","two",1,1,"a@example.test","link-1","request-1");
    assert.throws(()=>link.run("two","one",1,1,"a@example.test","link-2","request-2"));
    assert.throws(()=>link.run("one","three",1,1,"a@example.test","link-3","request-3"));
    assert.throws(()=>link.run("two","three",1,1,"v@example.test","link-4","request-4"));
    assert.throws(()=>link.run("two","three",1,1,"a@example.test","case-two","request-5"));
    link.run("one","two",2,0,"a@example.test","unlink-1","request-6");
    assert.equal(upgrade.prepare("SELECT COUNT(*) n FROM crm_support_depth_receipts").get().n,2);
    assert.equal(upgrade.prepare("SELECT COUNT(*) n FROM crm_audit WHERE action='support.depth.relationship'").get().n,2);
    assert.throws(()=>upgrade.exec("UPDATE crm_support_case_relationship_events SET reason='rewritten'"));
    assert.throws(()=>upgrade.exec("DELETE FROM crm_support_depth_receipts"));
    assert.deepEqual(clean.prepare("PRAGMA foreign_key_check").all(),[]);
    assert.deepEqual(upgrade.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{clean.close();upgrade.close();}
});
