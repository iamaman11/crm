import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  CustomerSuccessService,
  HealthSnapshotStatus,
  OnboardingMilestoneCommand,
  OnboardingMilestoneStatus,
  RenewalReadinessStatus,
  RenewalRisk,
  RenewalStage,
  SuccessPlanStatus,
} from "../../../../packages/client/gen/crm/customer_success/v2/customer_success_pb.js";
import {
  TaskPriority,
  TaskService,
  TaskStatus,
} from "../../../../packages/client/gen/crm/activities/v2/task_pb.js";
import {
  AccountService,
  AccountStatus,
} from "../../../../packages/client/gen/crm/accounts/v2/account_pb.js";
import { fixtureRpc, fixtureRpcError } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type CustomerSuccessFixture = {
  dispatch: RpcDispatch;
  sql: (statement: string, ...bindings: (string | number)[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
  accountId: string;
  admin: string;
  viewer: string;
  tenantB: string;
};

const pre = (label: string, expectedVersion?: bigint) => ({
  idempotencyKey: "customer-success-" + label + "-" + randomUUID(),
  ...(expectedVersion === undefined ? {} : { expectedVersion }),
});

const count = async (
  sql: CustomerSuccessFixture["sql"],
  statement: string,
  ...bindings: (string | number)[]
) => Number((await sql(statement, ...bindings))[0]?.n ?? 0);

function verifyCustomerSuccessMigrations() {
  const migrationDir = new URL("../../migrations/", import.meta.url);
  const migrationNames = readdirSync(migrationDir).filter(name => name.endsWith(".sql")).sort();
  const target = "0050_customer_success_health.sql";
  const targetIndex = migrationNames.indexOf(target);
  assert.notEqual(targetIndex, -1, "Customer Success migration must be part of the Cloudflare D1 ledger");
  const readMigration = (name: string) => readFileSync(new URL(name, migrationDir), "utf8");
  const apply = (database: DatabaseSync, names: string[]) => {
    for (const name of names) database.exec(readMigration(name));
  };
  const expectedTables = [
    "crm_customer_success_events",
    "crm_customer_success_health_snapshots",
    "crm_customer_success_milestones",
    "crm_customer_success_plans",
    "crm_customer_success_receipts",
  ];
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
    console.log(JSON.stringify({
      event: "crm.customer-success-migration",
      result: "PASS",
      fresh_install: true,
      populated_upgrade: true,
      existing_party_preserved: true,
      existing_receipts_preserved: true,
      existing_audit_preserved: true,
    }));
  } finally {
    fresh.close();
    upgrade.close();
  }
}

export async function verifyCustomerSuccess({
  dispatch, sql, accountId, admin, viewer, tenantB,
}: CustomerSuccessFixture) {
  verifyCustomerSuccessMigrations();
  const cs = CustomerSuccessService.method;
  const suffix = randomUUID();
  const planId = "cs-plan-" + suffix;
  const milestoneId = "cs-milestone-" + suffix;
  const snapshotId = "cs-health-" + suffix;
  const taskId = "cs-task-" + suffix;
  const renewalDateEpochDays = Math.floor(Date.now() / 86_400_000) + 60;
  const planInput = {
    planId,
    accountId,
    name: "Customer Success " + suffix,
    desiredOutcome: "Complete onboarding and confirm measurable adoption",
    ownerIdentity: "native-a@example.test",
    renewalDateEpochDays,
    renewalStage: RenewalStage.REVIEW,
    renewalRisk: RenewalRisk.NONE,
    renewalBlockers: [],
    renewalNextAction: "Confirm the success outcomes with the customer",
    precondition: pre("plan-create"),
  };

  const created = await fixtureRpc(dispatch, cs.createSuccessPlan, admin, planInput);
  assert.equal(created.body.plan?.status, SuccessPlanStatus.DRAFT);
  assert.equal(created.body.plan?.version, 1n);
  assert.ok((created.body.plan?.accountVersion ?? 0n) > 0n);
  const replayed = await fixtureRpc(dispatch, cs.createSuccessPlan, admin, planInput);
  assert.equal(replayed.body.plan?.planId, planId);
  assert.equal(replayed.body.receipt?.replayed, true);
  assert.equal(replayed.body.receipt?.originalRequestId, created.body.receipt?.requestId);

  assert.equal((await fixtureRpcError(dispatch, cs.createSuccessPlan, viewer, {
    ...planInput,
    planId: planId + "-viewer",
    precondition: pre("viewer-create"),
  })).status, 403);
  const viewerList = await fixtureRpc(dispatch, cs.listSuccessPlans, viewer, { accountId });
  assert.equal(viewerList.body.canWrite, false);
  assert.ok(viewerList.body.plans.some(plan => plan.planId === planId));
  assert.equal((await fixtureRpcError(dispatch, cs.getSuccessPlan, tenantB, { planId })).status, 404);
  assert.equal((await fixtureRpcError(dispatch, cs.createSuccessPlan, tenantB, {
    ...planInput,
    planId: planId + "-cross-tenant",
    precondition: pre("plan-cross-tenant"),
  })).status, 404);

  const activeInput = {
    planId,
    expectedVersion: 1n,
    name: planInput.name,
    desiredOutcome: planInput.desiredOutcome,
    ownerIdentity: planInput.ownerIdentity,
    status: SuccessPlanStatus.ACTIVE,
    renewalDateEpochDays,
    renewalStage: RenewalStage.REVIEW,
    renewalRisk: RenewalRisk.NONE,
    renewalBlockers: [],
    renewalNextAction: planInput.renewalNextAction,
    precondition: pre("plan-activate", 1n),
  };
  const activated = await fixtureRpc(dispatch, cs.updateSuccessPlan, admin, activeInput);
  assert.equal(activated.body.plan?.status, SuccessPlanStatus.ACTIVE);
  assert.equal(activated.body.plan?.version, 2n);
  const planReadback = await fixtureRpc(dispatch, cs.getSuccessPlan, viewer, {
    planId,
    receiptIdempotencyKey: activeInput.precondition.idempotencyKey,
  });
  assert.equal(planReadback.body.plan?.version, 2n);
  assert.equal(planReadback.body.confirmedMutation?.resourceVersion, 2n);

  const milestoneInput = {
    milestoneId,
    planId,
    title: "Customer kickoff",
    ownerIdentity: "native-a@example.test",
    precondition: pre("milestone-create"),
  };
  const milestone = await fixtureRpc(dispatch, cs.createOnboardingMilestone, admin, milestoneInput);
  assert.equal(milestone.body.milestone?.status, OnboardingMilestoneStatus.NOT_STARTED);
  assert.equal(milestone.body.milestone?.version, 1n);
  assert.equal((await fixtureRpc(dispatch, cs.createOnboardingMilestone, admin, milestoneInput))
    .body.receipt?.replayed, true);
  assert.equal((await fixtureRpcError(dispatch, cs.createOnboardingMilestone, viewer, {
    ...milestoneInput,
    milestoneId: milestoneId + "-viewer",
    precondition: pre("milestone-viewer"),
  })).status, 403);

  const startInput = {
    milestoneId,
    expectedVersion: 1n,
    title: milestoneInput.title,
    ownerIdentity: milestoneInput.ownerIdentity,
    command: OnboardingMilestoneCommand.START,
    precondition: pre("milestone-start", 1n),
  };
  const started = await fixtureRpc(dispatch, cs.updateOnboardingMilestone, admin, startInput);
  assert.equal(started.body.milestone?.status, OnboardingMilestoneStatus.IN_PROGRESS);
  assert.equal(started.body.milestone?.version, 2n);
  const fabricatedEvidence = await fixtureRpcError(
    dispatch,
    cs.updateOnboardingMilestone,
    admin,
    {
      milestoneId,
      expectedVersion: 2n,
      title: milestoneInput.title,
      ownerIdentity: milestoneInput.ownerIdentity,
      command: OnboardingMilestoneCommand.COMPLETE,
      completionEvidence: "Customer kickoff completed and recorded",
      precondition: pre("milestone-fabricated-evidence", 2n),
    },
  );
  assert.equal(fabricatedEvidence.status, 400);

  const evidenceTaskId = "cs-evidence-" + suffix;
  const evidenceTask = await fixtureRpc(dispatch, TaskService.method.createTask, admin, {
    taskId: evidenceTaskId,
    subject: "Verify customer kickoff",
    description: "Authoritative Activities evidence for onboarding completion",
    accountId,
    priority: TaskPriority.NORMAL,
    dueAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 86_400), nanos: 0 },
    precondition: pre("evidence-task-create"),
  });
  assert.equal(evidenceTask.body.task?.status, TaskStatus.OPEN);
  const openEvidence = await fixtureRpcError(
    dispatch,
    cs.updateOnboardingMilestone,
    admin,
    {
      milestoneId,
      expectedVersion: 2n,
      title: milestoneInput.title,
      ownerIdentity: milestoneInput.ownerIdentity,
      command: OnboardingMilestoneCommand.COMPLETE,
      completionEvidence: evidenceTaskId,
      precondition: pre("milestone-open-task-evidence", 2n),
    },
  );
  assert.equal(openEvidence.status, 412);
  const evidenceTaskCompleted = await fixtureRpc(
    dispatch,
    TaskService.method.completeTask,
    admin,
    {
      taskId: evidenceTaskId,
      precondition: pre("evidence-task-complete", 1n),
    },
  );
  assert.equal(evidenceTaskCompleted.body.task?.status, TaskStatus.COMPLETED);
  assert.ok(evidenceTaskCompleted.body.task?.completedAt);

  const completeInput = {
    milestoneId,
    expectedVersion: 2n,
    title: milestoneInput.title,
    ownerIdentity: milestoneInput.ownerIdentity,
    command: OnboardingMilestoneCommand.COMPLETE,
    completionEvidence: evidenceTaskId,
    precondition: pre("milestone-complete", 2n),
  };
  const completed = await fixtureRpc(dispatch, cs.updateOnboardingMilestone, admin, completeInput);
  assert.equal(completed.body.milestone?.status, OnboardingMilestoneStatus.COMPLETED);
  assert.equal(completed.body.milestone?.version, 3n);
  assert.equal(
    completed.body.milestone?.completionEvidence,
    `activities.task:${evidenceTaskId}@v${evidenceTaskCompleted.body.task?.version}`,
  );
  assert.equal((await fixtureRpc(dispatch, cs.updateOnboardingMilestone, admin, completeInput))
    .body.receipt?.replayed, true);
  assert.equal((await fixtureRpcError(dispatch, cs.updateOnboardingMilestone, admin, {
    ...completeInput,
    precondition: pre("milestone-stale", 2n),
  })).status, 409);
  const milestones = await fixtureRpc(dispatch, cs.listOnboardingMilestones, viewer, { planId });
  assert.equal(milestones.body.onboarding?.completionPercent, 100);
  assert.equal(milestones.body.milestones.length, 1);

  const history = await fixtureRpc(dispatch, cs.listSuccessPlanHistory, viewer, { planId });
  assert.equal(history.body.events.length, 5);
  assert.ok(history.body.events.some(event => event.aggregateKind === "milestone" && event.version === 3n));
  assert.equal((await fixtureRpc(dispatch, cs.getOnboardingMilestone, viewer, {
    milestoneId,
    receiptIdempotencyKey: completeInput.precondition.idempotencyKey,
  })).body.confirmedMutation?.resourceVersion, 3n);

  const tasksBefore = await count(
    sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    accountId,
  );
  const refreshInput = {
    accountId,
    planId,
    snapshotId,
    rubricVersion: "cs-health-v1",
    precondition: pre("health-refresh"),
  };
  const refreshed = await fixtureRpc(dispatch, cs.refreshHealth, admin, refreshInput);
  assert.equal(refreshed.body.snapshot?.status, HealthSnapshotStatus.COMPLETE);
  assert.ok(refreshed.body.snapshot?.score !== undefined);
  assert.equal(refreshed.body.snapshot?.version, 1n);
  assert.equal(
    refreshed.body.snapshot?.factors.reduce((sum, factor) => sum + factor.maximum, 0),
    100,
  );
  const allowedOwners = [
    "crm.customer-accounts", "crm.customer360", "crm.sales", "crm.support",
  ];
  const factorOwners = new Set(refreshed.body.snapshot?.factors.map(factor => factor.sourceOwner));
  assert.deepEqual([...factorOwners].sort(), allowedOwners);
  const sourceOwners = new Set(refreshed.body.snapshot?.sources.map(source => source.owner));
  assert.ok([...sourceOwners].every(owner => allowedOwners.includes(owner)));
  assert.equal(sourceOwners.has("crm.activities"), false);
  assert.equal((await count(
    sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",
    accountId,
  )), tasksBefore, "health refresh must never create Activities tasks");
  assert.equal((await fixtureRpc(dispatch, cs.refreshHealth, admin, refreshInput))
    .body.receipt?.replayed, true);
  assert.equal((await fixtureRpcError(dispatch, cs.refreshHealth, viewer, {
    ...refreshInput,
    snapshotId: snapshotId + "-viewer",
    precondition: pre("health-viewer"),
  })).status, 403);

  const health = await fixtureRpc(dispatch, cs.getHealthSnapshot, viewer, {
    snapshotId,
    receiptIdempotencyKey: refreshInput.precondition.idempotencyKey,
  });
  assert.equal(health.body.snapshot?.snapshotId, snapshotId);
  assert.equal(health.body.confirmedMutation?.resourceVersion, 1n);
  await assert.rejects(() => sql(
    "UPDATE crm_customer_success_health_snapshots SET score=score WHERE tenant='tenant-a' AND id=?",
    snapshotId,
  ));
  await assert.rejects(() => sql(
    "DELETE FROM crm_customer_success_health_snapshots WHERE tenant='tenant-a' AND id=?",
    snapshotId,
  ));
  assert.equal(await count(
    sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_health_snapshots WHERE tenant='tenant-a' AND id=?",
    snapshotId,
  ), 1, "rejected snapshot mutation must preserve immutable health history");
  assert.equal((await fixtureRpc(dispatch, cs.listHealthSnapshots, viewer, {
    accountId, planId,
  })).body.snapshots.some(snapshot => snapshot.snapshotId === snapshotId), true);
  assert.equal((await fixtureRpcError(dispatch, cs.getHealthSnapshot, tenantB, { snapshotId })).status, 404);

  const readiness = await fixtureRpc(dispatch, cs.getRenewalReadiness, viewer, { planId });
  assert.ok([
    RenewalReadinessStatus.READY,
    RenewalReadinessStatus.NEEDS_ATTENTION,
    RenewalReadinessStatus.AT_RISK,
  ].includes(readiness.body.readiness?.status ?? RenewalReadinessStatus.UNSPECIFIED));
  assert.equal(readiness.body.readiness?.renewalDateEpochDays, renewalDateEpochDays);
  assert.ok(readiness.body.readiness?.reasonCodes.length);

  const taskInput = {
    planId,
    taskId,
    subject: "Follow up on onboarding outcome",
    description: "Created only by the explicit Customer Success task command",
    priority: TaskPriority.NORMAL,
    dueAt: { seconds: BigInt(Math.floor(Date.now() / 1000) + 86_400), nanos: 0 },
    precondition: pre("task-create"),
  };
  assert.equal((await fixtureRpcError(dispatch, cs.createFollowUpTask, viewer, {
    ...taskInput,
    taskId: taskId + "-viewer",
    precondition: pre("task-viewer-create"),
  })).status, 403);
  const task = await fixtureRpc(dispatch, cs.createFollowUpTask, admin, taskInput);
  assert.equal(task.body.task?.taskId, taskId);
  assert.equal((await fixtureRpc(dispatch, cs.createFollowUpTask, admin, taskInput))
    .body.receipt?.replayed, true);
  assert.equal(await count(
    sql,
    "SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=? AND id=?",
    accountId, taskId,
  ), 1, "idempotent replay must create exactly one Activities Task");

  const listedTasks = await fixtureRpc(dispatch, cs.listAccountTasks, viewer, {
    planId, page: { pageSize: 25 },
  });
  assert.ok(listedTasks.body.tasks.some(item => item.taskId === taskId));
  assert.equal((await fixtureRpc(dispatch, cs.getAccountTask, viewer, {
    planId, taskId,
  })).body.task?.taskId, taskId);

  const dueAt = { seconds: BigInt(Math.floor(Date.now() / 1000) + 86_400), nanos: 0 };
  const updateTaskInput = {
    planId,
    taskId,
    subject: "Confirm onboarding outcome",
    description: "Updated through the Activities owner capability",
    priority: TaskPriority.HIGH,
    dueAt,
    precondition: pre("task-update", 1n),
  };
  const updatedTask = await fixtureRpc(dispatch, cs.updateFollowUpTask, admin, updateTaskInput);
  assert.equal(updatedTask.body.task?.version, 2n);
  assert.equal((await fixtureRpc(dispatch, cs.updateFollowUpTask, admin, updateTaskInput))
    .body.receipt?.replayed, true);
  assert.equal((await fixtureRpc(dispatch, cs.getAccountTask, viewer, { planId, taskId }))
    .body.task?.subject, "Confirm onboarding outcome");
  assert.equal((await fixtureRpcError(dispatch, cs.updateFollowUpTask, viewer, {
    ...updateTaskInput,
    precondition: pre("task-viewer", 2n),
  })).status, 403);

  const events = await sql(
    "SELECT aggregate_kind,aggregate_id,version,action FROM crm_customer_success_events WHERE tenant='tenant-a' AND plan_id=? ORDER BY aggregate_kind,aggregate_id,version",
    planId,
  );
  assert.equal(events.length, 5);
  await assert.rejects(() => sql(
    "UPDATE crm_customer_success_events SET action='forged' WHERE tenant='tenant-a' AND plan_id=?",
    planId,
  ));
  await assert.rejects(() => sql(
    "DELETE FROM crm_customer_success_events WHERE tenant='tenant-a' AND plan_id=?",
    planId,
  ));
  assert.equal(await count(
    sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_events WHERE tenant='tenant-a' AND plan_id=?",
    planId,
  ), events.length, "rejected history mutation must preserve the immutable event ledger");
  const receipts = await sql(
    "SELECT resource_kind,resource_id,version FROM crm_customer_success_receipts WHERE tenant='tenant-a' AND key IN (?,?,?,?,?,?)",
    planInput.precondition.idempotencyKey,
    activeInput.precondition.idempotencyKey,
    milestoneInput.precondition.idempotencyKey,
    startInput.precondition.idempotencyKey,
    completeInput.precondition.idempotencyKey,
    refreshInput.precondition.idempotencyKey,
  );
  assert.equal(receipts.length, 6);
  const audits = await sql(
    "SELECT action,actor FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id IN (?,?,?) AND action LIKE 'customer_success.%' ORDER BY rowid",
    planId, milestoneId, snapshotId,
  );
  assert.equal(audits.length, 6);
  assert.ok(audits.every(row => row.actor === "native-a@example.test"));

  const inactiveAccount = (await sql(
    "SELECT id,version FROM crm_account_records WHERE tenant='tenant-a' AND id<>? "+
    "AND json_extract(state,'$.status')='inactive' ORDER BY id LIMIT 1",
    accountId,
  ))[0];
  assert.ok(inactiveAccount, "account fixture must provide an inactive Account");
  const inactiveAccountId = String(inactiveAccount.id);
  const inactiveAccountVersion = BigInt(Number(inactiveAccount.version));
  const inactivePlanId = "cs-inactive-plan-" + suffix;
  const inactivePlanInput = {
    planId: inactivePlanId,
    accountId: inactiveAccountId,
    accountVersion: inactiveAccountVersion,
    name: "Inactive Account Customer Success " + suffix,
    desiredOutcome: "Restore measurable customer adoption",
    ownerIdentity: "native-a@example.test",
    renewalDateEpochDays,
    renewalStage: RenewalStage.REVIEW,
    renewalRisk: RenewalRisk.HIGH,
    renewalBlockers: ["ACCOUNT_INACTIVE"],
    renewalNextAction: "Confirm account reactivation",
    precondition: pre("inactive-plan-create"),
  };
  const inactivePlan = await fixtureRpc(dispatch, cs.createSuccessPlan, admin, inactivePlanInput);
  assert.equal(inactivePlan.body.plan?.accountId, inactiveAccountId,
    "inactive Account must remain eligible for Customer Success");
  const inactiveHealth = await fixtureRpc(dispatch, cs.refreshHealth, admin, {
    accountId: inactiveAccountId,
    planId: inactivePlanId,
    snapshotId: "cs-inactive-health-" + suffix,
    rubricVersion: "cs-health-v1",
    precondition: pre("inactive-health-refresh"),
  });
  assert.ok(inactiveHealth.body.snapshot?.reasonCodes.includes("ACCOUNT_INACTIVE"),
    "inactive Account must be represented as an explicit health risk");

  const accountVersionBump = await fixtureRpc(
    dispatch,
    AccountService.method.updateAccount,
    admin,
    {
      accountId: inactiveAccountId,
      name: "Inactive Account version bump " + suffix,
      status: AccountStatus.INACTIVE,
      precondition: pre("inactive-account-version", inactiveAccountVersion),
    },
  );
  assert.equal(accountVersionBump.body.account?.version, inactiveAccountVersion + 1n);
  const staleAccountPlanUpdate = await fixtureRpcError(dispatch, cs.updateSuccessPlan, admin, {
    planId: inactivePlanId,
    expectedVersion: 1n,
    name: inactivePlanInput.name,
    desiredOutcome: inactivePlanInput.desiredOutcome,
    ownerIdentity: inactivePlanInput.ownerIdentity,
    status: SuccessPlanStatus.DRAFT,
    renewalDateEpochDays: inactivePlanInput.renewalDateEpochDays,
    renewalStage: inactivePlanInput.renewalStage,
    renewalRisk: inactivePlanInput.renewalRisk,
    renewalBlockers: inactivePlanInput.renewalBlockers,
    renewalNextAction: inactivePlanInput.renewalNextAction,
    precondition: pre("inactive-plan-stale-account", 1n),
  });
  assert.equal(staleAccountPlanUpdate.status, 409,
    "a plan pinned to an old Account version must fail closed");
}
