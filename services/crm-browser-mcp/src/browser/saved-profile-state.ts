import type { BrowserContext } from "@cloudflare/playwright";
import type { SavedWebsiteProfile } from "../saved-profile.ts";
import type { BrowserProfileStorageState } from "./profile-state.ts";
import type { HumanHandoffRecord } from "../browser-handoff.ts";

const KEY = "browser_saved_website_profile";
interface SavedRecord {
  profile: SavedWebsiteProfile;
  state?: BrowserProfileStorageState;
  handoffId?: string;
  savedAt?: number;
  earliestPersistentCookieExpiryAt?: number | null;
  sessionCookieCount?: number;
}
export async function getSavedWebsiteRecord(storage: DurableObjectStorage): Promise<SavedRecord | undefined> {
  return storage.get<SavedRecord>(KEY);
}

export async function initializeSavedWebsiteProfile(storage: DurableObjectStorage, profile: SavedWebsiteProfile): Promise<SavedRecord> {
  const old = await getSavedWebsiteRecord(storage);
  if (old) {
    if (old.profile.name !== profile.name || old.profile.origin !== profile.origin) throw new Error("BROWSER_PROFILE_WORKSPACE_MISMATCH");
    return old;
  }
  if (await storage.get("browser_session_id") || await storage.get("browser_profile")) throw new Error("BROWSER_PROFILE_WORKSPACE_ALREADY_IN_USE");
  const record = { profile };
  await storage.put(KEY, record);
  return record;
}

export function filterSavedWebsiteState(state: BrowserProfileStorageState, origin: string): BrowserProfileStorageState {
  const host = new URL(origin).hostname;
  return {
    cookies: state.cookies.filter(cookie => cookie.domain === host && cookie.secure && (cookie.expires === -1 || cookie.expires > Date.now() / 1000)),
    origins: state.origins.filter(item => item.origin === origin),
  };
}

export function savedWebsiteSummary(record: SavedRecord) {
  return {
    name: record.profile.name, origin: record.profile.origin,
    status: record.state ? "saved_unverified" : "setup_required",
    identityVerified: false,
    savedAt: record.savedAt ?? null,
    earliestPersistentCookieExpiryAt: record.earliestPersistentCookieExpiryAt ?? null,
    sessionCookieCount: record.sessionCookieCount ?? 0,
  };
}

export function savedWebsiteOperationAllowed(record: SavedRecord, operation: string): boolean {
  if (operation === "execute" || operation === "recording") return false;
  return Boolean(record.state) || ["open","status","session","handoff","live_view","close"].includes(operation);
}

export async function persistSavedWebsiteProfile(
  storage: DurableObjectStorage, record: SavedRecord, context: BrowserContext | null, refresh = false,
): Promise<SavedRecord> {
  const handoff = await storage.get<HumanHandoffRecord>("browser_handoff");
  const sessionId = await storage.get<string>("browser_session_id");
  if (!sessionId || !handoff || handoff.status !== "completed" ||
      handoff.sessionId !== sessionId || !context ||
      (!refresh && handoff.handoffId === record.handoffId))
    return record;
  if (!context.pages().some(page => !page.isClosed() && new URL(page.url()).origin === record.profile.origin))
    throw new Error("BROWSER_PROFILE_TARGET_NOT_OPEN");
  const state = filterSavedWebsiteState(await context.storageState({ indexedDB: true }), record.profile.origin);
  if ((!state.cookies.length && !state.origins.length) ||
      new TextEncoder().encode(JSON.stringify(state)).byteLength > 256 * 1024)
    throw new Error("BROWSER_PROFILE_STORAGE_UNAVAILABLE");
  const now = Date.now();
  const expiries = state.cookies.map(cookie => cookie.expires)
    .filter(expires => Number.isFinite(expires) && expires > 0);
  const next = {
    profile: record.profile, state, handoffId: handoff.handoffId,
    savedAt: now,
    earliestPersistentCookieExpiryAt: expiries.length ? Math.min(...expiries) * 1000 : null,
    sessionCookieCount: state.cookies.filter(cookie => cookie.expires === -1).length,
  };
  // Atomic record: the approved receipt and its state cannot become inconsistent.
  await storage.put(KEY, next);
  return next;
}
