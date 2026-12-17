import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  CustomerSuccessService,
  HealthSnapshotStatus,
  OnboardingMilestoneCommand,
  OnboardingMilestoneStatus,
  RenewalReadinessStatus,
  RenewalRisk,
  RenewalStage,
  SuccessPlanStatus,
  StakeholderRole,
  CustomerReviewKind,
  RiskDecision,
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
import { PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import {
  ContactPointKind,
  ContactPointService,
} from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import {SalesCadenceService,CadenceActionKind,CadenceConditionKind} from "../../../../packages/client/gen/crm/sales/v2/cadence_pb.js";
import {CadenceEnrollmentService,CadenceEnrollmentCommand} from "../../../../packages/client/gen/crm/sales/v2/cadence_enrollment_pb.js";
import {ConsentAuthorizationService} from "../../../../packages/client/gen/crm/consents/v2/consent_pb.js";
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

export async function verifyCustomerSuccess({
  dispatch, sql, accountId, admin, viewer, tenantB,
}: CustomerSuccessFixture) {
  const cs = CustomerSuccessService.method;
  const suffix = randomUUID();
  const planId = "cs-plan-" + suffix;
  const milestoneId = "cs-milestone-" + suffix;
  const snapshotId = "cs-health-" + suffix;
  const taskId = "cs-task-" + suffix;
  const customerSuccessPartyId = "cs-party-" + suffix;
  const customerSuccessAccountId = "cs-account-" + suffix;
  const customerSuccessContactPointId = "cs-contact-" + suffix;
  const renewalDateEpochDays = Math.floor(Date.now() / 86_400_000) + 60;

  const party = await fixtureRpc(dispatch, PartyService.method.createParty, admin, {
    partyId: customerSuccessPartyId,
    kind: 2,
    displayName: "Customer Success Fixture " + suffix,
    precondition: pre("party-create"),
  });
  assert.equal(party.body.party?.partyId, customerSuccessPartyId);
  const account = await fixtureRpc(dispatch, AccountService.method.createAccount, admin, {
    accountId: customerSuccessAccountId,
    name: "Customer Success Account " + suffix,
    primaryPartyId: customerSuccessPartyId,
    precondition: pre("account-create"),
  });
  assert.equal(account.body.account?.status, AccountStatus.ACTIVE);
  const contact = await fixtureRpc(dispatch, ContactPointService.method.createContactPoint, admin, {
    contactPointId: customerSuccessContactPointId,
    partyId: customerSuccessPartyId,
    kind: ContactPointKind.EMAIL,
    value: "customer-success-" + suffix + "@example.com",
    preferred: true,
    precondition: pre("contact-create"),
  });
  assert.equal(contact.body.contactPoint?.contactPointId, customerSuccessContactPointId);

  const planInput = {
    planId,
    accountId: customerSuccessAccountId,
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
  const viewerList = await fixtureRpc(dispatch, cs.listSuccessPlans, viewer, { accountId: customerSuccessAccountId });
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
  assert.ok([400, 404].includes(fabricatedEvidence.status));

  const evidenceTaskId = "cs-evidence-" + suffix;
  const evidenceTask = await fixtureRpc(dispatch, TaskService.method.createTask, admin, {
    taskId: evidenceTaskId,
    subject: "Verify customer kickoff",
    description: "Authoritative Activities evidence for onboarding completion",
    accountId: customerSuccessAccountId,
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
  assert.equal(openEvidence.status, 400);
  assert.equal(openEvidence.body.code, "failed_precondition",
    "an open Activities Task must be rejected as a failed precondition");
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
    customerSuccessAccountId,
  );
  const refreshInput = {
    accountId: customerSuccessAccountId,
    planId,
    snapshotId,
    rubricVersion: "cs-health-v1",
    precondition: pre("health-refresh"),
  };
  const refreshed = await fixtureRpc(dispatch, cs.refreshHealth, admin, refreshInput);
  assert.equal(refreshed.body.snapshot?.inputs?.adoption?.formulaVersion,"subscription-usage-v1");
  assert.equal(refreshed.body.snapshot?.inputs?.adoption?.usageCoveragePercent,undefined,"no measured subscriptions is not zero adoption");
  assert.equal(refreshed.body.snapshot?.status, HealthSnapshotStatus.COMPLETE);
  assert.ok(refreshed.body.snapshot?.score !== undefined);
  assert.equal(refreshed.body.snapshot?.version, 1n);
  assert.equal(
    refreshed.body.snapshot?.factors.reduce((sum, factor) => sum + factor.maximum, 0),
    100,
  );
  // C174/P415: independently recompute the displayed versioned score
  // from its exact returned factor contributions, not a second scoring model.
  assert.equal(refreshed.body.snapshot?.rubricVersion,"cs-health-v1");
  const factors=refreshed.body.snapshot?.factors??[];
  assert.ok(factors.length>0);
  assert.equal(new Set(factors.map(factor=>factor.key)).size,factors.length);
  assert.ok(factors.every(factor=>factor.contribution>=0&&factor.contribution<=factor.maximum&&factor.explanation.trim().length>0));
  const recomputed=Math.min(100,factors.reduce((sum,factor)=>sum+factor.contribution,0));
  assert.equal(refreshed.body.snapshot?.score,recomputed);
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
    customerSuccessAccountId,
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
    accountId: customerSuccessAccountId, planId,
  })).body.snapshots.some(snapshot => snapshot.snapshotId === snapshotId), true);
  assert.equal((await fixtureRpcError(dispatch, cs.getHealthSnapshot, tenantB, { snapshotId })).status, 404);

  const portfolioEnd = BigInt(Math.floor(Date.now() / 1000) - 60);
  const portfolioInput = {
    periodStart: { seconds: portfolioEnd - 30n * 86400n, nanos: 0 },
    periodEndExclusive: { seconds: portfolioEnd, nanos: 0 },
  };
  const portfolioAudit = await count(sql, "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'");
  const portfolioAdmin = (await fixtureRpc(dispatch, cs.getRetentionPortfolio, admin, portfolioInput)).body;
  const portfolioViewer = (await fixtureRpc(dispatch, cs.getRetentionPortfolio, viewer, portfolioInput)).body;
  assert.equal(portfolioAdmin.formulaVersion, "subscription-retention-v1");
  assert.equal(portfolioAdmin.accountLimit, 1000);
  assert.ok(portfolioAdmin.sources.length <= portfolioAdmin.accountLimit);
  const accountIds: string[] = [];
  let accountCursor = "";
  do {
    const page = (await fixtureRpc(dispatch, AccountService.method.listAccounts, viewer, {
      page: { pageSize: 100, pageToken: accountCursor },
    })).body;
    accountIds.push(...page.accounts.map(account => account.accountId));
    accountCursor = page.pageInfo?.nextPageToken ?? "";
  } while (accountCursor && accountIds.length < portfolioAdmin.accountLimit);
  assert.deepEqual(portfolioAdmin.sources.map(source => source.accountId), accountIds);
  assert.equal(portfolioAdmin.accountScopeComplete, !accountCursor);
  assert.deepEqual(portfolioViewer.sources, portfolioAdmin.sources);
  assert.equal(portfolioViewer.confirmedRenewals, portfolioAdmin.confirmedRenewals);
  assert.equal(portfolioViewer.confirmedTerminations, portfolioAdmin.confirmedTerminations);
  assert.equal(portfolioViewer.knownOutcomeRetentionPercent, portfolioAdmin.knownOutcomeRetentionPercent);
  if (portfolioAdmin.accountScopeComplete) {
    assert.equal(portfolioAdmin.sources.find(source => source.accountId === customerSuccessAccountId)?.snapshotId, snapshotId);
  }
  assert.equal(portfolioAdmin.confirmedRenewals, portfolioAdmin.sources.filter(source => source.complete).reduce((sum, source) => sum + source.confirmedRenewals, 0n));
  assert.equal(portfolioAdmin.confirmedTerminations, portfolioAdmin.sources.filter(source => source.complete).reduce((sum, source) => sum + source.confirmedTerminations, 0n));
  const foreignPortfolio = (await fixtureRpc(dispatch, cs.getRetentionPortfolio, tenantB, portfolioInput)).body;
  assert.equal(foreignPortfolio.sources.some(source => source.accountId === customerSuccessAccountId), false);
  assert.equal((await fixtureRpcError(dispatch, cs.getRetentionPortfolio, admin, {
    ...portfolioInput, periodStart: portfolioInput.periodEndExclusive,
  })).status, 400);
  assert.equal(await count(sql, "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a'"), portfolioAudit);
  if (!portfolioAdmin.complete) assert.equal(portfolioAdmin.knownOutcomeRetentionPercent, undefined);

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
    customerSuccessAccountId, taskId,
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
  const immutableReceiptKey = planInput.precondition.idempotencyKey;
  await assert.rejects(() => sql(
    "UPDATE crm_customer_success_receipts SET version=version WHERE tenant='tenant-a' AND key=?",
    immutableReceiptKey,
  ));
  await assert.rejects(() => sql(
    "DELETE FROM crm_customer_success_receipts WHERE tenant='tenant-a' AND key=?",
    immutableReceiptKey,
  ));
  assert.equal(await count(
    sql,
    "SELECT COUNT(*) AS n FROM crm_customer_success_receipts WHERE tenant='tenant-a' AND key=?",
    immutableReceiptKey,
  ), 1, "rejected receipt mutation must preserve the immutable receipt ledger");
  const audits = await sql(
    "SELECT action,actor FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id IN (?,?,?) AND action LIKE 'customer_success.%' ORDER BY rowid",
    planId, milestoneId, snapshotId,
  );
  assert.equal(audits.length, 6);
  assert.ok(audits.every(row => row.actor === "native-a@example.test"));


  // Wave 4: same existing Account, Party, ContactPoint and Activities owners.
  const stakeholderInput = {
    map: {
      accountId: customerSuccessAccountId,
      accountVersion: 1n,
      version: 1n,
      stakeholders: [{
        partyId: customerSuccessPartyId,
        contactPointId: customerSuccessContactPointId,
        role: StakeholderRole.CHAMPION,
      }],
    },
    precondition: pre("stakeholder-create"),
  };
  assert.equal((await fixtureRpcError(dispatch, cs.saveStakeholderMap, admin, {
    ...stakeholderInput, precondition: planInput.precondition,
  })).status,409);
  const map = await fixtureRpc(dispatch, cs.saveStakeholderMap, admin, stakeholderInput);
  assert.equal((await fixtureRpcError(dispatch, cs.createSuccessPlan, admin, {
    ...planInput,planId:planId+"-key-conflict",precondition:stakeholderInput.precondition,
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch, cs.saveStakeholderMap, admin, {
    ...stakeholderInput,map:{...stakeholderInput.map,stakeholders:[]},
  })).status,409);
  assert.equal(map.body.map?.missingRoles.length, 4);
  assert.ok(!map.body.map?.missingRoles.includes(StakeholderRole.CHAMPION));
  assert.equal((await fixtureRpc(dispatch, cs.saveStakeholderMap, admin, stakeholderInput))
    .body.receipt?.replayed, true);
  assert.equal((await fixtureRpcError(dispatch, cs.saveStakeholderMap, viewer, stakeholderInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch, cs.listStakeholderMaps, tenantB, {
    accountId:customerSuccessAccountId,
  })).status,404);
  assert.equal((await fixtureRpcError(dispatch, cs.saveStakeholderMap, admin, {
    map:{...stakeholderInput.map,version:2n,stakeholders:[{partyId:"unrelated-party",role:StakeholderRole.CHAMPION}]},
    precondition:pre("unrelated-stakeholder",1n),
  })).status,403);
  const updatedMap=await fixtureRpc(dispatch,cs.saveStakeholderMap,admin,{
    map:{...stakeholderInput.map,version:2n,stakeholders:[...stakeholderInput.map.stakeholders,{
      partyId:customerSuccessPartyId,role:StakeholderRole.EXECUTIVE_SPONSOR,
    }]},precondition:pre("stakeholder-update",1n),
  });
  assert.equal(updatedMap.body.map?.missingRoles.length,3);
  const mapHistory=await fixtureRpc(dispatch,cs.listStakeholderMaps,viewer,{accountId:customerSuccessAccountId});
  assert.equal(mapHistory.body.canWrite,false);
  assert.deepEqual(mapHistory.body.maps.map(item=>item.version),[2n,1n]);
  assert.equal(mapHistory.body.maps[1]?.stakeholders.length,1);
  assert.equal((await fixtureRpcError(dispatch,cs.saveStakeholderMap,admin,{
    map:{...stakeholderInput.map,version:2n},precondition:pre("stakeholder-stale",1n),
  })).status,409);

  const reviewId="cs-review-"+suffix;
  const reviewInput={
    review:{
      reviewId,accountId:customerSuccessAccountId,accountVersion:1n,version:1n,
      kind:CustomerReviewKind.BUSINESS_REVIEW,
      scheduledAt:{seconds:BigInt(Math.floor(Date.now()/1000)),nanos:0},
      participantPartyIds:[customerSuccessPartyId],agenda:"Adoption review",
      outcomes:"Confirmed progress",decisions:"Continue onboarding",risks:"Renewal",
      nextAction:"Review remaining milestones",followUpTaskIds:[taskId],
    },precondition:pre("review-create"),
  };
  const review=await fixtureRpc(dispatch,cs.saveCustomerReview,admin,reviewInput);
  assert.equal(review.body.review?.followUpTaskIds[0],taskId);
  assert.equal((await fixtureRpc(dispatch,cs.saveCustomerReview,admin,reviewInput)).body.receipt?.replayed,true);
  assert.equal((await fixtureRpcError(dispatch,cs.saveCustomerReview,viewer,reviewInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.listCustomerReviews,tenantB,{accountId:customerSuccessAccountId})).status,404);
  const reviewUpdate={
    review:{...reviewInput.review,version:2n,outcomes:"Updated outcome"},
    precondition:pre("review-update",1n),
  };
  await fixtureRpc(dispatch,cs.saveCustomerReview,admin,reviewUpdate);
  const reviewHistory=await fixtureRpc(dispatch,cs.listCustomerReviews,viewer,{accountId:customerSuccessAccountId});
  assert.deepEqual(reviewHistory.body.reviews.map(item=>item.version),[2n,1n]);
  assert.equal(reviewHistory.body.reviews[1]?.outcomes,"Confirmed progress");
  const proof=await fixtureRpc(dispatch,cs.getReviewMutation,viewer,{
    accountId:customerSuccessAccountId,resourceId:reviewId,
    receiptIdempotencyKey:reviewUpdate.precondition.idempotencyKey,
  });
  assert.equal(proof.body.confirmedMutation?.resourceVersion,2n);
  assert.ok(proof.body.confirmedMutation?.originalRequestId);
  assert.equal((await fixtureRpcError(dispatch,cs.getReviewMutation,tenantB,{
    accountId:customerSuccessAccountId,resourceId:reviewId,
    receiptIdempotencyKey:reviewUpdate.precondition.idempotencyKey,
  })).status,404);

  const playbookId="cs-risk-"+suffix;
  const playbookInput={
    playbook:{
      playbookId,accountId:customerSuccessAccountId,accountVersion:1n,version:1n,
      title:"Health crossing",scoreAtOrBelow:100,actionSubject:"Recover customer health",
      actionDescription:"Owner-approved follow-up",
    },precondition:pre("playbook-create"),
  };
  const playbook=await fixtureRpc(dispatch,cs.saveRiskPlaybook,admin,playbookInput);
  assert.equal(playbook.body.playbook?.approvedBy,"native-a@example.test");
  const playbookListInput={accountId:customerSuccessAccountId};
  const adminPlaybooks=await fixtureRpc(dispatch,cs.listRiskPlaybooks,admin,playbookListInput);
  const viewerPlaybooks=await fixtureRpc(dispatch,cs.listRiskPlaybooks,viewer,playbookListInput);
  assert.equal(adminPlaybooks.body.canWrite,true);
  assert.equal(viewerPlaybooks.body.canWrite,false);
  assert.deepEqual(adminPlaybooks.body.playbooks,viewerPlaybooks.body.playbooks);
  assert.equal(viewerPlaybooks.body.playbooks.length,1);
  assert.deepEqual(viewerPlaybooks.body.playbooks[0],playbook.body.playbook);
  assert.equal(viewerPlaybooks.body.playbooks[0]?.playbookId,playbookId);
  assert.equal(viewerPlaybooks.body.playbooks[0]?.version,1n);
  assert.equal(viewerPlaybooks.body.playbooks[0]?.scoreAtOrBelow,100);
  assert.equal(viewerPlaybooks.body.playbooks[0]?.accountId,customerSuccessAccountId);
  assert.equal(viewerPlaybooks.body.playbooks[0]?.accountVersion,1n);
  assert.equal((await fixtureRpcError(dispatch,cs.saveRiskPlaybook,viewer,playbookInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.listRiskPlaybooks,tenantB,{accountId:customerSuccessAccountId})).status,404);
  const evaluationInput={
    accountId:customerSuccessAccountId,playbookId,playbookVersion:1n,snapshotId,
    precondition:pre("risk-evaluate"),
  };
  const beforeRiskTasks=await count(sql,"SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",customerSuccessAccountId);
  assert.equal((await fixtureRpcError(dispatch,cs.evaluateRiskPlaybook,admin,{
    ...evaluationInput,precondition:playbookInput.precondition,
  })).status,409);
  const evaluation=await fixtureRpc(dispatch,cs.evaluateRiskPlaybook,admin,evaluationInput);
  assert.equal(evaluation.body.evaluation?.decision,RiskDecision.THRESHOLD_CROSSED);
  assert.equal(evaluation.body.evaluation?.snapshotId,snapshotId);
  assert.equal(evaluation.body.evaluation?.playbookVersion,1n);
  assert.equal(evaluation.body.evaluation?.taskVersion,1n);
  const riskTaskId=evaluation.body.evaluation?.taskId;
  assert.ok(riskTaskId);
  const createdTask=await fixtureRpc(dispatch,TaskService.method.getTask,viewer,{taskId:riskTaskId});
  assert.equal(createdTask.body.task?.accountId,customerSuccessAccountId);
  assert.equal(createdTask.body.task?.subject,"Recover customer health");
  const repeatEvaluationInput={...evaluationInput,precondition:pre("risk-repeat")};
  for(const input of [evaluationInput,repeatEvaluationInput]) {
    const replay=await fixtureRpc(dispatch,cs.evaluateRiskPlaybook,admin,input);
    assert.equal(replay.body.evaluation?.taskId,riskTaskId);
    assert.equal(replay.body.receipt?.replayed,true);
    assert.equal(replay.body.receipt?.originalRequestId,evaluation.body.receipt?.requestId);
  }
  assert.equal(await count(sql,"SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",customerSuccessAccountId),beforeRiskTasks+1);
  assert.equal((await fixtureRpcError(dispatch,cs.evaluateRiskPlaybook,viewer,evaluationInput)).status,403);
  assert.equal((await fixtureRpcError(dispatch,cs.evaluateRiskPlaybook,tenantB,evaluationInput)).status,404);
  assert.equal((await fixtureRpcError(dispatch,cs.listRiskEvaluations,tenantB,{accountId:customerSuccessAccountId})).status,404);
  const riskProof=await fixtureRpc(dispatch,cs.getReviewMutation,viewer,{
    accountId:customerSuccessAccountId,resourceId:snapshotId,
    receiptIdempotencyKey:evaluationInput.precondition.idempotencyKey,
  });
  assert.equal(riskProof.body.confirmedMutation?.resourceVersion,1n);
  const repeatProof=await fixtureRpc(dispatch,cs.getReviewMutation,viewer,{
    accountId:customerSuccessAccountId,resourceId:snapshotId,
    receiptIdempotencyKey:repeatEvaluationInput.precondition.idempotencyKey,
  });
  assert.equal(repeatProof.body.confirmedMutation?.originalRequestId,evaluation.body.receipt?.requestId);
  // P348: independently inspect the original typed Task receipt and exact
  // source view before enrollment, so a failed source join is identifiable.
  const originalTask=(await fixtureRpc(dispatch,TaskService.method.getTask,viewer,{taskId:riskTaskId,receiptIdempotencyKey:riskTaskId})).body;
  const originalTaskRequest=originalTask.confirmedMutation?.originalRequestId;
  assert.ok(originalTaskRequest);
  assert.deepEqual(await sql(
    "SELECT original_request_id,task_id,task_version,task_request_id FROM crm_sales_cadence_followup_sources WHERE tenant=? AND account_id=? AND kind='risk_evaluation' AND source_id=? AND source_version=1 AND snapshot_id=?",
    "tenant-a",customerSuccessAccountId,playbookId,snapshotId
  ),[{original_request_id:evaluation.body.receipt?.requestId,task_id:riskTaskId,task_version:1,task_request_id:originalTaskRequest}]);
  assert.equal(await count(sql,"SELECT COUNT(*) n FROM crm_sales_cadence_followup_sources WHERE tenant=? AND account_id<>? AND kind='risk_evaluation' AND source_id=? AND snapshot_id=?",
    "tenant-a",customerSuccessAccountId,playbookId,snapshotId),0);
  assert.equal(await count(sql,"SELECT COUNT(*) n FROM crm_audit WHERE tenant_id=? AND subject_id=? AND request_id=? AND action='activity_tasks.create'",
    "tenant-a",riskTaskId,originalTaskRequest),1);
  // Link the actual evaluated playbook and its confirmed original Task.
  const riskCadenceId=randomUUID(),riskPurpose="sales.cadence.risk",riskEnrollmentId=randomUUID();
  await fixtureRpc(dispatch,SalesCadenceService.method.publishCadenceVersion,admin,{cadenceId:riskCadenceId,name:"Risk follow-up",purpose:riskPurpose,steps:[{action:CadenceActionKind.TASK,subject:"Proactive follow-up",condition:CadenceConditionKind.ALWAYS}],precondition:pre("risk-cadence")});
  const riskContactId=randomUUID();
  await fixtureRpc(dispatch,ContactPointService.method.createContactPoint,admin,{contactPointId:riskContactId,partyId:customerSuccessPartyId,kind:ContactPointKind.EMAIL,value:"native-a@example.test",preferred:false,precondition:pre("risk-contact")});
  await fixtureRpc(dispatch,ContactPointService.method.verifyOwnEmailContactPoint,admin,{contactPointId:riskContactId,precondition:pre("risk-contact-verify",1n)});
  await fixtureRpc(dispatch,ConsentAuthorizationService.method.grantVerifiedEmailConsent,admin,{authorizationId:randomUUID(),partyId:customerSuccessPartyId,contactPointId:riskContactId,purpose:riskPurpose,jurisdiction:"eu",precondition:pre("risk-consent")});
  const riskCadence=CadenceEnrollmentService.method;
  const riskEnroll={enrollmentId:riskEnrollmentId,cadenceId:riskCadenceId,cadenceVersion:1n,partyId:customerSuccessPartyId,accountId:customerSuccessAccountId,contactPointId:riskContactId,assigneeIdentity:"native-a@example.test",timezone:"UTC",followupSource:{source:{case:"riskEvaluation" as const,value:{playbookId,playbookVersion:1n,snapshotId}}},precondition:pre("risk-enroll")};
  const missingRisk=await fixtureRpcError(dispatch,riskCadence.enrollCadence,admin,{...riskEnroll,followupSource:{source:{case:"riskEvaluation",value:{playbookId,playbookVersion:99n,snapshotId}}}});
  assert.equal(missingRisk.status,404);
  assert.equal("message" in missingRisk.body?missingRisk.body.message:undefined,"SALES_CADENCE_FOLLOWUP_SOURCE_NOT_CONFIRMED");
  const riskEnrolled=(await fixtureRpc(dispatch,riskCadence.enrollCadence,admin,riskEnroll)).body.receipt;
  assert.ok(riskEnrolled?.requestId);
  assert.equal((await fixtureRpc(dispatch,riskCadence.enrollCadence,admin,riskEnroll)).body.receipt?.replayed,true);
  const linkedRisk=(await fixtureRpc(dispatch,riskCadence.getCadenceEnrollment,viewer,{enrollmentId:riskEnrollmentId,receiptIdempotencyKey:riskEnroll.precondition.idempotencyKey})).body;
  assert.equal(linkedRisk.enrollment?.followupEvidence?.originalRequestId,evaluation.body.receipt?.requestId);
  assert.equal(linkedRisk.enrollment?.followupEvidence?.taskId,riskTaskId);
  assert.equal(linkedRisk.enrollment?.followupEvidence?.taskVersion,1n);
  assert.equal(linkedRisk.enrollment?.followupEvidence?.taskRequestId,originalTaskRequest);
  assert.ok(linkedRisk.enrollment?.followupEvidence?.taskRequestId);
  assert.equal(linkedRisk.confirmedMutation?.originalRequestId,riskEnrolled.requestId);
  await fixtureRpc(dispatch,riskCadence.changeCadenceEnrollment,admin,{enrollmentId:riskEnrollmentId,command:CadenceEnrollmentCommand.CANCEL,precondition:pre("risk-stop",1n)});
  const nextSnapshotId=snapshotId+"-repeat";
  await fixtureRpc(dispatch,cs.refreshHealth,admin,{
    ...refreshInput,snapshotId:nextSnapshotId,precondition:pre("health-repeat"),
  });
  assert.equal((await fixtureRpcError(dispatch,cs.evaluateRiskPlaybook,admin,{
    ...evaluationInput,snapshotId:nextSnapshotId,precondition:repeatEvaluationInput.precondition,
  })).status,409);
  assert.equal((await fixtureRpcError(dispatch,cs.saveRiskPlaybook,admin,{
    playbook:{...playbookInput.playbook,version:2n},
    precondition:{...repeatEvaluationInput.precondition,expectedVersion:1n},
  })).status,409);
  const persistentRisk=await fixtureRpc(dispatch,cs.evaluateRiskPlaybook,admin,{
    ...evaluationInput,snapshotId:nextSnapshotId,precondition:pre("risk-persistent"),
  });
  assert.equal(persistentRisk.body.evaluation?.decision,RiskDecision.ALREADY_AT_RISK);
  assert.equal(persistentRisk.body.evaluation?.taskId,undefined);
  assert.equal(await count(sql,"SELECT COUNT(*) AS n FROM crm_activity_task_records WHERE tenant='tenant-a' AND account_id=?",customerSuccessAccountId),beforeRiskTasks+1);
  const evaluatedHistory=await fixtureRpc(dispatch,cs.listRiskEvaluations,viewer,{accountId:customerSuccessAccountId});
  assert.equal(evaluatedHistory.body.evaluations.length,2);
  assert.equal(evaluatedHistory.body.evaluations.find(item=>item.snapshotId===snapshotId)?.taskId,riskTaskId);
  assert.equal(await count(sql,"SELECT COUNT(*) AS n FROM crm_customer_success_risk_evaluations WHERE tenant='tenant-a' AND account_id=? AND task_id IS NOT NULL",customerSuccessAccountId),1);
  assert.equal(await count(sql,"SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' AND subject_id=? AND action='customer_success.risk.evaluate'",snapshotId),1);

  const inactiveAccount = (await sql(
    "SELECT id,version FROM crm_account_records WHERE tenant='tenant-a' AND id=? "+
    "AND json_extract(state,'$.status')='inactive'",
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
  return {
    customerSuccessAccountId,planId,snapshotId,latestSnapshotId:nextSnapshotId,reviewId,playbookId,inactivePlanId,
    renewalDateEpochDays,ownerIdentity:planInput.ownerIdentity,
  };
}
