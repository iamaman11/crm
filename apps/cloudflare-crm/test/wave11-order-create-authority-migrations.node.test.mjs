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
  db.exec("CREATE VIEW crm_order_automation_create_authority AS SELECT '' tenant,'' effect_key,'' request_id,'' order_id,'' quote_id,0 quote_revision,0 quote_version,'' account_id WHERE 0");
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
    acceptedVersion=4, acceptedAt=40, acceptedRequest=q.quote_id+"-request-4", expected=0} = {}) {
  const version=expected+1, action=expected===0?"create":"change";
  const accepted = {quote:q,status:"accepted",accepted_event_version:acceptedVersion,
    accepted_event_at_unix_nanos:acceptedAt,accepted_request_id:acceptedRequest,
    acceptance:{source:"scoped_buyer",evidence_ref:"grant",recorded_by:"buyer",occurred_at_unix_nanos:40}};
  const snapshot=JSON.stringify({order_id:id,account_id:accountId,version,status:"confirmed",
    created_at_unix_nanos:100,updated_at_unix_nanos:100+expected,quote:accepted});
  return db.prepare(append).run(tenant,id,version,action,"admin",id+"-request-"+version,100+expected,
    q.quote_id,revision,accountId,JSON.stringify(accepted),snapshot,key,"0".repeat(64),
    tenant,id,expected,tenant,key,expected,tenant,q.quote_id,revision,
    expected,tenant,q.quote_id,revision,acceptedVersion,acceptedAt,acceptedRequest,accountId,
    "admin",tenant,key,id+"-request-"+version,id,q.quote_id,revision,acceptedVersion,accountId).changes;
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
