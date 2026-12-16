# Universal Browser MCP — architecture

**Canonical specification:** [Issue #500](https://github.com/iamaman11/crm/issues/500).  
**Historical engineering evidence:** [Issue #357](https://github.com/iamaman11/crm/issues/357).  
**Application:** `services/crm-browser-mcp`; protected source branch: `mcp`.

## 1. Product boundary

Universal Browser MCP is a general-purpose browser control plane. It accepts typed MCP commands, selects the caller's isolated workspace, executes them through the official Cloudflare Browser Run + Playwright runtime, and returns bounded results.

It does not own CRM business logic, tenant permissions, records, persistence, or a second HTTP path. A CRM business action must happen through the real CRM React UI → Connect → Rust Worker → D1 flow.

## 2. One request path and one browser owner

```text
MCP client
  → Cloudflare Access authenticates the human controller and authorizes CRM account membership
  → Worker verifies signed controller identity + exact audience
  → tool adapter validates the public MCP input
  → workspace router selects controller+UUID for normal workspaces or stable profile alias for saved CRM profiles
  → Worker probes the DO runtime epoch and sends a typed command
  → one Durable Object serializes commands and owns browser state
  → official Browser Run + Playwright acts on the selected page
  → typed, bounded result returns to the MCP client
```

The Durable Object stores only the state needed to recover its own provider session and workspace. Browser processes, contexts, pages, cookies and network execution belong to Cloudflare Browser Run/Playwright. No feature module may create a second browser owner.

## 3. Four identity boundaries

These concepts are independent and must stay different.

### 3.1 MCP controller identity

The human ChatGPT account authorized to call the MCP endpoint. Cloudflare Access authorizes membership in the CRM Cloudflare account using the native Cloudflare Account Member rule and supplies server-verified `ctx.access`; the Worker checks the exact MCP audience and valid human email. No Worker membership list. Every request is authenticated independently. The verified email determines normal controller namespaces, but named profile namespaces deliberately do not depend on it. Tool arguments, caller headers and user-supplied emails are not proof of identity.

### 3.2 Target profile selector

A fixed alias (`rozaliya`, `pollock`, `pvisakp` or `incognito`) selects one stable isolated browser workspace. It is a routing handle, not a credential and not a ChatGPT account. The same alias maps to the same existing Durable Object from every authorized MCP controller. The DO queue serializes access to that one profile; different aliases map to different DOs.

### 3.3 Target-site identity

The identity used by Chromium when visiting a target website. Human CRM profiles are authenticated through the real Cloudflare Access login in Browser Run. The email is verified through the Access `/cdn-cgi/access/get-identity` endpoint; the CRM role is independently read from `/api/session`. Only after both match the profile's expected email and an actual CRM role is present may the DO persist filtered Playwright storage state. The saved state is restricted to the configured CRM origin and is never returned to the MCP client.

Optional configured service credentials remain a separate target-site mechanism. They are not a substitute for any human profile and must not be used to claim a human CRM identity. Every named profile context (including Incognito) disables all configured service-credential header injection and uses only its own browser cookies/real Access login; normal controller-scoped workspaces retain the existing optional service-identity behavior. Target-site credentials must not escape to foreign origins, redirects, popups, iframes or subresources. The existing native route.continue({headers}) transport has a documented cross-origin redirect residual risk; it is accepted only for isolated test CRM data, not for production/customer data. See #357 and LIVE_ACCEPTANCE.md. Refactoring does not resolve or prove this risk away.

### 3.4 CRM application identity

The identity independently authenticated and authorized by the CRM. CRM/Rust resolves the tenant and role. MCP must not implement CRM RBAC, grant CRM privileges, impersonate a human, or claim that a shared service principal is the initiating human actor in CRM audit.
## 4. Module map

The target structure is intentionally small. It describes responsibilities, not a requirement to create a file for every helper.

| Module | Responsibility | Migration status |
|---|---|---|
| `index.ts` | Worker entrypoint and MCP transport boundary | Slice C; transport only |
| `endpoint.ts` | Canonical public MCP hostname and route | Slice A |
| `contracts.ts` | Shared `Env`, `Command`, `Target` and compile-time types | Slice A |
| `tools.ts` | Existing 21 public tool schemas and thin adapters | Slice C |
| `command-router.ts` | Verified controller/workspace command route and epoch/response adapter | Slice C |
| `controller-auth.ts` | Signed human controller identity and exact audience | Slice A |
| `site-access.ts` | Target-site exact-origin Access configuration and request disposition | Slice A |
| `browser-workspaces.ts` | Normal controller+workspace routing and stable profile alias → DO identity | Existing; extended without another DO |
| `browser-profiles.ts` | Fixed profile aliases, expected CRM emails and stable workspace handles | #505 |
| `browser/profile-state.ts` | Access + CRM identity verification and filtered Playwright storage-state persistence | #505 |
| `session.ts` | The single Durable Object and command orchestration | `session.ts`; one DO, state, serialization, dispatch |
| `browser/lifecycle.ts` | Open, close, reconnect, page identity and context setup | Slice B; acts on DO-owned state |
| `browser/navigation.ts` | Navigation and browser request policy | Slice C; uses existing `page-navigation.ts` |
| `browser/interactions.ts` | Locators, actions, waits, assertions and scenarios | Slice C |
| `browser/inspection.ts` | Snapshot, frames, screenshots, diagnostics, performance and accessibility | Slice C |
| `browser/artifacts.ts` | Files, recording/HAR and visual baselines | Slice C |
| `browser/handoff.ts` | Human handoff, CDP completion and read-only Live View | Slice C |
| `browser/security.ts` | Public-web URL guard and safe diagnostic formatting | Slice A |

Small existing pure helpers such as recovery, runtime epoch, browser checks, device configuration and binary transfer remain separate while their contracts and focused tests add value. Do not consolidate or split them mechanically.

## 5. Dependency rules

- Shared contracts contain types only; no environment reads, browser calls or runtime side effects.
- Controller auth does not import target-site Access configuration.
- Target-site Access does not authorize MCP controllers.
- `session.ts` owns one `BrowserLifecycleState` per DO. `browser/lifecycle.ts` performs the only provider acquire/connect/close operations against that state and the supplied storage/binding; open and new-tab share one context initializer.
- Other browser feature modules receive the page/context/operation dependencies they need from the one session owner; they never acquire or reconnect a browser independently.
- Feature modules do not import the Worker entrypoint or MCP server.
- No circular imports, generic plugin registry, dependency-injection framework or parallel execution path.
- Public tool schemas remain at the MCP boundary; internal modules consume typed commands and return typed/bounded results.
- CRM authorization and business behavior remain in CRM/Rust, not in MCP.

## 6. Session, profile and workspace invariants

- Every MCP request requires verified controller identity from the exact membership-gated Access application. A saved CRM profile never bypasses controller authentication.
- Normal workspaces remain controller-scoped: each controller/workspace pair maps to a separate Durable Object name.
- Named profile workspaces are stable and controller-independent: `profile:<alias>` maps to the existing DO class. The same profile can be selected from any authorized MCP controller.
- One named profile has one active serialized workflow. Different profiles have separate DOs and isolated BrowserContext instances; they may run concurrently subject to the account's Browser Run capacity.
- `browser_open` may mint a normal workspace UUID. A named profile selects its fixed stable UUID. Every subsequent command requires the returned `workspaceId`.
- A workspace UUID is a routing handle, not an authentication credential.
- The `rozaliya`, `pollock` and `pvisakp` profiles are human CRM identities. The expected email comes from the profile registry; the actual email comes from Cloudflare Access `/cdn-cgi/access/get-identity`; the actual role comes from CRM `/api/session`.
- A profile is `ready` only after both identity sources agree. An incorrect email, service token, unavailable identity endpoint or missing CRM role never saves storage state.
- Verified storage state is stored only in the existing DO storage. Cookies are filtered to the exact CRM host; localStorage and IndexedDB are filtered to the exact CRM origin. Storage state, cookies, tokens and secret values are never returned or logged.
- A named profile uses a dedicated Playwright context, not Chromium's shared default context. After Browser Run expiry, explicit `browser_open(profile=...)` acquires a new provider session and restores the verified storage state. DO redeploy/restart reattaches to the exact original Browser Run context when it still exists.
- Explicit `browser_close` closes the provider session but preserves a verified named profile. It does not erase the stored login.
- `incognito` always creates a fresh empty context, never loads or writes profile storage state, and is unauthenticated again after Close/reopen.
- Expired Access authentication reports `reauth_required`. A human completes login again through existing Human Handoff/Live View; MCP never injects an email or fabricates authentication.
- The existing DO queue serializes operations within one workspace.
- Runtime epoch is checked before normal commands and again by the DO. Explicit close remains available for stale workspaces.
- An uncertain mutation is never automatically replayed. Verify the actual UI/business state before retrying.
- Explicit close releases the exact Browser Run session; live acceptance verifies provider cleanup.
## 7. Adding a browser capability

1. Decide whether it belongs to lifecycle, navigation, interaction, inspection or artifacts.
2. Define the smallest typed internal command/result; preserve existing public tool schemas unless a separate API change is approved.
3. Implement it using the existing page/context supplied by the session owner and official Playwright APIs.
4. Add focused unit tests, negative cases, bounds and secret-redaction assertions.
5. Keep the public surface at the existing 21 tools. Only extend the existing `browser_open` schema for the optional named profile selector; all later tools continue using the returned `workspaceId`.
6. Run strict TypeScript, all MCP tests, DO lifecycle test and Wrangler dry-run.
7. Update the runtime epoch whenever any `src/**/*.ts` runtime source changes.
8. Complete exact-SHA branch CI, protected release and independent live Gate B before claiming acceptance.

## 8. Acceptance and deployment boundaries

The only MCP CI/release workflow is `.github/workflows/browser-mcp.yml`. It builds/tests only this Worker. Feature branches do not publish. The protected `mcp` branch and existing GitHub Environment own release authorization.

The Browser MCP gates are separate from CRM gates:
- Branch Gate A: existing MCP CI on exact PR head.
- No separate pre-merge Branch Gate B: feature branches cannot publish and there is no preview Worker.
- Integrated Gate A: coordinator verifies the integrated `mcp` SHA.
- Production Gate B: coordinator verifies the published MCP endpoint and real user-level workflows.

Never treat a unit test, dry-run, successful deployment or cached tool schema as proof of live browser behavior.

### Generic website profiles

An arbitrary lowercase profile name on an exact public HTTPS origin selects a stable shared workspace for authorized MCP controllers. The three reserved CRM names on the configured CRM origin continue to use their existing shared test-profile DOs and strict CRM identity verification. Generic storage is captured only after the current provider session reports a completed human handoff and a target-origin page exists; the state and receipt are saved together in one existing DO. It never asserts verified identity from storage alone. Other-origin credentials, nonsecure/domain-wide cookies, recording and raw CDP are excluded. Generic direct navigation is origin-bound; normal browser SSO redirects during human handoff are permitted. Separate sites and controllers never share persisted generic credentials. Normal browser workspaces remain unchanged.

Generic profile retention has no independent TTL. DO persistence and site authentication lifetime are separate: cookies may have explicit expiry, session cookies have no browser expiry timestamp, and the website may revoke a token at any time. Save metadata is informational only and never proves identity. A named website profile maps to one stable DO shared by all authenticated MCP controllers, matching the existing named CRM profiles. A current-session completed human-handoff receipt gates persistence; explicit Close refreshes same-origin storage after that receipt, without extending server-side authentication.

Saved website workspace IDs use UUID version 8; normal generated workspace IDs use version 4. All calls resolve the Durable Object from the same handle, not from presence of a profile argument. Shared named profiles are intended only for explicitly authorized test identities and authorized CRM account members. A native Browser Run session-not-found 404 is terminal, not a provider outage; only an explicit Open can allocate its replacement, preserving the saved site state.
