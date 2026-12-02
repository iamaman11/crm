import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

type Sql = (
  statement: string,
  ...bindings: (string | number | null | ArrayBuffer)[]
) => Promise<ReadonlyArray<Record<string, unknown>>>;

export async function verifyTelegramAccountStorage({ sql }: { sql: Sql }) {
  const accountId = "telegram-session-" + randomUUID();
  const identity = "native-a@example.test";
  const runtime = "service:telegram-runtime";
  const requestId = (name: string) => "telegram-" + name + "-" + accountId;

  await sql(
    "INSERT INTO crm_telegram_accounts (" +
      "tenant,account_id,owner_identity,expected_telegram_user_id,mode,status," +
      "session_generation,lease_generation,version,created_at,updated_at," +
      "created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", accountId, identity, 7001, "shared", "pending_qr",
    1, 0, 1, 100, 100, identity, identity, requestId("create"),
  );

  await sql(
    "UPDATE crm_telegram_accounts SET telegram_user_id=?,session_ref=?," +
      "session_key_version=?,status='active',version=2,updated_at=200," +
      "updated_by=?,request_id=? WHERE tenant='tenant-a' AND account_id=?",
    7001, "session-1", 1, identity, requestId("qr-complete"), accountId,
  );

  // Only the runtime service can mutate the account lease.
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_accounts SET lease_owner=?,lease_generation=1," +
      "lease_expires_at=300,version=3,updated_at=210,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    "adapter-1", identity, requestId("forged-lease"), accountId,
  ));

  await sql(
    "UPDATE crm_telegram_accounts SET lease_owner=?,lease_generation=1," +
      "lease_expires_at=300,version=3,updated_at=210,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    "adapter-1", runtime, requestId("lease-acquire"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET lease_expires_at=400,version=4," +
      "updated_at=220,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("lease-renew"), accountId,
  );
  assert.equal(
    (await sql(
      "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' " +
        "AND subject_id=? AND action LIKE 'communications.telegram.account.lease.%'",
      accountId,
    ))[0]?.n,
    1,
    "lease renewal must not flood the business audit",
  );

  // A second process cannot take over before the previous lease expires.
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_accounts SET lease_owner=?,lease_generation=2," +
      "lease_expires_at=500,version=5,updated_at=230,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    "adapter-2", runtime, requestId("early-takeover"), accountId,
  ));
  const stillOwned = (await sql(
    "SELECT lease_owner,lease_generation,lease_expires_at,version " +
      "FROM crm_telegram_accounts WHERE tenant='tenant-a' AND account_id=?",
    accountId,
  ))[0];
  assert.deepEqual(stillOwned, {
    lease_owner: "adapter-1",
    lease_generation: 1,
    lease_expires_at: 400,
    version: 4,
  });

  await sql(
    "UPDATE crm_telegram_accounts SET lease_owner=?,lease_generation=2," +
      "lease_expires_at=600,version=5,updated_at=410,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    "adapter-2", runtime, requestId("lease-takeover"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET lease_owner=NULL,lease_expires_at=NULL," +
      "version=6,updated_at=420,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("lease-release"), accountId,
  );
  assert.equal(
    (await sql(
      "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' " +
        "AND subject_id=? AND action LIKE 'communications.telegram.account.lease.%'",
      accountId,
    ))[0]?.n,
    3,
    "acquire, takeover and release are audited exactly once",
  );

  // Reauth fences the old generation but retains the encrypted session ref
  // until the runtime confirms cleanup. Cleanup is a service-owned same-state
  // transition; only then may the account reconnect with the same Telegram ID.
  await sql(
    "UPDATE crm_telegram_accounts SET status='reauth_required'," +
      "session_generation=2,version=7,updated_at=430,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("reauth"), accountId,
  );
  const fenced = (await sql(
    "SELECT status,session_ref,session_key_version,session_generation " +
      "FROM crm_telegram_accounts WHERE tenant='tenant-a' AND account_id=?",
    accountId,
  ))[0];
  assert.deepEqual(fenced, {
    status: "reauth_required",
    session_ref: "session-1",
    session_key_version: 1,
    session_generation: 2,
  });

  await sql(
    "UPDATE crm_telegram_accounts SET session_ref=NULL,session_key_version=NULL," +
      "version=8,updated_at=440,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("session-cleanup"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET status='active',session_ref=?," +
      "session_key_version=2,version=9,updated_at=450,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    "session-2", runtime, requestId("reconnect"), accountId,
  );

  // A disconnect arriving before reauth cleanup is also valid: it fences the
  // reauth generation again and follows the normal revocation path.
  await sql(
    "UPDATE crm_telegram_accounts SET status='reauth_required'," +
      "session_generation=3,version=10,updated_at=460,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("reauth-again"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET status='revocation_pending'," +
      "session_generation=4,version=11,updated_at=470,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("revoke-begin"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET status='revoked',session_ref=NULL," +
      "session_key_version=NULL,version=12,updated_at=480,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("revoke-complete"), accountId,
  );

  const finalState = (await sql(
    "SELECT status,session_ref,session_key_version,session_generation," +
      "lease_owner,lease_generation,version FROM crm_telegram_accounts " +
      "WHERE tenant='tenant-a' AND account_id=?",
    accountId,
  ))[0];
  assert.deepEqual(finalState, {
    status: "revoked",
    session_ref: null,
    session_key_version: null,
    session_generation: 4,
    lease_owner: null,
    lease_generation: 2,
    version: 12,
  });

  console.log(JSON.stringify({
    event: "crm.native-telegram-account-storage",
    result: "PASS",
    account_session_generation_fencing: true,
    reauth_cleanup: true,
    reconnect_same_identity: true,
    revocation_from_reauth: true,
    lease_service_auth: true,
    lease_expiry_takeover: true,
    lease_fencing_generation: true,
    lease_renewal_not_audited: true,
    lease_owner_changes_audited: true,
  }));
}
