import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

// Targeted SQL regression using the exact migration and minimal predecessor
// tables/views. Full populated D1 and workerd tests remain separate gates.
const migration = readFileSync(process.env.COMMERCIAL_CORRECTION_MIGRATION ??
  new URL('../migrations/0076_case_commercial_correction.sql', import.meta.url), 'utf8');
const line = {line_index:0,catalog_item_id:'product',catalog_item_version_id:'product-v1',price_book_version_id:'book-v1'};
const nano = s => s * 1_000_000_000;
const scope = (at=300, contract='contract', index=0) => ({
  contract_id:contract,contract_version:2,contract_revision:1,contract_state:'active',account_id:'account',
  line:{...line,line_index:index},service_code:'repair',as_of:nano(at),sla:{normal:{policy_id:'premium',version:1}},
});
function setup(){
  const db=new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE crm_users(tenant_id TEXT,email TEXT,active INTEGER,role TEXT);
    CREATE TABLE crm_support_cases(tenant TEXT,id TEXT,party_id TEXT,account_id TEXT,subject TEXT,description TEXT,priority TEXT,status TEXT,queue_id TEXT,team_id TEXT,assignee TEXT,version INTEGER,created_at INTEGER,updated_at INTEGER,event_kind TEXT,reason TEXT,note_text TEXT,idem_key TEXT,idem_digest TEXT,request_id TEXT,actor TEXT,commercial_scope TEXT,PRIMARY KEY(tenant,id));
    CREATE TABLE crm_support_receipts(tenant TEXT,key TEXT,digest TEXT,resource_kind TEXT,resource_id TEXT,version INTEGER,state TEXT,original_request_id TEXT,PRIMARY KEY(tenant,key),UNIQUE(tenant,resource_kind,resource_id,version));
    CREATE TABLE crm_support_case_events(tenant TEXT,case_id TEXT,version INTEGER,kind TEXT,from_status TEXT,to_status TEXT,reason TEXT,note_text TEXT,visibility TEXT,actor TEXT,occurred_at INTEGER,request_id TEXT,PRIMARY KEY(tenant,case_id,version),FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id));
    CREATE TABLE crm_support_calendar_versions(tenant TEXT,id TEXT,version INTEGER,active INTEGER,calculation_version TEXT,PRIMARY KEY(tenant,id,version));
    CREATE TABLE crm_support_sla_policy_versions(tenant TEXT,id TEXT,version INTEGER,active INTEGER,calendar_id TEXT,calendar_version INTEGER,queue_id TEXT,priority TEXT,contractual_only INTEGER,PRIMARY KEY(tenant,id,version));
    CREATE VIEW crm_support_calendars_current AS SELECT * FROM crm_support_calendar_versions;
    CREATE VIEW crm_support_sla_policies_current AS SELECT * FROM crm_support_sla_policy_versions;
    CREATE TABLE crm_support_case_sla_events(tenant TEXT,case_id TEXT,version INTEGER,case_version INTEGER,policy_id TEXT,policy_version INTEGER,calendar_id TEXT,calendar_version INTEGER,calculation_version TEXT,kind TEXT,reason TEXT,actor TEXT,occurred_at INTEGER,snapshot TEXT,first_response_due INTEGER,resolution_due INTEGER,first_response_remaining INTEGER,resolution_remaining INTEGER,first_response_state TEXT,resolution_state TEXT,idem_key TEXT,idem_digest TEXT,request_id TEXT,PRIMARY KEY(tenant,case_id,version),FOREIGN KEY(tenant,case_id) REFERENCES crm_support_cases(tenant,id));
    CREATE VIEW crm_support_case_sla_current AS SELECT e.* FROM crm_support_case_sla_events e WHERE e.version=(SELECT max(p.version) FROM crm_support_case_sla_events p WHERE p.tenant=e.tenant AND p.case_id=e.case_id);
    CREATE TABLE crm_support_sla_receipts(tenant TEXT,key TEXT,digest TEXT,resource_kind TEXT,resource_id TEXT,version INTEGER,state TEXT,original_request_id TEXT,PRIMARY KEY(tenant,key));
    CREATE TABLE crm_contract_events(tenant TEXT,contract_id TEXT,version INTEGER,account_id TEXT,occurred_at INTEGER,snapshot TEXT,PRIMARY KEY(tenant,contract_id,version));
    CREATE TABLE crm_service_instances_current(tenant TEXT,instance_id TEXT,version INTEGER,account_id TEXT,contract_id TEXT,line_index INTEGER,registered_contract_version INTEGER,contract_revision INTEGER,serial TEXT,occurred_at INTEGER,snapshot TEXT);
    CREATE TABLE crm_subscription_events(tenant TEXT,usage_case_id TEXT,account_id TEXT,contract_id TEXT,line_index INTEGER);
    CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT,action TEXT,subject_id TEXT,created_at TEXT,request_id TEXT,actor TEXT);
    CREATE TRIGGER crm_support_commercial_scope_immutable BEFORE UPDATE ON crm_support_cases WHEN NEW.commercial_scope IS NOT OLD.commercial_scope BEGIN SELECT RAISE(ABORT,'IMMUTABLE'); END;
    CREATE TRIGGER crm_support_case_update_receipt AFTER UPDATE ON crm_support_cases BEGIN SELECT 1; END;
    CREATE TRIGGER crm_support_case_sla_event_guard BEFORE INSERT ON crm_support_case_sla_events BEGIN SELECT 1; END;
    CREATE TRIGGER crm_support_case_sla_event_receipt AFTER INSERT ON crm_support_case_sla_events BEGIN
      INSERT INTO crm_support_sla_receipts VALUES(NEW.tenant,NEW.idem_key,NEW.idem_digest,'case_sla',NEW.case_id,NEW.version,NEW.snapshot,NEW.request_id);
      INSERT INTO crm_audit VALUES(lower(hex(randomblob(16))),NEW.tenant,'support.sla.'||NEW.kind,NEW.case_id,datetime('now'),NEW.request_id,NEW.actor);
    END;
    INSERT INTO crm_users VALUES('t','admin',1,'admin'),('t','viewer',1,'viewer');
    INSERT INTO crm_support_cases VALUES('t','case',NULL,'account','Subject','','normal','open','queue','team',NULL,1,100,100,'create','','','case-key','case-digest','case-request','admin',NULL);
    INSERT INTO crm_support_receipts VALUES('t','case-key','case-digest','case','case',1,'{"id":"case","version":1}','case-request');
    INSERT INTO crm_support_case_events VALUES('t','case',1,'create',NULL,'open','','',NULL,'admin',100,'case-request');
    INSERT INTO crm_support_calendar_versions VALUES('t','cal',1,1,'calc');
    INSERT INTO crm_support_sla_policy_versions VALUES('t','default',1,1,'cal',1,'queue','normal',0),('t','premium',1,1,'cal',1,'admin-queue','normal',1),('t','unrelated',1,1,'cal',1,'queue','normal',1);
    INSERT INTO crm_support_case_sla_events VALUES('t','case',1,1,'default',1,'cal',1,'calc','attach','initial','admin',200,'{"version":1,"snapshot":{"first_response":{},"resolution":{}}}',180,190,-20,-10,'breached','breached','old-sla-key','old-sla-digest','old-sla-request');`);
  const snapshot = {source:{quote:{quote:{calculation:{lines:[{price:line},{price:line}]}}}},execution:{recorded_at:nano(100)},termination:null,revisions:[{version:1,terms:{effective_from:nano(100),expires_at:nano(1000)}}]};
  for(const id of ['contract','other-contract'])db.prepare('INSERT INTO crm_contract_events VALUES(?,?,?,?,?,?)').run('t',id,2,'account',nano(100),JSON.stringify(snapshot));
  const read=()=>Object.fromEntries(['crm_support_cases','crm_support_case_events','crm_support_receipts','crm_support_case_sla_events','crm_support_sla_receipts','crm_audit','crm_subscription_events'].map(t=>[t,db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
  const before=read();db.exec(migration);assert.deepEqual(read(),before);
  const current=()=>db.prepare("SELECT * FROM crm_support_cases WHERE tenant='t' AND id='case'").get();
  const update=(binding,{version=1,slaVersion=1,key='correction',at=300,actor='admin'}={})=>db.prepare("UPDATE crm_support_cases SET commercial_scope=?,version=?,updated_at=?,event_kind='note',reason='',note_text='correct line',idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant='t' AND id='case' AND version=? AND COALESCE((SELECT max(version) FROM crm_support_case_sla_events WHERE tenant='t' AND case_id='case'),0)=?").run(binding===null?null:JSON.stringify(binding),version+1,at,key,key+'-digest',key+'-request',actor,version,slaVersion);
  const event=({version=2,caseVersion=2,policy='premium',key='correction',kind='attach',reason='correct line',at=300,first=180,resolution=190,remaining=500,actor='admin'}={})=>{
    const clock=d=>d===null?{}:{first_breached_deadline:d};
    const snap={version,snapshot:{first_response:clock(first),resolution:clock(resolution)}};
    db.prepare('INSERT INTO crm_support_case_sla_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('t','case',version,caseVersion,policy,1,'cal',1,'calc',kind,reason,actor,at,JSON.stringify(snap),800,900,remaining,remaining,'running','running',key,key+'-digest',key+'-request');
  };
  const batch=(binding,opts={},eventOpts={})=>{
    db.exec('BEGIN');try{update(binding,opts);event(eventOpts);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}
  };
  const usage=(contract='contract',index=0,tenant='t')=>db.prepare('INSERT INTO crm_subscription_events VALUES(?,?,?,?,?)').run(tenant,'case','account',contract,index);
  return {db,before,read,current,update,event,batch,usage};
}

test('0076: legacy breach retained, linked correction receipts and immutable prior history',()=>{
  const f=setup();try{
    f.batch(scope());
    const state=f.read();
    assert.equal(f.current().version,2);
    assert.equal(JSON.parse(f.current().commercial_scope).contract_id,'contract');
    assert.deepEqual(state.crm_support_receipts[0],f.before.crm_support_receipts[0]);
    assert.deepEqual(state.crm_support_case_sla_events[0],f.before.crm_support_case_sla_events[0]);
    assert.deepEqual(state.crm_support_sla_receipts[0],f.before.crm_support_sla_receipts[0]);
    assert.equal(state.crm_support_case_events[1].kind,'commercial_correction');
    assert.equal(state.crm_support_case_events[1].reason,'correct line');
    assert.equal(state.crm_support_case_events[1].visibility,null);
    assert.equal(state.crm_support_case_events[1].note_text,'');
    assert.equal(state.crm_support_receipts[1].key,state.crm_support_sla_receipts[1].key);
    assert.equal(state.crm_support_receipts[1].digest,state.crm_support_sla_receipts[1].digest);
    assert.deepEqual(JSON.parse(JSON.parse(state.crm_support_receipts[1].state).commercial_scope),scope());
    assert.equal(state.crm_audit.length,f.before.crm_audit.length+2);
    assert.equal(state.crm_subscription_events.length,0);
    assert.throws(()=>f.event({version:3,caseVersion:2,key:'unlinked'}),/SUPPORT_CASE_SLA_CONFLICT/);
    assert.deepEqual(f.read(),state);
    f.batch(null,{version:2,slaVersion:2,key:'clear',at:400},{version:3,caseVersion:3,policy:'default',key:'clear',at:400});
    assert.equal(f.current().commercial_scope,null);
    assert.equal(JSON.parse(f.read().crm_support_case_sla_events[2].snapshot).snapshot.resolution.first_breached_deadline,190);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{f.db.close();}
});

test('0076: failed correction rolls back Case, SLA, both receipts and audit',()=>{
  const f=setup();try{
    for(const opts of [{policy:'unrelated'},{first:null},{resolution:191},{actor:'viewer'},{key:'different-request'}]){
      assert.throws(()=>f.batch(scope(),{},opts),/SUPPORT_(CASE_SLA|SLA_BREACH_HISTORY)_CONFLICT/);
      assert.deepEqual(f.read(),f.before);
    }
    for(const binding of [{...scope(),contract_version:1},{...scope(),account_id:'other'},{...scope(),line:{...line,line_index:9}},{...scope(),contract_state:'expired'},{...scope(),instance_warranty:{instance_id:'missing'}}]){
      assert.throws(()=>f.batch(binding),/SUPPORT_(COMMERCIAL_SCOPE|CASE_SERVICE_INSTANCE)_CONFLICT/);
      assert.deepEqual(f.read(),f.before);
    }
    // A competing SLA pause has already won version 2. Stale correction
    // must not write its Case, or append its prepared stale SLA event.
    f.event({version:2,caseVersion:1,policy:'default',kind:'pause',key:'pause',at:250});
    const afterPause=f.read();
    assert.throws(()=>f.batch(scope()),/SUPPORT_CASE_SLA_CONFLICT/);
    assert.deepEqual(f.read(),afterPause);
    f.batch(scope(),{slaVersion:2},{version:3});
    assert.equal(f.current().version,2);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{f.db.close();}
});

test('0076: correction and entitlement consumption are fenced in both commit orders',()=>{
  const f=setup();try{
    f.usage('other-contract');const before=f.read();
    assert.throws(()=>f.batch(scope()),/SUPPORT_COMMERCIAL_CORRECTION_CONFLICT/);
    assert.deepEqual(f.read(),before);
  }finally{f.db.close();}
  const g=setup();try{
    g.batch(scope());const corrected=g.read();
    assert.throws(()=>g.usage('other-contract'),/SUBSCRIPTION_CASE_COMMERCIAL_LINE_MISMATCH/);
    assert.throws(()=>g.usage('contract',1),/SUBSCRIPTION_CASE_COMMERCIAL_LINE_MISMATCH/);
    assert.throws(()=>g.usage('contract',0,'foreign'),/SUBSCRIPTION_CASE_COMMERCIAL_LINE_MISMATCH/);
    assert.deepEqual(g.read(),corrected);
    g.usage();const consumed=g.read();
    assert.throws(()=>g.batch(scope(400,'other-contract'),{version:2,slaVersion:2,key:'other',at:400},{version:3,caseVersion:3,key:'other',at:400}),/SUPPORT_COMMERCIAL_CORRECTION_CONFLICT/);
    assert.throws(()=>g.batch(null,{version:2,slaVersion:2,key:'clear',at:400},{version:3,caseVersion:3,key:'clear',policy:'default',at:400}),/SUPPORT_COMMERCIAL_CORRECTION_CONFLICT/);
    assert.deepEqual(g.read(),consumed);
    assert.deepEqual(g.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{g.db.close();}
});
