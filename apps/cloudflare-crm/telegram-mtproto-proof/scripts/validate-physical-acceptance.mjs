import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_KEYS = [
  "schema_version",
  "source_sha",
  "worker_version_id",
  "container_image_digest",
  "proof_crate_version",
  "grammers_version",
  "runtime_platform",
  "run_started_at",
  "run_completed_at",
  "two_factor_account",
  "accounts",
  "recipient",
  "rights",
  "workflow",
  "runtime",
  "measurements_ms",
  "safety",
  "result",
];

const ACCOUNT_FLAGS = [
  "owner_consent",
  "qr_authorized",
  "identity_verified",
  "owner_client_closed",
  "baseline_initialized",
  "initial_inbound_recovered",
  "single_reply_accepted",
  "recipient_verified_same_chat",
  "recipient_verified_mobile",
  "recipient_verified_desktop",
  "restart_restored",
  "post_restart_inbound_recovered",
  "post_restart_reply_verified",
  "revocation_completed",
  "restore_after_revocation_denied",
];

const RECIPIENT_FLAGS = [
  "owner_consent",
  "distinct_from_all_working_accounts",
  "existing_private_chat",
  "verified_account_a_sender",
  "verified_account_b_sender",
  "verified_account_a_mobile",
  "verified_account_a_desktop",
  "verified_account_b_mobile",
  "verified_account_b_desktop",
  "verified_account_c_sender",
  "verified_account_c_mobile",
  "verified_account_c_desktop",
];

const RIGHTS_FLAGS = [
  "shared_two_employees",
  "personal_employee_assignment",
  "personal_team_assignment",
  "read_only_reply_denied",
  "unauthorized_admin_denied",
  "tenant_isolation",
  "grant_revocation_before_send",
  "independent_conversations",
];

const WORKFLOW_FLAGS = [
  "employee_browser_only",
  "direct_url_after_reload",
  "party_link_and_interaction",
  "exact_employee_attribution",
  "duplicate_intent_single_effect",
  "reply_after_24_hours",
  "customer_opt_out_blocks_reply",
  "lost_crm_response_receipt_recovered",
];

const MEASUREMENT_KEYS = ["incoming", "outgoing", "cold_restart"];

const RUNTIME_FLAGS = [
  "account_scoped_do",
  "r2_snapshot_committed_before_ack",
  "egress_allowlist_enforced",
  "generation_fencing_verified",
  "container_restart_restored",
  "cursor_recovery_after_restart",
  "unknown_send_not_retried",
  "outbox_reconciliation_verified",
  "runner_stopped_on_shutdown",
  "idle_shutdown_five_minutes",
  "receive_check_ten_minutes",
  "outgoing_wake_immediate",
  "missed_alarm_recovered",
];

const SAFETY_FLAGS = [
  "disposable_accounts_only",
  "no_employee_or_customer_accounts",
  "no_secrets_in_evidence",
  "owner_only_qr_response",
  "owner_only_2fa_input",
  "stop_on_identity_or_chat_mismatch",
  "stop_on_unknown_outcome",
];

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function exactKeys(value, expected, path, errors) {
  if (!isRecord(value)) {
    errors.push(`${path}: expected an object`);
    return false;
  }
  const actual = Object.keys(value);
  if (actual.length !== expected.length || expected.some((key) => !Object.hasOwn(value, key))) {
    // Never echo unapproved keys: they may contain accidentally supplied secrets.
    errors.push(`${path}: contains missing or unapproved fields`);
    return false;
  }
  return true;
}

function requireTrueFlags(value, flags, path, errors) {
  if (!exactKeys(value, flags, path, errors)) return;
  for (const flag of flags) {
    if (value[flag] !== true) errors.push(`${path}.${flag}: must be true`);
  }
}

function requireAccount(value, path, errors) {
  const keys = [...ACCOUNT_FLAGS, "two_factor_verified"];
  if (!exactKeys(value, keys, path, errors)) return;
  for (const flag of ACCOUNT_FLAGS) {
    if (value[flag] !== true) errors.push(`${path}.${flag}: must be true`);
  }
  if (typeof value.two_factor_verified !== "boolean") {
    errors.push(`${path}.two_factor_verified: must be boolean`);
  }
}

function validUtcTimestamp(value) {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

/**
 * Validates only sanitized Cloudflare physical-acceptance evidence.
 * No Telegram account identifiers, credentials, session material, peer IDs,
 * QR data, message content or free-form notes are permitted by the schema.
 */
export function validatePhysicalAcceptance(
  evidence,
  expectedSourceSha,
  expectedWorkerVersionId,
  expectedContainerImageDigest,
) {
  const errors = [];
  if (!exactKeys(evidence, ROOT_KEYS, "root", errors)) {
    return { ok: false, errors };
  }

  if (evidence.schema_version !== 2) errors.push("schema_version: unsupported");
  if (typeof evidence.source_sha !== "string" || !/^[0-9a-f]{40}$/.test(evidence.source_sha)) {
    errors.push("source_sha: expected a full Git commit SHA");
  } else if (expectedSourceSha !== undefined && evidence.source_sha !== expectedSourceSha) {
    errors.push("source_sha: does not match the checked-out source");
  }
  if (
    typeof evidence.worker_version_id !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(evidence.worker_version_id)
  ) {
    errors.push("worker_version_id: invalid Cloudflare version identity");
  } else if (
    expectedWorkerVersionId !== undefined &&
    evidence.worker_version_id !== expectedWorkerVersionId
  ) {
    errors.push("worker_version_id: does not match the expected deployment");
  }
  if (
    typeof evidence.container_image_digest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(evidence.container_image_digest)
  ) {
    errors.push("container_image_digest: expected a sha256 image digest");
  } else if (
    expectedContainerImageDigest !== undefined &&
    evidence.container_image_digest !== expectedContainerImageDigest
  ) {
    errors.push("container_image_digest: does not match the expected image");
  }
  if (evidence.proof_crate_version !== "0.1.0") {
    errors.push("proof_crate_version: does not match the reviewed proof crate");
  }
  if (evidence.grammers_version !== "0.12.0") {
    errors.push("grammers_version: does not match the locked provider version");
  }
  if (evidence.runtime_platform !== "cloudflare_container") {
    errors.push("runtime_platform: must be cloudflare_container");
  }
  if (!validUtcTimestamp(evidence.run_started_at) || !validUtcTimestamp(evidence.run_completed_at)) {
    errors.push("run timestamps: expected UTC ISO-8601 timestamps");
  } else if (Date.parse(evidence.run_completed_at) < Date.parse(evidence.run_started_at)) {
    errors.push("run timestamps: completion precedes start");
  }
  if (!["A", "B", "C"].includes(evidence.two_factor_account)) {
    errors.push("two_factor_account: must identify test account A, B or C");
  }

  if (exactKeys(evidence.accounts, ["A", "B", "C"], "accounts", errors)) {
    requireAccount(evidence.accounts.A, "accounts.A", errors);
    requireAccount(evidence.accounts.B, "accounts.B", errors);
    requireAccount(evidence.accounts.C, "accounts.C", errors);
    if (
      ["A", "B", "C"].includes(evidence.two_factor_account) &&
      evidence.accounts[evidence.two_factor_account]?.two_factor_verified !== true
    ) {
      errors.push("two_factor_account: selected account did not complete 2FA");
    }
  }

  requireTrueFlags(evidence.recipient, RECIPIENT_FLAGS, "recipient", errors);
  requireTrueFlags(evidence.rights, RIGHTS_FLAGS, "rights", errors);
  requireTrueFlags(evidence.workflow, WORKFLOW_FLAGS, "workflow", errors);
  requireTrueFlags(evidence.runtime, RUNTIME_FLAGS, "runtime", errors);
  if (exactKeys(evidence.measurements_ms, MEASUREMENT_KEYS, "measurements_ms", errors)) {
    for (const key of MEASUREMENT_KEYS) {
      if (!Number.isSafeInteger(evidence.measurements_ms[key]) || evidence.measurements_ms[key] <= 0) {
        errors.push(`measurements_ms.${key}: must be a positive measured duration`);
      }
    }
  }
  requireTrueFlags(evidence.safety, SAFETY_FLAGS, "safety", errors);

  if (evidence.result !== "PASS") errors.push("result: physical acceptance is not PASS");
  return { ok: errors.length === 0, errors };
}

function main() {
  const [file, workerVersionId, containerImageDigest] = process.argv.slice(2);
  if (!file || !workerVersionId || !containerImageDigest || process.argv.length !== 5) {
    process.stderr.write(
      "Usage: node validate-physical-acceptance.mjs <sanitized-evidence.json> <worker-version-id> <container-image-digest>\n",
    );
    process.exitCode = 64;
    return;
  }

  let evidence;
  try {
    evidence = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    process.stderr.write("TELEGRAM_PHYSICAL_ACCEPTANCE=INVALID evidence_file_unreadable_or_invalid_json\n");
    process.exitCode = 1;
    return;
  }

  let expectedSourceSha;
  try {
    expectedSourceSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    process.stderr.write("TELEGRAM_PHYSICAL_ACCEPTANCE=INVALID checked_out_source_unavailable\n");
    process.exitCode = 1;
    return;
  }

  const result = validatePhysicalAcceptance(
    evidence,
    expectedSourceSha,
    workerVersionId,
    containerImageDigest,
  );
  if (!result.ok) {
    process.stderr.write("TELEGRAM_PHYSICAL_ACCEPTANCE=INCOMPLETE\n");
    for (const error of result.errors) process.stderr.write(`- ${error}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `TELEGRAM_PHYSICAL_ACCEPTANCE=PASS source_sha=${evidence.source_sha} worker_version=${evidence.worker_version_id}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
