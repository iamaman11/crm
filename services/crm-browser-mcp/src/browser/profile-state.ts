import type { BrowserContext, Page } from "@cloudflare/playwright";
import { getBrowserProfile, type BrowserProfileName } from "../browser-profiles.ts";

const PROFILE_NAME_KEY = "browser_profile";
const PROFILE_RECORD_KEY = "browser_profile_record";
const PROFILE_STORAGE_KEY = "browser_profile_storage_state";
const MAX_PROFILE_STORAGE_BYTES = 256 * 1024;
export const PROFILE_STORAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type BrowserProfileStatus =
  | "setup_required"
  | "ready"
  | "reauth_required"
  | "identity_mismatch"
  | "identity_role_mismatch"
  | "identity_not_human"
  | "identity_unavailable"
  | "storage_unavailable"
  | "incognito";

export interface BrowserProfileSummary {
  name: BrowserProfileName;
  status: BrowserProfileStatus;
  email?: string;
  role?: string;
  storageExpiresAt?: string;
}

export type BrowserProfileStorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

interface StoredProfileRecord {
  version: 1;
  status: BrowserProfileStatus;
  expectedEmail?: string;
  verifiedEmail?: string;
  observedEmail?: string;
  role?: string;
  observedRole?: string;
  verifiedAt?: number;
  storageBytes?: number;
}

interface IdentityResponse {
  status: number;
  body: unknown;
}

export interface BrowserProfileIdentityProbe {
  origin: string;
  access: IdentityResponse;
  crm: IdentityResponse;
}

export interface BrowserProfileIdentityClassification {
  status: BrowserProfileStatus;
  email?: string;
  role?: string;
}

const PROFILE_RECOVERY_OPERATIONS = new Set(["open", "status", "session", "handoff", "live_view", "close"]);

export function browserProfileRequiresPreflight(status: BrowserProfileStatus, operation: string): boolean {
  return status === "ready" && !PROFILE_RECOVERY_OPERATIONS.has(operation);
}

export function browserProfileOperationAllowed(status: BrowserProfileStatus, operation: string): boolean {
  // Incognito is intentionally unauthenticated, not an unverified human profile.
  return status === "ready" || status === "incognito" || PROFILE_RECOVERY_OPERATIONS.has(operation);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function requireProfileOrigin(input: string | undefined): string {
  let url: URL;
  try { url = new URL(input ?? ""); }
  catch { throw new Error("BROWSER_PROFILE_ORIGIN_NOT_CONFIGURED"); }
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("BROWSER_PROFILE_ORIGIN_INVALID");
  }
  return url.origin;
}

export function filterProfileStorageState(
  state: BrowserProfileStorageState,
  targetOrigin: string,
): BrowserProfileStorageState {
  const target = new URL(targetOrigin);
  const host = target.hostname.toLowerCase();
  return {
    ...state,
    cookies: state.cookies.filter(cookie =>
      cookie.domain.replace(/^\./, "").toLowerCase() === host),
    origins: state.origins.filter(origin => origin.origin === target.origin),
  };
}

export function classifyProfileIdentity(
  profile: BrowserProfileName,
  probe: BrowserProfileIdentityProbe,
  targetOrigin: string,
): BrowserProfileIdentityClassification {
  if (profile === "incognito") return { status: "incognito" };
  if (probe.origin !== targetOrigin) return { status: "identity_unavailable" };
  if ([401, 403].includes(probe.access.status) || [401, 403].includes(probe.crm.status)) {
    return { status: "reauth_required" };
  }
  if (probe.access.status !== 200 || probe.crm.status !== 200) {
    return { status: "identity_unavailable" };
  }

  const access = isRecord(probe.access.body) ? probe.access.body : null;
  const crm = isRecord(probe.crm.body) ? probe.crm.body : null;
  if (!access || access.service_token_status === true) {
    return { status: "identity_not_human" };
  }
  const email = typeof access.email === "string"
    ? access.email.trim().toLowerCase() : "";
  if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) {
    return { status: "identity_unavailable" };
  }
  const expectedEmail = getBrowserProfile(profile).expectedEmail?.toLowerCase();
  if (email !== expectedEmail) {
    return { status: "identity_mismatch", email };
  }
  if (!crm || crm.authenticated !== true) return { status: "reauth_required", email };
  const role = typeof crm.role === "string" ? crm.role.trim().toLowerCase() : "";
  if (!role) return { status: "identity_unavailable", email };
  const expectedRole = getBrowserProfile(profile).expectedRole?.toLowerCase();
  if (expectedRole && role !== expectedRole) return { status: "identity_role_mismatch", email };
  return { status: "ready", email, role };
}

export async function ensureBrowserProfile(
  storage: DurableObjectStorage,
  profile: BrowserProfileName,
): Promise<void> {
  await storage.put(PROFILE_NAME_KEY, profile);
  if (profile === "incognito") {
    // Incognito has no persisted cookies or browser storage, by definition.
    await storage.delete(PROFILE_STORAGE_KEY);
    await storage.deleteAlarm();
    await storage.put(PROFILE_RECORD_KEY, { version: 1, status: "incognito" } satisfies StoredProfileRecord);
    return;
  }
  const existing = await storage.get<StoredProfileRecord>(PROFILE_RECORD_KEY);
  if (!existing) {
    await storage.put(PROFILE_RECORD_KEY, {
      version: 1,
      status: "setup_required",
      expectedEmail: getBrowserProfile(profile).expectedEmail,
    } satisfies StoredProfileRecord);
  }
}

export async function expireBrowserProfileStorageIfDue(
  storage: DurableObjectStorage,
  now = Date.now(),
): Promise<number | undefined> {
  const record = await storage.get<StoredProfileRecord>(PROFILE_RECORD_KEY);
  if (!record || !(await storage.get(PROFILE_STORAGE_KEY))) return undefined;
  const expiresAt = record.verifiedAt ? record.verifiedAt + PROFILE_STORAGE_TTL_MS : 0;
  if (!expiresAt || now >= expiresAt) {
    await storage.delete(PROFILE_STORAGE_KEY);
    const { verifiedEmail: _email, role: _role, storageBytes: _bytes, ...metadata } = record;
    await storage.put(PROFILE_RECORD_KEY, { ...metadata, version: 1, status: "reauth_required" } satisfies StoredProfileRecord);
    await storage.deleteAlarm();
    return undefined;
  }
  return expiresAt;
}

export async function readBrowserProfileSummary(
  storage: DurableObjectStorage,
  profile: BrowserProfileName,
): Promise<BrowserProfileSummary> {
  if (profile === "incognito") return { name: profile, status: "incognito" };
  const expiresAt = await expireBrowserProfileStorageIfDue(storage);
  if (expiresAt) await storage.setAlarm(expiresAt);
  const record = await storage.get<StoredProfileRecord>(PROFILE_RECORD_KEY);
  const showVerifiedIdentity = ![
    "reauth_required", "identity_mismatch", "identity_role_mismatch", "identity_not_human",
  ].includes(record?.status ?? "");
  const email = showVerifiedIdentity ? record?.verifiedEmail : undefined;
  const role = showVerifiedIdentity ? record?.role : undefined;
  const storageExpiresAt = record?.status === "ready" && record.verifiedAt
    ? new Date(record.verifiedAt + PROFILE_STORAGE_TTL_MS).toISOString()
    : undefined;
  return {
    name: profile,
    status: record?.status ?? "setup_required",
    ...(email ? { email } : {}),
    ...(role ? { role } : {}),
    ...(storageExpiresAt ? { storageExpiresAt } : {}),
  };
}

export async function getBrowserProfileStorageState(
  storage: DurableObjectStorage,
  profile: BrowserProfileName,
  siteOrigin: string | undefined,
): Promise<BrowserProfileStorageState | undefined> {
  if (profile === "incognito") return undefined;
  const summary = await readBrowserProfileSummary(storage, profile);
  if (summary.status !== "ready") return undefined;
  const saved = await storage.get<BrowserProfileStorageState>(PROFILE_STORAGE_KEY);
  if (!saved) return undefined;
  const origin = requireProfileOrigin(siteOrigin);
  const filtered = filterProfileStorageState(saved, origin);
  // Playwright storageState can carry useful origin storage (including
  // IndexedDB) even when the target does not rely on cookies.
  return filtered.cookies.length > 0 || filtered.origins.length > 0 ? filtered : undefined;
}

async function readIdentityProbe(page: Page, targetOrigin: string): Promise<BrowserProfileIdentityProbe> {
  return page.evaluate(async (expectedOrigin: string): Promise<BrowserProfileIdentityProbe> => {
    const read = async (path: string): Promise<IdentityResponse> => {
      try {
        const response = await fetch(path, {
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          headers: { accept: "application/json" },
        });
        const contentType = response.headers.get("content-type") ?? "";
        const body = contentType.includes("json")
          ? await response.json().catch(() => null) as unknown
          : null;
        return { status: response.status, body };
      } catch {
        return { status: 0, body: null };
      }
    };
    if (location.origin !== expectedOrigin) {
      return {
        origin: location.origin,
        access: { status: 0, body: null },
        crm: { status: 0, body: null },
      };
    }
    return {
      origin: location.origin,
      access: await read("/cdn-cgi/access/get-identity"),
      crm: await read("/api/session"),
    };
  }, targetOrigin);
}

export async function verifyAndPersistBrowserProfile(
  profile: BrowserProfileName,
  context: BrowserContext | null,
  storage: DurableObjectStorage,
  siteOrigin: string | undefined,
  requireLive = false,
): Promise<BrowserProfileSummary> {
  if (profile === "incognito") return { name: profile, status: "incognito" };
  const existing = await readBrowserProfileSummary(storage, profile);
  if (!context) return requireLive ? { name: profile, status: "identity_unavailable" } : existing;
  const targetOrigin = requireProfileOrigin(siteOrigin);
  const pages = context.pages().filter(candidate => !candidate.isClosed());
  const page = pages.find(candidate => {
    try { return new URL(candidate.url()).origin === targetOrigin; }
    catch { return false; }
  });
  // If the only CRM page has been redirected to the Access login host, the
  // previously verified session has expired. External fixture tabs alone do
  // not invalidate the saved CRM identity.
  if (!page) {
    const accessLogin = pages.some(candidate => {
      try {
        const url = new URL(candidate.url());
        return url.hostname.toLowerCase().includes("cloudflareaccess.com") ||
          url.pathname.startsWith("/cdn-cgi/access/login");
      } catch { return false; }
    });
    if (accessLogin && existing.status === "ready") {
      const previous = await storage.get<StoredProfileRecord>(PROFILE_RECORD_KEY);
      await storage.delete(PROFILE_STORAGE_KEY);
      await storage.deleteAlarm();
      await storage.put(PROFILE_RECORD_KEY, {
        ...previous, version: 1, status: "reauth_required",
        expectedEmail: getBrowserProfile(profile).expectedEmail,
      } satisfies StoredProfileRecord);
      return readBrowserProfileSummary(storage, profile);
    }
    return requireLive ? { name: profile, status: "identity_unavailable" } : existing;
  }

  const probe = await readIdentityProbe(page, targetOrigin);
  const classification = classifyProfileIdentity(profile, probe, targetOrigin);
  if (classification.status !== "ready") {
    const previous = await storage.get<StoredProfileRecord>(PROFILE_RECORD_KEY);
    if (["reauth_required", "identity_mismatch", "identity_role_mismatch", "identity_not_human"].includes(classification.status)) {
      await storage.delete(PROFILE_STORAGE_KEY);
      await storage.deleteAlarm();
    }
    await storage.put(PROFILE_RECORD_KEY, {
      ...previous,
      version: 1,
      status: classification.status,
      expectedEmail: getBrowserProfile(profile).expectedEmail,
      ...(classification.email ? { observedEmail: classification.email } : {}),
      ...(classification.role ? { observedRole: classification.role } : {}),
    } satisfies StoredProfileRecord);
    return readBrowserProfileSummary(storage, profile);
  }

  const rawState = await context.storageState({ indexedDB: true });
  const filteredState = filterProfileStorageState(rawState, targetOrigin);
  const serialized = JSON.stringify(filteredState);
  const storageBytes = new TextEncoder().encode(serialized).byteLength;
  if ((filteredState.cookies.length === 0 && filteredState.origins.length === 0) ||
      storageBytes > MAX_PROFILE_STORAGE_BYTES) {
    const previous = await storage.get<StoredProfileRecord>(PROFILE_RECORD_KEY);
    await storage.delete(PROFILE_STORAGE_KEY);
    await storage.deleteAlarm();
    await storage.put(PROFILE_RECORD_KEY, {
      ...previous,
      version: 1,
      status: "storage_unavailable",
      expectedEmail: getBrowserProfile(profile).expectedEmail,
      verifiedEmail: classification.email,
      role: classification.role,
    } satisfies StoredProfileRecord);
    return readBrowserProfileSummary(storage, profile);
  }

  // This is the only write of target-site credentials. It happens only after
  // Cloudflare Access attests the expected human email AND CRM attests a role.
  const verifiedAt = Date.now();
  await storage.setAlarm(verifiedAt + PROFILE_STORAGE_TTL_MS);
  await storage.put(PROFILE_STORAGE_KEY, filteredState);
  await storage.put(PROFILE_RECORD_KEY, {
    version: 1,
    status: "ready",
    expectedEmail: getBrowserProfile(profile).expectedEmail,
    verifiedEmail: classification.email,
    role: classification.role,
    verifiedAt,
    storageBytes,
  } satisfies StoredProfileRecord);
  return readBrowserProfileSummary(storage, profile);
}
