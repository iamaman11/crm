import TELEGRAM_DC_IPS from "../telegram-dc-allowlist.json" with { type: "json" };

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

// The wake marker is not a provider receipt. Fence the scope in the same
// transaction as the marker so a retired generation cannot overwrite a
// successor's pending work.
export async function recordUpdateWake(storage, keys, generation, token, now) {
  return storage.transaction(async txn => {
    const scope = await txn.get(keys.scope);
    if (scope?.mode !== "account" || !matchesRuntimeGeneration(scope, generation) ||
        await txn.get(keys.revocation) ||
        typeof await txn.get(keys.name) !== "string") return false;
    await txn.put(keys.wake, { generation, token });
    await txn.setAlarm(now);
    return true;
  });
}

// Never erase a wake that arrived while the projection was in flight.
export async function completeUpdateWake(storage, key, wake, nextAt, now) {
  if (!Number.isSafeInteger(nextAt) || nextAt < 0) {
    throw new TypeError("invalid account alarm deadline");
  }
  return storage.transaction(async txn => {
    const current = await txn.get(key);
    if (current?.token !== wake.token || current?.generation !== wake.generation) {
      if (current) await txn.setAlarm(now);
      return Boolean(current);
    }
    if (nextAt > 0) {
      await txn.setAlarm(Math.max(now, nextAt));
      return true;
    }
    await txn.delete(key);
    return false;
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
