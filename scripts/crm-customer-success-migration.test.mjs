import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const migrationDir = join(process.cwd(), "apps/cloudflare-crm/migrations");
const migrationNames = readdirSync(migrationDir)
  .filter(name => name.endsWith(".sql"))
  .sort();
const target = "0050_customer_success_health.sql";
const targetIndex = migrationNames.indexOf(target);
assert.notEqual(targetIndex, -1, "Customer Success migration must be part of the Cloudflare D1 ledger");
const readMigration = name => readFileSync(join(migrationDir, name), "utf8");
const apply = (database, names) => {
  for (const name of names) database.exec(readMigration(name));
};
const expectedTables = [
  "crm_customer_success_events",
  "crm_customer_success_health_snapshots",
  "crm_customer_success_milestones",
  "crm_customer_success_plans",
  "crm_customer_success_receipts",
];

test("Customer Success 0050 clean install and populated upgrade preserve existing CRM state", () => {
  const fresh = new DatabaseSync(":memory:");
  const upgrade = new DatabaseSync(":memory:");
  try {
    fresh.exec("PRAGMA foreign_keys=ON");
    apply(fresh, migrationNames);
    const freshTables = fresh.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_customer_success_%' ORDER BY name",
    ).all().map(row => String(row.name));
    assert.deepEqual(freshTables, [...expectedTables, "crm_customer_success_review_versions", "crm_customer_success_risk_evaluations", "crm_customer_success_risk_requests"], "fresh install must create the complete Customer Success schema");
    assert.deepEqual(fresh.prepare("PRAGMA foreign_key_check").all(), []);

    upgrade.exec("PRAGMA foreign_keys=ON");
    apply(upgrade, migrationNames.slice(0, targetIndex));
    upgrade.prepare("INSERT INTO crm_tenants(id,name) VALUES(?,?)").run("tenant-upgrade", "Upgrade tenant");
    upgrade.prepare("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)")
      .run("migration@example.test", "tenant-upgrade", "admin");
    const partyState = JSON.stringify({
      party_id: "migration-party",
      kind: "organization",
      display_name: "Preserved migration Party",
      created_at_unix_nanos: 10,
      updated_at_unix_nanos: 10,
      version: 1,
    });
    upgrade.prepare(
      "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(
      "tenant-upgrade", "migration-party", partyState, 1,
      "migration-party-create", "a".repeat(64), "migration-party-request",
      "migration@example.test", "Preserved migration Party",
    );
    const partyBefore = upgrade.prepare(
      "SELECT state,version,actor,search_name FROM crm_party_records WHERE tenant=? AND id=?",
    ).get("tenant-upgrade", "migration-party");
    assert.ok(partyBefore);
    const receiptsBefore = Number(upgrade.prepare(
      "SELECT COUNT(*) AS n FROM crm_party_receipts WHERE tenant=?",
    ).get("tenant-upgrade")?.n ?? 0);
    const auditsBefore = Number(upgrade.prepare(
      "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",
    ).get("tenant-upgrade")?.n ?? 0);

    upgrade.exec(readMigration(target));
    const partyAfter = upgrade.prepare(
      "SELECT state,version,actor,search_name FROM crm_party_records WHERE tenant=? AND id=?",
    ).get("tenant-upgrade", "migration-party");
    assert.deepEqual(partyAfter, partyBefore, "0050 must preserve pre-existing Party business state");
    assert.equal(Number(upgrade.prepare(
      "SELECT COUNT(*) AS n FROM crm_party_receipts WHERE tenant=?",
    ).get("tenant-upgrade")?.n ?? 0), receiptsBefore, "0050 must preserve prior owner receipts");
    assert.equal(Number(upgrade.prepare(
      "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=?",
    ).get("tenant-upgrade")?.n ?? 0), auditsBefore, "0050 must preserve prior audit history");
    const upgradedTables = upgrade.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_customer_success_%' ORDER BY name",
    ).all().map(row => String(row.name));
    assert.deepEqual(upgradedTables, expectedTables);
    assert.deepEqual(upgrade.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    fresh.close();
    upgrade.close();
  }
});

test("Customer Success 0057 populated upgrade preserves snapshots and enforces review and crossing history", () => {
  const db = new DatabaseSync(":memory:");
  const target = "0057_customer_success_reviews.sql";
  const index = migrationNames.indexOf(target);
  assert.notEqual(index, -1);
  try {
    db.exec("PRAGMA foreign_keys=ON");
    apply(db, migrationNames.slice(0, index));
    const tenant = "tenant-reviews";
    const actor = "review-owner@example.test";
    db.prepare("INSERT INTO crm_tenants(id,name) VALUES(?,?)").run(tenant, "Review tenant");
    db.prepare("INSERT INTO crm_tenants(id,name) VALUES(?,?)").run("other-tenant", "Other tenant");
    db.prepare("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)").run(actor, tenant, "admin");
    const insertHealth = db.prepare(`INSERT INTO crm_customer_success_health_snapshots
      (tenant,id,account_id,plan_id,rubric_version,status,score,band,healthy_threshold,watch_threshold,inputs,state,version,created_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,?,NULL,'cs-health-v1','complete',?,?,75,50,?,?,1,?,?,?,?,?)`);
    for (const [id,score,at] of [["health-good",90,100],["health-low",30,200],["health-still-low",25,300],["health-recovered",80,400],["health-low-again",20,500]]) {
      const band = score >= 75 ? "healthy" : "at_risk";
      const inputs = JSON.stringify({account:{account_id:"account-1",version:1}});
      const state = JSON.stringify({snapshot_id:id,account_id:"account-1",plan_id:null,rubric_version:"cs-health-v1",status:"complete",score,band,healthy_threshold:75,watch_threshold:50,version:1,created_at_unix_nanos:at});
      insertHealth.run(tenant,id,"account-1",score,band,inputs,state,at,`seed-${id}`,"a".repeat(64),`request-${id}`,actor);
    }
    const before = Object.fromEntries(["crm_customer_success_health_snapshots","crm_customer_success_receipts","crm_audit"].map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
    db.exec(readMigration(target));
    for (const [table,rows] of Object.entries(before)) {
      assert.deepEqual(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),rows);
    }
    const version = db.prepare(`INSERT INTO crm_customer_success_review_versions
      (tenant,kind,id,account_id,account_version,version,state,occurred_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,?,?,1,?,?,?,?,?,?,?)`);
    const save = (kind,id,account,v,state,key=`version-${kind}-${v}`,scope=tenant) =>
      version.run(scope,kind,id,account,v,JSON.stringify({account_id:account,account_version:1,version:v,...state}),1000+v,key,"b".repeat(64),`request-${key}`,actor);
    save("stakeholder_map","account-1","account-1",1,{stakeholders:[{party_id:"party-1",role:"champion"}]});
    save("stakeholder_map","account-1","account-1",2,{stakeholders:[]});
    assert.throws(()=>save("stakeholder_map","account-1","account-1",4,{stakeholders:[]}),/VERSION_CONFLICT/);
    assert.throws(()=>db.exec("DELETE FROM crm_customer_success_review_versions"),/IMMUTABLE/);
    assert.throws(()=>db.exec("UPDATE crm_customer_success_review_versions SET actor='other'"),/IMMUTABLE/);
    save("customer_review","review-1","account-1",1,{review_id:"review-1",kind:"business_review",agenda:"Original"});
    save("customer_review","review-1","account-1",2,{review_id:"review-1",kind:"business_review",agenda:"Revised"});
    assert.throws(()=>save("customer_review","review-1","account-2",3,{review_id:"review-1",kind:"business_review"}),/CONTEXT_CONFLICT/);
    assert.throws(()=>save("customer_review","review-1","account-1",3,{review_id:"review-1",kind:"touch_plan"}),/CONTEXT_CONFLICT/);
    save("risk_playbook","playbook-1","account-1",1,{playbook_id:"playbook-1",score_at_or_below:40,approved_by:actor});
    assert.throws(()=>save("risk_playbook","playbook-1","account-1",2,{playbook_id:"playbook-1",score_at_or_below:40,approved_by:"unapproved"}),/CHECK/);
    const insertEvaluation = db.prepare(`INSERT INTO crm_customer_success_risk_evaluations
      (tenant,account_id,playbook_id,playbook_version,snapshot_id,previous_snapshot_id,decision,task_id,state,idem_key,idem_digest,request_id,actor,occurred_at)
      VALUES(?,'account-1','playbook-1',1,?,?,?,?,?,?,?,?,?,2000)`);
    const evaluate = (snapshot,prior,score,decision,task,scope=tenant) => {
      const state = JSON.stringify({account_id:"account-1",playbook_id:"playbook-1",playbook_version:1,snapshot_id:snapshot,previous_snapshot_id:prior,snapshot_score:score,score_at_or_below:40,decision,task_id:task});
      return insertEvaluation.run(scope,snapshot,prior,decision,task,state,`evaluation-${snapshot}`,"c".repeat(64),`request-${snapshot}`,actor);
    };
    evaluate("health-low","health-good",30,"threshold_crossed","task-crossing-1");
    const bindReplay=db.prepare("INSERT INTO crm_customer_success_risk_requests(tenant,idem_key,idem_digest,playbook_id,playbook_version,snapshot_id,request_id,actor) VALUES(?,?,?,'playbook-1',1,?,?,?)");
    bindReplay.run(tenant,"repeat-key","d".repeat(64),"health-low","repeat-request",actor);
    assert.throws(()=>bindReplay.run(tenant,"evaluation-health-low","d".repeat(64),"health-low","repeat-request",actor),/IDEMPOTENCY_CONFLICT/);
    assert.throws(()=>bindReplay.run("other-tenant","repeat-key","d".repeat(64),"health-low","repeat-request",actor),/FOREIGN KEY/);
    assert.throws(()=>db.exec("DELETE FROM crm_customer_success_risk_requests"),/IMMUTABLE/);
    assert.throws(()=>evaluate("health-low","health-good",30,"threshold_crossed","task-crossing-1"),/UNIQUE/);
    assert.throws(()=>evaluate("health-still-low","health-good",25,"threshold_crossed","task-incorrect"),/PREDECESSOR_CONFLICT/);
    assert.throws(()=>evaluate("health-still-low","health-low",25,"threshold_crossed","task-incorrect"),/DECISION_INVALID/);
    evaluate("health-still-low","health-low",25,"already_at_risk",null);
    evaluate("health-recovered","health-still-low",80,"below_threshold",null);
    evaluate("health-low-again","health-recovered",20,"threshold_crossed","task-crossing-2");
    assert.throws(()=>evaluate("health-low","health-good",30,"threshold_crossed","task-crossing-1","other-tenant"),/CONTEXT_CONFLICT/);
    const confirm = db.prepare("UPDATE crm_customer_success_risk_evaluations SET task_version=1 WHERE tenant=? AND task_id=?");
    assert.equal(confirm.run(tenant,"task-crossing-1").changes,1);
    assert.throws(()=>confirm.run(tenant,"task-crossing-1"),/IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_customer_success_risk_evaluations"),/IMMUTABLE/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_customer_success_risk_evaluations WHERE task_id IS NOT NULL").get().n,2);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally {
    db.close();
  }
});
