import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const migration = name => readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");

test("0121 preserves manual Lead history and carries immutable assessment into conversion receipt", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE crm_party_records(tenant TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_sales_deal_records(tenant TEXT NOT NULL,id TEXT NOT NULL,idem_key TEXT,idem_digest TEXT,request_id TEXT,actor TEXT,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_audit(id TEXT PRIMARY KEY,tenant_id TEXT,action TEXT,subject_id TEXT,created_at TEXT,request_id TEXT,actor TEXT);
      INSERT INTO crm_party_records VALUES('t','p');`);
    db.exec(migration("0042_sales_lead_lifecycle.sql"));
    const create = id => db.prepare("INSERT INTO crm_sales_lead_records(tenant,id,original_party_id,name,status,version,idem_key,idem_digest,request_id,actor) VALUES('t',?,'p','Interest','new',1,?,'digest',?,'staff')").run(id,id+"-create",id+"-create");
    create("legacy");
    db.exec("UPDATE crm_sales_lead_records SET status='qualified',reason='Manual',version=2,idem_key='old-decision',request_id='old-decision' WHERE id='legacy'");
    const old = db.prepare("SELECT id,status,reason,version,idem_key,request_id FROM crm_sales_lead_events ORDER BY id,version").all();
    db.exec(migration("0121_wave11_lead_assessment.sql"));
    assert.deepEqual(db.prepare("SELECT id,status,reason,version,idem_key,request_id FROM crm_sales_lead_events ORDER BY id,version").all(),old);
    assert.equal(db.prepare("SELECT assessment_json FROM crm_sales_lead_records WHERE id='legacy'").get().assessment_json,null);
    create("assessed");
    assert.throws(()=>db.exec("UPDATE crm_sales_lead_records SET assessment_json='{}' WHERE id='assessed'"));
    const evidence = JSON.stringify({input:{model_version:1,need:"yes",fit:"yes",budget:"yes",timing:"no",source_note:"Discovery meeting"},score:75,recommendation:"qualify"});
    db.prepare("UPDATE crm_sales_lead_records SET status='qualified',reason='Reviewed',version=2,assessment_json=?,idem_key='assessed-decision',request_id='assessed-decision' WHERE id='assessed'").run(evidence);
    assert.throws(()=>db.exec("UPDATE crm_sales_lead_records SET assessment_json=NULL WHERE id='assessed'"),/SALES_LEAD_ASSESSMENT_IMMUTABLE/);
    db.exec("INSERT INTO crm_sales_deal_records(tenant,id,idem_key,idem_digest,request_id,actor,source_lead_id) VALUES('t','deal','conversion','digest','conversion','staff','assessed')");
    const history=db.prepare("SELECT status,assessment_json FROM crm_sales_lead_events WHERE id='assessed' ORDER BY version").all();
    assert.deepEqual(history.map(x=>[x.status,x.assessment_json]),[["new",null],["qualified",evidence],["converted",evidence]]);
    assert.equal(db.prepare("SELECT assessment_json FROM crm_sales_lead_records WHERE id='assessed'").get().assessment_json,evidence);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_audit WHERE subject_id='assessed'").get().n,3);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally { db.close(); }
});
