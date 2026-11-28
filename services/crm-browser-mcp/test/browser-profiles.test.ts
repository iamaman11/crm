import test from "node:test";
import assert from "node:assert/strict";
import {
  BROWSER_PROFILE_NAMES, getBrowserProfile, profileForWorkspaceId, profileWorkspaceId,
} from "../src/browser-profiles.ts";
import {
  browserProfileRequiresPreflight, classifyProfileIdentity, filterProfileStorageState, requireProfileOrigin,
  expireBrowserProfileStorageIfDue, PROFILE_STORAGE_TTL_MS,
  type BrowserProfileIdentityProbe, type BrowserProfileStorageState,
} from "../src/browser/profile-state.ts";

const origin = "https://crm-dev.crm-5bd5e1e1.workers.dev";

test("the four stable profiles are target identities, not MCP controllers", () => {
  assert.deepEqual(BROWSER_PROFILE_NAMES, ["rozaliya", "pollock", "pvisakp", "incognito"]);
  assert.equal(getBrowserProfile("rozaliya").expectedEmail, "rozaliyazaleuskaya@gmail.com");
  assert.equal(getBrowserProfile("pollock").expectedEmail, "pollocklowrance801@gmail.com");
  assert.equal(getBrowserProfile("pvisakp").expectedEmail, "pvisakp@gmail.com");
  assert.equal(getBrowserProfile("rozaliya").expectedRole, "admin");
  assert.equal(getBrowserProfile("pollock").expectedRole, "viewer");
  assert.equal(getBrowserProfile("incognito").expectedEmail, undefined);
  for (const profile of BROWSER_PROFILE_NAMES) {
    assert.equal(profileForWorkspaceId(profileWorkspaceId(profile)), profile);
  }
});

test("profile origin is HTTPS and exact, never a caller-selected external site", () => {
  assert.equal(requireProfileOrigin(origin), origin);
  assert.equal(requireProfileOrigin(origin + "/"), origin);
  for (const bad of [undefined, "http://example.org", origin + "/path", origin + "?x=1"]) {
    assert.throws(() => requireProfileOrigin(bad), /BROWSER_PROFILE_ORIGIN_/);
  }
});

test("storage state retains only the CRM host cookie and exact CRM origin storage", () => {
  const state = {
    cookies: [
      { name: "CF_Authorization", value: "private", domain: "crm-dev.crm-5bd5e1e1.workers.dev" },
      { name: "CRM_SESSION", value: "private", domain: ".crm-dev.crm-5bd5e1e1.workers.dev" },
      { name: "SHARED", value: "private", domain: ".workers.dev" },
      { name: "OTHER", value: "private", domain: "example.org" },
    ],
    origins: [
      { origin, localStorage: [{ name: "crm", value: "yes" }] },
      { origin: "https://example.org", localStorage: [{ name: "external", value: "no" }] },
    ],
  } as unknown as BrowserProfileStorageState;
  const filtered = filterProfileStorageState(state, origin);
  assert.deepEqual(filtered.cookies.map(cookie => cookie.name), ["CF_Authorization", "CRM_SESSION"]);
  assert.deepEqual(filtered.origins.map(item => item.origin), [origin]);
});

function probe(email: string, role = "viewer"): BrowserProfileIdentityProbe {
  return {
    origin,
    access: { status: 200, body: { email, service_token_status: false } },
    crm: { status: 200, body: { authenticated: true, role } },
  };
}

test("a profile becomes ready only when Access email and CRM role both match", () => {
  assert.deepEqual(
    classifyProfileIdentity("pollock", probe("PollockLowrance801@gmail.com", "viewer"), origin),
    { status: "ready", email: "pollocklowrance801@gmail.com", role: "viewer" },
  );
  assert.deepEqual(
    classifyProfileIdentity("rozaliya", probe("rozaliyazaleuskaya@gmail.com", "admin"), origin),
    { status: "ready", email: "rozaliyazaleuskaya@gmail.com", role: "admin" },
  );
});

test("known human profiles reject a mismatched CRM role", () => {
  assert.deepEqual(
    classifyProfileIdentity("rozaliya", probe("rozaliyazaleuskaya@gmail.com", "viewer"), origin),
    { status: "identity_role_mismatch", email: "rozaliyazaleuskaya@gmail.com" },
  );
  assert.deepEqual(
    classifyProfileIdentity("pollock", probe("pollocklowrance801@gmail.com", "admin"), origin),
    { status: "identity_role_mismatch", email: "pollocklowrance801@gmail.com" },
  );
  // pvisakp intentionally reports the actual role without a preconfigured expectation.
  assert.deepEqual(
    classifyProfileIdentity("pvisakp", probe("pvisakp@gmail.com", "coordinator"), origin),
    { status: "ready", email: "pvisakp@gmail.com", role: "coordinator" },
  );
});

test("wrong email, service token and expired Access fail closed", () => {
  assert.deepEqual(
    classifyProfileIdentity("pollock", probe("someone-else@example.com"), origin),
    { status: "identity_mismatch", email: "someone-else@example.com" },
  );
  const service = probe("pollocklowrance801@gmail.com");
  service.access.body = { email: "pollocklowrance801@gmail.com", service_token_status: true };
  assert.deepEqual(classifyProfileIdentity("pollock", service, origin), { status: "identity_not_human" });
  const expired = probe("pollocklowrance801@gmail.com");
  expired.crm.status = 401;
  assert.deepEqual(classifyProfileIdentity("pollock", expired, origin), { status: "reauth_required" });
});

test("a CRM session without an actual role cannot be saved and Incognito is always empty", () => {
  const incomplete = probe("pollocklowrance801@gmail.com");
  incomplete.crm.body = { authenticated: true };
  assert.deepEqual(classifyProfileIdentity("pollock", incomplete, origin), {
    status: "identity_unavailable", email: "pollocklowrance801@gmail.com",
  });
  assert.deepEqual(classifyProfileIdentity("incognito", probe("someone@example.com"), origin), {
    status: "incognito",
  });
});


test("unverified human profiles permit recovery only and never CRM actions", async () => {
  const { browserProfileOperationAllowed } = await import("../src/browser/profile-state.ts");
  for (const status of ["setup_required", "reauth_required", "identity_mismatch",
    "identity_not_human", "identity_unavailable", "storage_unavailable"] as const) {
    for (const operation of ["open", "status", "session", "handoff", "live_view", "close"]) {
      assert.equal(browserProfileOperationAllowed(status, operation), true);
    }
    for (const operation of ["click", "fill", "run", "snapshot", "file", "navigate"]) {
      assert.equal(browserProfileOperationAllowed(status, operation), false);
    }
  }
  assert.equal(browserProfileOperationAllowed("ready", "click"), true);
  assert.equal(browserProfileOperationAllowed("incognito", "click"), true);
  assert.equal(browserProfileRequiresPreflight("ready", "click"), true);
  assert.equal(browserProfileRequiresPreflight("ready", "snapshot"), true);
  assert.equal(browserProfileRequiresPreflight("ready", "open"), false);
  assert.equal(browserProfileRequiresPreflight("ready", "status"), false);
  assert.equal(browserProfileRequiresPreflight("ready", "session"), false);
  assert.equal(browserProfileRequiresPreflight("ready", "handoff"), false);
  assert.equal(browserProfileRequiresPreflight("ready", "live_view"), false);
  assert.equal(browserProfileRequiresPreflight("ready", "close"), false);
  assert.equal(browserProfileRequiresPreflight("setup_required", "click"), false);
});


test("profile storage restoration accepts same-origin storage without cookies", async () => {
  const { getBrowserProfileStorageState } = await import("../src/browser/profile-state.ts");
  const saved = {
    cookies: [],
    origins: [{ origin, localStorage: [{ name: "crm-session", value: "opaque" }] }],
  } as unknown as BrowserProfileStorageState;
  const storage = {
    get: async (key: string) => key === "browser_profile_storage_state" ? saved
      : key === "browser_profile_record" ? { version: 1, status: "ready", verifiedAt: Date.now() } : undefined,
    setAlarm: async () => {},
  } as unknown as DurableObjectStorage;
  const restored = await getBrowserProfileStorageState(storage, "pollock", origin);
  assert.deepEqual(restored?.cookies, []);
  assert.deepEqual(restored?.origins, saved.origins);
});

test("Incognito never restores saved target profile storage", async () => {
  const { getBrowserProfileStorageState } = await import("../src/browser/profile-state.ts");
  const saved = {
    cookies: [{ name: "CF_Authorization", value: "private", domain: "crm-dev.crm-5bd5e1e1.workers.dev" }],
    origins: [{ origin, localStorage: [{ name: "crm-session", value: "private" }] }],
  } as unknown as BrowserProfileStorageState;
  const storage = {
    get: async (key: string) => key === "browser_profile_storage_state" ? saved : undefined,
  } as unknown as DurableObjectStorage;
  assert.equal(await getBrowserProfileStorageState(storage, "incognito", origin), undefined);
});


test("CRM profile credentials expire 30 days after the last successful live identity verification", async () => {
  const now = 1_800_000_000_000;
  const verifiedAt = now - 1;
  const map = new Map<string, unknown>([
    ["browser_profile_record", {
      version: 1, status: "ready", expectedEmail: "pollocklowrance801@gmail.com",
      verifiedEmail: "pollocklowrance801@gmail.com", role: "viewer", verifiedAt, storageBytes: 123,
    }],
    ["browser_profile_storage_state", { cookies: [], origins: [{ origin, localStorage: [] }] }],
  ]);
  let alarm: number | undefined;
  let deletedAlarm = false;
  const storage = {
    get: async (key: string) => map.get(key),
    put: async (key: string, value: unknown) => { map.set(key, value); },
    delete: async (key: string) => { map.delete(key); },
    setAlarm: async (at: number) => { alarm = at; },
    deleteAlarm: async () => { deletedAlarm = true; alarm = undefined; },
  } as unknown as DurableObjectStorage;
  const expiresAt = verifiedAt + PROFILE_STORAGE_TTL_MS;
  assert.equal(await expireBrowserProfileStorageIfDue(storage, expiresAt - 1), expiresAt);
  assert.equal(await expireBrowserProfileStorageIfDue(storage, expiresAt), undefined);
  assert.equal(map.has("browser_profile_storage_state"), false);
  assert.equal(alarm, undefined);
  assert.equal(deletedAlarm, true);
  const record = map.get("browser_profile_record") as Record<string, unknown>;
  assert.equal(record.status, "reauth_required");
  assert.equal(record.verifiedEmail, undefined);
  assert.equal(record.role, undefined);
});
