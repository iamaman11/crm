// A saved website profile is separate from the verified CRM identity aliases.
// Each controller owns its generic profiles; no cross-controller sharing.
import { browserUrl } from "./browser/security.ts";
import { profileForWorkspaceId } from "./browser-profiles.ts";

export interface SavedWebsiteProfile {
  name: string;
  origin: string;
}
export const SAVED_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function websiteProfile(name: string, url: string): SavedWebsiteProfile {
  if (!SAVED_PROFILE_NAME.test(name) || name === "incognito") throw new Error("BROWSER_PROFILE_NAME_INVALID");
  const parsed = new URL(browserUrl(url));
  if (parsed.protocol !== "https:" || parsed.port) throw new Error("BROWSER_PROFILE_HTTPS_REQUIRED");
  return { name, origin: parsed.origin };
}

export async function savedWebsiteWorkspaceId(profile: SavedWebsiteProfile, provided?: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(JSON.stringify(["saved-website-profile-v1", profile.origin, profile.name]))));
  // RFC 9562 custom UUID version 8; stable handle, not an authentication secret.
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes.slice(0, 16), x => x.toString(16).padStart(2, "0")).join("");
  const id = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
  if (profileForWorkspaceId(id) || (provided !== undefined && provided.toLowerCase() !== id))
    throw new Error("BROWSER_PROFILE_WORKSPACE_MISMATCH");
  return id;
}
