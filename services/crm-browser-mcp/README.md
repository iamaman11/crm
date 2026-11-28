# Universal Browser MCP

Universal Browser MCP is a general-purpose, remotely hosted browser control plane for ChatGPT and other authorized MCP clients. It operates permitted public HTTP(S) sites through one real Cloudflare Browser Run Chromium session and the official Playwright API.

It is not a CRM business service. When operating CRM, it uses the real browser UI and the CRM's existing Connect → Rust → D1 path. MCP does not write CRM data directly or implement CRM business authorization.

## Runtime ownership

```text
ChatGPT / authorized MCP client
  → Cloudflare Access (human controller)
  → crm-browser-mcp Worker (21 typed MCP tools)
  → controller + workspace Durable Object
  → Cloudflare Browser Run + official Playwright
  → permitted public HTTP(S) website
       CRM UI → Connect → Rust → D1 (CRM only)
```

Normal workspaces remain isolated by controller + workspace UUID. Saved CRM target profiles use stable profile-scoped Durable Objects, independent of which authorized MCP controller selects them. Every request still authenticates its controller. One profile has one serialized active workflow; different profiles have separate browser contexts and can run in parallel within Browser Run capacity. The profile stores a verified CRM login, not a ChatGPT identity.

## Public tool surface

The existing 21 tools cover browser lifecycle, navigation and actions, snapshots and tabs/frames, waits/assertions/scenarios, diagnostics and inspection, screenshots/visual comparison, file transfers, recordings, and human handoff. Their names and schemas are compatibility contracts.

## Architecture and operations

- [ARCHITECTURE.md](./ARCHITECTURE.md) — module boundaries, identity model, ownership and dependency rules.
- [OPERATIONS.md](./OPERATIONS.md) — local checks, Access configuration, secrets, release and recovery.
- [PROTECTED_RELEASE.md](./PROTECTED_RELEASE.md) — protected exact-SHA release procedure.
- [LIVE_ACCEPTANCE.md](./LIVE_ACCEPTANCE.md) — live verification evidence and procedure.
- [Issue #500](https://github.com/iamaman11/crm/issues/500) — canonical modular architecture specification and refactor acceptance.
- [Issue #357](https://github.com/iamaman11/crm/issues/357) — historical Browser MCP engineering evidence; it is not the module architecture specification.

## Local development

```bash
cd services/crm-browser-mcp
npm ci
npm run check
npm test
npx wrangler deploy --config wrangler.jsonc --dry-run --outdir /tmp/crm-browser-mcp-build
MCP_TEST_BUNDLE_DIR=/tmp/crm-browser-mcp-build npm run test:do-lifecycle
```

`npm ci` generates the pinned axe-core source used by the Worker. Do not edit the generated file manually.

## Change and release rules

Develop in a temporary feature branch from the current protected `mcp` branch. Run the existing independent Browser MCP CI on the exact PR head. Release only through the existing protected `browser-mcp.yml` workflow after review and merge to `mcp`; never deploy from a feature branch or change CRM Worker/D1 as part of MCP work.

A green build is not live acceptance. Verify the published endpoint through an authorized MCP client, then close test workspaces and confirm the provider has no active sessions.

### Saved profiles for other websites

Use `browser_open(profile="test-user", path="https://site.example/")`, complete the site's own legitimate sign-in through the existing human handoff and poll `browser_handoff(status)` until completed. The saved profile is shared across authenticated/allowlisted MCP controllers and scoped to its name and exact HTTPS origin. Reopen with the same name and site (or returned workspace ID and same site). Only secure host-only cookies and exact-origin localStorage/IndexedDB are persisted. Cross-site SSO storage, nonsecure/domain-wide cookies, recording and raw CDP are not supported for generic saved profiles. No service credentials are injected. The status `saved_unverified` confirms storage, not login/identity; check the actual site UI and repeat human handoff when login expires. Existing verified CRM aliases retain their stricter CRM checks. Use normal workspaces for public browsing. Do not copy credentials between sites or controllers.

Saved generic website profiles do not have a Worker-defined expiry. They are retained in the existing Durable Object until replaced/deleted by lifecycle or account/site actions. The site remains authoritative for actual authentication expiry/revocation. Profile summaries expose the save time and earliest persistent-cookie expiry (when one exists); a null cookie expiry is not a promise of indefinite login. Named website profiles are shared by all authenticated/allowlisted MCP controllers, like the existing named CRM test profiles. On explicit Close, the latest same-origin storage is refreshed only if a completed human-handoff receipt exists for the current Browser Run session. This does not extend the site's server-side session.
