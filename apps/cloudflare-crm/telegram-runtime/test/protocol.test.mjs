import assert from "node:assert/strict";
import test from "node:test";
import {
  accountRuntimeName,
  deriveTelegramSessionKey,
  isAllowedTelegramDc,
  isTunnelId,
  matchesRuntimeGeneration,
  parseRuntimeScope,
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
  assert.match(first, /^crm-telegram-v1-[0-9a-f]{64}$/);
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
