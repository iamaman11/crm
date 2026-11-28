/** Explicit session partitioning: ChatGPT provides no trusted conversation ID.
 * Normal workspaces remain controller-scoped. Named CRM target profiles use
 * stable profile-scoped DO identities and are available to every authorized
 * MCP controller; controller authentication is still checked on every call. */
import {
  profileForWorkspaceId, profileWorkspaceId, type BrowserProfileName,
} from "./browser-profiles.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function selectWorkspaceId(
  operation: string, provided: string | undefined,
  generate: () => string = () => crypto.randomUUID(),
): string {
  if (provided === undefined && operation !== "open") {
    throw new Error("BROWSER_WORKSPACE_REQUIRED");
  }
  const id = provided ?? generate();
  if (!UUID.test(id)) throw new Error("BROWSER_WORKSPACE_INVALID");
  return id.toLowerCase();
}

export function selectProfileWorkspaceId(
  profile: BrowserProfileName, provided: string | undefined,
): string {
  const expected = profileWorkspaceId(profile);
  if (provided !== undefined && provided.toLowerCase() !== expected) {
    throw new Error("BROWSER_PROFILE_WORKSPACE_MISMATCH");
  }
  return expected;
}

export function workspaceObjectName(
  controllerEmail: string, workspaceId: string, sharedWebsiteProfile = false,
): string {
  const controller = controllerEmail.trim().toLowerCase();
  if (!controller || !UUID.test(workspaceId)) throw new Error("BROWSER_WORKSPACE_INVALID");
  const profile = profileForWorkspaceId(workspaceId);
  if (profile) return "profile:" + profile;
  if (sharedWebsiteProfile) return "website-profile:" + workspaceId.toLowerCase();
  // Keep the historical "owner:" prefix so existing controller workspaces
  // remain addressable after the allowlist becomes multi-user.
  return "owner:" + controller + ":workspace:" + workspaceId.toLowerCase();
}
