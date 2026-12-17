import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const migration = name => readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
// Exercise the actual production statement rather than a second write path.
const source = readFileSync(new URL("../rust-party/src/orders.rs", import.meta.url), "utf8");
const append = source.match(/"(INSERT INTO crm_order_events[^"]+)"/)?.[1];
assert.ok(append);

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE crm_tenants(id TEXT PRIMARY KEY);
    CREATE TABLE crm_sales_deal_records(tenant TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(tenant,id));
    CREATE TABLE crm_account_records(tenant TEXT NOT NULL,id TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(tenant,id));
    CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT,action TEXT,subject_id TEXT,created_at TEXT,request_id TEXT,actor TEXT);
    INSERT INTO crm_tenants VALUES('a'),('b');
    INSERT INTO crm_sales_deal_records VALUES('a','deal'),('b','deal');
    INSERT INTO crm_account_records VALUES('a','account','{"status":"active"}'),('b','account','{"status":"active"}');`);
  db.exec(migration("0052_sales_quotes.sql"));
  db.exec(migration("0055_orders_lifecycle.sql"));
  db.exec(migration("0122_wave11_order_create_authority.sql"));
  // Only the inputs to the existing admission view are fixtures. The live
  // admission predicate, Orders fence, event/receipt/audit and SQL INSERT are
  // all extracted from actual production code and migrations.
  db.exec(`
    CREATE TABLE crm_activity_automation_action_intents(tenant TEXT,run_seq INTEGER,action_number INTEGER,action_kind TEXT,capability_version INTEGER,effect_key TEXT,intent_json TEXT);
    CREATE TABLE crm_activity_automation_runs(tenant TEXT,seq INTEGER,rule_id TEXT,rule_version INTEGER,source_schedule_millis INTEGER,manual_initiator_version INTEGER,status TEXT,cancel_request_id TEXT,source_stale INTEGER,condition_outcome TEXT,wait_released_at_unix_millis INTEGER,wait_until_unix_millis INTEGER,lease_actor TEXT,lease_request_id TEXT,lease_until_unix_millis INTEGER,attempt_count INTEGER);
    CREATE TABLE crm_activity_automation_action_execution(tenant TEXT,run_seq INTEGER,action_number INTEGER,attempt_count INTEGER,lease_actor TEXT,lease_request_id TEXT,lease_until_unix_millis INTEGER);
    CREATE TABLE crm_activity_automation_action_admissions(tenant TEXT,run_seq INTEGER,action_number INTEGER,run_attempt INTEGER,request_id TEXT,actor TEXT);
    CREATE TABLE crm_activity_automation_rule_authority(tenant TEXT,rule_id TEXT,version INTEGER);
    CREATE TABLE crm_activity_automation_execution_version(tenant TEXT,rule_id TEXT,version INTEGER);
    CREATE TABLE crm_activity_automation_approval_state(tenant TEXT,run_seq INTEGER,action_number INTEGER,gate_status TEXT);
    CREATE TABLE crm_activity_automation_action_failures(tenant TEXT,run_seq INTEGER,action_number INTEGER,run_attempt INTEGER);
    CREATE TABLE crm_activity_automation_action_dependencies_ready(tenant TEXT,run_seq INTEGER,action_number INTEGER);
  `);
  const admission = migration("0095_wave10_automation_owner_receipts.sql");
  const order = migration("0123_wave11_order_automation.sql");
  function ddl(sql,start,end) {
    const a=sql.indexOf(start),b=sql.indexOf(end,a+start.length);
    assert.ok(a>=0&&b>a,start);
    return sql.slice(a,b);
  }
  db.exec(ddl(admission,"CREATE VIEW crm_activity_automation_live_owner_admission AS","-- Retain all original lifecycle"));
  db.exec(ddl(order,"CREATE VIEW crm_order_automation_owner_receipts AS","DROP VIEW crm_activity_automation_owner_receipts;"));
  return db;
}

function quote(db, tenant, id, accountId, accept = true) {
  const snapshot = JSON.stringify({ quote_id:id,deal_id:"deal",revision:1,calculation:{lines:[{price:{customer_account_id:accountId}}]} });
  const put = db.prepare(`INSERT INTO crm_sales_quote_events
    (tenant,quote_id,deal_id,version,revision,action,status,author,actor,expires_at_unix_nanos,
    occurred_at_unix_nanos,snapshot,acceptance_evidence,idem_key,idem_digest,request_id)
    VALUES(?,?,'deal',?,1,?,?,'seller',?,10000,?,?,?,?,'${"0".repeat(64)}',?)`);
  for (const [v,action,status,actor] of [[1,"create","draft","seller"],[2,"submit","submitted","seller"],
    [3,"approve","approved","reviewer"],...(accept?[[4,"accept","accepted","buyer"]]:[])]) {
    const evidence = action === "accept" ? JSON.stringify({source:"scoped_buyer",evidence_ref:"grant",
      recorded_by:"buyer",occurred_at_unix_nanos:40}) : null;
    put.run(tenant,id,v,action,status,actor,v*10,snapshot,evidence,id+"-key-"+v,id+"-request-"+v);
  }
  return JSON.parse(snapshot);
}

function write(db, {tenant="a", id="order", q, accountId="account", revision=1, key=id+"-key-1",
    acceptedVersion=4, acceptedAt=40, acceptedRequest=q.quote_id+"-request-4", expected=0,
    actor="admin", requestId=id+"-request-"+(expected+1), raw=false} = {}) {
  const version=expected+1, action=expected===0?"create":"change";
  const accepted = {quote:q,status:"accepted",accepted_event_version:acceptedVersion,
    accepted_event_at_unix_nanos:acceptedAt,accepted_request_id:acceptedRequest,
    acceptance:{source:"scoped_buyer",evidence_ref:"grant",recorded_by:"buyer",occurred_at_unix_nanos:40}};
  const snapshot=JSON.stringify({order_id:id,account_id:accountId,version,status:"confirmed",
    created_at_unix_nanos:100,updated_at_unix_nanos:100+expected,quote:accepted});
  const initial=[tenant,id,version,action,actor,requestId,100+expected,
    q.quote_id,revision,accountId,JSON.stringify(accepted),snapshot,key,"0".repeat(64)];
  if(raw) return db.prepare(append.split(" WHERE ")[0]).run(...initial).changes;
  return db.prepare(append).run(...initial,
    tenant,id,expected,tenant,key,expected,tenant,q.quote_id,revision,
    expected,tenant,q.quote_id,revision,acceptedVersion,acceptedAt,acceptedRequest,accountId,
    actor,tenant,key,requestId,id,q.quote_id,revision,acceptedVersion,accountId).changes;
}

test("0122 fresh order requires exact accepted revision and current tenant account in the original INSERT", () => {
  const db=setup();
  try {
    const q=quote(db,"a","quote-a","account");
    const unaccepted=quote(db,"a","quote-pending","account",false);
    const foreign=quote(db,"b","quote-b","account");
    assert.equal(write(db,{id:"pending",q:unaccepted}),0);
    assert.equal(write(db,{id:"foreign",q:foreign}),0);
    assert.equal(write(db,{id:"wrong-revision",q,revision:2}),0);
    assert.equal(write(db,{id:"wrong-version",q,acceptedVersion:3}),0);
    assert.equal(write(db,{id:"wrong-time",q,acceptedAt:41}),0);
    assert.equal(write(db,{id:"wrong-request",q,acceptedRequest:"different"}),0);
    assert.equal(write(db,{id:"wrong-account",q,accountId:null}),0);
    db.exec(`UPDATE crm_account_records SET state='{"status":"inactive"}' WHERE tenant='a' AND id='account'`);
    assert.equal(write(db,{id:"stale-account",q}),0);
    for(const table of ["crm_order_records","crm_order_events","crm_order_receipts"]) {
      assert.equal(db.prepare("SELECT count(*) n FROM "+table).get().n,0);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM crm_audit WHERE action LIKE 'orders.%'").get().n,0);
    db.exec(`UPDATE crm_account_records SET state='{"status":"active"}' WHERE tenant='a' AND id='account'`);
    assert.equal(write(db,{q}),1);
    assert.equal(db.prepare("SELECT original_request_id FROM crm_order_receipts WHERE tenant='a' AND key='order-key-1'").get().original_request_id,"order-request-1");
    db.exec(`UPDATE crm_account_records SET state='{"status":"inactive"}' WHERE tenant='a' AND id='account'`);
    assert.equal(write(db,{q}),0);
    assert.equal(write(db,{q,id:"duplicate"}),0);
    // The existing original receipt is still recoverable after eligibility changes.
    assert.equal(db.prepare("SELECT original_request_id FROM crm_order_receipts WHERE tenant='a' AND key='order-key-1'").get().original_request_id,"order-request-1");
    // No new eligibility requirement for lifecycle changes to committed orders.
    assert.equal(write(db,{q,expected:1,key:"order-key-2"}),1);
    assert.equal(db.prepare("SELECT count(*) n FROM crm_order_events WHERE tenant='a' AND order_id='order'").get().n,2);
    const noAccount=quote(db,"a","quote-public",null);
    assert.equal(write(db,{id:"public-order",q:noAccount,accountId:null}),1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});

test("0123 original Order write fences expired/revoked/cancelled admission and keeps committed receipt", () => {
  const db=setup();
  try {
    const actor="service:crm-automation";
    const id="automation-"+"a".repeat(64), requestId="admitted-request";
    const q=quote(db,"a","quote-automation","account");
    const wrongQuote=quote(db,"a","quote-other","account");
    const intent=JSON.stringify({id,account_id:"account",resource_id:id,expected_resource_version:0,
      create_order:{account_id:"account",quote_id:q.quote_id,quote_revision:1,quote_version:4}});
    const valid={id,key:id,q,actor,requestId};
    const noEffect=()=>{
      for(const table of ["crm_order_records","crm_order_events","crm_order_receipts"]) {
        assert.equal(db.prepare("SELECT count(*) n FROM "+table).get().n,0);
      }
      assert.equal(db.prepare("SELECT count(*) n FROM crm_audit WHERE action LIKE 'orders.%'").get().n,0);
    };
    const live=()=>db.prepare("SELECT count(*) n FROM crm_order_automation_create_authority").get().n;
    const ownerReceipt=()=>db.prepare("SELECT key,original_request_id,resource_id,resource_version FROM crm_order_automation_owner_receipts").all().map(row=>({...row}));
    assert.equal(write(db,valid),0);
    assert.throws(()=>write(db,{...valid,raw:true}),/ORDERS_AUTOMATION_EFFECT_FENCE/);
    noEffect();
    db.prepare("INSERT INTO crm_activity_automation_action_intents VALUES('a',1,2,'create_order',2,?,?)").run(id,intent);
    db.prepare("INSERT INTO crm_activity_automation_runs VALUES('a',1,'rule',1,1,0,'pending',NULL,0,'matched',0,0,?,?,unixepoch('now')*1000+120000,1)").run(actor,requestId);
    db.prepare("INSERT INTO crm_activity_automation_action_execution VALUES('a',1,2,1,?,?,unixepoch('now')*1000+120000)").run(actor,requestId);
    db.prepare("INSERT INTO crm_activity_automation_action_admissions VALUES('a',1,2,1,?,?)").run(requestId,actor);
    db.exec(`INSERT INTO crm_activity_automation_rule_authority VALUES('a','rule',1);
      INSERT INTO crm_activity_automation_execution_version VALUES('a','rule',1);
      INSERT INTO crm_activity_automation_action_dependencies_ready VALUES('a',1,2)`);
    assert.equal(live(),1);
    // Both independent leases are part of the production predicate.
    for(const table of ["crm_activity_automation_runs","crm_activity_automation_action_execution"]){
      db.exec("UPDATE "+table+" SET lease_until_unix_millis=1");
      assert.equal(live(),0);
      assert.equal(write(db,valid),0);
      assert.throws(()=>write(db,{...valid,raw:true}),/ORDERS_AUTOMATION_EFFECT_FENCE/);
      noEffect();
      db.exec("UPDATE "+table+" SET lease_until_unix_millis=unixepoch('now')*1000+120000");
    }
    // A real revoked publisher is covered in the signed native test; here
    // remove the authority projection input to prove the final owner fence.
    db.exec("DELETE FROM crm_activity_automation_rule_authority");
    assert.equal(write(db,valid),0);noEffect();
    db.exec("INSERT INTO crm_activity_automation_rule_authority VALUES('a','rule',1)");
    db.exec("UPDATE crm_activity_automation_runs SET cancel_request_id='cancelled'");
    assert.equal(write(db,valid),0);noEffect();
    db.exec("UPDATE crm_activity_automation_runs SET cancel_request_id=NULL");
    db.exec("INSERT INTO crm_activity_automation_approval_state VALUES('a',1,2,'waiting')");
    assert.equal(write(db,valid),0);noEffect();
    db.exec("DELETE FROM crm_activity_automation_approval_state");
    db.exec("DELETE FROM crm_activity_automation_action_dependencies_ready");
    assert.equal(write(db,valid),0);noEffect();
    db.exec("INSERT INTO crm_activity_automation_action_dependencies_ready VALUES('a',1,2)");
    db.exec(`UPDATE crm_account_records SET state='{"status":"inactive"}' WHERE tenant='a'`);
    assert.equal(write(db,valid),0);noEffect();
    db.exec(`UPDATE crm_account_records SET state='{"status":"active"}' WHERE tenant='a'`);
    assert.equal(write(db,{...valid,requestId:"foreign-request"}),0);
    assert.equal(write(db,{...valid,q:wrongQuote}),0);
    assert.equal(write(db,{...valid,id:"different-order"}),0);
    assert.throws(()=>write(db,{...valid,actor:"admin",raw:true}),/ORDERS_AUTOMATION_EFFECT_FENCE/);
    noEffect();
    assert.equal(live(),1);
    assert.equal(write(db,valid),1);
    const original=[{key:id,original_request_id:requestId,resource_id:id,resource_version:1}];
    assert.deepEqual(ownerReceipt(),original);
    // Revoke and expire after commit. Receipt truth is not fresh permission.
    db.exec("DELETE FROM crm_activity_automation_rule_authority; UPDATE crm_activity_automation_runs SET lease_until_unix_millis=1");
    assert.equal(live(),0);
    assert.equal(write(db,valid),0);
    assert.equal(db.prepare("SELECT count(*) n FROM crm_order_events").get().n,1);
    assert.equal(db.prepare("SELECT count(*) n FROM crm_audit WHERE action='orders.create'").get().n,1);
    assert.deepEqual(ownerReceipt(),original);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});
