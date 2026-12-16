import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = new URL("../migrations/", import.meta.url);
const migration = name => readFileSync(new URL(name, dir), "utf8");

// Desktop SQLite preflight, not a substitute for populated D1/workerd/RPC.
// Reuse the real predecessor DDL instead of copying the production triggers.
function replay() {
  const db = new DatabaseSync(":memory:");
  try {
    const names = readdirSync(dir).filter(name => name.endsWith(".sql")).sort();
    const before = "0119_wave10_quote_composed_rule_guard.sql";
    assert.ok(names.includes(before));
    assert.ok(names.includes("0120_purpose_contact_minute_fence.sql"));
    const predecessor = {};
    for (const name of names) {
      if (name === before) {
        for (const [type, key] of [
          ["trigger", "crm_activity_automation_quote_rule_insert"],
          ["trigger", "crm_activity_automation_quote_rule_update"],
          ["view", "crm_purpose_contact_policy"],
        ]) {
          const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE type=? AND name=?").get(type, key)?.sql;
          assert.ok(ddl, key);
          predecessor[key] = ddl;
        }
      }
      try {
        db.exec(migration(name));
      } catch (error) {
        throw new Error("SQL migration replay failed: " + name, {cause: error});
      }
    }
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    // This also exercises persisted schema reparsing. D1's distinct
    // expression limit is still checked in the native harness.
    db.exec("CREATE TABLE fixture_sql_reparse(id INTEGER PRIMARY KEY); ALTER TABLE fixture_sql_reparse RENAME TO fixture_sql_reparsed; DROP TABLE fixture_sql_reparsed");
    return predecessor;
  } finally { db.close(); }
}

function quoteGuard(predecessor) {
  const db = new DatabaseSync(":memory:");
  try {
    // Minimal referenced columns, no mock business implementation.
    db.exec(`
      CREATE TABLE crm_activity_automation_rules(
        tenant TEXT,id TEXT,draft_actions_json TEXT,trigger_kind TEXT,schedule_start_millis INTEGER,
        schedule_interval_seconds INTEGER,schedule_calendar_frequency INTEGER,omit_primary_task INTEGER,
        approval_mode TEXT,schedule_account_id TEXT,enabled INTEGER,PRIMARY KEY(tenant,id));
      CREATE TABLE crm_sales_quote_heads(tenant TEXT,quote_id TEXT,deal_id TEXT,revision INTEGER,version INTEGER,status TEXT,author TEXT);
      CREATE TABLE crm_sales_deal_records(tenant TEXT,id TEXT,account_id TEXT);
      CREATE TABLE crm_sales_quote_active_review_policy(tenant TEXT,rule_id TEXT,quote_id TEXT,quote_version INTEGER);
      INSERT INTO crm_sales_quote_heads VALUES('t','quote','deal',1,2,'submitted','author');
      INSERT INTO crm_sales_deal_records VALUES('t','deal','account');
    `);
    db.exec(predecessor.crm_activity_automation_quote_rule_insert);
    db.exec(predecessor.crm_activity_automation_quote_rule_update);
    const quote = {
      kind:"approve_quote", approve_quote:{account_id:"account",quote_id:"quote",quote_revision:1,quote_version:2},
      approval_policy:{mode:"single",first_approver:"reviewer"},priority:null,due_after_seconds:null
    };
    const task = {kind:"create_task",subject:"Dependent task"};
    const single = JSON.stringify([quote]);
    const composed = JSON.stringify([quote,task]);
    const insert = db.prepare("INSERT INTO crm_activity_automation_rules VALUES('t',?,?,'deal_created',1,0,0,1,'none','account',1)");
    const update = db.prepare("UPDATE crm_activity_automation_rules SET draft_actions_json=? WHERE tenant='t' AND id='prior'");
    const current = () => db.prepare("SELECT draft_actions_json FROM crm_activity_automation_rules WHERE tenant='t' AND id='prior'").get().draft_actions_json;
    // Actual historical regression: the old guard wrongly rejects a valid graph.
    insert.run("prior",single);
    assert.throws(()=>insert.run("composed",composed),/AUTOMATION_QUOTE_DEFINITION_INVALID/);
    assert.throws(()=>update.run(composed),/AUTOMATION_QUOTE_DEFINITION_INVALID/);
    assert.equal(current(),single);
    db.exec(migration("0119_wave10_quote_composed_rule_guard.sql"));
    assert.equal(current(),single,"migration preserves the existing row");
    update.run(composed);
    assert.equal(current(),composed);
    insert.run("composed",composed);
    // Fix cannot loosen the unique-quote, account, version or authority fence.
    const rejected = [
      {actions:[quote,quote],error:/AUTOMATION_QUOTE_DEFINITION_INVALID/},
      {actions:[{...quote,approve_quote:{...quote.approve_quote,account_id:"other"}},task],error:/AUTOMATION_QUOTE_DEFINITION_INVALID/},
      {actions:[{...quote,approve_quote:{...quote.approve_quote,quote_version:3}},task],error:/AUTOMATION_QUOTE_TARGET_STALE/},
      {actions:[{...quote,approval_policy:{mode:"single",first_approver:"author"}},task],error:/AUTOMATION_QUOTE_TARGET_STALE/},
    ];
    for (const {actions,error} of rejected) {
      const json = JSON.stringify(actions);
      assert.throws(()=>insert.run("invalid",json),error);
      assert.throws(()=>update.run(json),error);
      assert.equal(current(),composed);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM crm_activity_automation_rules").get().n,2);
  } finally {db.close();}
}

function purposeFence(predecessor) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE crm_purpose_contact_intents(tenant TEXT,id TEXT,party_id TEXT,account_id TEXT,contact_point_id TEXT,cadence_enrollment_id TEXT,publisher_identity TEXT,publisher_version INTEGER,assignee_identity TEXT,assignee_version INTEGER);
      CREATE TABLE crm_party_records(tenant TEXT,id TEXT,version INTEGER);
      CREATE TABLE crm_account_records(tenant TEXT,id TEXT,version INTEGER);
      CREATE TABLE crm_contact_point_records(tenant TEXT,id TEXT,party_id TEXT,version INTEGER,state TEXT);
      CREATE TABLE crm_consent_records(tenant TEXT,id TEXT,party_id TEXT,version INTEGER,state TEXT);
      CREATE TABLE crm_privacy_communication_restrictions(tenant TEXT,id TEXT,party_id TEXT,version INTEGER);
      CREATE TABLE crm_contact_preferences(tenant TEXT,party_id TEXT,channel TEXT,version INTEGER);
      CREATE TABLE crm_purpose_contact_effects(tenant TEXT,party_id TEXT,started_at INTEGER);
      CREATE TABLE crm_sales_cadence_enrollments(tenant TEXT,id TEXT,version INTEGER,operation_key TEXT,status TEXT);
      CREATE TABLE crm_sales_cadence_safety(tenant TEXT,id TEXT,allowed INTEGER,campaign_gate TEXT);
      CREATE TABLE crm_activity_automation_action_intents(tenant TEXT,run_seq INTEGER,effect_key TEXT,action_kind TEXT);
      CREATE TABLE crm_activity_automation_runs(tenant TEXT,seq INTEGER,rule_id TEXT,rule_version INTEGER,status TEXT,cancel_request_id TEXT,source_stale INTEGER);
      CREATE TABLE crm_activity_automation_rule_authority(tenant TEXT,rule_id TEXT,version INTEGER);
      CREATE TABLE crm_activity_automation_execution_version(tenant TEXT,rule_id TEXT,version INTEGER);
      CREATE TABLE crm_users(tenant_id TEXT,email TEXT,active INTEGER,role TEXT,version INTEGER);
      INSERT INTO crm_party_records VALUES('t','party',1);
      INSERT INTO crm_account_records VALUES('t','account',1);
      INSERT INTO crm_contact_point_records VALUES('t','contact','party',1,'{"valid_from_unix_nanos":1,"valid_until_unix_nanos":9000000000000000000}');
      INSERT INTO crm_consent_records VALUES('t','consent','party',1,'{"effective_from_unix_nanos":1,"expires_at_unix_nanos":9000000000000000000}');
      INSERT INTO crm_users VALUES('t','publisher',1,'admin',1),('t','assignee',1,'viewer',1);
      INSERT INTO crm_purpose_contact_intents VALUES('t','intent','party','account','contact',NULL,'publisher',1,'assignee',1);
    `);
    db.exec(predecessor.crm_purpose_contact_policy);
    // Check seconds and minutes within the same SQLite statement, not with
    // sleeps or wall-clock race between two reads.
    const read = () => db.prepare(`SELECT json_extract(revision,'$[7]') fence,
      unixepoch('now') seconds, unixepoch('now')/60 minute,
      json_extract(json_extract(revision,'$[3]'),'$[0][0]') consent_id,
      json_extract(json_extract(revision,'$[3]'),'$[0][1]') consent_version,
      json_extract(json_extract(revision,'$[3]'),'$[0][4]') withdrawn,
      json_extract(revision,'$[6]') recent,authority
      FROM crm_purpose_contact_policy WHERE tenant='t' AND id='intent'`).get();
    const old = read();
    assert.equal(old.fence,old.seconds,"historical SQL used a second fence");
    assert.notEqual(old.fence,old.minute,"historical mismatch with UTC-minute policy");
    db.exec(migration("0120_purpose_contact_minute_fence.sql"));
    const fixed = read();
    assert.equal(fixed.fence,fixed.minute);
    assert.equal(fixed.authority,1);
    assert.equal(fixed.consent_id,"consent","revision contains the original consent");
    assert.equal(fixed.consent_version,"1");
    assert.equal(fixed.withdrawn,null);
    assert.equal(fixed.recent,0);
    db.exec("UPDATE crm_consent_records SET version=2,state=json_set(state,'$.withdrawn_at_unix_nanos',1) WHERE id='consent'");
    const withdrawn = read();
    assert.equal(withdrawn.consent_id,"consent");
    assert.equal(withdrawn.consent_version,"2");
    assert.equal(withdrawn.withdrawn,1,"withdrawal flag remains immediate");
    db.exec("INSERT INTO crm_purpose_contact_effects VALUES('t','party',unixepoch('now'))");
    assert.equal(read().recent,1,"rolling start count remains in the revision");
    db.exec("UPDATE crm_users SET active=0 WHERE email='assignee'");
    assert.equal(read().authority,0,"revocation still fences authority");
  } finally {db.close();}
}

test("actual SQL migration chain and early Wave 10 regressions", async t => {
  const predecessor = replay();
  await t.test("0119 composed Quote insert/update: old rejection, corrected result, negative guards",()=>quoteGuard(predecessor));
  await t.test("0120 purpose contact UTC-minute fence and immediate withdrawal",()=>purposeFence(predecessor));
});
