# Universal Browser MCP — operations

## 1. Canonical source and deployment

- Repository: `iamaman11/crm`.
- Protected source branch: `mcp`.
- Worker: `crm-browser-mcp`.
- MCP endpoint path: `/mcp`.
- One release workflow: `.github/workflows/browser-mcp.yml`.
- GitHub Environment: `browser-mcp`.
- Release instructions: [PROTECTED_RELEASE.md](./PROTECTED_RELEASE.md).
- Live evidence and test checklist: [LIVE_ACCEPTANCE.md](./LIVE_ACCEPTANCE.md).
- Current architecture specification: [Issue #500](https://github.com/iamaman11/crm/issues/500).

Do not deploy from a feature branch. Do not change CRM Worker, D1, CRM Access roles/policies or CRM CI as part of Browser MCP maintenance.

## 2. MCP controller authorization

Cloudflare Access authenticates the human ChatGPT/MCP client and authorizes CRM Cloudflare account membership. The Worker independently checks the server-created `ctx.access`, exact `CRM_MCP_ACCESS_AUD` and valid human email.

- `CRM_MCP_ACCESS_AUD` is a non-secret Worker variable.
- The exact `crm-browser-mcp-access` application must use only the Cloudflare identity provider with Restrict to account members enabled, and its sole Allow rule must be Cloudflare Account Member for the CRM account (`5bd5e1e1e813f061afc259e91334262d`). No email list, bypass, or other Allow policy.
- Missing, malformed, expired or wrong-audience identity evidence fails closed. Access denies nonmembers.
- A new accepted account member can connect using their own OAuth login without a Worker configuration change. Membership grants access to the existing shared test profiles, including Admin.
- Only the ChatGPT account(s) acting as MCP controllers need their own OAuth connection. CRM target users such as Rozaliya and Pollock are browser profiles, not MCP controllers; they do not need ChatGPT accounts or separate MCP connections.
- Never share MCP OAuth tokens, cookies, Live View URLs or workspace handles as credentials.
- To remove a controller, remove their CRM account membership and immediately revoke their active Access sessions/tokens using Zero Trust > Team & Resources > Users > Revoke. Do not rely on membership removal alone to invalidate existing OAuth sessions; verify the old MCP connection and a fresh sign-in both fail. If needed, revoke all MCP application tokens and require reconnect. Already-issued browser handoff/Live View links are separate short-lived capabilities; close affected active browser sessions when offboarding. See [Cloudflare session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/).

MCP controller authorization grants permission to operate the MCP endpoint only. It does not grant Cloudflare dashboard roles or CRM application permissions.

## 3. Target-site authorization and secrets

Target-site Access is independent from MCP controller authorization. It is configured per exact HTTPS origin and is never selected by a browser tool argument.

Existing bindings:
- `SITE_ACCESS_ORIGIN` — public exact origin variable for the primary CRM target.
- `SITE_ACCESS_CLIENT_ID` / `SITE_ACCESS_CLIENT_SECRET` — optional paired Worker secrets for that exact origin.
- `SITE_ACCESS_PREVIEW_1_ORIGIN` with `SITE_ACCESS_PREVIEW_1_CLIENT_ID` / `SITE_ACCESS_PREVIEW_1_CLIENT_SECRET`.
- `SITE_ACCESS_PREVIEW_2_ORIGIN` with `SITE_ACCESS_PREVIEW_2_CLIENT_ID` / `SITE_ACCESS_PREVIEW_2_CLIENT_SECRET`.
- `CF_BROWSER_RECORDING_READ_TOKEN` — optional read-only Browser Run recording API secret.

Preview credentials are isolated from the primary CRM pair and from each other. Incomplete required preview credentials fail closed for that preview without disabling public-site browsing.

Never put secrets in source, GitHub variables, MCP tool arguments, URLs, page DOM, logs, screenshots, Live View links or results. Do not use global browser-context headers for privileged credentials. Existing request routing and redirect/origin restrictions must be preserved. Native route.continue({headers}) may forward overridden headers across redirects; this documented limitation is accepted only for isolated test CRM data (see #357), never for customer data.

## 4. CRM business identity

Human CRM acceptance uses the saved target profiles and real Cloudflare Access logins. A configured service principal remains a separate service identity and must never be substituted for Rozaliya, Pollock or pvisakp. CRM/Rust performs its own authentication, tenant resolution and authorization. MCP does not write D1 and does not claim human attribution unless the actual CRM session confirms that human.

All CRM business actions must use the real browser UI → Connect → Rust → D1 path, followed by independent readback when acceptance requires it.

## 5. Workspace lifecycle

- A successful `browser_open` without a workspace handle creates a UUID and returns it.
- Reopening an existing workspace requires the same UUID.
- Every later tool call requires `workspaceId`.
- Workspace IDs are not credentials; Access identity is checked on every request.
- A different controller with the same UUID maps to a different DO.
- Close each workspace explicitly after acceptance. Verify `browser_status` is `closed` and provider `activeSessionCount` is zero.
- If a normal command returns `BROWSER_RUNTIME_STALE_OR_UNVERIFIED`, do not replay a mutation. Close the stale workspace, then explicitly open a new one if needed.

### 5.1 Saved CRM browser profiles

One authorized MCP controller can select any configured profile; the target CRM user does not need a ChatGPT account. Profile contexts bypass all configured `SITE_ACCESS_*_CLIENT_ID/SECRET` service-token injection; their identity must come from the human browser Access login, never the service principal.

| Profile | Expected Access email | CRM role |
|---|---|---|
| `rozaliya` | `rozaliyazaleuskaya@gmail.com` | Verify actual role; expected Admin |
| `pollock` | `pollocklowrance801@gmail.com` | Verify actual role; expected Viewer |
| `pvisakp` | `pvisakp@gmail.com` | Record actual role |
| `incognito` | None | Always unauthenticated and empty |

First-time setup:
1. Call `browser_open(profile="rozaliya")` (or another profile). The profile has a stable workspace ID and opens the configured `SITE_ACCESS_ORIGIN`.
2. If the returned profile status is `setup_required`, start the existing `browser_handoff` and complete the real Cloudflare Access login in Live View using the expected human email. Do not use service-admin, service tokens or injected identity headers.
3. After pressing Done, poll `browser_handoff(status)` and call `browser_session`. The MCP verifies the email from `/cdn-cgi/access/get-identity` and the role from `/api/session` (which returns `authenticated` and `role`, not an email). Both endpoints use the same Access-authenticated browser context; service-token identity is disabled for this profile. Only a matching human email plus an authenticated CRM role produces `profile.status="ready"` and stores filtered Playwright cookies/localStorage/IndexedDB in the existing DO storage.
4. A wrong account produces `identity_mismatch`; service-token authentication is rejected; unavailable identity proof fails closed. Until the profile is `ready`, only Open/status/session/Handoff/Live View/Close recovery operations are allowed; CRM actions and reads are blocked. No cookies, storage state or access tokens are returned.
5. `browser_close` closes Browser Run but preserves a verified profile. Reopen it with the same profile alias/workspace ID; after Browser Run idle expiry, explicit Open creates a new Browser Run session and restores saved storage.
6. If the Access session has expired, the profile reports `reauth_required`; complete the human login again through Human Handoff/Live View, then verify with `browser_session`.

`browser_open(profile="incognito")` always creates a fresh context and never loads or saves browser storage.

## 6. Local checks

Use the pinned Node version from the workflow and the lockfile. From this directory:

```bash
npm ci
npm run check
npm test
npx wrangler deploy --config wrangler.jsonc --dry-run --outdir /tmp/crm-browser-mcp-build
MCP_TEST_BUNDLE_DIR=/tmp/crm-browser-mcp-build npm run test:do-lifecycle
```

`npm ci` runs the pinned axe-core source generator. The generated source is build output and must not be edited manually. Do not change the lockfile unless dependency work is separately approved.

## 7. Branch and release procedure

1. Read Issue #500 and the current protected `mcp` SHA.
2. Create a temporary feature branch from that exact SHA.
3. Keep the diff limited to `services/crm-browser-mcp/**` unless a specific workflow change is separately justified.
4. Open a PR targeting `mcp`. The existing `browser-mcp.yml` runs strict TypeScript, tests, Worker dry-run and workerd DO lifecycle tests.
5. Fix failures and rerun checks on the final exact PR head.
6. After review and merge, publish only through the existing protected manual exact-SHA release procedure in `PROTECTED_RELEASE.md`.
7. Verify the workflow checked out the requested SHA and deployed only `crm-browser-mcp`.
8. Run independent live Gate B through an authorized MCP client. Test the changed behavior plus the relevant existing regression surface.
9. Close all test workspaces and verify provider cleanup.

A green PR check is Branch Gate A, not Production Gate B. A deployment receipt is not a live browser acceptance receipt.

## 8. Privacy and diagnostics

Diagnostics must remain bounded and sanitized. URL queries/fragments and credential values are not exposed. HAR/recording content must be sanitized and read only with the dedicated read-only token. Live View URLs are sensitive, short-lived capabilities and may only be shared with the authorized operator.

Do not log raw Cloudflare/Browser Run provider errors if they may contain credentials or target URLs. Preserve explicit error codes and fail-closed behavior.
