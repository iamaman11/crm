import assert from "node:assert/strict";
import test from "node:test";
import {
  accountRuntimeName,
  executionEnabled,
  deriveTelegramSessionKey,
  isAllowedTelegramDc,
  isTunnelId,
  matchesRuntimeGeneration,
  parseRuntimeScope,
  revocationMayRetry,
  recordUpdateWake,
  completeUpdateWake,
  ContainerLifecycle,
  ContainerCommandQueue,
  stopRunningContainer,
  containerIdleDeadline,
  recordIdleDeadline,
  completeIdleDeadline,
  markerDeadline,
  parseControlCommand,
  isRuntimeWorkCommand,
  canAdvanceRuntimeScope,
  commitRuntimeScope,
  claimControlAttempt,
  canonicalRandomId,
  sendFingerprint,
  controlAttemptKey,
  controlCompletion,
  runtimeRestartReason,
  replayControlResult,
  parseControlMetadata,
  readControlBody,
  parseTunnelTarget,
  sameRuntimeScope,
  sessionObjectKey,
  messageIndexObjectKey,
} from "../src/protocol.mjs";

test("execution admission requires the exact active deployment mode", () => {
  assert.equal(executionEnabled({ CRM_EXECUTION_MODE: "active" }), true);
  for (const mode of [undefined, null, "", "paused", "unknown", "ACTIVE", " active", true]) {
    assert.equal(executionEnabled({ CRM_EXECUTION_MODE: mode }), false);
  }
  assert.equal(executionEnabled(undefined), false);
});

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

test("durable update wakes preserve newer notifications and fence retired generations", async () => {
  const keys = { scope: "scope", name: "name", revocation: "revoked:4", wake: "wake" };
  const data = new Map([
    [keys.scope, parseRuntimeScope({ generation: 4, key_version: 1, mode: "account" })],
    [keys.name, "crm-telegram-v1-" + "a".repeat(64)],
  ]);
  const storage = {
    transaction: fn => fn({
      get: async key => data.get(key),
      put: async (key, value) => data.set(key, value),
      delete: async key => data.delete(key),
      setAlarm: async time => data.set("alarm", time),
    }),
  };
  assert.equal(await recordUpdateWake(storage, keys, 3, "stale", 100), false);
  assert.equal(data.has("alarm"), false);
  assert.equal(await recordUpdateWake(storage, keys, 4, "first", 101), true);
  assert.equal(data.get("alarm"), 101);
  const processing = data.get(keys.wake);
  assert.equal(await recordUpdateWake(storage, keys, 4, "second", 102), true);
  assert.equal(await completeUpdateWake(storage, keys, processing, 0, 103), true);
  assert.equal(data.get("alarm"), 103);
  assert.deepEqual(data.get(keys.wake), { generation: 4, token: "second", at: 102 });
  assert.equal(await completeUpdateWake(storage, keys, data.get(keys.wake), 104, 104), true);
  data.set(keys.revocation, true);
  assert.equal(await recordUpdateWake(storage, keys, 4, "retired", 105), false);
  // A projection finishing after revocation cannot rearm its old wake.
  assert.equal(await completeUpdateWake(storage, keys, data.get(keys.wake), 999, 106), false);
  assert.equal(data.has(keys.wake), false);
  data.set(keys.scope, parseRuntimeScope({ generation: 5, key_version: 1, mode: "account" }));
  assert.equal(await recordUpdateWake(storage, { ...keys, revocation: "revoked:5" }, 5, "successor", 107), true);
  assert.equal(await completeUpdateWake(storage, keys, processing, 0, 108), true);
  assert.deepEqual(data.get(keys.wake), { generation: 5, token: "successor", at: 107 });
  assert.equal(data.get("alarm"), 108);
  data.set(keys.scope, parseRuntimeScope({ generation: 5, key_version: 1, mode: "smoke" }));
  assert.equal(await recordUpdateWake(storage, keys, 5, "smoke", 109), false);
  assert.equal(data.get("alarm"), 108);
});

test("a completed projection cannot recreate a wake for a replaced generation", async () => {
  const keys = { scope: "scope", name: "name", revocation: "revoked:4", wake: "wake", idle: "idle" };
  const data = new Map([
    [keys.scope, parseRuntimeScope({ generation: 4, key_version: 1, mode: "account" })],
    [keys.name, "crm-telegram-v1-" + "a".repeat(64)],
  ]);
  const storage = {
    transaction: fn => fn({
      get: async key => data.get(key),
      put: async (key, value) => data.set(key, value),
      delete: async key => data.delete(key),
      setAlarm: async time => data.set("alarm", time),
    }),
  };
  assert.equal(await recordUpdateWake(storage, keys, 4, "old", 100), true);
  const old = data.get(keys.wake);
  data.set(keys.scope, parseRuntimeScope({ generation: 5, key_version: 1, mode: "account" }));
  assert.equal(await completeUpdateWake(storage, keys, old, 500, 101), false);
  assert.equal(data.has(keys.wake), false);
  assert.equal(await recordUpdateWake(storage, { ...keys, revocation: "revoked:5" }, 5, "new", 102), true);
  assert.equal(await completeUpdateWake(storage, keys, old, 500, 103), true);
  assert.deepEqual(data.get(keys.wake), { generation: 5, token: "new", at: 102 });
});

test("account alarm drains successive committed work without a new external wake", async () => {
  const keys = { scope: "scope", name: "name", revocation: "revoked:4", wake: "wake" };
  const data = new Map([
    [keys.scope, parseRuntimeScope({ generation: 4, key_version: 1, mode: "account" })],
    [keys.name, "crm-telegram-v1-" + "a".repeat(64)],
  ]);
  const alarms = [];
  const storage = {
    transaction: fn => fn({
      get: async key => data.get(key),
      put: async (key, value) => data.set(key, value),
      delete: async key => data.delete(key),
      setAlarm: async time => { alarms.push(time); },
    }),
  };
  assert.equal(await recordUpdateWake(storage, keys, 4, "enqueue", 100), true);
  const marker = data.get(keys.wake);
  assert.equal(await completeUpdateWake(storage, keys, marker, 101, 101), true);
  assert.notEqual(data.get(keys.wake).token, marker.token);
  assert.equal(await completeUpdateWake(storage, keys, data.get(keys.wake), 102, 102), true);
  assert.equal(await completeUpdateWake(storage, keys, data.get(keys.wake), 500, 103), true);
  assert.deepEqual(alarms, [100, 101, 102, 500]);
  const next = data.get(keys.wake);
  assert.equal(await completeUpdateWake(storage, keys, marker, 0, 104), true);
  assert.deepEqual(data.get(keys.wake), next);
  assert.equal(await completeUpdateWake(storage, keys, next, 0, 500), false);
  assert.equal(data.has(keys.wake), false);
});

test("container lifecycle enforces observed transitions and measures each phase", () => {
  const lifecycle = new ContainerLifecycle(100);
  assert.throws(() => lifecycle.transition("ready", 101), /invalid container transition/);
  assert.deepEqual(lifecycle.transition("starting", 110), { from: "stopped", to: "starting", duration_ms: 10 });
  assert.equal(lifecycle.transition("restoring", 112).duration_ms, 2);
  assert.equal(lifecycle.transition("ready", 130).duration_ms, 18);
  assert.equal(lifecycle.transition("draining", 145).duration_ms, 15);
  assert.throws(() => lifecycle.transition("ready", 146), /invalid container transition/);
  assert.equal(lifecycle.transition("stopped", 150).duration_ms, 5);
  assert.equal(lifecycle.transition("restoring", 151).from, "stopped");
  assert.equal(lifecycle.transition("failed", 155).duration_ms, 4);
  assert.equal(lifecycle.transition("starting", 160).from, "failed");
  assert.equal(containerIdleDeadline(100, "account"), 300_100);
  assert.equal(containerIdleDeadline(100, "smoke"), 60_100);
});

test("in-flight TCP open cannot cross native exit or idle stop in the same generation", () => {
  const lifecycle = new ContainerLifecycle(0);
  assert.equal(lifecycle.captureTunnelEpoch(), null);
  lifecycle.transition("starting", 1);
  const first = lifecycle.captureTunnelEpoch();
  assert.notEqual(first, null);
  lifecycle.transition("restoring", 2);
  lifecycle.transition("ready", 3);
  assert.equal(lifecycle.acceptsTunnelEpoch(first), true);
  lifecycle.transition("draining", 4);
  assert.equal(lifecycle.acceptsTunnelEpoch(first), false);
  lifecycle.transition("stopped", 5);
  lifecycle.transition("starting", 6);
  lifecycle.transition("restoring", 7);
  const second = lifecycle.captureTunnelEpoch();
  assert.notEqual(second, first);
  assert.equal(lifecycle.acceptsTunnelEpoch(first), false);
  lifecycle.transition("failed", 8);
  assert.equal(lifecycle.acceptsTunnelEpoch(second), false);
  lifecycle.transition("restoring", 9);
  assert.equal(lifecycle.acceptsTunnelEpoch(second), false);
  assert.equal(lifecycle.acceptsTunnelEpoch(lifecycle.captureTunnelEpoch()), true);
});

test("one command queue orders control and idle without poisoning later work", async () => {
  const commands = new ContainerCommandQueue();
  const events = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = commands.run(async () => {
    events.push("control-start");
    await gate;
    events.push("control-end");
    throw new Error("transport failure");
  });
  const rejected = assert.rejects(first, /transport failure/);
  const idle = commands.run(async () => { events.push("idle"); return "stopped"; });
  const next = commands.run(async () => { events.push("next-control"); return "ready"; });
  await Promise.resolve();
  assert.deepEqual(events, ["control-start"]);
  release();
  await rejected;
  assert.equal(await idle, "stopped");
  assert.equal(await next, "ready");
  assert.deepEqual(events, ["control-start", "control-end", "idle", "next-control"]);
});

test("native stop confirms process exit and never treats signal or deadline as completion", async () => {
  const never = new Promise(() => {});
  for (const mode of ["already-stopped", "graceful", "deadline", "signal-fails", "destroy-fails", "still-running"]) {
    const calls = [];
    let exited;
    const monitoring = new Promise(resolve => { exited = resolve; });
    const container = {
      running: mode !== "already-stopped",
      signal(value) {
        calls.push(["signal", value]);
        if (mode === "signal-fails") throw new Error("signal failure");
        if (mode === "graceful") {
          this.running = false;
          exited();
        }
      },
      async destroy(reason) {
        calls.push(["destroy", reason]);
        if (mode === "destroy-fails") throw new Error("destroy failure");
        if (mode !== "still-running") this.running = false;
      },
    };
    const stop = () => stopRunningContainer(container, monitoring,
      () => mode === "graceful" ? never : Promise.resolve());
    if (mode === "destroy-fails") await assert.rejects(stop(), /destroy failure/);
    else if (mode === "still-running") await assert.rejects(stop(), /stop unconfirmed/);
    else {
      await stop();
      assert.equal(container.running, false, mode);
    }
    const expected = mode === "already-stopped" ? [] : mode === "graceful" ? [["signal", 15]] :
      [["signal", 15], ["destroy", "telegram_shutdown_deadline"]];
    assert.deepEqual(calls, expected, mode);
  }
});

test("only native work commands can renew idle; status, retirement and unknown commands cannot", () => {
  for (const command of [
    "start_qr", "poll_qr", "complete_owner_password", "initialize_recovery", "recover_once",
    "list_messages", "acknowledge_messages", "list_accepted_replies", "acknowledge_replies",
    "send_reply", "get_reply_outcome",
  ]) assert.equal(isRuntimeWorkCommand(command), true, command);
  for (const command of ["status", "revoke", "/health", "/internal/mtproto/status", "configure", "", null, undefined]) {
    assert.equal(isRuntimeWorkCommand(command), false, String(command));
  }
});

test("one alarm preserves provider work and generation-scoped idle deadlines", async () => {
  const keys = { scope: "scope", name: "name", revocation: "revoked:4", wake: "wake", idle: "idle" };
  const scope = parseRuntimeScope({ generation: 4, key_version: 1, mode: "account" });
  const data = new Map([[keys.scope, scope], [keys.name, "crm-telegram-v1-" + "a".repeat(64)]]);
  const storage = {
    transaction: fn => fn({
      get: async key => data.get(key),
      put: async (key, value) => data.set(key, value),
      delete: async key => data.delete(key),
      setAlarm: async time => data.set("alarm", time),
    }),
  };
  assert.equal(await recordUpdateWake(storage, keys, 4, "work", 100), true);
  const wake = data.get(keys.wake);
  assert.equal(await completeUpdateWake(storage, keys, wake, 500, 101), true);
  assert.equal(await recordIdleDeadline(storage, keys, scope, "idle1", 150, 102), true);
  assert.equal(data.get("alarm"), 150);
  const idle = data.get(keys.idle);
  assert.equal(await recordUpdateWake(storage, keys, 4, "cron", 120, true), true);
  assert.equal(data.get(keys.wake).at, 500);
  assert.equal(await recordIdleDeadline(storage, keys, scope, "idle2", 170, 130), true);
  await completeIdleDeadline(storage, keys, idle, 150);
  assert.equal(data.get(keys.idle).token, "idle2");
  assert.equal(data.get("alarm"), 170);
  await completeIdleDeadline(storage, keys, data.get(keys.idle), 170);
  assert.equal(data.get("alarm"), 500);
  assert.equal(await recordUpdateWake(storage, keys, 4, "enqueue", 180), true);
  assert.equal(data.get("alarm"), 180);
  assert.equal(markerDeadline({ generation: 4, token: "legacy" }, 190), 190);
  data.set(keys.revocation, true);
  assert.equal(await recordIdleDeadline(storage, keys, scope, "retired", 200, 190), false);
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

test("send command identity and receipt preserve the exact signed 64-bit random_id", async () => {
  const scope = parseRuntimeScope({ generation: 7, key_version: 1, mode: "account" });
  const metadata = { generation: 7, requestId: "123e4567-e89b-12d3-a456-426614174000" };
  const id = "-9223372036854775808";
  const bytes = new TextEncoder().encode(JSON.stringify({
    command: "send_reply", random_id: id, text: "synthetic fixture",
  }));
  assert.equal(parseControlCommand(bytes), "send_reply");
  assert.equal(canonicalRandomId(id), true);
  assert.equal(canonicalRandomId("9223372036854775808"), false);
  assert.equal(canonicalRandomId(9007199254740992), false);
  const fingerprint = await sendFingerprint("42".repeat(32), "scope-fixture", metadata, bytes);
  const data = new Map([["scope", scope]]);
  const storage = {
    transaction: (fn) => fn({
      get: async (key) => data.get(key),
      put: async (key, value) => data.set(key, value),
    }),
  };
  assert.deepEqual(await claimControlAttempt(storage, "scope", scope, metadata, "send_reply", fingerprint), { state: "claimed" });
  const other = await sendFingerprint("42".repeat(32), "scope-fixture", metadata,
    new TextEncoder().encode('{"command":"send_reply","random_id":"-9223372036854775808","text":"different fixture"}'));
  assert.notEqual(fingerprint, other);
  assert.equal((await claimControlAttempt(storage, "scope", scope, metadata, "send_reply", other)).state, "conflict");
  assert.equal((await claimControlAttempt(storage, "scope", scope, metadata, "send_reply", fingerprint)).state, "started");
  const response = {
    protocol_version: 1, request_id: metadata.requestId, generation: 7,
    result: { kind: "send_outcome", random_id: id, outcome: { state: "accepted", message_id: 19 } },
  };
  const completed = controlCompletion("send_reply", metadata, response);
  assert.deepEqual(replayControlResult(completed), response.result);
  data.set(controlAttemptKey(metadata), { ...completed, fingerprint });
  assert.deepEqual(replayControlResult(await claimControlAttempt(storage, "scope", scope, metadata, "send_reply", fingerprint)), response.result);
  assert.equal(JSON.stringify([...data]).includes("synthetic fixture"), false);
  assert.equal(controlCompletion("send_reply", metadata, {
    ...response, result: { ...response.result, random_id: Number(id) },
  }), null);
});

test("message index partitions stay inside the existing account namespace", () => {
  const scope = "aa".repeat(32);
  assert.equal(messageIndexObjectKey(scope, 2, 1, "00000001"), `sessions/${scope}/2/1/index/00000001.enc`);
  assert.equal(messageIndexObjectKey(scope, 2, 1, "0007ffff"), `sessions/${scope}/2/1/index/0007ffff.enc`);
  for (const invalid of ["../state", "00080000", "1", "0000000A", "00000001.enc"]) {
    assert.equal(messageIndexObjectKey(scope, 2, 1, invalid), null);
  }
  assert.notEqual(messageIndexObjectKey(scope, 2, 1, "00000001"),messageIndexObjectKey(scope, 3, 1, "00000001"));
});


test("only correlated terminal native failures invalidate the current process", () => {
  const metadata = { requestId: "request-1", generation: 4 };
  const envelope = result => ({
    protocol_version: 1, request_id: metadata.requestId, generation: 4, result,
  });
  for (const code of [
    "runner_unavailable", "update_stream_closed", "journal_unconfirmed",
    "recovery_commit_unconfirmed",
  ]) {
    assert.equal(runtimeRestartReason(metadata, envelope({ kind: "rejected", code })), code);
  }
  for (const code of ["flood_wait", "reauth_required", "peer_flood", "provider_read"]) {
    assert.equal(runtimeRestartReason(metadata, envelope({ kind: "rejected", code })), null);
  }
  assert.equal(runtimeRestartReason(metadata, envelope({
    kind: "status", status: { runner_alive: false },
  })), "runner_unavailable");
  assert.equal(runtimeRestartReason(metadata, envelope({
    kind: "status", status: { runner_alive: true, send_ready: false },
  })), null);
  const old = envelope({ kind: "rejected", code: "runner_unavailable" });
  assert.equal(runtimeRestartReason(metadata, { ...old, generation: 3 }), null);
  assert.equal(runtimeRestartReason(metadata, { ...old, request_id: "old" }), null);
  assert.equal(runtimeRestartReason(metadata, null), null);
});


test("runtime configure is atomic, rejects stale scopes without writes and preserves restore fencing", async () => {
  const keys = { scope: "scope", name: "name", previousRevocation: "revoked:1", sessionStored: "stored:1" };
  const data = new Map();
  let writes = 0;
  const storage = {
    transaction: fn => fn({
      get: async key => data.get(key),
      put: async (key, value) => { writes++; data.set(key, value); },
    }),
  };
  const name = "crm-telegram-v1-" + "a".repeat(64);
  const first = parseRuntimeScope({ generation: 1, key_version: 1, mode: "account" });
  const next = parseRuntimeScope({ generation: 2, key_version: 1, mode: "account" });
  assert.equal(await commitRuntimeScope(storage, keys, null, first, name, false), true);
  assert.equal(writes, 2);
  assert.equal(await commitRuntimeScope(storage, keys, first, first, name, false), true);
  assert.equal(writes, 2);
  assert.equal(await commitRuntimeScope(storage, keys, first, first, name, true), true);
  assert.equal(data.get(keys.sessionStored), true);
  assert.equal(await commitRuntimeScope(storage, keys, first, first, name, false), true);
  assert.equal(writes, 3);
  const successorKeys = { ...keys, sessionStored: "stored:2" };
  assert.equal(await commitRuntimeScope(storage, successorKeys, first, next, name, true), false);
  assert.equal(data.has("stored:2"), false);
  assert.equal(writes, 3);
  data.set(keys.previousRevocation, { confirmed: true });
  assert.equal(await commitRuntimeScope(storage, successorKeys, first, next, name, true), true);
  assert.deepEqual(data.get(keys.scope), next);
  assert.equal(data.get("stored:2"), true);
  assert.equal(await commitRuntimeScope(storage, keys, first, first, name, true), false);
  assert.equal(await commitRuntimeScope(storage, keys, next, first, name, true), false);
  assert.equal(writes, 5);
});
