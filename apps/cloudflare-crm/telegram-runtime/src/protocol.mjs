import TELEGRAM_DC_IPS from "../telegram-dc-allowlist.json" with { type: "json" };

// Same version-scoped operational contract as the native Worker. Missing,
// unknown and paused modes must never start provider work.
export function executionEnabled(env) {
  return env?.CRM_EXECUTION_MODE === "active";
}

const allowedTelegramDcIps = new Set(TELEGRAM_DC_IPS);
const scopeKeys = ["generation", "key_version", "mode"];
export const CONTROL_PATH = "/v1/runtime/control";
export const TWO_FACTOR_PATH = "/v1/runtime/control/2fa";
export const MAX_PASSWORD_BYTES = 4096;
export const MAX_CONTROL_BODY_BYTES = 20_000;
const controlCommands = new Set([
  "start_qr", "poll_qr", "initialize_recovery", "recover_once", "revoke", "status",
  "list_messages", "acknowledge_messages", "list_accepted_replies", "acknowledge_replies", "send_reply", "get_reply_outcome",
]);

// Only a validated command actually forwarded to the native runtime can
// renew the account idle deadline. Diagnostics and retirement are not work.
export function isRuntimeWorkCommand(command) {
  return command === "complete_owner_password" ||
    (controlCommands.has(command) && command !== "status" && command !== "revoke");
}

export function parseControlMetadata(headers, scope) {
  const requestId = headers.get("x-crm-telegram-request-id");
  const generation = headers.get("x-crm-telegram-generation");
  if (
    scope?.mode !== "account" ||
    headers.get("x-crm-telegram-protocol-version") !== "1" ||
    !isTunnelId(requestId) ||
    !matchesRuntimeGeneration(scope, Number(generation)) ||
    String(scope.generation) !== generation
  ) return null;
  return Object.freeze({ requestId, generation: scope.generation });
}

export function canonicalRandomId(value) {
  if (typeof value !== "string" || !/^-?[1-9][0-9]{0,18}$/.test(value)) return false;
  const number = BigInt(value);
  return number >= -(1n << 63n) && number <= (1n << 63n) - 1n;
}

export function parseControlCommand(bytes) {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (
      value === null || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(value, "command") || !controlCommands.has(value.command) ||
      Object.keys(value).some((key) => !new Set([
        "command", "after", "limit", "peer_user_id", "inbound_message_id", "random_id", "text", "accepted_replies",
      ]).has(key))
    ) return null;
    if (["send_reply", "get_reply_outcome"].includes(value.command) &&
        !canonicalRandomId(value.random_id)) return null;
    if (value.command === "acknowledge_replies") {
      const receipts = value.accepted_replies;
      if (!Array.isArray(receipts) || receipts.length < 1 || receipts.length > 100 ||
          receipts.some(item => item === null || typeof item !== "object" || Array.isArray(item) ||
            Object.keys(item).length !== 2 || !canonicalRandomId(item.random_id) ||
            !Number.isInteger(item.message_id) || item.message_id <= 0 || item.message_id > 2147483647) ||
          new Set(receipts.map(item => item.random_id)).size !== receipts.length) return null;
    } else if (Object.hasOwn(value, "accepted_replies")) return null;
    return value.command;
  } catch {
    return null;
  }
}

// Durable, generation-scoped at-most-once execution. Never retain request
// bodies, password hashes, QR credentials or arbitrary provider responses.
export function controlAttemptKey(metadata) {
  return `telegram-control-attempt:${metadata.generation}:${metadata.requestId}`;
}

export async function sendFingerprint(masterKey, scopeId, metadata, bytes) {
  if (typeof masterKey !== "string" || !/^[0-9a-f]{64}$/i.test(masterKey)) return null;
  const keyBytes = Uint8Array.from(masterKey.match(/../g), (pair) => Number.parseInt(pair, 16));
  const prefix = new TextEncoder().encode(
    `crm-telegram-send-v1\0${scopeId}\0${metadata.generation}\0${metadata.requestId}\0`,
  );
  const data = new Uint8Array(prefix.length + bytes.length);
  try {
    data.set(prefix);
    data.set(bytes, prefix.length);
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } finally {
    data.fill(0);
    keyBytes.fill(0);
  }
}

export async function claimControlAttempt(storage, scopeKey, scope, metadata, command, fingerprint) {
  if (command === "send_reply" && !/^[0-9a-f]{64}$/.test(fingerprint ?? "")) {
    return { state: "conflict" };
  }
  return storage.transaction(async (txn) => {
    const current = await txn.get(scopeKey);
    if (!sameRuntimeScope(current ?? null, scope)) return { state: "conflict" };
    const key = controlAttemptKey(metadata);
    const previous = await txn.get(key);
    if (previous !== undefined) {
      return previous.command === command &&
        (command !== "send_reply" || previous.fingerprint === fingerprint)
        ? previous : { state: "conflict" };
    }
    // Preserve the password fence committed by the preceding implementation.
    if (await txn.get(`telegram-2fa-attempt:${metadata.generation}:${metadata.requestId}`) !== undefined) {
      return command === "complete_owner_password"
        ? { state: "started", command }
        : { state: "conflict" };
    }
    await txn.put(key, {
      state: "started", command,
      ...(command === "send_reply" ? { fingerprint } : {}),
    });
    return { state: "claimed" };
  });
}

// A healthy HTTP server is not proof of a functioning MTProto runner.
// Only correlated native results can invalidate the current process.
export function runtimeRestartReason(metadata, response) {
  if (response?.protocol_version !== 1 ||
      response.request_id !== metadata.requestId ||
      response.generation !== metadata.generation) return null;
  const result = response.result;
  if (result?.kind === "status" && result.status?.runner_alive === false) {
    return "runner_unavailable";
  }
  if (result?.kind === "rejected" && [
    "runner_unavailable", "update_stream_closed", "journal_unconfirmed",
    "recovery_commit_unconfirmed",
  ].includes(result.code)) return result.code;
  return null;
}

// Cache only a closed, non-secret recovery outcome. All other completed
// results must be observed via a fresh status/QR read, never re-executed.
export function controlCompletion(command, metadata, response) {
  if (response?.protocol_version !== 1 ||
      response.request_id !== metadata.requestId ||
      response.generation !== metadata.generation) return null;
  const result = response.result;
  if (!result || typeof result !== "object") return null;
  if ((command === "initialize_recovery" || command === "recover_once") &&
      result.kind === "recovery" &&
      ["initialized", "caught_up", "more", "sync_gap"].includes(result.outcome)) {
    return { state: "completed", command, outcome: result.outcome };
  }
  if (command === "send_reply" && result.kind === "send_outcome" &&
      canonicalRandomId(result.random_id) && result.outcome &&
      ["accepted", "unknown", "held"].includes(result.outcome.state)) {
    return {
      state: "completed", command, resultKind: "send_outcome",
      randomId: result.random_id, outcome: result.outcome,
    };
  }
  if (result.kind === "rejected" && typeof result.code === "string") {
    return {
      state: "completed", command, code: result.code,
      ...(Number.isInteger(result.retry_after_seconds) && result.retry_after_seconds > 0
        ? { retryAfterSeconds: result.retry_after_seconds } : {}),
    };
  }
  if (result.kind === "auth") return { state: "completed", command };
  return null;
}

export function replayControlResult(attempt) {
  if (attempt.state === "completed" && attempt.resultKind === "send_outcome") {
    if (!canonicalRandomId(attempt.randomId)) {
      return { kind: "rejected", code: "control_replay_requires_status", retry_after_seconds: null };
    }
    return { kind: "send_outcome", random_id: attempt.randomId, outcome: attempt.outcome };
  }
  if (attempt.state === "completed" && attempt.outcome !== undefined) {
    return { kind: "recovery", outcome: attempt.outcome };
  }
  if (attempt.state === "completed" && typeof attempt.code === "string") {
    return { kind: "rejected", code: attempt.code, retry_after_seconds: attempt.retryAfterSeconds ?? null };
  }
  const code = attempt.state === "conflict" ? "control_request_conflict"
    : attempt.state === "completed" ? "control_replay_requires_status"
    : "control_outcome_unknown";
  return { kind: "rejected", code, retry_after_seconds: null };
}

// Bounded copy of the request body; no unbounded arrayBuffer allocation.
export async function readControlBody(request, limit) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const buffer = new Uint8Array(limit);
  let length = 0;
  let success = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > limit) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, length);
      length += value.byteLength;
    }
    if (!length) return null;
    success = true;
    return buffer.subarray(0, length);
  } finally {
    if (!success) buffer.fill(0);
    reader.releaseLock();
  }
}

export async function deriveTelegramSessionKey(masterKeyHex, scopeId, generation, keyVersion) {
  if (
    typeof masterKeyHex !== "string" ||
    !/^[0-9a-f]{64}$/i.test(masterKeyHex) ||
    typeof scopeId !== "string" ||
    !/^[0-9a-f]{64}$/.test(scopeId) ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion <= 0
  ) return null;

  const decodeHex = (hex) => {
    const bytes = new Uint8Array(hex.length / 2);
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
    }
    return bytes;
  };
  const master = decodeHex(masterKeyHex);
  const salt = decodeHex(scopeId);
  const info = new TextEncoder().encode(
    `crm-telegram-session-v1\0${generation}\0${keyVersion}`,
  );
  let derived;
  try {
    const key = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveBits"]);
    derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info,
    }, key, 256));
    return Array.from(derived, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  } finally {
    master.fill(0);
    salt.fill(0);
    info.fill(0);
    derived?.fill(0);
  }
}

export async function accountRuntimeName(tenantId, accountId) {
  if (
    typeof tenantId !== "string" ||
    typeof accountId !== "string" ||
    tenantId.length === 0 ||
    accountId.length === 0 ||
    new TextEncoder().encode(tenantId).byteLength > 256 ||
    new TextEncoder().encode(accountId).byteLength > 256 ||
    tenantId.includes("\0") ||
    accountId.includes("\0")
  ) {
    throw new TypeError("invalid Telegram runtime identity");
  }
  const input = new TextEncoder().encode(
    `crm-telegram-runtime-v1\0${tenantId}\0${accountId}`,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `crm-telegram-v1-${hex}`;
}

export function parseRuntimeScope(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const hasSessionRequirement = Object.hasOwn(value, "require_existing_session");
  if (
    keys.length !== scopeKeys.length + Number(hasSessionRequirement) ||
    scopeKeys.some((key) => !Object.hasOwn(value, key)) ||
    (hasSessionRequirement && typeof value.require_existing_session !== "boolean")
  ) return null;
  const { generation, key_version: keyVersion, mode } = value;
  if (
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion <= 0 ||
    keyVersion > 0xffff_ffff ||
    !["smoke", "account"].includes(mode)
  ) {
    return null;
  }
  return Object.freeze({ generation, keyVersion, mode });
}

// One account-scoped alarm schedules both useful work and idle shutdown.
// The native running bit and health response remain authoritative for
// process presence/readiness. Never restore a cached READY after DO restart.
const CONTAINER_TRANSITIONS = Object.freeze({
  stopped: Object.freeze(["starting", "restoring", "draining", "failed"]),
  starting: Object.freeze(["restoring", "draining", "stopped", "failed"]),
  restoring: Object.freeze(["ready", "draining", "stopped", "failed"]),
  ready: Object.freeze(["restoring", "draining", "stopped", "failed"]),
  draining: Object.freeze(["stopped", "failed"]),
  failed: Object.freeze(["starting", "restoring", "draining", "stopped"]),
});

/** @typedef {"stopped"|"starting"|"restoring"|"ready"|"draining"|"failed"} ContainerPhase */
export class ContainerLifecycle {
  /** @param {number} now */
  constructor(now) {
    /** @type {ContainerPhase} */
    this.phase = "stopped";
    this.enteredAt = now;
    this.tunnelEpoch = 0;
  }

  /** @param {ContainerPhase} next @param {number} now */
  transition(next, now) {
    if (!Number.isSafeInteger(now) || now < 0 ||
        !Object.hasOwn(CONTAINER_TRANSITIONS, next)) throw new TypeError("invalid lifecycle transition");
    if (this.phase === next) return null;
    if (!CONTAINER_TRANSITIONS[this.phase].includes(next)) {
      throw new Error("invalid container transition: " + this.phase + " -> " + next);
    }
    const event = { from: this.phase, to: next, duration_ms: Math.max(0, now - this.enteredAt) };
    this.phase = next;
    this.enteredAt = now;
    // In-flight TCP opens must not cross a native stop/start boundary,
    // even if the persistent Telegram authorization generation is unchanged.
    if (["draining", "stopped", "failed"].includes(next)) this.tunnelEpoch += 1;
    return event;
  }

  captureTunnelEpoch() {
    return ["starting", "restoring", "ready"].includes(this.phase) ? this.tunnelEpoch : null;
  }

  acceptsTunnelEpoch(epoch) {
    return epoch !== null && this.captureTunnelEpoch() === epoch;
  }
}

// Control and idle shutdown share one in-memory execution queue. A failed
// command never poisons its successor; durable outbox/wakes remain the
// source of work across a DO restart. No native callback enters this queue.
export class ContainerCommandQueue {
  constructor() {
    this.tail = Promise.resolve();
  }

  run(operation) {
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

// One native stop procedure shared by idle, retirement and execution pause.
// A monitor result or deadline alone is not proof of process exit.
export async function stopRunningContainer(container, monitoring, waitForDeadline) {
  if (!container.running) return;
  try {
    container.signal(15);
    await Promise.race([monitoring, waitForDeadline()]);
  } catch {
    // A failed graceful shutdown still requires observed native exit.
  }
  if (container.running) await container.destroy("telegram_shutdown_deadline");
  if (container.running) throw new Error("telegram container stop unconfirmed");
}

// One idle resource deadline for every working account, including login.
// Infrastructure smoke probes retain their short independent lifetime.
export const ACCOUNT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const SMOKE_IDLE_TIMEOUT_MS = 60_000;

export function containerIdleDeadline(now, mode) {
  return now + (mode === "smoke" ? SMOKE_IDLE_TIMEOUT_MS : ACCOUNT_IDLE_TIMEOUT_MS);
}

export function markerDeadline(marker, now) {
  if (!marker) return null;
  // Preexisting wake markers were immediately due.
  return Number.isSafeInteger(marker.at) && marker.at > 0 ? marker.at : now;
}

async function scheduleAccountAlarm(txn, wakeKey, idleKey, now) {
  const wake = markerDeadline(await txn.get(wakeKey), now);
  const idle = idleKey ? markerDeadline(await txn.get(idleKey), now) : null;
  const next = Math.min(wake ?? Infinity, idle ?? Infinity);
  if (Number.isFinite(next)) await txn.setAlarm(Math.max(now, next));
}

export async function scheduleRuntimeAlarm(storage, keys, now) {
  return storage.transaction(txn => scheduleAccountAlarm(txn, keys.wake, keys.idle, now));
}

// Fence the generation and coalesce notifications transactionally.
export async function recordUpdateWake(storage, keys, generation, token, now, recovery = false) {
  return storage.transaction(async txn => {
    const scope = await txn.get(keys.scope);
    if (scope?.mode !== "account" || !matchesRuntimeGeneration(scope, generation) ||
        await txn.get(keys.revocation) ||
        typeof await txn.get(keys.name) !== "string") return false;
    const existing = await txn.get(keys.wake);
    // Cron repairs a missing schedule, never overrides a provider deadline.
    if (!recovery || existing?.generation !== generation) {
      await txn.put(keys.wake, { generation, token, at: now });
    }
    await scheduleAccountAlarm(txn, keys.wake, keys.idle, now);
    return true;
  });
}

// Never erase a newer wake or rearm work for a retired generation.
export async function completeUpdateWake(storage, keys, wake, nextAt, now) {
  if (!Number.isSafeInteger(nextAt) || nextAt < 0) {
    throw new TypeError("invalid account alarm deadline");
  }
  return storage.transaction(async txn => {
    const current = await txn.get(keys.wake);
    if (current?.token === wake.token && current?.generation === wake.generation) {
      const scope = await txn.get(keys.scope);
      if (nextAt > 0 && scope?.mode === "account" &&
          matchesRuntimeGeneration(scope, wake.generation) &&
          !await txn.get(keys.revocation)) {
        await txn.put(keys.wake, { generation: wake.generation, token: crypto.randomUUID(), at: Math.max(now, nextAt) });
      } else {
        await txn.delete(keys.wake);
      }
    }
    await scheduleAccountAlarm(txn, keys.wake, keys.idle, now);
    return Boolean(await txn.get(keys.wake));
  });
}

export async function recordIdleDeadline(storage, keys, scope, token, at, now) {
  if (!Number.isSafeInteger(at) || at <= now) throw new TypeError("invalid idle deadline");
  return storage.transaction(async txn => {
    if (!sameRuntimeScope(await txn.get(keys.scope) ?? null, scope) ||
        await txn.get(keys.revocation)) return false;
    await txn.put(keys.idle, { generation: scope.generation, token, at });
    await scheduleAccountAlarm(txn, keys.wake, keys.idle, now);
    return true;
  });
}

export async function completeIdleDeadline(storage, keys, marker, now) {
  return storage.transaction(async txn => {
    const current = await txn.get(keys.idle);
    if (current?.token === marker?.token && current?.generation === marker?.generation) {
      await txn.delete(keys.idle);
    }
    await scheduleAccountAlarm(txn, keys.wake, keys.idle, now);
  });
}

export function revocationMayRetry(retired) {
  // Older markers without an attempted flag are uncertain and stay fenced.
  return retired?.confirmed !== true && retired?.attempted === false;
}

export function sameRuntimeScope(left, right) {
  return (
    left !== null &&
    right !== null &&
    left.generation === right.generation &&
    left.keyVersion === right.keyVersion &&
    left.mode === right.mode
  );
}

// Only an explicit local disconnect permits replacing a generation.
// Telegram logout confirmation is independent of the local retirement fence.
export function canAdvanceRuntimeScope(current, next, locallyRetired) {
  return locallyRetired === true &&
    current?.mode === "account" && next?.mode === "account" &&
    next.generation === current.generation + 1 &&
    next.keyVersion >= current.keyVersion;
}

// Publish the account scope, name and restore requirement together, only
// after the previous generation has been confirmed stopped by the caller.
// Repeated configuration of an unchanged scope performs no storage writes.
export async function commitRuntimeScope(storage, keys, expected, next, name, requireExisting) {
  return storage.transaction(async txn => {
    const current = await txn.get(keys.scope) ?? null;
    if (expected === null ? current !== null : !sameRuntimeScope(current, expected)) return false;
    const changed = !sameRuntimeScope(current, next);
    if (current !== null && changed &&
        !canAdvanceRuntimeScope(current, next, Boolean(await txn.get(keys.previousRevocation)))) {
      return false;
    }
    const storedName = await txn.get(keys.name);
    if (storedName !== undefined && storedName !== name) return false;
    if (name !== undefined && storedName === undefined) await txn.put(keys.name, name);
    if (requireExisting && next.mode === "account" && await txn.get(keys.sessionStored) !== true) {
      await txn.put(keys.sessionStored, true);
    }
    if (changed) await txn.put(keys.scope, next);
    return true;
  });
}

export function matchesRuntimeGeneration(scope, generation) {
  return (
    scope !== null &&
    typeof scope === "object" &&
    !Array.isArray(scope) &&
    Number.isSafeInteger(generation) &&
    generation > 0 &&
    scope.generation === generation
  );
}

export function sessionObjectKey(scopeId, generation, keyVersion) {
  if (
    typeof scopeId !== "string" ||
    !/^[0-9a-f]{64}$/.test(scopeId) ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion <= 0
  ) {
    return null;
  }
  return `sessions/${scopeId}/${generation}/${keyVersion}/state.enc`;
}

// One index partition covers 4096 positive i32 provider message IDs.
// It uses the same opaque account/generation/key namespace as the session.
export function messageIndexObjectKey(scopeId, generation, keyVersion, partition) {
  const session = sessionObjectKey(scopeId, generation, keyVersion);
  if (session === null || typeof partition !== "string" ||
      !/^[0-9a-f]{8}$/.test(partition) || Number.parseInt(partition, 16) > 0x7ffff) return null;
  return session.replace(/state\.enc$/, `index/${partition}.enc`);
}

export function isAllowedTelegramDc(host, port) {
  return typeof host === "string" && port === 443 && allowedTelegramDcIps.has(host);
}

export function parseTunnelTarget(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("host") || !keys.includes("port")) return null;
  if (!isAllowedTelegramDc(value.host, value.port)) return null;
  return Object.freeze({ host: value.host, port: value.port });
}

export function isTunnelId(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}
