import assert from "node:assert/strict";
import test from "node:test";
import {
  accountRuntimeName,
  deriveTelegramSessionKey,
  isAllowedTelegramDc,
  isTunnelId,
  matchesRuntimeGeneration,
  parseRuntimeScope,
  revocationMayRetry,
  parseControlCommand,
  canAdvanceRuntimeScope,
  claimControlAttempt,
  controlAttemptKey,
  controlCompletion,
  replayControlResult,
  parseControlMetadata,
  readControlBody,
  parseTunnelTarget,
  sameRuntimeScope,
  sessionObjectKey,
} from "../src/protocol.mjs";

test("session encryption key is derived per opaque account scope and generation", async () => {
  const master = "11".repeat(32);
  const scopeA = "aa".repeat(32);
  const scopeB = "bb".repeat(32);
  const first = await deriveTelegramSessionKey(master, scopeA, 1, 1);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, await deriveTelegramSessionKey(master, scopeA, 1, 1));
  assert.notEqual(first, await deriveTelegramSessionKey(master, scopeB, 1, 1));
  assert.notEqual(first, await deriveTelegramSessionKey(master, scopeA, 2, 1));
  assert.notEqual(first, await deriveTelegramSessionKey(master, scopeA, 1, 2));
  assert.equal(await deriveTelegramSessionKey("invalid", scopeA, 1, 1), null);
  assert.equal(await deriveTelegramSessionKey(master, "invalid", 1, 1), null);
});

test("account runtime names are stable, opaque and tenant scoped", async () => {
  const first = await accountRuntimeName("tenant-a", "telegram-account-1");
  const repeated = await accountRuntimeName("tenant-a", "telegram-account-1");
  const otherTenant = await accountRuntimeName("tenant-b", "telegram-account-1");
  assert.equal(first, repeated);
  assert.notEqual(first, otherTenant);
  assert.equal(first, "crm-telegram-v1-e21fca73e94599b86ddc4f3dd642d082986594bf4c2fbce9756e74aa3059905f");
  assert.equal(first.includes("tenant-a"), false);
  assert.equal(first.includes("telegram-account-1"), false);
});

test("runtime scope is strict and immutable", () => {
  const scope = parseRuntimeScope({ generation: 2, key_version: 1, mode: "account" });
  assert.deepEqual(scope, { generation: 2, keyVersion: 1, mode: "account" });
  assert.equal(Object.isFrozen(scope), true);
  assert.equal(sameRuntimeScope(scope, parseRuntimeScope({
    generation: 2, key_version: 1, mode: "account",
  })), true);
  assert.equal(sameRuntimeScope(scope, parseRuntimeScope({
    generation: 3, key_version: 1, mode: "account",
  })), false);
  assert.equal(parseRuntimeScope({ generation: 0, key_version: 1, mode: "account" }), null);
  assert.equal(parseRuntimeScope({ generation: 1, key_version: 1, mode: "production" }), null);
  assert.deepEqual(parseRuntimeScope({
    generation: 1, key_version: 1, mode: "account", require_existing_session: true,
  }), { generation: 1, keyVersion: 1, mode: "account" });
  assert.equal(parseRuntimeScope({
    generation: 1, key_version: 1, mode: "account", require_existing_session: "true",
  }), null);
  assert.equal(parseRuntimeScope({
    generation: 1, key_version: 1, mode: "smoke", account_id: "must-not-be-here",
  }), null);
});

test("TCP gateway generation rejects stale Container bindings", () => {
  const scope = parseRuntimeScope({ generation: 4, key_version: 2, mode: "account" });
  assert.equal(matchesRuntimeGeneration(scope, 4), true);
  assert.equal(matchesRuntimeGeneration(scope, 3), false);
  assert.equal(matchesRuntimeGeneration(scope, 0), false);
  assert.equal(matchesRuntimeGeneration(scope, Number.NaN), false);
  assert.equal(matchesRuntimeGeneration(null, 4), false);
});

test("R2 object key is opaque and generation/key-version isolated", () => {
  const scope = "a".repeat(64);
  assert.equal(sessionObjectKey(scope, 2, 1), `sessions/${scope}/2/1/state.enc`);
  assert.notEqual(sessionObjectKey(scope, 2, 1), sessionObjectKey(scope, 3, 1));
  assert.notEqual(sessionObjectKey(scope, 2, 1), sessionObjectKey(scope, 2, 2));
  assert.equal(sessionObjectKey("not-a-do-id", 2, 1), null);
  assert.equal(sessionObjectKey(scope, 0, 1), null);
});

test("only pinned Telegram DC IPs on TCP 443 are eligible for egress", () => {
  assert.equal(isAllowedTelegramDc("149.154.167.41", 443), true);
  assert.equal(isAllowedTelegramDc("2001:b28:f23d:f001::a", 443), true);
  assert.equal(isAllowedTelegramDc("1.1.1.1", 443), false);
  assert.equal(isAllowedTelegramDc("149.154.167.41", 80), false);
  assert.equal(isAllowedTelegramDc("telegram.org", 443), false);
});

test("TCP tunnel open rejects hostnames, arbitrary IPs, ports and extra fields", () => {
  assert.deepEqual(parseTunnelTarget({ host: "149.154.167.41", port: 443 }), {
    host: "149.154.167.41", port: 443,
  });
  assert.equal(parseTunnelTarget({ host: "1.1.1.1", port: 443 }), null);
  assert.equal(parseTunnelTarget({ host: "149.154.167.41", port: 80 }), null);
  assert.equal(parseTunnelTarget({ host: "telegram.org", port: 443 }), null);
  assert.equal(parseTunnelTarget({
    host: "149.154.167.41", port: 443, user: "unexpected",
  }), null);
});

test("tunnel identifiers are opaque UUIDs", () => {
  assert.equal(isTunnelId("123e4567-e89b-12d3-a456-426614174000"), true);
  assert.equal(isTunnelId("../../session"), false);
  assert.equal(isTunnelId("123e4567-e89b-12d3-a456-42661417400Z"), false);
});

test("control metadata fences generations, canonical request IDs and smoke", () => {
  const scope = parseRuntimeScope({ generation: 7, key_version: 1, mode: "account" });
  const headers = new Headers({
    "x-crm-telegram-protocol-version": "1",
    "x-crm-telegram-generation": "7",
    "x-crm-telegram-request-id": "123e4567-e89b-12d3-a456-426614174000",
  });
  assert.equal(parseControlMetadata(headers, scope)?.generation, 7);
  assert.equal(parseControlMetadata(headers, { ...scope, mode: "smoke" }), null);
  headers.set("x-crm-telegram-generation", "07");
  assert.equal(parseControlMetadata(headers, scope), null);
  headers.set("x-crm-telegram-generation", "8");
  assert.equal(parseControlMetadata(headers, scope), null);
  headers.set("x-crm-telegram-generation", "7");
  headers.set("x-crm-telegram-protocol-version", "2");
  assert.equal(parseControlMetadata(headers, scope), null);
});

test("control accepts only the closed command set and bounded bodies", async () => {
  const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
  assert.equal(parseControlCommand(encode({ command: "start_qr" })), "start_qr");
  assert.equal(parseControlCommand(encode({ command: "send_raw" })), null);
  assert.equal(parseControlCommand(encode({ command: "status", password: "x" })), null);
  assert.equal(parseControlCommand(new Uint8Array([0xff])), null);
  const bytes = await readControlBody(new Request("https://runtime", {
    method: "POST", body: new Uint8Array([1, 2, 3]),
  }), 3);
  assert.deepEqual([...bytes], [1, 2, 3]);
  assert.equal(await readControlBody(new Request("https://runtime", {
    method: "POST", body: new Uint8Array(4),
  }), 3), null);
});

test("a successor generation requires explicit local retirement and cannot roll back", () => {
  const scope = (generation, key_version = 1, mode = "account") =>
    parseRuntimeScope({ generation, key_version, mode });
  assert.equal(canAdvanceRuntimeScope(scope(7), scope(8), true), true);
  assert.equal(canAdvanceRuntimeScope(scope(7), scope(8), false), false);
  assert.equal(canAdvanceRuntimeScope(scope(7), scope(6), true), false);
  assert.equal(canAdvanceRuntimeScope(scope(7), scope(9), true), false);
  assert.equal(canAdvanceRuntimeScope(scope(7, 2), scope(8, 1), true), false);
  assert.equal(canAdvanceRuntimeScope(scope(7), scope(8, 1, "smoke"), true), false);
  assert.equal(canAdvanceRuntimeScope(scope(7, 1, "smoke"), scope(8), true), false);
  assert.equal(parseControlCommand(new TextEncoder().encode('{"command":"revoke"}')), "revoke");
});

test("a revocation retry is allowed only before the provider call could have started", () => {
  assert.equal(revocationMayRetry({ confirmed: false, attempted: false }), true);
  assert.equal(revocationMayRetry({ confirmed: false, attempted: true }), false);
  assert.equal(revocationMayRetry({ confirmed: true, attempted: true }), false);
  assert.equal(revocationMayRetry({ confirmed: false }), false,
    "legacy uncertain markers must remain fenced");
});

test("durable command claims survive a new caller and never contain credentials", async () => {
  const scope = parseRuntimeScope({ generation: 7, key_version: 1, mode: "account" });
  const metadata = { generation: 7, requestId: "123e4567-e89b-12d3-a456-426614174000" };
  const data = new Map([["scope", scope]]);
  const storage = {
    transaction: (fn) => fn({
      get: async (key) => data.get(key),
      put: async (key, value) => data.set(key, value),
    }),
  };
  assert.deepEqual(await claimControlAttempt(storage, "scope", scope, metadata, "complete_owner_password"), { state: "claimed" });
  const replay = await claimControlAttempt(storage, "scope", scope, metadata, "complete_owner_password");
  assert.equal(replayControlResult(replay).code, "control_outcome_unknown");
  assert.equal(replayControlResult(await claimControlAttempt(storage, "scope", scope, metadata, "start_qr")).code, "control_request_conflict");
  assert.deepEqual(data.get(controlAttemptKey(metadata)), { state: "started", command: "complete_owner_password" });
  const response = { protocol_version: 1, request_id: metadata.requestId, generation: 7,
    result: { kind: "auth", progress: { state: "waiting", login_uri: "secret-fixture" } } };
  const completed = controlCompletion("start_qr", metadata, response);
  assert.deepEqual(completed, { state: "completed", command: "start_qr" });
  assert.equal(replayControlResult(completed).code, "control_replay_requires_status");
  const unavailable = controlCompletion("start_qr", metadata, {
    ...response, result: { kind: "rejected", code: "runner_unavailable", retry_after_seconds: null },
  });
  assert.deepEqual(unavailable, { state: "completed", command: "start_qr", code: "runner_unavailable" });
  assert.equal(replayControlResult(unavailable).code, "runner_unavailable");
  const recovery = controlCompletion("recover_once", metadata, {
    ...response, result: { kind: "recovery", outcome: "caught_up" },
  });
  assert.deepEqual(replayControlResult(recovery), { kind: "recovery", outcome: "caught_up" });
  assert.equal(controlCompletion("recover_once", metadata, { ...response, generation: 8 }), null);
});

test("legacy password claims still fence another command with the same identity", async () => {
  const scope = parseRuntimeScope({ generation: 7, key_version: 1, mode: "account" });
  const metadata = { generation: 7, requestId: "123e4567-e89b-12d3-a456-426614174000" };
  const data = new Map([
    ["scope", scope],
    [`telegram-2fa-attempt:${metadata.generation}:${metadata.requestId}`, true],
  ]);
  const storage = {
    transaction: (fn) => fn({
      get: async (key) => data.get(key),
      put: async (key, value) => data.set(key, value),
    }),
  };
  assert.equal((await claimControlAttempt(storage, "scope", scope, metadata, "complete_owner_password")).state, "started");
  assert.equal((await claimControlAttempt(storage, "scope", scope, metadata, "revoke")).state, "conflict");
  assert.equal(data.has(controlAttemptKey(metadata)), false);
});
