import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  TelegramAccountMode,
  TelegramAccountPermission,
  TelegramAccountService,
  TelegramInboxService,
  TelegramConversationStatus,
  TelegramMessageStatus,
} from "../../../../packages/client/gen/crm/communications/v2/telegram_pb.js";
import { fixtureRpc, fixtureRpcError } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";
import type { RpcDispatch } from "../../../../packages/client/test/cloudflare-rpc-fixture.ts";

type Fixture = {
  dispatch: RpcDispatch;
  sql: (query: string, ...params: string[]) => Promise<ReadonlyArray<Record<string, unknown>>>;
  admin: string;
  viewer: string;
  tenantB: string;
  jwt: (email: string) => string;
};

const receipt = (value: { requestId: string; resourceVersion: bigint } | undefined, response: { headers: Pick<Headers, "get"> }, version: bigint) => {
  assert.ok(value, "mutation/control receipt is required");
  assert.equal(value.requestId, response.headers.get("x-request-id"));
  assert.equal(value.resourceVersion, version);
};

export async function verifyTelegramAccountRpc({ dispatch, sql, admin, viewer, tenantB, jwt }: Fixture) {
  const rpc = TelegramAccountService.method;
  const ownerEmail = "telegram-owner-" + randomUUID() + "@example.test";
  await sql(
    "INSERT INTO crm_users(email,tenant_id,role,active) VALUES(?,?,?,1)",
    ownerEmail, "tenant-a", "viewer",
  );
  const owner = jwt(ownerEmail);
  const accountId = "telegram-account-" + randomUUID();
  const activeAccountId = "telegram-account-" + randomUUID();
  const create = async (id: string, expectedId: bigint) => {
    const response = await fixtureRpc(dispatch, rpc.createTelegramAccount, admin, {
      accountId: id,
      ownerIdentity: ownerEmail,
      mode: TelegramAccountMode.SHARED,
      expectedTelegramUserId: expectedId,
      precondition: { idempotencyKey: "telegram-create-" + randomUUID() },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.account?.accountId, id);
    assert.equal(response.body.account?.status, 1);
    receipt(response.body.receipt, response, 1n);
    return response.body.account;
  };

  await create(accountId, 12345n);

  // QR start, poll and 2FA are owner-only, one-shot Runtime operations.
  // The native workerd fixture has no Telegram Container credentials, so the
  // correct result is a durable typed RUNNER_UNAVAILABLE outcome, never a fake login.
  const startOperation = randomUUID();
  const start = await fixtureRpc(dispatch, rpc.startOwnerConnection, owner, {
    accountId,
    precondition: { idempotencyKey: startOperation },
  });
  assert.equal(start.status, 200);
  assert.equal(start.body.connectionPhase, 5, "unavailable Runtime must be explicit FAILED, not a fake QR");
  assert.equal(start.body.failureCode, "runner_unavailable");
  receipt(start.body.receipt, start, 1n);
  assert.equal(start.body.receipt?.originalRequestId, startOperation);
  assert.equal(start.body.loginUri, undefined, "no QR credential may be fabricated");

  const poll = await fixtureRpc(dispatch, rpc.pollOwnerConnection, owner, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
  });
  assert.equal(poll.status, 200);
  assert.equal(poll.body.failureCode, "runner_unavailable");
  receipt(poll.body.receipt, poll, 1n);

  const password = await fixtureRpc(dispatch, rpc.completeAccountPassword, owner, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
    password: new TextEncoder().encode("native-fixture-not-a-real-password"),
  });
  assert.equal(password.status, 200);
  assert.equal(password.body.connectionPhase, 5);
  assert.equal(password.body.failureCode, "runner_unavailable");
  receipt(password.body.receipt, password, 1n);
  assert.equal(JSON.stringify(password.body, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value).includes("native-fixture-not-a-real-password"), false);

  const notOwnerStart = await fixtureRpcError(dispatch, rpc.startOwnerConnection, viewer, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
  });
  assert.equal(notOwnerStart.status, 403, "only the account owner can obtain QR");
  const notOwnerPassword = await fixtureRpcError(dispatch, rpc.completeAccountPassword, viewer, {
    accountId,
    precondition: { idempotencyKey: randomUUID() },
    password: new TextEncoder().encode("must-not-be-forwarded"),
  });
  assert.equal(notOwnerPassword.status, 403, "only the account owner can submit 2FA");

  const confirm = await fixtureRpc(dispatch, rpc.confirmAccountConnection, owner, {
    accountId,
    precondition: { expectedVersion: 1n, idempotencyKey: "telegram-confirm-" + randomUUID() },
  });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.changed, false, "an unverified Telegram identity must not activate the CRM account");
  assert.equal(confirm.body.receipt, undefined);
  assert.equal(confirm.body.connectionPhase, 5);
  assert.equal(confirm.body.failureCode, "runner_unavailable");

  const ownerStatus = await fixtureRpc(dispatch, rpc.getAccountConnectionStatus, owner, { accountId });
  assert.equal(ownerStatus.status, 200);
  assert.equal(ownerStatus.body.connectionPhase, 5);
  assert.equal(ownerStatus.body.failureCode, "runner_unavailable");

  await create(activeAccountId, 67890n);
  const runtimeName = "crm-telegram-v1-" + createHash("sha256")
    .update("crm-telegram-runtime-v1\0tenant-a\0" + activeAccountId)
    .digest("hex");
  const seedRequest = randomUUID();
  await sql(
    "UPDATE crm_telegram_accounts SET status='active',telegram_user_id=?,session_ref=?,session_key_version=1," +
      "version=version+1,updated_at=updated_at+1,updated_by='service:telegram-runtime',request_id=? " +
      "WHERE tenant='tenant-a' AND account_id=? AND status='pending_qr'",
    "67890", runtimeName + ":1", seedRequest, activeAccountId,
  );
  const activeRow = (await sql(
    "SELECT status,version,session_ref,session_key_version FROM crm_telegram_accounts " +
      "WHERE tenant='tenant-a' AND account_id=?",
    activeAccountId,
  ))[0];
  assert.equal(activeRow?.status, "active");
  assert.equal(activeRow?.version, 2);

  const setGrant = async (permission: TelegramAccountPermission, label: string) => {
    const response = await fixtureRpc(dispatch, rpc.setAccountGrant, admin, {
      accountId: activeAccountId,
      subject: { owner: { case: "assigneeIdentity", value: "native-viewer@example.test" } },
      permission,
      precondition: { idempotencyKey: "telegram-" + label + "-" + randomUUID() },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.grant?.permission, permission);
    assert.ok(response.body.grant, "grant response must contain the persisted grant");
    receipt(response.body.receipt, response, 1n);
    return response.body.grant;
  };

  const readGrant = await setGrant(TelegramAccountPermission.READ, "read");
  const replyGrant = await setGrant(TelegramAccountPermission.REPLY, "reply");
  const visible = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, viewer, { page: { pageSize: 25 } });
  assert.equal(visible.status, 200);
  assert.ok(visible.body.accounts.some(item => item.accountId === activeAccountId));
  const firstPage = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, admin, { page: { pageSize: 1 } });
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.accounts.length, 1);
  const firstAccount = firstPage.body.accounts[0];
  const accountPageToken = firstPage.body.pageInfo?.nextPageToken;
  assert.ok(firstAccount);
  assert.ok(accountPageToken);
  assert.equal(accountPageToken, firstAccount.accountId);
  const secondPage = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, admin, {
    page: { pageSize: 1, pageToken: accountPageToken },
  });
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.body.accounts.length, 1);
  const secondAccount = secondPage.body.accounts[0];
  assert.ok(secondAccount);
  assert.notEqual(secondAccount.accountId, firstAccount.accountId);
  const status = await fixtureRpc(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId });
  assert.equal(status.status, 200);
  assert.equal(status.body.account?.status, 3, "active account is visible through a live grant");
  assert.equal(status.body.connectionPhase, 4);

  const tenantIsolation = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, tenantB, { page: { pageSize: 25 } });
  assert.equal(tenantIsolation.status, 200);
  assert.equal(tenantIsolation.body.accounts.some(item => item.accountId === activeAccountId), false);

  const inbox = TelegramInboxService.method;
  const conversationId = "telegram-conversation-" + randomUUID();
  const anotherConversation = "telegram-conversation-" + randomUUID();
  const deletedId = "telegram-message-" + randomUUID();
  const runtime = "service:telegram-runtime";
  for (const [id, peer, name] of [
    [conversationId, "801", "Inbox fixture primary"],
    [anotherConversation, "802", "Inbox fixture second"],
  ] as const) {
    const req = randomUUID();
    await sql("INSERT INTO crm_telegram_conversations " +
      "(tenant,conversation_id,account_id,peer_user_id,peer_display_name,status,unread_count,version," +
      "created_at,updated_at,created_by,updated_by,created_request_id,updated_request_id,last_action) " +
      "VALUES('tenant-a',?,?,?,?,'open',0,1,100,100,?,?,?,?,'create')",
      id,activeAccountId,peer,name,runtime,runtime,req,req);
  }
  await sql("INSERT INTO crm_telegram_messages " +
    "(tenant,message_id,conversation_id,provider_message_id,sender_user_id,direction,origin,state," +
    "occurred_at,recorded_at,deleted_at,version,recorded_by,request_id) " +
    "VALUES('tenant-a',?,?,78,801,'inbound','telegram','tombstoned',130,131,132,1,?,?)",
    deletedId,conversationId,runtime,randomUUID());
  const filtered = await fixtureRpc(dispatch,inbox.listConversations,viewer,{
    accountId:activeAccountId,status:TelegramConversationStatus.OPEN,search:"primary",
  });
  assert.equal(filtered.status,200);
  assert.deepEqual(filtered.body.conversations.map(x=>x.conversationId),[conversationId]);
  const firstInboxPage = await fixtureRpc(dispatch,inbox.listConversations,viewer,{
    accountId:activeAccountId,page:{pageSize:1},
  });
  assert.equal(firstInboxPage.status,200);
  const inboxPageToken = firstInboxPage.body.pageInfo?.nextPageToken;
  assert.ok(inboxPageToken);
  const nextInboxPage = await fixtureRpc(dispatch,inbox.listConversations,viewer,{
    accountId:activeAccountId,page:{pageSize:1,pageToken:inboxPageToken},
  });
  assert.equal(nextInboxPage.status,200);
  assert.equal(new Set([...firstInboxPage.body.conversations,...nextInboxPage.body.conversations]
    .map(x=>x.conversationId)).size,2);
  assert.equal((await fixtureRpc(dispatch,inbox.getConversation,viewer,{conversationId})).body.conversation?.conversationId,conversationId);
  const timeline = await fixtureRpc(dispatch,inbox.listMessages,viewer,{conversationId,page:{pageSize:1}});
  assert.equal(timeline.status,200);
  assert.equal(timeline.body.entries.length,1);
  const firstEntry = timeline.body.entries[0];
  assert.ok(firstEntry);
  const tombstone = firstEntry.entry;
  if (tombstone.case !== "message") throw Error("expected tombstone");
  assert.equal(tombstone.value.messageId,deletedId);
  assert.equal(tombstone.value.status,TelegramMessageStatus.TOMBSTONED);
  assert.equal(tombstone.value.bodyText,"");
  for (const token of [admin,owner,tenantB]) {
    const hiddenInbox = await fixtureRpc(dispatch,inbox.listConversations,token,{accountId:activeAccountId});
    assert.equal(hiddenInbox.status,200);
    assert.deepEqual(hiddenInbox.body.conversations,[]);
    assert.equal((await fixtureRpcError(dispatch,inbox.getConversation,token,{conversationId})).status,403);
    assert.equal((await fixtureRpcError(dispatch,inbox.listMessages,token,{conversationId})).status,403);
  }

  const revokeReply = await fixtureRpc(dispatch, rpc.revokeAccountGrant, admin, {
    grantId: replyGrant.grantId,
    precondition: { expectedVersion: 1n, idempotencyKey: "telegram-revoke-reply-" + randomUUID() },
  });
  assert.equal(revokeReply.status, 200);
  assert.equal(revokeReply.body.grant?.status, 2);
  receipt(revokeReply.body.receipt, revokeReply, 2n);
  assert.equal((await fixtureRpc(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId })).status, 200,
    "READ remains after REPLY is revoked");

  const revokeRead = await fixtureRpc(dispatch, rpc.revokeAccountGrant, admin, {
    grantId: readGrant.grantId,
    precondition: { expectedVersion: 1n, idempotencyKey: "telegram-revoke-read-" + randomUUID() },
  });
  assert.equal(revokeRead.status, 200);
  assert.equal(revokeRead.body.grant?.status, 2);
  receipt(revokeRead.body.receipt, revokeRead, 2n);
  assert.equal((await fixtureRpcError(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId })).status, 403);
  assert.equal((await fixtureRpcError(dispatch, inbox.listMessages, viewer, { conversationId })).status, 403);
  const hidden = await fixtureRpc(dispatch, rpc.listAccessibleAccounts, viewer, { page: { pageSize: 25 } });
  assert.equal(hidden.body.accounts.some(item => item.accountId === activeAccountId), false);

  const disconnect = await fixtureRpc(dispatch, rpc.disconnectAccount, admin, {
    accountId: activeAccountId,
    precondition: { expectedVersion: 2n, idempotencyKey: "telegram-disconnect-" + randomUUID() },
  });
  assert.equal(disconnect.status, 200);
  assert.equal(disconnect.body.account?.status, 6, "local CRM access is fenced before provider logout");
  assert.equal(disconnect.body.localAccessRevoked, true);
  assert.equal(disconnect.body.providerLogoutConfirmed, false,
    "CI must not claim Telegram logout without a running provider");
  receipt(disconnect.body.receipt, disconnect, 3n);

  const finalStatus = await fixtureRpcError(dispatch, rpc.getAccountConnectionStatus, viewer, { accountId: activeAccountId });
  assert.equal(finalStatus.status, 403);
  console.log(JSON.stringify({
    event: "crm.native-g3-telegram-account-rpc",
    result: "PASS",
    account_create: true,
    owner_only_qr_2fa: true,
    stable_operation_ids: true,
    runtime_unavailable_is_typed: true,
    unverified_identity_not_activated: true,
    shared_read_reply_grants: true,
    grant_revocation: true,
    tenant_isolation: true,
    disconnect_fences_local_access: true,
    provider_logout_not_falsely_confirmed: true,
  }));
}
