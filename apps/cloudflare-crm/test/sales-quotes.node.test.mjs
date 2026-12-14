import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const migration = readFileSync(new URL("../migrations/0052_sales_quotes.sql", import.meta.url), "utf8");

// Isolated SQL contract test: owner dependencies are deliberately minimal.
// The native runner separately exercises the full D1 migration chain.
function setup(populated = false) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE crm_tenants(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE crm_sales_deal_records(tenant TEXT NOT NULL REFERENCES crm_tenants(id),
      id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(tenant,id));
    CREATE TABLE crm_audit(id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      action TEXT NOT NULL, subject_id TEXT NOT NULL, created_at TEXT NOT NULL,
      request_id TEXT, actor TEXT);
    INSERT INTO crm_tenants VALUES('a','A'),('b','B');
    INSERT INTO crm_sales_deal_records VALUES('a','deal','original');
  `);
  if (populated) db.exec("INSERT INTO crm_audit VALUES('old','a','sales.deal.create','deal','old','old-request','author')");
  db.exec(migration);
  return db;
}
const columns = ["tenant","quote_id","deal_id","version","revision","action","status","author","actor",
  "expires_at_unix_nanos","occurred_at_unix_nanos","snapshot","source_quote_id","source_revision",
  "rejection_reason","acceptance_evidence","idem_key","idem_digest","request_id"];
function event(version, action, status, extra = {}) {
  return {
    tenant:"a", quote_id:"quote", deal_id:"deal", version, revision:1, action, status,
    author:"author", actor:"author", expires_at_unix_nanos:1000, occurred_at_unix_nanos:version*10,
    snapshot:'{"revision":1}', source_quote_id:null, source_revision:null, rejection_reason:null,
    acceptance_evidence:null, idem_key:"request-"+version, idem_digest:"a".repeat(64),
    request_id:"trace-"+version, ...extra,
  };
}
function append(db, row) {
  return db.prepare("INSERT INTO crm_sales_quote_events ("+columns.join(",")+") VALUES ("+
    columns.map(()=>"?").join(",")+")").run(...columns.map(k=>row[k]));
}
function count(db, table) { return db.prepare("SELECT count(*) AS n FROM "+table).get().n; }

test("0052 clean installation and populated dependency preservation", () => {
  for (const populated of [false,true]) {
    const db = setup(populated);
    try {
      assert.equal(db.prepare("SELECT state FROM crm_sales_deal_records").get().state,"original");
      assert.equal(count(db,"crm_audit"),populated?1:0);
      assert.equal(count(db,"crm_sales_quote_events"),0);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    } finally { db.close(); }
  }
});
test("immutable revision, CAS, duplicate keys, independent approval and acceptance evidence", () => {
  const db=setup();
  try {
    append(db,event(1,"create","draft"));
    assert.throws(()=>append(db,event(2,"accept","accepted")),/SALES_QUOTE_TRANSITION_CONFLICT|CHECK constraint/);
    append(db,event(2,"submit","submitted"));
    assert.throws(()=>append(db,event(2,"revise","draft",{revision:2})),/VERSION_CONFLICT/);
    assert.throws(()=>append(db,event(3,"approve","approved")),/REVIEWER_DENIED/);
    assert.throws(()=>append(db,event(3,"approve","approved",{actor:"service:robot"})),/REVIEWER_DENIED/);
    assert.throws(()=>append(db,event(3,"approve","approved",{actor:"reviewer",snapshot:'{"changed":1}'})),/TRANSITION_CONFLICT/);
    append(db,event(3,"approve","approved",{actor:"reviewer"}));
    assert.equal(db.prepare("SELECT status FROM crm_sales_quote_heads").get().status,"approved");
    assert.throws(()=>append(db,event(4,"accept","accepted",{acceptance_evidence:"{}"})),/ACCEPTANCE_EVIDENCE_REQUIRED/);
    assert.throws(()=>append(db,event(4,"accept","accepted",{acceptance_evidence:JSON.stringify({
      source:"email", evidence_ref:"message-before", recorded_by:"author", occurred_at_unix_nanos:29
    })})),/ACCEPTANCE_BEFORE_APPROVAL/);
    append(db,event(4,"accept","accepted",{acceptance_evidence:JSON.stringify({
      source:"email", evidence_ref:"message-123", recorded_by:"author", occurred_at_unix_nanos:35
    })}));
    assert.throws(()=>append(db,event(5,"revise","draft",{revision:2,idem_key:"request-4"})),/UNIQUE/);
    append(db,event(5,"revise","draft",{revision:2,snapshot:'{"revision":2}'}));
    assert.equal(db.prepare("SELECT status FROM crm_sales_quote_heads").get().status,"draft");
    assert.equal(db.prepare("SELECT status FROM crm_sales_quote_events WHERE version=4").get().status,"accepted");
    assert.equal(count(db,"crm_sales_quote_revisions"),2);
    assert.throws(()=>db.exec("UPDATE crm_sales_quote_events SET snapshot='{}' WHERE version=1"),/IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_sales_quote_events WHERE version=4"),/IMMUTABLE/);
    assert.equal(count(db,"crm_sales_quote_events"),5);
    assert.equal(count(db,"crm_audit"),5);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});
test("clone lineage, tenant isolation, rejection and expiry guards", () => {
  const db=setup();
  try {
    append(db,event(1,"create","draft"));
    assert.throws(()=>append(db,event(1,"clone","draft",{quote_id:"copy",idem_key:"clone-001",source_quote_id:"missing",source_revision:1})),/CLONE_SOURCE/);
    append(db,event(1,"clone","draft",{quote_id:"copy",idem_key:"clone-001",source_quote_id:"quote",source_revision:1}));
    assert.throws(()=>append(db,event(1,"create","draft",{tenant:"b"})),/FOREIGN KEY/);
    assert.throws(()=>append(db,event(2,"expire","expired")),/NOT_EXPIRED/);
    append(db,event(2,"submit","submitted"));
    assert.throws(()=>append(db,event(3,"reject","rejected",{actor:"reviewer",rejection_reason:" "})),/CHECK constraint/);
    append(db,event(3,"reject","rejected",{actor:"reviewer",rejection_reason:"Discount declined"}));
    append(db,event(2,"expire","expired",{quote_id:"copy",idem_key:"clone-002",occurred_at_unix_nanos:1000}));
    assert.equal(count(db,"crm_audit"),5);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});

test("0113 preserves historical reviews and fences revoked, foreign and non-admin reviewers at commit", () => {
  const db=setup(true);
  try {
    db.exec(`CREATE TABLE crm_users(email TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL);
      INSERT INTO crm_users VALUES('reviewer','a','admin',1),('viewer','a','viewer',1),
        ('foreign','b','admin',1),('author','a','admin',1),('service:robot','a','admin',1);`);
    append(db,event(1,"create","draft"));
    append(db,event(2,"submit","submitted"));
    append(db,event(3,"approve","approved",{actor:"reviewer"}));
    append(db,event(4,"revise","draft",{revision:2,snapshot:'{"revision":2}'}));
    append(db,event(5,"submit","submitted",{revision:2,snapshot:'{"revision":2}'}));
    const priorEvents=db.prepare("SELECT * FROM crm_sales_quote_events ORDER BY version").all();
    const priorAudit=db.prepare("SELECT * FROM crm_audit ORDER BY id").all();
    db.exec(readFileSync(new URL("../migrations/0113_wave10_quote_review_authority.sql",import.meta.url),"utf8"));
    assert.deepEqual(db.prepare("SELECT * FROM crm_sales_quote_events ORDER BY version").all(),priorEvents);
    assert.deepEqual(db.prepare("SELECT * FROM crm_audit ORDER BY id").all(),priorAudit);
    db.exec("UPDATE crm_users SET active=0 WHERE email='reviewer'");
    for (const actor of ["reviewer","viewer","foreign","unknown","author","service:robot"]) {
      for (const [action,status] of [["approve","approved"],["reject","rejected"]]) {
        assert.throws(()=>append(db,event(6,action,status,{actor,revision:2,snapshot:'{"revision":2}',
          rejection_reason:action==="reject"?"Declined":null})),/REVIEWER_AUTHORITY_MISSING/);
      }
    }
    assert.deepEqual(db.prepare("SELECT * FROM crm_sales_quote_events ORDER BY version").all(),priorEvents);
    assert.deepEqual(db.prepare("SELECT * FROM crm_audit ORDER BY id").all(),priorAudit);
    db.exec("UPDATE crm_users SET active=1 WHERE email='reviewer'");
    append(db,event(6,"approve","approved",{actor:"reviewer",revision:2,snapshot:'{"revision":2}'}));
    assert.equal(db.prepare("SELECT status FROM crm_sales_quote_heads").get().status,"approved");
    assert.equal(count(db,"crm_audit"),priorAudit.length+1);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});
