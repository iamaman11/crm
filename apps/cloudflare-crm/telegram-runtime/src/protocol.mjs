import TELEGRAM_DC_IPS from "../telegram-dc-allowlist.json" with { type: "json" };

const allowedTelegramDcIps = new Set(TELEGRAM_DC_IPS);
const scopeKeys = ["generation", "key_version", "mode"];

export async function accountRuntimeName(tenantId, accountId) {
  if (
    typeof tenantId !== "string" ||
    typeof accountId !== "string" ||
    tenantId.length === 0 ||
    accountId.length === 0 ||
    tenantId.length > 256 ||
    accountId.length > 256 ||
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
  if (keys.length !== scopeKeys.length || scopeKeys.some((key) => !Object.hasOwn(value, key))) {
    return null;
  }
  const { generation, key_version: keyVersion, mode } = value;
  if (
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion <= 0 ||
    !["smoke", "account"].includes(mode)
  ) {
    return null;
  }
  return Object.freeze({ generation, keyVersion, mode });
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
