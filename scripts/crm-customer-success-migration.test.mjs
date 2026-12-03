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
    assert.deepEqual(freshTables, ["crm_customer_success_events","crm_customer_success_health_snapshots","crm_customer_success_milestones","crm_customer_success_plans","crm_customer_success_receipts","crm_customer_success_renewal_receipts","crm_customer_success_renewal_records","crm_customer_success_renewal_versions","crm_customer_success_review_versions","crm_customer_success_risk_evaluations","crm_customer_success_risk_requests"], "fresh install must create the complete Customer Success schema");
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


test("Customer Success 0061 populated upgrade preserves plans, health, reviews and risk playbooks", () => {
  const db = new DatabaseSync(":memory:");
  const targetRenewal = "0061_customer_success_renewal_coordination.sql";
  assert.ok(migrationNames.includes(targetRenewal), "0061 must be part of the D1 migration ledger");
  const renewalPredecessors = migrationNames.filter(name => Number(name.slice(0,4)) <= 57);
  assert.equal(renewalPredecessors.length, 57, "0061 proof must use exactly frozen migrations 0001–0057");
  const tenant = "tenant-renewal-upgrade";
  const actor = "renewal-migration@example.test";
  const accountId = "account-renewal-upgrade";
  const planId = "plan-renewal-upgrade";
  const snapshotId = "health-renewal-upgrade";
  const reviewId = "review-renewal-upgrade";
  const playbookId = "playbook-renewal-upgrade";
  try {
    db.exec("PRAGMA foreign_keys=ON");
    apply(db, renewalPredecessors);
    db.prepare("INSERT INTO crm_tenants(id,name) VALUES(?,?)").run(tenant,"Renewal upgrade tenant");
    db.prepare("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)")
      .run(actor,tenant,"admin");

    const planState = {
      plan_id:planId,account_id:accountId,account_version:1,name:"Preserved renewal plan",
      desired_outcome:"Retain the customer",owner_identity:actor,status:"draft",
      renewal_date_epoch_days:20000,renewal_stage:"review",renewal_risk:"none",
      renewal_blockers:[],renewal_next_action:"Confirm the renewal",
      version:1,created_at_unix_nanos:100,updated_at_unix_nanos:100,
    };
    db.prepare(`INSERT INTO crm_customer_success_plans
      (tenant,id,account_id,account_version,name,desired_outcome,owner_identity,status,
       renewal_date_epoch_days,renewal_stage,renewal_risk,renewal_blockers,renewal_next_action,
       version,state,created_at,updated_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        tenant,planId,accountId,1,planState.name,planState.desired_outcome,actor,"draft",
        20000,"review","none","[]",planState.renewal_next_action,1,JSON.stringify(planState),
        100,100,"renewal-upgrade-plan-create","a".repeat(64),"renewal-upgrade-plan-create",actor,
      );

    const healthInputs = {account:{account_id:accountId,version:1},plan:{plan_id:planId}};
    const healthState = {
      snapshot_id:snapshotId,account_id:accountId,plan_id:planId,rubric_version:"cs-health-v1",
      status:"complete",score:80,band:"healthy",healthy_threshold:80,watch_threshold:60,
      version:1,created_at_unix_nanos:150,
    };
    db.prepare(`INSERT INTO crm_customer_success_health_snapshots
      (tenant,id,account_id,plan_id,rubric_version,status,score,band,healthy_threshold,
       watch_threshold,inputs,state,version,created_at,idem_key,idem_digest,request_id,actor)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        tenant,snapshotId,accountId,planId,"cs-health-v1","complete",80,"healthy",80,60,
        JSON.stringify(healthInputs),JSON.stringify(healthState),1,150,
        "renewal-upgrade-health","b".repeat(64),"renewal-upgrade-health",actor,
      );

    const reviewState = {
      review_id:reviewId,account_id:accountId,account_version:1,version:1,
      summary:"Preserved customer review",
    };
    db.prepare(`INSERT INTO crm_customer_success_review_versions
      (tenant,kind,id,account_id,account_version,version,state,occurred_at,idem_key,
       idem_digest,request_id,actor)
      VALUES(?,'customer_review',?,?,1,1,?,?,?,?,?,?)`).run(
        tenant,reviewId,accountId,JSON.stringify(reviewState),160,
        "renewal-upgrade-review","c".repeat(64),"renewal-upgrade-review",actor,
      );
    const playbookState = {
      playbook_id:playbookId,account_id:accountId,account_version:1,version:1,
      approved_by:actor,score_at_or_below:40,
    };
    db.prepare(`INSERT INTO crm_customer_success_review_versions
      (tenant,kind,id,account_id,account_version,version,state,occurred_at,idem_key,
       idem_digest,request_id,actor)
      VALUES(?,'risk_playbook',?,?,1,1,?,?,?,?,?,?)`).run(
        tenant,playbookId,accountId,JSON.stringify(playbookState),170,
        "renewal-upgrade-playbook","d".repeat(64),"renewal-upgrade-playbook",actor,
      );
    const riskState = {
      account_id:accountId,playbook_id:playbookId,playbook_version:1,
      snapshot_id:snapshotId,previous_snapshot_id:null,snapshot_score:80,
      score_at_or_below:40,decision:"below_threshold",task_id:null,
    };
    db.prepare(`INSERT INTO crm_customer_success_risk_evaluations
      (tenant,account_id,playbook_id,playbook_version,snapshot_id,previous_snapshot_id,
       decision,task_id,task_version,state,idem_key,idem_digest,request_id,actor,occurred_at)
      VALUES(?,?,?,?,?,NULL,'below_threshold',NULL,NULL,?,?,?,?,?,180)`).run(
        tenant,accountId,playbookId,1,snapshotId,JSON.stringify(riskState),
        "renewal-upgrade-risk","e".repeat(64),"renewal-upgrade-risk",actor,
      );

    const existingTables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'crm_customer_success_%' ORDER BY name",
    ).all().map(row=>String(row.name));
    const before = new Map(existingTables.map(name=>[
      name,db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all(),
    ]));
    const auditBefore = db.prepare("SELECT * FROM crm_audit ORDER BY rowid").all();

    db.exec(readMigration(targetRenewal));
    for (const name of existingTables) {
      assert.deepEqual(db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all(),before.get(name),
        `0061 must preserve existing ${name} rows byte-for-byte`);
    }
    assert.deepEqual(db.prepare("SELECT * FROM crm_audit ORDER BY rowid").all(),auditBefore,
      "adding the renewal owner must not rewrite prior audit history");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);

    const activePlanState = {...planState,status:"active",version:2,updated_at_unix_nanos:200};
    db.prepare(`UPDATE crm_customer_success_plans SET status='active',version=2,state=?,
      updated_at=200,idem_key=?,idem_digest=?,request_id=? WHERE tenant=? AND id=?`).run(
        JSON.stringify(activePlanState),"renewal-upgrade-plan-activate","f".repeat(64),
        "renewal-upgrade-plan-activate",tenant,planId,
      );

    const insertRecord = ({
      id,kind="renewal",sourceKind="manual",sourceId="manual-upgrade",sourceVersion=1,
      periodStart=19900,periodEnd=19950,dueDate=20000,decision="open",
      reason=null,evidence=null,supersedes=null,owner=actor,planVersion=2,
      idemKey="renewal-upgrade-create",requestId="renewal-upgrade-create",
      createdAt=300,updatedAt=300,version=1,
    }) => {
      const state = {
        record_id:id,plan_id:planId,account_id:accountId,account_version:1,
        plan_version:planVersion,opportunity_kind:kind,source_kind:sourceKind,
        source_id:sourceId,source_version:sourceVersion,period_start_epoch_day:periodStart,
        period_end_epoch_day:periodEnd,due_date_epoch_day:dueDate,owner_identity:owner,
        decision,next_action:"Review the renewal decision",reason,evidence,
        linked_deal_snapshot:null,supersedes_record_id:supersedes,version,
        created_at_unix_nanos:createdAt,updated_at_unix_nanos:updatedAt,
      };
      db.prepare(`INSERT INTO crm_customer_success_renewal_records
        (tenant,id,plan_id,account_id,account_version,plan_version,opportunity_kind,source_kind,
         source_id,source_version,period_start_epoch_day,period_end_epoch_day,due_date_epoch_day,
         owner_identity,decision,next_action,reason,evidence,linked_deal_id,linked_deal_version,
         linked_deal_status_snapshot,linked_deal_updated_at,supersedes_record_id,version,state,
         created_at,updated_at,idem_key,idem_digest,request_id,actor)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          tenant,id,planId,accountId,1,planVersion,kind,sourceKind,sourceId,sourceVersion,
          periodStart,periodEnd,dueDate,owner,decision,state.next_action,reason,evidence,
          null,null,null,null,supersedes,version,JSON.stringify(state),createdAt,updatedAt,
          idemKey,"1".repeat(64),requestId,actor,
        );
      return state;
    };

    const recordId = "renewal-" + "a".repeat(64);
    const recordState = insertRecord({
      id:recordId,sourceKind:"health_snapshot",sourceId:snapshotId,sourceVersion:1,
      idemKey:"renewal-upgrade-create",requestId:"renewal-upgrade-create",
    });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=?").get(tenant,recordId).n,1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_customer_success_renewal_receipts WHERE tenant=? AND resource_id=?").get(tenant,recordId).n,1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND action='customer_success.renewal.create'").get(tenant,recordId).n,1);

    // An alias receipt resolves a late/repeated signal to the original immutable version.
    db.prepare(`INSERT INTO crm_customer_success_renewal_receipts
      (tenant,key,digest,resource_kind,resource_id,version,state,original_request_id,created_at,actor)
      VALUES(?,? ,?,'renewal_coordination',?,1,?,?,400,?)`).run(
        tenant,"renewal-upgrade-alias","2".repeat(64),recordId,JSON.stringify(recordState),
        "renewal-upgrade-create",actor,
      );
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=?").get(tenant,recordId).n,1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_customer_success_renewal_receipts WHERE tenant=? AND resource_id=?").get(tenant,recordId).n,2);
    assert.throws(()=>db.prepare(`INSERT INTO crm_customer_success_receipts
      (tenant,key,digest,resource_kind,resource_id,version,state,original_request_id)
      VALUES(?,?,'3','plan',?,1,'{}','conflicting-request')`).run(
        tenant,"renewal-upgrade-alias", "some-plan",
      ),/IDEMPOTENCY_CONFLICT/);

    // Existing HealthSnapshot, CustomerReview and RiskEvaluation owners remain
    // valid typed sources for the new coordination owner.
    insertRecord({id:"renewal-"+"b".repeat(64),kind:"expansion",sourceKind:"customer_review",
      sourceId:reviewId,sourceVersion:1,dueDate:20002,idemKey:"renewal-review-source",
      requestId:"renewal-review-source"});
    insertRecord({id:"renewal-"+"c".repeat(64),kind:"expansion",sourceKind:"risk_evaluation",
      sourceId:playbookId+":"+snapshotId,sourceVersion:1,dueDate:20003,
      idemKey:"renewal-risk-source",requestId:"renewal-risk-source"});

    assert.throws(()=>insertRecord({id:"renewal-"+"d".repeat(64),sourceKind:"health_snapshot",
      sourceId:snapshotId,sourceVersion:1,idemKey:"renewal-duplicate-source",
      requestId:"renewal-duplicate-source"}),/UNIQUE/);
    assert.throws(()=>insertRecord({id:"renewal-"+"e".repeat(64),decision:"renewed",
      idemKey:"renewal-terminal-without-evidence",requestId:"renewal-terminal-without-evidence"}),/CHECK/);
    assert.throws(()=>insertRecord({id:"renewal-"+"f".repeat(64),decision:"expanded",
      idemKey:"renewal-wrong-kind",requestId:"renewal-wrong-kind"}),/CHECK/);

    const oldId = "renewal-" + "1".repeat(64);
    insertRecord({id:oldId,sourceId:"manual-signal-old",dueDate:20010,
      idemKey:"renewal-supersession-old",requestId:"renewal-supersession-old"});
    const newId = "renewal-" + "2".repeat(64);
    insertRecord({id:newId,sourceId:"manual-signal-new",dueDate:20011,supersedes:oldId,
      idemKey:"renewal-supersession-new",requestId:"renewal-supersession-new"});
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records WHERE tenant=? AND supersedes_record_id=?").get(tenant,oldId).n,1);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM crm_customer_success_renewal_records r
      WHERE r.tenant=? AND r.id=? AND NOT EXISTS(SELECT 1 FROM crm_customer_success_renewal_records child
      WHERE child.tenant=r.tenant AND child.supersedes_record_id=r.id)`).get(tenant,oldId).n,0);

    const updateState = {...recordState,decision:"proceed",next_action:"Schedule the renewal meeting",
      version:2,updated_at_unix_nanos:500};
    db.prepare(`UPDATE crm_customer_success_renewal_records SET decision='proceed',
      next_action=?,version=2,state=?,updated_at=500,idem_key=?,idem_digest=?,request_id=?
      WHERE tenant=? AND id=?`).run(
        updateState.next_action,JSON.stringify(updateState),"renewal-upgrade-update",
        "4".repeat(64),"renewal-upgrade-update",tenant,recordId,
      );
    assert.deepEqual(db.prepare("SELECT version,action FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=? ORDER BY version").all(tenant,recordId).map(row=>({...row})),
      [{version:1,action:"create"},{version:2,action:"update"}]);
    const partialLinkState = {...updateState,version:3,updated_at_unix_nanos:550,
      linked_deal_snapshot:{deal_id:"partial-deal",version:null,status:null,updated_at_unix_nanos:null}};
    assert.throws(()=>db.prepare(`UPDATE crm_customer_success_renewal_records SET linked_deal_id='partial-deal',
      version=3,state=?,updated_at=550,idem_key='renewal-partial-link',
      idem_digest=?,request_id='renewal-partial-link' WHERE tenant=? AND id=?`).run(
        JSON.stringify(partialLinkState),"7".repeat(64),tenant,recordId),/CHECK/);
    assert.equal(db.prepare("SELECT version FROM crm_customer_success_renewal_records WHERE tenant=? AND id=?").get(tenant,recordId).version,2);
    assert.throws(()=>db.exec("UPDATE crm_customer_success_renewal_versions SET state='{}'"),/HISTORY_IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_customer_success_renewal_receipts"),/RECEIPT_IMMUTABLE/);
    assert.throws(()=>db.exec("DELETE FROM crm_customer_success_renewal_records"),/IMMUTABLE/);

    const inactiveOwner = "inactive-renewal@example.test";
    db.prepare("INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,0)")
      .run(inactiveOwner,tenant,"viewer");
    assert.throws(()=>insertRecord({id:"renewal-"+"3".repeat(64),owner:inactiveOwner,
      idemKey:"renewal-inactive-owner",requestId:"renewal-inactive-owner"}),/OWNER_NOT_ACTIVE/);

    const planStateV3 = {...activePlanState,version:3,updated_at_unix_nanos:600};
    db.prepare(`UPDATE crm_customer_success_plans SET version=3,state=?,updated_at=600,
      idem_key=?,idem_digest=?,request_id=? WHERE tenant=? AND id=?`).run(
        JSON.stringify(planStateV3),"renewal-upgrade-plan-v3","5".repeat(64),
        "renewal-upgrade-plan-v3",tenant,planId,
      );
    assert.throws(()=>insertRecord({id:"renewal-"+"4".repeat(64),planVersion:2,
      idemKey:"renewal-stale-plan",requestId:"renewal-stale-plan"}),/PLAN_CONTEXT_STALE/);
    assert.throws(()=>db.prepare(`UPDATE crm_customer_success_renewal_records SET version=3,
      updated_at=700,idem_key='renewal-stale-plan-update',idem_digest=?,request_id='renewal-stale-plan-update'
      WHERE tenant=? AND id=?`).run("6".repeat(64),tenant,recordId),/PLAN_CONTEXT_STALE/);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  } finally {
    db.close();
  }
});
