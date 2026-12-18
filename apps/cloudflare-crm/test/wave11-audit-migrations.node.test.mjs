import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = new URL("../migrations/", import.meta.url);
const migration = "0124_wave11_audit_append_only.sql";

test("populated audit upgrade preserves evidence and fences mutation including REPLACE", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const names = readdirSync(dir).filter(name => name.endsWith(".sql")).sort();
    assert.ok(names.includes(migration));
    for (const name of names.filter(name => name < migration))
      db.exec(readFileSync(new URL(name, dir), "utf8"));

    db.exec("INSERT INTO crm_tenants(id,name) VALUES('a','Audit source'),('b','Audit control')");
    // Original member-owner trigger, not a stand-in audit-writing function.
    const provision = db.prepare(`INSERT INTO crm_users(email,tenant_id,role,active,version,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,'viewer',1,1,?,? ,?,?)`);
    provision.run("audit-a@example.test","a","member-a","digest-a","request-a","admin-a@example.test");
    provision.run("audit-b@example.test","b","member-b","digest-b","request-b","admin-b@example.test");
    const rows = () => db.prepare("SELECT rowid,* FROM crm_audit ORDER BY rowid").all();
    const before = rows();
    assert.equal(before.length,2);
    const original = before[0];
    assert.equal(original.action,"access.member.provision");
    // Establish the concrete predecessor behavior, without losing the fixture.
    db.exec("SAVEPOINT old_mutation");
    assert.equal(db.prepare("UPDATE crm_audit SET actor='tampered' WHERE id=?").run(original.id).changes,1);
    db.exec("ROLLBACK TO old_mutation; RELEASE old_mutation");
    assert.deepEqual(rows(),before);

    db.exec(readFileSync(new URL(migration, dir),"utf8"));
    assert.deepEqual(rows(),before,"upgrade must preserve all prior audit bytes and row order");
    db.exec("PRAGMA recursive_triggers=OFF");
    const denied = /CRM_AUDIT_APPEND_ONLY/;
    assert.throws(()=>db.prepare("UPDATE crm_audit SET actor='tampered' WHERE id=?").run(original.id),denied);
    assert.throws(()=>db.prepare("DELETE FROM crm_audit WHERE id=?").run(original.id),denied);
    assert.throws(()=>db.prepare("INSERT OR REPLACE INTO crm_audit(id,tenant_id,action,subject_id,created_at) VALUES(?,'a','forged','subject','now')").run(original.id),denied);
    assert.throws(()=>db.prepare("INSERT OR REPLACE INTO crm_audit(rowid,id,tenant_id,action,subject_id,created_at) VALUES(?,'replacement','a','forged','subject','now')").run(original.rowid),denied);
    assert.throws(()=>db.prepare("INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at) VALUES(?,'a','forged','subject','now') ON CONFLICT(id) DO UPDATE SET action=excluded.action").run(original.id),denied);
    assert.deepEqual(rows(),before);

    // Normal owner mutation still emits one original receipt and one audit row.
    assert.equal(db.prepare("UPDATE crm_users SET active=0,version=2,idem_key='revoke-a',idem_digest='digest-revoke',request_id='request-revoke',actor='admin-a@example.test' WHERE email='audit-a@example.test'").run().changes,1);
    const after = rows();
    assert.equal(after.length,3);
    assert.deepEqual(after.slice(0,2),before);
    assert.equal(after[2].action,"access.member.update");
    assert.equal(after[2].request_id,"request-revoke");
    assert.equal(db.prepare("SELECT original_request_id FROM crm_member_receipts WHERE tenant='a' AND key='revoke-a'").get().original_request_id,"request-revoke");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});
