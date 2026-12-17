import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const migrationDir = join(process.cwd(), "apps/cloudflare-crm/migrations");
const migrationNames = readdirSync(migrationDir).filter(name => name.endsWith(".sql")).sort();
const target = "0082_telegram_media_metadata.sql";
const targetIndex = migrationNames.indexOf(target);
assert.notEqual(targetIndex, -1, "Communications migration 0082 must be in the canonical D1 ledger");
const readMigration = name => readFileSync(join(migrationDir, name), "utf8");
const apply = (database, names) => {
  for (const name of names) database.exec(readMigration(name));
};

const emailTables = [
  "crm_email_account_grants",
  "crm_email_accounts",
  "crm_email_drafts",
  "crm_email_mutation_receipts",
  "crm_email_observation_references",
  "crm_email_observations",
  "crm_email_read_marks",
];

const latestEmailTables = [...emailTables, "crm_email_draft_revisions"].sort();
const revisionMigration = "0089_external_channel_exchange.sql";

const seedPriorState = database => {
  database.prepare("INSERT INTO crm_tenants(id,name) VALUES(?,?)")
    .run("tenant-upgrade", "Communications migration tenant");
  database.prepare("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)")
    .run("migration-owner@example.test", "tenant-upgrade", "admin");
  const partyState = JSON.stringify({
    party_id: "migration-party",
    kind: "organization",
    display_name: "Preserved Communications migration Party",
    created_at_unix_nanos: 10,
    updated_at_unix_nanos: 10,
    version: 1,
  });
  database.prepare(
    "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?)",
  ).run(
    "tenant-upgrade", "migration-party", partyState, 1,
    "migration-party-create", "a".repeat(64), "migration-party-request",
    "migration-owner@example.test", "Preserved Communications migration Party",
  );
  database.prepare(
    "INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor) VALUES(?,?,?,?,?,?,?)",
  ).run(
    "migration-audit", "tenant-upgrade", "migration.seed", "migration-party",
    "2026-12-01T00:00:00Z", "migration-audit-request", "migration-owner@example.test",
  );
};

const snapshot = database => Object.fromEntries(
  ["crm_tenants", "crm_users", "crm_party_records", "crm_audit"].map(table => [
    table, database.prepare("SELECT * FROM " + table + " ORDER BY rowid").all(),
  ]),
);

const insertEmailAccount = database => {
  database.prepare(
    "INSERT INTO crm_email_accounts(tenant,account_id,owner_identity,address,mode,version,created_at,actor_identity,request_id,idempotency_key,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "tenant-upgrade", "email-account", "migration-owner@example.test",
    "migration@example.test", "personal", 1, 100,
    "migration-owner@example.test", "email-account-request",
    "email-account-key", "b".repeat(64),
  );
};

const insertObservation = (database, { messageKey, sourceKey, references, occurredAt }) => {
  database.prepare(
    "INSERT INTO crm_email_observations(tenant,account_id,message_key,source_key,direction,occurred_at,observed_at,reference_keys,ciphertext,nonce,key_version) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "tenant-upgrade", "email-account", messageKey, sourceKey, "inbound",
    occurredAt, occurredAt, JSON.stringify(references),
    Buffer.alloc(16, 7), Buffer.alloc(12, 9), 1,
  );
};

test("0082 clean install and populated upgrade preserve prior CRM state and build exact Email thread edges", () => {
  const fresh = new DatabaseSync(":memory:");
  const upgrade = new DatabaseSync(":memory:");
  try {
    fresh.exec("PRAGMA foreign_keys=ON");
    apply(fresh, migrationNames);
    const freshTables = fresh.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_email_%' ORDER BY name",
    ).all().map(row => String(row.name));
    assert.deepEqual(freshTables, latestEmailTables, "fresh install creates the complete local Email schema");
    assert.deepEqual(fresh.prepare("PRAGMA foreign_key_check").all(), []);

    upgrade.exec("PRAGMA foreign_keys=ON");
    apply(upgrade, migrationNames.slice(0, targetIndex));
    seedPriorState(upgrade);
    const before = snapshot(upgrade);
    upgrade.exec(readMigration(target));
    assert.deepEqual(snapshot(upgrade), before,
      "0082 adds Communications storage without rewriting existing Party, tenant, user or audit history");

    const upgradedTables = upgrade.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_email_%' ORDER BY name",
    ).all().map(row => String(row.name));
    assert.deepEqual(upgradedTables, emailTables, "0082 retains its original exact schema");
    insertEmailAccount(upgrade);

    const parentKey = "a".repeat(64);
    const childKey = "b".repeat(64);
    // Child arrives first. The exact missing-parent edge is retained and
    // becomes resolvable when the parent observation is later committed.
    insertObservation(upgrade, {
      messageKey: childKey, sourceKey: "d".repeat(64), references: [parentKey], occurredAt: 200,
    });
    insertObservation(upgrade, {
      messageKey: parentKey, sourceKey: "c".repeat(64), references: [], occurredAt: 100,
    });
    assert.deepEqual(upgrade.prepare(
      "SELECT referenced_message_key,message_key FROM crm_email_observation_references WHERE tenant=? AND account_id=? ORDER BY referenced_message_key,message_key",
    ).all("tenant-upgrade", "email-account").map(row => ({
      referenced_message_key: String(row.referenced_message_key),
      message_key: String(row.message_key),
    })), [{
      referenced_message_key: parentKey,
      message_key: childKey,
    }], "the trigger projects only exact mailbox-scoped RFC reference edges");

    assert.throws(() => upgrade.prepare(
      "INSERT INTO crm_email_observation_references(tenant,account_id,referenced_message_key,message_key) VALUES(?,?,?,?)",
    ).run("tenant-upgrade", "email-account", "e".repeat(64), childKey),
    /COMMUNICATIONS_EMAIL_REFERENCE_PROJECTION_INVALID/);
    assert.throws(() => upgrade.prepare(
      "UPDATE crm_email_observation_references SET referenced_message_key=? WHERE tenant=? AND account_id=? AND message_key=?",
    ).run("e".repeat(64), "tenant-upgrade", "email-account", childKey),
    /COMMUNICATIONS_EMAIL_REFERENCE_PROJECTION_IMMUTABLE/);
    assert.throws(() => upgrade.prepare(
      "DELETE FROM crm_email_observation_references WHERE tenant=? AND account_id=? AND message_key=?",
    ).run("tenant-upgrade", "email-account", childKey),
    /COMMUNICATIONS_EMAIL_REFERENCE_PROJECTION_IMMUTABLE/);

    const mark = upgrade.prepare(
      "INSERT INTO crm_email_read_marks(tenant,account_id,message_key,actor_identity,idempotency_key,payload_digest,request_id) VALUES(?,?,?,?,?,?,?)",
    );
    assert.throws(() => mark.run("tenant-upgrade", "email-account", childKey,
      "other@example.test", "foreign-read", "f".repeat(64), "foreign-read-request"),
    /COMMUNICATIONS_EMAIL_READ_SCOPE_INVALID/);
    mark.run("tenant-upgrade", "email-account", childKey,
      "migration-owner@example.test", "local-read", "f".repeat(64), "local-read-request");
    const saved = upgrade.prepare(
      "SELECT resource_id,resource_version,original_request_id FROM crm_email_mutation_receipts WHERE tenant=? AND idempotency_key=?",
    ).get("tenant-upgrade", "local-read");
    assert.equal(saved.resource_id, childKey);
    assert.equal(saved.resource_version, 1);
    assert.equal(saved.original_request_id, "local-read-request");
    assert.equal(upgrade.prepare("SELECT count(*) AS n FROM crm_audit WHERE action='communications.email.observation.read' AND request_id=?")
      .get("local-read-request").n, 1);
    assert.throws(() => upgrade.prepare("UPDATE crm_email_read_marks SET request_id=?").run("forged"),
      /COMMUNICATIONS_EMAIL_READ_MARK_IMMUTABLE/);
    assert.throws(() => upgrade.prepare("DELETE FROM crm_email_read_marks").run(),
      /COMMUNICATIONS_EMAIL_READ_MARK_IMMUTABLE/);
    assert.deepEqual(fresh.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual(upgrade.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    fresh.close();
    upgrade.close();
  }
});

test("0089 preserves populated Email history and adds versioned draft editing and discard", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    const revisionIndex = migrationNames.indexOf(revisionMigration);
    assert.ok(revisionIndex > targetIndex);
    apply(database, migrationNames.slice(0, revisionIndex));
    seedPriorState(database);
    insertEmailAccount(database);
    database.prepare(
      "INSERT INTO crm_email_drafts(tenant,account_id,draft_id,thread_id,ciphertext,nonce,key_version,created_at,actor_identity,request_id,idempotency_key,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run("tenant-upgrade", "email-account", "draft-1", "draft-1",
      Buffer.alloc(16, 7), Buffer.alloc(12, 9), 1, 100,
      "migration-owner@example.test", "draft-create-request", "draft-create-key", "c".repeat(64));
    const historicalTables = [...emailTables, "crm_audit", "crm_tenants", "crm_users", "crm_party_records"];
    const readHistory = () => Object.fromEntries(historicalTables.map(table => [
      table, database.prepare("SELECT * FROM " + table + " ORDER BY rowid").all(),
    ]));
    const before = readHistory();
    database.exec(readMigration(revisionMigration));
    assert.deepEqual(readHistory(), before, "0089 must not rewrite existing encrypted drafts, receipts or audit");
    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_email_%' ORDER BY name",
    ).all().map(row => String(row.name));
    assert.deepEqual(tables, latestEmailTables);
    const current = () => database.prepare(
      "SELECT version,hex(ciphertext) AS ciphertext,updated_at FROM crm_email_current_drafts WHERE tenant='tenant-upgrade' AND account_id='email-account' AND draft_id='draft-1'",
    ).get();
    assert.deepEqual({...current()}, {version: 1, ciphertext: "07".repeat(16), updated_at: 100});
    const append = database.prepare(
      "INSERT INTO crm_email_draft_revisions(tenant,account_id,draft_id,version,operation,ciphertext,nonce,key_version,changed_at,actor_identity,request_id,idempotency_key,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    );
    const revise = (version, operation, ciphertext, nonce, keyVersion, time, request, key) =>
      append.run("tenant-upgrade", "email-account", "draft-1", version, operation, ciphertext, nonce,
        keyVersion, time, "migration-owner@example.test", request, key, "d".repeat(64));
    assert.throws(() => revise(3, "draft.update", Buffer.alloc(16, 8), Buffer.alloc(12, 10), 1, 200,
      "draft-stale-request", "draft-stale-key"), /COMMUNICATIONS_EMAIL_DRAFT_REVISION_FENCE/);
    revise(2, "draft.update", Buffer.alloc(16, 8), Buffer.alloc(12, 10), 1, 200,
      "draft-update-request", "draft-update-key");
    assert.deepEqual({...current()}, {version: 2, ciphertext: "08".repeat(16), updated_at: 200});
    revise(3, "draft.discard", null, null, null, 300, "draft-discard-request", "draft-discard-key");
    assert.equal(current(), undefined);
    assert.throws(() => revise(4, "draft.update", Buffer.alloc(16, 9), Buffer.alloc(12, 11), 1, 400,
      "draft-reopen-request", "draft-reopen-key"), /COMMUNICATIONS_EMAIL_DRAFT_REVISION_FENCE/);
    assert.deepEqual(database.prepare(
      "SELECT operation,resource_version FROM crm_email_all_mutation_receipts WHERE resource_id='draft-1' ORDER BY resource_version",
    ).all().map(row => ({...row})), [
      {operation: "draft.create", resource_version: 1},
      {operation: "draft.update", resource_version: 2},
      {operation: "draft.discard", resource_version: 3},
    ]);
    assert.deepEqual(database.prepare("SELECT * FROM crm_email_drafts ORDER BY rowid").all(),
      before.crm_email_drafts, "the original encrypted draft stays immutable");
    assert.equal(database.prepare(
      "SELECT count(*) AS n FROM crm_audit WHERE request_id IN ('draft-update-request','draft-discard-request')",
    ).get().n, 2);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
  }
});

test("common Inbox uses the exact bounded source page and authorization fence SQL", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    apply(database, migrationNames);
    seedPriorState(database);
    insertEmailAccount(database);
    database.prepare(
      "INSERT INTO crm_email_drafts(tenant,account_id,draft_id,thread_id,ciphertext,nonce,key_version,created_at,actor_identity,request_id,idempotency_key,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run("tenant-upgrade", "email-account", "draft-1", "draft-1",
      Buffer.alloc(16, 7), Buffer.alloc(12, 9), 1, 100,
      "migration-owner@example.test", "search-draft-request", "search-draft-key", "c".repeat(64));
    const messageKey = "a".repeat(64);
    insertObservation(database, {
      messageKey, sourceKey: "b".repeat(64), references: [], occurredAt: 200,
    });
    // These are the same SQL resources compiled into the Worker, not copies.
    const sqlRoot = join(process.cwd(), "apps/cloudflare-crm/rust-party/src/telegram_inbox");
    const query = name => readFileSync(join(sqlRoot, name), "utf8");
    const candidates = query("content_candidates.sql");
    const pageSql = query("content_page.sql");
    // Workerd v1.20261118.1 configures SQLITE_LIMIT_COMPOUND_SELECT=5.
    // These named channel CTEs must remain independent compound SELECTs.
    const compound = (source, name, terms) => {
      const match = source.match(new RegExp("\\b" + name + "(?:\\([^\\n]*\\))? AS \\(\\n([\\s\\S]*?)\\n\\)"));
      assert.ok(match, "missing bounded CTE: " + name);
      assert.equal(1 + match[1].split("\n").filter(line => line.trim() === "UNION ALL").length, terms, name);
      assert.ok(terms <= 5, "Workerd compound SELECT limit: " + name);
    };
    for (const channel of ["telegram", "email", "web_chat", "phone"]) {
      compound(candidates, channel + "_candidates", 2);
      compound(pageSql, channel + "_payloads", 2);
    }
    compound(candidates, "candidates", 4);
    compound(pageSql, "payloads", 4);
    const page = database.prepare(candidates + pageSql);
    const fence = database.prepare(candidates + query("content_fence.sql"));
    const identity = {"?1": "tenant-upgrade", "?2": "migration-owner@example.test", "?3": null};
    const read = (scope, time = null, key = null, limit = 25) =>
      page.all({...scope, "?4": time, "?5": key, "?6": limit});
    const rows = read(identity);
    assert.deepEqual(rows.map(row => [row.kind, row.record_id, row.version, row.sort_at]), [
      ["observation", messageKey, "1", "200"],
      ["email", "draft-1", "1", "100"],
    ]);
    for (const row of rows) {
      assert.deepEqual(Buffer.from(row.ciphertext), Buffer.alloc(16, 7));
      assert.deepEqual(Buffer.from(row.nonce), Buffer.alloc(12, 9));
      assert.equal(row.key_version, 1);
      assert.equal(row.correlated_record_id, null);
      assert.equal(row.correlated_ciphertext, null);
      assert.equal(row.correlated_nonce, null);
      assert.equal(row.correlated_key_version, null);
    }
    assert.equal(rows[0].direction, "inbound");
    assert.equal(rows[1].thread_id, "draft-1");
    assert.equal(rows[1].actor_identity, identity["?2"]);
    const first = read(identity, null, null, 1);
    assert.equal(first.length, 1);
    assert.deepEqual(read(identity, first[0].sort_at, first[0].sort_id, 1).map(row => row.record_id), ["draft-1"]);
    assert.deepEqual(read({...identity, "?2": "other@example.test"}), []);
    assert.deepEqual(read({...identity, "?1": "other-tenant"}), []);
    assert.deepEqual(read({...identity, "?3": "migration-party"}), []);
    const keys = JSON.stringify(rows.map(row => row.sort_id));
    const versions = scope => fence.all({...scope, "?4": keys}).map(row => [row.sort_id, row.version]).sort();
    assert.deepEqual(versions(identity), [["email:draft-1", "1"], ["observation:" + messageKey, "1"]]);
    assert.deepEqual(versions({...identity, "?2": "other@example.test"}), []);
    const beforeTotal = database.prepare("SELECT total_changes() AS n").get().n;
    database.prepare(
      "INSERT INTO crm_email_draft_revisions(tenant,account_id,draft_id,version,operation,ciphertext,nonce,key_version,changed_at,actor_identity,request_id,idempotency_key,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ).run("tenant-upgrade", "email-account", "draft-1", 2, "draft.update",
      Buffer.alloc(16, 8), Buffer.alloc(12, 10), 1, 300, identity["?2"],
      "search-update-request", "search-update-key", "d".repeat(64));
    // D1 reports total_changes() delta, including atomic receipt/audit triggers.
    assert.equal(database.prepare("SELECT changes() AS n").get().n, 1);
    assert.ok(database.prepare("SELECT total_changes() AS n").get().n - beforeTotal > 1);
    assert.deepEqual(versions(identity), [["email:draft-1", "2"], ["observation:" + messageKey, "1"]]);
    assert.deepEqual(Buffer.from(read(identity)[1].ciphertext), Buffer.alloc(16, 8));
    database.prepare(
      "INSERT INTO crm_email_draft_revisions(tenant,account_id,draft_id,version,operation,changed_at,actor_identity,request_id,idempotency_key,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?)",
    ).run("tenant-upgrade", "email-account", "draft-1", 3, "draft.discard",
      400, identity["?2"], "search-discard-request", "search-discard-key", "e".repeat(64));
    assert.deepEqual(read(identity).map(row => row.kind), ["observation"]);
    assert.deepEqual(versions(identity), [["observation:" + messageKey, "1"]]);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
  }
});


test("combined Automation receipt projections respect the D1 five-term compound SELECT limit", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys=ON");
    apply(database, migrationNames);
    for (const [name, expectedTerms] of [
      ["crm_sales_automation_owner_receipts", 4],
      ["crm_order_automation_owner_receipts", 1],
      ["crm_activity_automation_document_contact_receipts", 5],
      ["crm_activity_automation_owner_receipts", 5],
    ]) {
      const row = database.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name=?").get(name);
      assert.ok(row, name);
      // These owner views have flat top-level UNION ALL branches. Node SQLite
      // permits 500 terms; D1 permits five, so assert the deployed shape too.
      const terms = 1 + [...row.sql.matchAll(/^[ \t]*UNION ALL[ \t]*$/gim)].length;
      assert.equal(terms, expectedTerms, name);
      assert.ok(terms <= 5, name + " exceeds D1 compound SELECT limit");
      assert.deepEqual(database.prepare("SELECT tenant,key,digest,state,original_request_id,resource_id,resource_version FROM " + name).all(), []);
    }
  } finally {
    database.close();
  }
});

test("Web Chat Workflow rule guards retain each validation group on insert and update", () => {
  const database = new DatabaseSync(":memory:");
  try {
    // Exercise the exact migration triggers in isolation; full D1 migration
    // and signed owner behavior remain mandatory in the workerd gate.
    database.exec(`CREATE TABLE crm_activity_automation_rules(
      draft_actions_json TEXT, trigger_kind TEXT, schedule_start_millis INTEGER,
      omit_primary_task INTEGER, schedule_interval_seconds INTEGER,
      schedule_calendar_frequency INTEGER, schedule_account_id TEXT)`);
    const migration = readMigration("0118_wave10_cadence_workflow.sql");
    for (const suffix of ["insert", "update"]) {
      const name = "crm_activity_automation_web_chat_rule_" + suffix;
      const start = migration.indexOf("CREATE TRIGGER " + name + "\n");
      const end = migration.indexOf("\nEND;", start);
      assert.ok(start >= 0 && end > start, name);
      database.exec(migration.slice(start, end + 5));
    }
    const node = {
      key: "send", kind: "send_web_chat", depends_on: [],
      send_web_chat: {account_id: "account", party_id: "party",
        contact_point_id: "contact", thread_id: "thread", employee_identity: "owner@example.test",
        template_id: "template", thread_version: 1, source_version: 1, grant_version: 1,
        membership_version: 1, template_version: 1},
    };
    const insert = database.prepare("INSERT INTO crm_activity_automation_rules VALUES(?,?,?,?,?,?,?)");
    const update = database.prepare("UPDATE crm_activity_automation_rules SET draft_actions_json=?,trigger_kind=?,schedule_start_millis=?,omit_primary_task=?,schedule_interval_seconds=?,schedule_calendar_frequency=?,schedule_account_id=?");
    const values = (nodes, overrides = {}) => {
      const schedule = {trigger: "deal_created", start: 1, omit: 1, interval: 0, calendar: 0, account: "account", ...overrides};
      return [JSON.stringify(nodes), schedule.trigger, schedule.start, schedule.omit, schedule.interval, schedule.calendar, schedule.account];
    };
    const baseline = values([node]);
    insert.run(...baseline);
    update.run(...baseline);
    const bad = [
      values([{...node, kind: "create_task"}]),
      values([node], {start: 0}),
      values([node], {omit: 0}),
      values([node], {interval: 1}),
      values([node], {account: "wrong"}),
      values([{...node, send_web_chat: {...node.send_web_chat, party_id: ""}}]),
      values([{...node, send_web_chat: {...node.send_web_chat, employee_identity: "service:crm-automation"}}]),
      values([{...node, send_web_chat: {...node.send_web_chat, grant_version: 0}}]),
      values([{...node, subject: "not a Task"}]),
      values([{...node, wait_for_completion: true}]),
      values([node, {key: "later", kind: "create_task"}]),
      values([{key: "prior", kind: "create_task"}, {...node, depends_on: ["wrong"]}]),
    ];
    for (const args of bad) {
      assert.throws(() => insert.run(...args), /AUTOMATION_WEB_CHAT_RULE_INVALID/);
      assert.throws(() => update.run(...args), /AUTOMATION_WEB_CHAT_RULE_INVALID/);
    }
    const withDependency = values([{key: "prior", kind: "create_task"}, {...node, depends_on: ["prior"]}]);
    update.run(...withDependency);
    assert.equal(database.prepare("SELECT count(*) AS n FROM crm_activity_automation_rules").get().n, 1);
  } finally {
    database.close();
  }
});

test("scheduled typed owner claims compare exact object fields independent of JSON key order", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`CREATE TABLE crm_activity_automation_rule_versions(
      tenant TEXT, rule_id TEXT, version INTEGER, state TEXT);
      CREATE TABLE crm_activity_automation_runs(
      tenant TEXT, rule_id TEXT, rule_version INTEGER, source_schedule_millis INTEGER,
      manual_initiator_version INTEGER, omit_primary_task INTEGER, task_id TEXT,
      task_intent TEXT, graph_task_intents_json TEXT)`);
    const migration = readMigration("0118_wave10_cadence_workflow.sql");
    const cases = [
      {field: "change_cadence", kind: "change_cadence", subject: "ChangeCadenceEnrollment",
        target: {account_id: "account", enrollment_id: "enrollment", enrollment_version: 2, command: "pause"},
        versionField: "enrollment_version", resource: "enrollment", expected: 2},
      {field: "create_document", kind: "create_document", subject: "CreateDocument",
        target: {account_id: "account", template_id: "template", template_revision: 1, source_id: "source", source_version: 2},
        versionField: "template_revision", resource: "effect", expected: 0},
      ...[["issue_document", "IssueDocument"], ["cancel_document_draft", "CancelDocumentDraft"], ["void_document", "VoidDocument"]].map(([kind, subject]) => ({
        field: "change_document", kind, subject,
        target: {account_id: "account", document_id: "document", document_version: 3, original_receipt_key: "receipt-key", reason: "reason"},
        versionField: "document_version", resource: "document", expected: 3,
      })),
      {field: "queue_purpose_contact", kind: "queue_purpose_contact", subject: "QueuePurposeContact",
        target: {account_id: "account", party_id: "party", contact_point_id: "contact", purpose: "customer_support", subject: "subject", assignee_identity: "owner@example.test", assignee_version: 1},
        versionField: "assignee_version", resource: "effect", expected: 0},
      {field: "publish_outbound", kind: "publish_outbound", subject: "PublishOutbound",
        target: {account_id: "account", source_id: "source", party_id: "party", external_id_sha256: "a".repeat(64), party_version: 2, envelope_sha256: "b".repeat(64), contract_revision: 1},
        versionField: "party_version", resource: "effect", expected: 0},
      {field: "send_web_chat", kind: "send_web_chat", subject: "SendWebChat",
        target: {account_id: "account", party_id: "party", contact_point_id: "contact", thread_id: "thread", thread_version: 1, source_version: 1, grant_version: 1, employee_identity: "owner@example.test", membership_version: 1, template_id: "template", template_version: 1},
        versionField: "thread_version", resource: "effect", expected: 0},
    ];
    for (const field of new Set(cases.map(item => item.field))) {
      const name = "crm_activity_automation_" + field + "_claim_guard";
      const start = migration.indexOf("CREATE TRIGGER " + name + "\n");
      const end = migration.indexOf("\nEND;", start);
      assert.ok(start >= 0 && end > start, name);
      database.exec(migration.slice(start, end + 5));
    }
    const addRule = database.prepare("INSERT INTO crm_activity_automation_rule_versions VALUES(?,?,?,?)");
    const claim = database.prepare("INSERT INTO crm_activity_automation_runs VALUES(?,?,?,?,?,?,?,?,?)");
    for (const item of cases) {
      const {field, kind, subject, target, versionField, resource, expected} = item;
      const task = {account_id: "account", priority: 2, assignee_email: "owner@example.test"};
      addRule.run("tenant", kind, 1, JSON.stringify({
        trigger: "schedule_due", draft_actions_json: JSON.stringify([{kind, [field]: target}]),
      }));
      // serde_json::Value (without preserve_order) sorts map keys, whereas
      // serde derives serialize the rule target in Rust declaration order.
      const sorted = Object.fromEntries(Object.entries(target).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
      // Some typed declarations already happen to be alphabetical. Exercise
      // an alternate ordering for those too, without changing any field.
      const reordered = JSON.stringify(sorted) === JSON.stringify(target)
        ? Object.fromEntries(Object.entries(target).reverse()) : sorted;
      assert.notEqual(JSON.stringify(reordered), JSON.stringify(target), kind);
      const intent = {...task, id: "effect", resource_id: resource,
        expected_resource_version: expected, subject, [field]: reordered};
      const submit = graph => claim.run("tenant", kind, 1, 100, 0, 1, "primary", JSON.stringify(task), graph);
      submit(JSON.stringify([intent]));
      const { [versionField]: omitted, ...missing } = target;
      for (const bad of [
        {...target, [versionField]: target[versionField] + 1},
        {...target, [versionField]: String(target[versionField])},
        {...target, [versionField]: true},
        {...target, extra: "unexpected"},
        missing, null, [], "not an object",
      ]) {
        assert.throws(() => submit(JSON.stringify([{...intent, [field]: bad}])), /CLAIM_INVALID/, kind);
      }
      const duplicate = JSON.stringify([intent]).replace('"'+field+'":{', '"'+field+'":{"account_id":"account",');
      assert.notEqual(duplicate, JSON.stringify([intent]));
      assert.throws(() => submit(duplicate), /CLAIM_INVALID/, kind);
    }
    assert.equal(database.prepare("SELECT count(*) AS n FROM crm_activity_automation_runs").get().n, cases.length);
  } finally {
    database.close();
  }
});
