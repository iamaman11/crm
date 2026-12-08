import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PartyService } from "../../../../packages/client/gen/crm/parties/v3/party_pb.js";
import { ContactPointService } from "../../../../packages/client/gen/crm/contact_points/v2/contact_point_pb.js";
import { fixtureRpc } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Sql = (
  statement: string,
  ...bindings: (string | number | null | ArrayBuffer)[]
) => Promise<ReadonlyArray<Record<string, unknown>>>;

export async function verifyTelegramAccountStorage({
  sql, dispatch, admin, runScheduled,
}: { sql: Sql; dispatch: RpcDispatch; admin: string; runScheduled: () => Promise<void> }) {
  const accountId = "telegram-session-" + randomUUID();
  const identity = "native-" + accountId + "@example.test";
  const staffIdentity = "staff-" + accountId + "@example.test";
  const teamMemberIdentity = "team-member-" + accountId + "@example.test";
  const runtime = "service:telegram-runtime";
  const requestId = (name: string) => "telegram-" + name + "-" + accountId;

  await sql(
    "INSERT INTO crm_users (email,tenant_id,role,active) VALUES (?,?,?,?)",
    identity, "tenant-a", "admin", 1,
  );
  await sql(
    "INSERT INTO crm_users (email,tenant_id,role,active) VALUES (?,?,?,?)",
    staffIdentity, "tenant-a", "viewer", 1,
  );
  await sql(
    "INSERT INTO crm_users (email,tenant_id,role,active) VALUES (?,?,?,?)",
    teamMemberIdentity, "tenant-a", "viewer", 1,
  );
  const inactiveOwner = "inactive-owner-" + accountId + "@example.test";
  await sql(
    "INSERT INTO crm_users (email,tenant_id,role,active) VALUES (?,?,?,?)",
    inactiveOwner, "tenant-a", "viewer", 0,
  );
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_accounts (" +
      "tenant,account_id,owner_identity,expected_telegram_user_id,mode,status," +
      "session_generation,lease_generation,version,created_at,updated_at," +
      "created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", "telegram-invalid-owner-" + accountId, inactiveOwner, null,
    "shared", "pending_qr", 1, 0, 1, 90, 90, identity, identity,
    requestId("inactive-owner"),
  ));
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_accounts (" +
      "tenant,account_id,owner_identity,expected_telegram_user_id,mode," +
      "assignment_kind,assignment_id,status,session_generation,lease_generation," +
      "version,created_at,updated_at,created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", "telegram-invalid-team-" + accountId, identity, null,
    "personal", "team", "missing-team-" + accountId, "pending_qr",
    1, 0, 1, 90, 90, identity, identity, requestId("inactive-assignment"),
  ));

  await sql(
    "INSERT INTO crm_telegram_accounts (" +
      "tenant,account_id,owner_identity,expected_telegram_user_id,mode,status," +
      "session_generation,lease_generation,version,created_at,updated_at," +
      "created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", accountId, identity, 7001, "shared", "pending_qr",
    1, 0, 1, 100, 100, identity, identity, requestId("create"),
  );

  // Mutation receipts are tenant-scoped, idempotent and immutable.
  const mutationDigest = new Uint8Array(32).buffer;
  await sql(
    "INSERT INTO crm_telegram_mutation_receipts (" +
      "tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id," +
      "resource_version,original_request_id,created_at" +
    ") VALUES (?,?,?,?,?,?,?,?,?)",
    "tenant-a", "account.start_connection", "start-" + accountId,
    mutationDigest, "account", accountId, 1, requestId("start-receipt"), 100,
  );
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_mutation_receipts (" +
      "tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id," +
      "resource_version,original_request_id,created_at" +
    ") VALUES (?,?,?,?,?,?,?,?,?)",
    "tenant-a", "account.start_connection", "start-" + accountId,
    mutationDigest, "account", accountId, 1, requestId("start-receipt-replay"), 101,
  ));
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_mutation_receipts SET resource_version=2 " +
      "WHERE tenant='tenant-a' AND operation='account.start_connection' " +
      "AND idempotency_key=?",
    "start-" + accountId,
  ));
  await assert.rejects(() => sql(
    "DELETE FROM crm_telegram_mutation_receipts WHERE tenant='tenant-a' " +
      "AND operation='account.start_connection' AND idempotency_key=?",
    "start-" + accountId,
  ));
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_mutation_receipts (" +
      "tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id," +
      "resource_version,original_request_id,created_at" +
    ") VALUES (?,?,?,?,?,?,?,?,?)",
    "tenant-a", "account.start_connection", "start-stale-" + accountId,
    mutationDigest, "account", accountId, 2, requestId("start-stale-version"), 101,
  ));
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_mutation_receipts (" +
      "tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id," +
      "resource_version,original_request_id,created_at" +
    ") VALUES (?,?,?,?,?,?,?,?,?)",
    "tenant-a", "account.start_connection", "start-wrong-kind-" + accountId,
    mutationDigest, "grant", accountId, 1, requestId("start-wrong-kind"), 101,
  ));

  // A pending QR account cannot acquire a processing lease or bind the wrong
  // Telegram identity, even through direct D1 writes.
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_accounts SET lease_owner='adapter-1'," +
      "lease_generation=1,lease_expires_at=300,version=2,updated_at=110," +
      "updated_by=?,request_id=? WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("pending-lease"), accountId,
  ));
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_accounts SET telegram_user_id=7002,session_ref=?," +
      "session_key_version=1,status='active',version=2,updated_at=150," +
      "updated_by=?,request_id=? WHERE tenant='tenant-a' AND account_id=?",
    "wrong-session", runtime, requestId("wrong-qr-identity"), accountId,
  ));
  await sql(
    "UPDATE crm_telegram_accounts SET telegram_user_id=?,session_ref=?," +
      "session_key_version=?,status='active',version=2,updated_at=200," +
      "updated_by=?,request_id=? WHERE tenant='tenant-a' AND account_id=?",
    7001, "session-1", 1, runtime, requestId("qr-complete"), accountId,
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

  // Prepare a real inbound conversation and queued reply while adapter-1
  // owns the account session lease.
  const conversationId = "telegram-conversation-" + accountId;
  const inboundMessageId = "telegram-inbound-" + accountId;
  const permitId = inboundMessageId;
  const grantId = "telegram-grant-" + accountId;
  const replacementGrantId = "telegram-grant-replacement-" + accountId;
  const outboxId = "telegram-outbox-" + accountId;
  const blob = (length: number) => new Uint8Array(length).buffer;
  const teamId = "telegram-team-" + accountId;
  const teamGrantId = "telegram-team-grant-" + accountId;
  const teamState = (version: number) => JSON.stringify({
    team_id: teamId,
    name: "Support",
    description: "",
    active: true,
    member_emails: [teamMemberIdentity],
    queue_coordinators: [],
    version,
  });
  await sql(
    "INSERT INTO crm_access_teams " +
      "(tenant,id,state,version,idem_key,idem_digest,request_id,actor) " +
      "VALUES (?,?,?,?,?,?,?,?)",
    "tenant-a", teamId, teamState(1), 1, "team-create-" + accountId,
    "team-create-digest-" + accountId, requestId("team-create"), identity,
  );

  await sql(
    "INSERT INTO crm_telegram_conversations (" +
      "tenant,conversation_id,account_id,peer_user_id,status,unread_count," +
      "created_at,updated_at,version,created_by,updated_by,created_request_id," +
      "updated_request_id,last_action" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", conversationId, accountId, 8001, "open", 0, 120, 120, 1,
    runtime, runtime, requestId("conversation-create"),
    requestId("conversation-create"), "create",
  );
  await sql(
    "INSERT INTO crm_telegram_messages (" +
      "tenant,message_id,conversation_id,provider_message_id,sender_user_id," +
      "direction,origin,actor_identity,actor_membership_version,reply_permit_id," +
      "body_ciphertext,body_nonce,encryption_key_version,state,occurred_at," +
      "recorded_at,edited_at,deleted_at,version,recorded_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", inboundMessageId, conversationId, 77, 8001,
    "inbound", "telegram", null, null, null,
    blob(16), blob(12), 1, "received", 130, 130, null, null, 1,
    runtime, requestId("inbound-message"),
  );
  await sql(
    "UPDATE crm_telegram_conversations SET unread_count=1,last_message_at=130," +
      "last_message_id=?,version=2,updated_at=131,updated_by=?," +
      "updated_request_id=?,last_action='inbound_update' " +
      "WHERE tenant='tenant-a' AND conversation_id=?",
    inboundMessageId, runtime, requestId("conversation-inbound"), conversationId,
  );
  const assign = (actor: string) => sql(
    "UPDATE crm_telegram_conversations SET assigned_kind='employee'," +
      "assigned_id=?,version=3,updated_at=132,updated_by=?," +
      "updated_request_id=?,last_action='assign' " +
      "WHERE tenant='tenant-a' AND conversation_id=?",
    staffIdentity, actor, requestId("conversation-assign"), conversationId,
  );
  // Even an admin cannot assign a conversation to a subject without access.
  await assert.rejects(() => assign(identity), /COMMUNICATIONS_CONVERSATION_ASSIGNMENT_INVALID/);
  await sql(
    "INSERT INTO crm_telegram_account_grants (" +
      "tenant,grant_id,account_id,subject_kind,subject_id,permission,status,version," +
      "created_at,updated_at,created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", grantId, accountId, "employee", staffIdentity, "reply",
    "active", 1, 125, 125, identity, identity,
    requestId("grant-create"),
  );
  await assert.rejects(() => assign(staffIdentity), /COMMUNICATIONS_CONVERSATION_ASSIGNMENT_INVALID/);
  await assign(identity);

  // The actual Party and ContactPoint owners create the identity records.
  const partyId = "party-" + accountId;
  const contactPointId = "contact-" + accountId;
  const party = await fixtureRpc(dispatch, PartyService.method.createParty, admin, {
    partyId, kind: 2, displayName: "Telegram fixture customer",
    precondition: { idempotencyKey: requestId("party-create") },
  });
  assert.equal(party.status, 200);
  assert.equal(party.body.party?.partyId, partyId);
  const contact = await fixtureRpc(dispatch, ContactPointService.method.createContactPoint, admin, {
    contactPointId, partyId, kind: 5, value: "telegram:8001", preferred: false,
    precondition: { idempotencyKey: requestId("contact-create") },
  });
  assert.equal(contact.status, 200);
  assert.equal(contact.body.contactPoint?.normalizedValue, "telegram:8001");
  const link = (actor: string, contactId: string) => sql(
    "UPDATE crm_telegram_conversations SET party_id=?," +
      "contact_point_id=?,party_link_source='manual_review'," +
      "version=4,updated_at=133,updated_by=?,updated_request_id=?," +
      "last_action='link_party' WHERE tenant='tenant-a' AND conversation_id=?",
    partyId, contactId, actor, requestId("conversation-link"), conversationId,
  );
  await assert.rejects(() => link(identity, "missing-" + contactPointId),
    /COMMUNICATIONS_CONVERSATION_PARTY_LINK_INVALID/);
  await assert.rejects(() => link(staffIdentity, contactPointId),
    /COMMUNICATIONS_CONVERSATION_PARTY_LINK_INVALID/);
  await link(identity, contactPointId);
  await sql(
    "UPDATE crm_telegram_conversations SET unread_count=0,version=5," +
      "updated_at=134,updated_by=?,updated_request_id=?,last_action='mark_read' " +
      "WHERE tenant='tenant-a' AND conversation_id=?",
    staffIdentity, requestId("conversation-read"), conversationId,
  );
  await sql(
    "UPDATE crm_telegram_messages SET body_ciphertext=?,body_nonce=?," +
      "encryption_key_version=1,state='edited',edited_at=140,updated_by=?," +
      "update_request_id=?,version=2 " +
      "WHERE tenant='tenant-a' AND message_id=?",
    blob(20), blob(12), runtime, requestId("inbound-edit"), inboundMessageId,
  );
  assert.equal(
    (await sql(
      "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' " +
        "AND subject_id=? AND action LIKE 'communications.telegram.conversation.%'",
      conversationId,
    ))[0]?.n,
    5,
    "conversation create, inbound update and human changes are audited",
  );
  assert.equal(
    (await sql(
      "SELECT COUNT(*) AS n FROM crm_audit WHERE tenant_id='tenant-a' " +
        "AND subject_id=? AND action='communications.telegram.message.edited' " +
        "AND actor=? AND request_id=?",
      inboundMessageId, runtime, requestId("inbound-edit"),
    ))[0]?.n,
    1,
    "Telegram message edits are audited as provider updates",
  );
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_reply_permits (" +
      "tenant,permit_id,conversation_id,source_inbound_message_id,purpose," +
      "status,issued_at,version,issuer_kind,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", "premature-" + permitId, conversationId, inboundMessageId,
    "customer_support", "active", 129, 1, "inbound_message",
    requestId("premature-permit"),
  ));
  assert.deepEqual((await sql(
    "SELECT permit_id,source_inbound_message_id,purpose,status,issued_at,version " +
      "FROM crm_telegram_reply_permits WHERE tenant='tenant-a' AND conversation_id=?",
    conversationId,
  ))[0], {
    permit_id: permitId,
    source_inbound_message_id: inboundMessageId,
    purpose: "customer_support",
    status: "active",
    issued_at: 130,
    version: 1,
  }, "inbound projection atomically establishes the durable support permit");
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_account_grants (" +
      "tenant,grant_id,account_id,subject_kind,subject_id,permission,status,version," +
      "created_at,updated_at,created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", "telegram-grant-inactive-" + accountId, accountId,
    "employee", "missing-member-" + accountId + "@example.test", "read",
    "active", 1, 144, 144, identity, identity, requestId("inactive-grant-subject"),
  ));
  await sql(
    "INSERT INTO crm_telegram_account_grants (" +
      "tenant,grant_id,account_id,subject_kind,subject_id,permission,status,version," +
      "created_at,updated_at,created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", teamGrantId, accountId, "team", teamId, "reply",
    "active", 1, 520, 520, identity, identity, requestId("team-grant-create"),
  );

  const insertTeamOutbox = async (
    outboxId: string,
    key: string,
    randomId: number,
    teamVersion: number,
    createdAt: number,
    operation: string,
  ) => sql(
    "INSERT INTO crm_telegram_outbox (" +
      "tenant,outbox_id,account_id,conversation_id,reply_permit_id,reply_grant_id," +
      "reply_grant_version,reply_team_version,session_generation,session_lease_owner," +
      "session_lease_generation,idempotency_key,random_id,payload_digest,body_ciphertext," +
      "body_nonce,encryption_key_version,actor_identity,actor_membership_version,state," +
      "lease_generation,lease_expires_at,retry_after,provider_message_id,error_code," +
      "version,created_at,updated_at,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,'queued',0,NULL,NULL,NULL,NULL,1,?,?,?)",
    "tenant-a", outboxId, accountId, conversationId, permitId, teamGrantId, 1,
    teamVersion, 1, key, randomId, blob(32), blob(16), blob(12), 1,
    teamMemberIdentity, 1, createdAt, createdAt, requestId(operation),
  );

  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_outbox (" +
      "tenant,outbox_id,account_id,conversation_id,reply_permit_id,reply_grant_id," +
      "reply_grant_version,reply_team_version,session_generation,idempotency_key," +
      "random_id,payload_digest,body_ciphertext,body_nonce,encryption_key_version," +
      "actor_identity,actor_membership_version,state,created_at,updated_at,request_id" +
    ") VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?, 'queued',129,129,?)",
    "tenant-a", "premature-" + outboxId, accountId, conversationId, permitId,
    grantId, 1, 1, "premature-reply-" + accountId, 9000, blob(32), blob(16),
    blob(12), 1, staffIdentity, 1, requestId("premature-reply"),
  ));
  assert.equal((await sql(
    "SELECT COUNT(*) AS n FROM crm_telegram_mutation_receipts WHERE tenant='tenant-a' " +
      "AND operation='outbox.queue_reply' AND idempotency_key=?",
    "premature-reply-" + accountId,
  ))[0]?.n, 0, "a rejected enqueue cannot create a receipt");
  await sql(
    "INSERT INTO crm_telegram_outbox (" +
      "tenant,outbox_id,account_id,conversation_id,reply_permit_id,reply_grant_id," +
      "reply_grant_version,reply_team_version,session_generation,session_lease_owner," +
      "session_lease_generation,idempotency_key,random_id,payload_digest,body_ciphertext," +
      "body_nonce,encryption_key_version,actor_identity,actor_membership_version,state," +
      "lease_generation,lease_expires_at,retry_after,provider_message_id,error_code," +
      "version,created_at,updated_at,request_id" +
    ") VALUES (?,?,?,?,?,?,?,NULL,?,NULL,NULL,?,?,?,?,?,?,?,?,'queued',0,NULL,NULL,NULL,NULL,1,150,150,?)",
    "tenant-a", outboxId, accountId, conversationId, permitId, grantId, 1, 1,
    "reply-" + accountId, 9001, blob(32), blob(16), blob(12), 1,
    staffIdentity, 1, requestId("outbox-create"),
  );
  const readQueueReceipt = async () => (await sql(
    "SELECT resource_kind,resource_id,resource_version,original_request_id,created_at " +
      "FROM crm_telegram_mutation_receipts WHERE tenant='tenant-a' " +
      "AND operation='outbox.queue_reply' AND idempotency_key=?",
    "reply-" + accountId,
  ))[0];
  const originalQueueReceipt = {
    resource_kind: "outbox",
    resource_id: outboxId,
    resource_version: 1,
    original_request_id: requestId("outbox-create"),
    created_at: 150,
  };
  assert.deepEqual(await readQueueReceipt(), originalQueueReceipt);
  // A receipt cannot certify a different key or original operation.
  await assert.rejects(() => sql(
    "INSERT INTO crm_telegram_mutation_receipts (" +
      "tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id," +
      "resource_version,original_request_id,created_at" +
      ") VALUES (?,?,?,?,?,?,?,?,?)",
    "tenant-a", "outbox.queue_reply", "wrong-" + accountId, blob(32),
    "outbox", outboxId, 1, requestId("outbox-create"), 150,
  ));
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_mutation_receipts SET resource_version=2 " +
      "WHERE tenant='tenant-a' AND operation='outbox.queue_reply' AND idempotency_key=?",
    "reply-" + accountId,
  ));
  await assert.rejects(() => sql(
    "DELETE FROM crm_telegram_mutation_receipts WHERE tenant='tenant-a' " +
      "AND operation='outbox.queue_reply' AND idempotency_key=?",
    "reply-" + accountId,
  ));
  await sql(
    "UPDATE crm_telegram_outbox SET state='claimed',lease_generation=1," +
      "lease_expires_at=500,session_lease_owner='adapter-1'," +
      "session_lease_generation=1,version=2,updated_at=240 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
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

  // The old process still has a valid outbox claim, but its account-session
  // lease has been fenced. It cannot start the MTProto write.
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_outbox SET state='sending',version=3,updated_at=420 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  ));
  // The replacement cannot steal the outbox claim before its own lease expires.
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_outbox SET lease_generation=2,lease_expires_at=700," +
      "session_lease_owner='adapter-2',session_lease_generation=2," +
      "version=3,updated_at=420 WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  ));

  // Once the outbox claim expires, the new session lease can reclaim it.
  await sql(
    "UPDATE crm_telegram_outbox SET lease_generation=2,lease_expires_at=700," +
      "session_lease_owner='adapter-2',session_lease_generation=2," +
      "version=3,updated_at=510 WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  );
  await sql(
    "UPDATE crm_telegram_outbox SET state='sending',version=4,updated_at=520 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  );

  // A deleted historical message loses its body, not the already established
  // support relationship. Explicit revocation is tested below.
  await sql(
    "UPDATE crm_telegram_messages SET state='tombstoned',body_ciphertext=NULL," +
      "body_nonce=NULL,encryption_key_version=NULL,deleted_at=525,version=3," +
      "updated_by=?,update_request_id=? WHERE tenant='tenant-a' AND message_id=?",
    runtime, requestId("delete-inbound-source"), inboundMessageId,
  );
  // The same old inbound authorization remains valid a month later.
  const monthLater = 30 * 24 * 60 * 60 * 1_000_000_000 + 140;
  const lateOutboxId = "telegram-outbox-late-" + accountId;
  await insertTeamOutbox(
    lateOutboxId, "reply-late-" + accountId, 9199, 1, monthLater,
    "outbox-late-create",
  );
  assert.equal((await sql(
    "SELECT state FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",
    lateOutboxId,
  ))[0]?.state, "queued", "old inbound messages do not impose a reply window");

  const hasPinnedAuthority = async (id: string) => Number((await sql(
    "SELECT count(*) AS n FROM crm_telegram_outbox_reply_authority WHERE tenant='tenant-a' AND outbox_id=?",id,
  ))[0]?.n)===1;
  assert.equal(await hasPinnedAuthority(lateOutboxId),true);

  // The D1 boundary must reject stale team membership/version both when the
  // adapter claims a queued reply and again immediately before provider send.
  const staleTeamOutboxId = "telegram-outbox-stale-team-" + accountId;
  await insertTeamOutbox(
    staleTeamOutboxId, "reply-stale-team-" + accountId, 9101, 1, 530,
    "outbox-stale-team-create",
  );
  await sql(
    "UPDATE crm_access_teams SET state=?,version=2,idem_key=?,idem_digest=?," +
      "request_id=?,actor=? WHERE tenant='tenant-a' AND id=?",
    teamState(2), "team-update-" + accountId, "team-update-digest-" + accountId,
    requestId("team-update"), identity, teamId,
  );
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_outbox SET state='claimed',lease_generation=1," +
      "lease_expires_at=650,session_lease_owner='adapter-2'," +
      "session_lease_generation=2,version=2,updated_at=535 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    staleTeamOutboxId,
  ));

  assert.equal(await hasPinnedAuthority(staleTeamOutboxId),false);
  assert.equal(await hasPinnedAuthority(lateOutboxId),false);
  const staleMemberOutboxId = "telegram-outbox-stale-member-" + accountId;
  await insertTeamOutbox(
    staleMemberOutboxId, "reply-stale-member-" + accountId, 9102, 2, 540,
    "outbox-stale-member-create",
  );
  await sql(
    "UPDATE crm_telegram_outbox SET state='claimed',lease_generation=1," +
      "lease_expires_at=650,session_lease_owner='adapter-2'," +
      "session_lease_generation=2,version=2,updated_at=545 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    staleMemberOutboxId,
  );
  await sql(
    "UPDATE crm_users SET version=2 WHERE tenant_id='tenant-a' AND email=?",
    teamMemberIdentity,
  );
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_outbox SET state='sending',version=3,updated_at=555 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    staleMemberOutboxId,
  ));

  assert.equal(await hasPinnedAuthority(staleMemberOutboxId),false);

  // Revoking and reissuing the same employee grant must not revive an old
  // queued intent. The original outbox remains bound to grantId/version 1.
  const staleGrantOutboxId = "telegram-outbox-stale-grant-" + accountId;
  await sql(
    "INSERT INTO crm_telegram_outbox (" +
      "tenant,outbox_id,account_id,conversation_id,reply_permit_id,reply_grant_id," +
      "reply_grant_version,reply_team_version,session_generation,session_lease_owner," +
      "session_lease_generation,idempotency_key,random_id,payload_digest,body_ciphertext," +
      "body_nonce,encryption_key_version,actor_identity,actor_membership_version,state," +
      "lease_generation,lease_expires_at,retry_after,provider_message_id,error_code," +
      "version,created_at,updated_at,request_id" +
    ") VALUES (?,?,?,?,?,?,?,NULL,?,NULL,NULL,?,?,?,?,?,?,?,?,'queued',0,NULL,NULL,NULL,NULL,1,530,530,?)",
    "tenant-a", staleGrantOutboxId, accountId, conversationId, permitId, grantId, 1, 1,
    "reply-stale-grant-" + accountId, 9002, blob(32), blob(16), blob(12), 1,
    staffIdentity, 1, requestId("outbox-stale-grant-create"),
  );
  await sql(
    "UPDATE crm_telegram_account_grants SET status='revoked',version=2," +
      "updated_at=540,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND grant_id=?",
    identity, requestId("grant-revoke"), grantId,
  );
  await sql(
    "INSERT INTO crm_telegram_account_grants (" +
      "tenant,grant_id,account_id,subject_kind,subject_id,permission,status,version," +
      "created_at,updated_at,created_by,updated_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", replacementGrantId, accountId, "employee", staffIdentity, "reply",
    "active", 1, 541, 541, identity, identity,
    requestId("grant-reissue"),
  );
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_outbox SET state='claimed',lease_generation=1," +
      "lease_expires_at=580,session_lease_owner='adapter-2'," +
      "session_lease_generation=2,version=2,updated_at=550 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    staleGrantOutboxId,
  ));

  // A new intent using the replacement grant is still blocked when the
  // source conversation's persistent ReplyPermit is explicitly revoked.
  const stalePermitOutboxId = "telegram-outbox-stale-permit-" + accountId;
  await sql(
    "INSERT INTO crm_telegram_outbox (" +
      "tenant,outbox_id,account_id,conversation_id,reply_permit_id,reply_grant_id," +
      "reply_grant_version,reply_team_version,session_generation,session_lease_owner," +
      "session_lease_generation,idempotency_key,random_id,payload_digest,body_ciphertext," +
      "body_nonce,encryption_key_version,actor_identity,actor_membership_version,state," +
      "lease_generation,lease_expires_at,retry_after,provider_message_id,error_code," +
      "version,created_at,updated_at,request_id" +
    ") VALUES (?,?,?,?,?,?,?,NULL,?,NULL,NULL,?,?,?,?,?,?,?,?,'queued',0,NULL,NULL,NULL,NULL,1,560,560,?)",
    "tenant-a", stalePermitOutboxId, accountId, conversationId, permitId,
    replacementGrantId, 1, 1, "reply-stale-permit-" + accountId, 9003,
    blob(32), blob(16), blob(12), 1, staffIdentity, 1,
    requestId("outbox-stale-permit-create"),
  );
  await sql(
    "UPDATE crm_telegram_reply_permits SET status='revoked',version=2 " +
      "WHERE tenant='tenant-a' AND permit_id=?",
    permitId,
  );
  await sql(
    "INSERT INTO crm_telegram_messages (" +
      "tenant,message_id,conversation_id,provider_message_id,sender_user_id," +
      "direction,origin,body_ciphertext,body_nonce,encryption_key_version,state," +
      "occurred_at,recorded_at,version,recorded_by,request_id" +
    ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    "tenant-a", "telegram-after-revoke-" + accountId, conversationId, 79, 8001,
    "inbound", "telegram", blob(16), blob(12), 1, "received",
    570, 570, 1, runtime, requestId("inbound-after-revoke"),
  );
  assert.deepEqual(await sql(
    "SELECT permit_id,status FROM crm_telegram_reply_permits " +
      "WHERE tenant='tenant-a' AND conversation_id=?",
    conversationId,
  ), [{ permit_id: permitId, status: "revoked" }],
    "new inbound messages cannot silently reverse explicit revocation");
  await assert.rejects(() => sql(
    "UPDATE crm_telegram_outbox SET state='claimed',lease_generation=1," +
      "lease_expires_at=590,session_lease_owner='adapter-2'," +
      "session_lease_generation=2,version=2,updated_at=580 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    stalePermitOutboxId,
  ));

  assert.equal(await hasPinnedAuthority(staleGrantOutboxId),false);
  assert.equal(await hasPinnedAuthority(stalePermitOutboxId),false);
  // Real scheduled Worker retires the oldest stale authorization without
  // a provider call. The unrelated SENDING intent must remain reconcilable.
  await runScheduled();
  const retired=(await sql("SELECT state,error_code FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",staleTeamOutboxId))[0];
  assert.deepEqual(retired,{state:"cancelled",error_code:"reply_not_authorized"});
  assert.equal(Number((await sql("SELECT count(*) AS n FROM crm_telegram_dispatch_attempts WHERE tenant='tenant-a' AND outbox_id=?",staleTeamOutboxId))[0]?.n),0);
  assert.equal((await sql("SELECT state FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",outboxId))[0]?.state,"sending");
  console.log(JSON.stringify({event:"crm.native-communications-stale-authorization",result:"PASS",team_version:true,member_version:true,permit_revoked:true,grant_revoked:true,scheduled_cancellation:true,started_preserved:true}));

  // A provider acceptance that arrives after the account lease expires is still
  // recorded; it must not be discarded or retried as a second send.
  await sql(
    "UPDATE crm_telegram_outbox SET state='accepted_by_telegram'," +
      "provider_message_id=88,lease_expires_at=NULL,version=5,updated_at=610 " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  );
  const acceptedOutbox = (await sql(
    "SELECT state,provider_message_id,session_lease_owner," +
      "session_lease_generation,version FROM crm_telegram_outbox " +
      "WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  ))[0];
  assert.deepEqual(acceptedOutbox, {
    state: "accepted_by_telegram",
    provider_message_id: 88,
    session_lease_owner: "adapter-2",
    session_lease_generation: 2,
    version: 5,
  });
  assert.deepEqual(await readQueueReceipt(), originalQueueReceipt,
    "transport transitions never rewrite the initial QueueReply receipt");

  await sql(
    "UPDATE crm_telegram_conversations SET status='suppressed',version=6,updated_at=611," +
      "updated_by=?,updated_request_id=?,last_action='status' " +
      "WHERE tenant='tenant-a' AND conversation_id=?",
    staffIdentity, requestId("peer-suppression"), conversationId,
  );
  assert.equal((await sql(
    "SELECT state FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",
    lateOutboxId,
  ))[0]?.state, "cancelled", "explicit refusal cancels waiting replies");
  assert.equal((await sql(
    "SELECT state FROM crm_telegram_outbox WHERE tenant='tenant-a' AND outbox_id=?",
    outboxId,
  ))[0]?.state, "accepted_by_telegram", "refusal cannot erase provider acceptance");
  assert.deepEqual(await sql(
    "SELECT peer_user_id FROM crm_telegram_suppressed_peers WHERE tenant='tenant-a' AND peer_user_id=8001",
  ), [{ peer_user_id: 8001 }]);

  await sql(
    "UPDATE crm_telegram_accounts SET lease_owner=NULL,lease_expires_at=NULL," +
      "version=6,updated_at=620,updated_by=?,request_id=? " +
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
      "session_generation=2,version=7,updated_at=630,updated_by=?,request_id=? " +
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
      "version=8,updated_at=640,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("session-cleanup"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET status='active',session_ref=?," +
      "session_key_version=2,version=9,updated_at=650,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    "session-2", runtime, requestId("reconnect"), accountId,
  );

  // A disconnect arriving before reauth cleanup is also valid: it fences the
  // reauth generation again and follows the normal revocation path.
  await sql(
    "UPDATE crm_telegram_accounts SET status='reauth_required'," +
      "session_generation=3,version=10,updated_at=660,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("reauth-again"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET status='revocation_pending'," +
      "session_generation=4,version=11,updated_at=670,updated_by=?,request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=?",
    runtime, requestId("revoke-begin"), accountId,
  );
  await sql(
    "UPDATE crm_telegram_accounts SET status='revoked',session_ref=NULL," +
      "session_key_version=NULL,version=12,updated_at=680,updated_by=?,request_id=? " +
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
