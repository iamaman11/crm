import type { BrowserContext } from "@cloudflare/playwright";
import type { SavedWebsiteProfile } from "../saved-profile.ts";
import { PROFILE_STORAGE_TTL_MS, type BrowserProfileStorageState } from "./profile-state.ts";
import type { HumanHandoffRecord } from "../browser-handoff.ts";

const KEY = "browser_saved_website_profile";
export const SAVED_PROFILE_STORAGE_TTL_MS = PROFILE_STORAGE_TTL_MS;
interface SavedRecord {
  profile: SavedWebsiteProfile;
  state?: BrowserProfileStorageState;
  handoffId?: string;
  savedAt?: number;
  expiresAt?: number;
  reauthRequiredAt?: number;
}
export async function getSavedWebsiteRecord(storage: DurableObjectStorage, now = Date.now()): Promise<SavedRecord | undefined> {
  const record = await storage.get<SavedRecord>(KEY);
  if (!record) return undefined;
  if (!record.state) return record;
  const filtered = filterSavedWebsiteState(record.state, record.profile.origin, now);
  const expiresAt = record.expiresAt;
  const expired = !expiresAt || now >= expiresAt ||
    (!filtered.cookies.length && !filtered.origins.length);
  if (expired) {
    const { state: _state, ...metadata } = record;
    const next = { ...metadata, reauthRequiredAt: now };
    await storage.put(KEY, next);
    await storage.deleteAlarm();
    return next;
  }
  const next = JSON.stringify(filtered) === JSON.stringify(record.state) ? record : { ...record, state: filtered };
  if (next !== record) await storage.put(KEY, next);
  await storage.setAlarm(expiresAt!);
  return next;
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
export function filterSavedWebsiteState(state: BrowserProfileStorageState, origin: string, now = Date.now()): BrowserProfileStorageState {
  const host = new URL(origin).hostname;
  return {
    cookies: state.cookies.filter(cookie => cookie.domain === host && cookie.secure &&
      (cookie.expires === -1 || cookie.expires > now / 1000)),
    origins: state.origins.filter(item => item.origin === origin),
  };
}
export function savedWebsiteSummary(record: SavedRecord) {
  const status = record.reauthRequiredAt || (record.expiresAt && !record.state)
    ? "reauth_required" : record.state ? "saved_unverified" : "setup_required";
  return {
    name: record.profile.name,
    origin: record.profile.origin,
    status,
    identityVerified: false,
    ...(record.expiresAt && record.state ? { storageExpiresAt: new Date(record.expiresAt).toISOString() } : {}),
  };
}
export function savedWebsiteOperationAllowed(record: SavedRecord, operation: string, now = Date.now()): boolean {
  if (operation === "execute" || operation === "recording") return false;
  return Boolean(record.state && record.expiresAt && now < record.expiresAt) ||
    ["open","status","session","handoff","live_view","close"].includes(operation);
}
export async function persistSavedWebsiteProfile(
  storage: DurableObjectStorage,
  record: SavedRecord,
  context: BrowserContext | null,
  now = Date.now(),
): Promise<SavedRecord> {
  const handoff = await storage.get<HumanHandoffRecord>("browser_handoff");
  const sessionId = await storage.get<string>("browser_session_id");
  if (!sessionId || !handoff || handoff.status !== "completed" ||
      handoff.sessionId !== sessionId || !context || handoff.handoffId === record.handoffId) return record;
  if (!context.pages().some(page => !page.isClosed() && new URL(page.url()).origin === record.profile.origin))
    throw new Error("BROWSER_PROFILE_TARGET_NOT_OPEN");
  const state = filterSavedWebsiteState(await context.storageState({ indexedDB: true }), record.profile.origin, now);
  if ((!state.cookies.length && !state.origins.length) ||
      new TextEncoder().encode(JSON.stringify(state)).byteLength > 256 * 1024)
    throw new Error("BROWSER_PROFILE_STORAGE_UNAVAILABLE");
  const savedAt = now;
  const expiresAt = savedAt + SAVED_PROFILE_STORAGE_TTL_MS;
  const next = { profile: record.profile, state, handoffId: handoff.handoffId, savedAt, expiresAt };
  await storage.setAlarm(expiresAt);
  await storage.put(KEY, next);
  return next;
}
