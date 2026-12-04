import assert from "node:assert/strict";
import test from "node:test";
import { validatePhysicalAcceptance } from "../scripts/validate-physical-acceptance.mjs";

const account = (twoFactorVerified = false) => ({
  owner_consent: true,
  qr_authorized: true,
  identity_verified: true,
  owner_client_closed: true,
  baseline_initialized: true,
  initial_inbound_recovered: true,
  single_reply_accepted: true,
  recipient_verified_same_chat: true,
  recipient_verified_mobile: true,
  recipient_verified_desktop: true,
  restart_restored: true,
  post_restart_inbound_recovered: true,
  post_restart_reply_verified: true,
  revocation_completed: true,
  restore_after_revocation_denied: true,
  two_factor_verified: twoFactorVerified,
});

const allTrue = (keys) => Object.fromEntries(keys.map((key) => [key, true]));

function completeEvidence() {
  return {
    schema_version: 2,
    source_sha: "805514c1a85136003200da3846484be4bb93304b",
    worker_version_id: "crm-worker-version-123",
    container_image_digest: `sha256:${"a".repeat(64)}`,
    proof_crate_version: "0.1.0",
    grammers_version: "0.12.0",
    runtime_platform: "cloudflare_container",
    run_started_at: "2026-12-03T10:00:00Z",
    run_completed_at: "2026-12-03T11:00:00Z",
    two_factor_account: "A",
    accounts: {
      A: account(true),
      B: account(false),
      C: account(false),
    },
    recipient: allTrue([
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
    ]),
    rights: allTrue([
      "shared_two_employees",
      "personal_employee_assignment",
      "personal_team_assignment",
      "read_only_reply_denied",
      "unauthorized_admin_denied",
      "tenant_isolation",
      "grant_revocation_before_send",
      "independent_conversations",
    ]),
    workflow: allTrue([
      "employee_browser_only",
      "direct_url_after_reload",
      "party_link_and_interaction",
      "exact_employee_attribution",
      "duplicate_intent_single_effect",
      "reply_after_24_hours",
      "customer_opt_out_blocks_reply",
      "lost_crm_response_receipt_recovered",
    ]),
    runtime: allTrue([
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
    ]),
    measurements_ms: { incoming: 1200, outgoing: 900, cold_restart: 3000 },
    safety: allTrue([
      "disposable_accounts_only",
      "no_employee_or_customer_accounts",
      "no_secrets_in_evidence",
      "owner_only_qr_response",
      "owner_only_2fa_input",
      "stop_on_identity_or_chat_mismatch",
      "stop_on_unknown_outcome",
    ]),
    result: "PASS",
  };
}

test("accepts complete sanitized Cloudflare evidence for three working accounts and an independent recipient", () => {
  const result = validatePhysicalAcceptance(completeEvidence());
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("requires every account lifecycle and restart assertion", () => {
  const evidence = completeEvidence();
  evidence.accounts.B.post_restart_inbound_recovered = false;
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("accounts.B.post_restart_inbound_recovered: must be true"));
});

test("requires 2FA on the explicitly selected test account", () => {
  const evidence = completeEvidence();
  evidence.accounts.A.two_factor_verified = false;
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("two_factor_account: selected account did not complete 2FA"));
});

test("does not require 2FA on every account", () => {
  const evidence = completeEvidence();
  evidence.accounts.B.two_factor_verified = false;
  assert.equal(validatePhysicalAcceptance(evidence).ok, true);
});

test("rejects unapproved fields without echoing their names or values", () => {
  const evidence = completeEvidence();
  evidence.accounts.A.api_hash = "must-never-appear-in-output";
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("accounts.A: contains missing or unapproved fields"));
  assert.equal(result.errors.some((error) => error.includes("must-never-appear-in-output")), false);
});

test("rejects free-form notes and root-level credential fields", () => {
  const evidence = completeEvidence();
  evidence.api_hash = "secret";
  evidence.notes = "private Telegram message";
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ["root: contains missing or unapproved fields"]);
});

test("rejects incomplete runtime and safety evidence", () => {
  const evidence = completeEvidence();
  evidence.runtime.unknown_send_not_retried = false;
  evidence.safety.no_secrets_in_evidence = false;
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("runtime.unknown_send_not_retried: must be true"));
  assert.ok(result.errors.includes("safety.no_secrets_in_evidence: must be true"));
});

test("rejects invalid source identity and reversed timestamps", () => {
  const evidence = completeEvidence();
  evidence.source_sha = "not-a-commit";
  evidence.run_started_at = "2026-12-03T12:00:00Z";
  evidence.run_completed_at = "2026-12-03T11:00:00Z";
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("source_sha: expected a full Git commit SHA"));
  assert.ok(result.errors.includes("run timestamps: completion precedes start"));
});

test("never accepts a result that is only a software proof", () => {
  const evidence = completeEvidence();
  evidence.result = "SOFTWARE_PASS";
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("result: physical acceptance is not PASS"));
});

test("requires Cloudflare runtime and immutable deployment identities", () => {
  const evidence = completeEvidence();
  evidence.runtime_platform = "windows";
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("runtime_platform: must be cloudflare_container"));
  assert.equal(
    validatePhysicalAcceptance(completeEvidence(), undefined, "wrong-worker").ok,
    false,
  );
  assert.equal(
    validatePhysicalAcceptance(
      completeEvidence(),
      undefined,
      "crm-worker-version-123",
      `sha256:${"b".repeat(64)}`,
    ).ok,
    false,
  );
});

test("binds evidence to the exact checked-out source SHA", () => {
  const evidence = completeEvidence();
  assert.equal(validatePhysicalAcceptance(evidence, evidence.source_sha).ok, true);
  const result = validatePhysicalAcceptance(
    evidence,
    "0000000000000000000000000000000000000000",
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("source_sha: does not match the checked-out source"));
});


test("rejects a two-account result or missing team access proof", () => {
  const evidence = completeEvidence();
  delete evidence.accounts.C;
  assert.equal(validatePhysicalAcceptance(evidence).ok, false);
  const old = completeEvidence();
  old.schema_version = 1;
  assert.equal(validatePhysicalAcceptance(old).ok, false);
  const team = completeEvidence();
  team.rights.personal_team_assignment = false;
  assert.equal(validatePhysicalAcceptance(team).ok, false);
});

test("requires measured durations and actual lifecycle checks", () => {
  const evidence = completeEvidence();
  evidence.measurements_ms.cold_restart = 0;
  evidence.runtime.missed_alarm_recovered = false;
  evidence.workflow.reply_after_24_hours = false;
  const result = validatePhysicalAcceptance(evidence);
  assert.equal(result.ok, false);
  assert.ok(result.errors.includes("measurements_ms.cold_restart: must be a positive measured duration"));
  assert.ok(result.errors.includes("runtime.missed_alarm_recovered: must be true"));
  assert.ok(result.errors.includes("workflow.reply_after_24_hours: must be true"));
});
