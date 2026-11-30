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
    assert.deepEqual(freshTables, expectedTables, "fresh install must create the complete Customer Success schema");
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
