# Universal Browser MCP — single live acceptance procedure

This is the one repeatable smoke procedure for the existing 21 tools and the saved CRM target-profile contract in Issue [#505](https://github.com/iamaman11/crm/issues/505).
Canonical branch: `mcp`; architecture: [Issue #500](https://github.com/iamaman11/crm/issues/500).
Run against the **released Worker**, not a PR preview. Existing `browser-mcp.yml`
owns CI/release, including workerd Durable Object restart tests.

## Preconditions

- One authorized ChatGPT account with Universal Browser MCP connected is sufficient. The MCP controller must be allowed by the existing Cloudflare Access policy and Worker allowlist.
- Rozaliya, Pollock and pvisakp are CRM browser profiles, not MCP controllers. They do not need separate ChatGPT accounts, OAuth connections or MCP allowlist entries.
- First-time profile setup requires the human to complete Cloudflare Access login in the Browser Run Live View. Never use service-admin or a service token as a substitute for a human profile. Named profile contexts must bypass every configured service-token header; verify `service_token_status=false` in Access identity evidence.
- CRM is a test tenant. Keep the product smoke read-only.
- Browser Run capacity must be checked through `browser_status` before parallel profile tests; run concurrently only within the actual provider limit.
- **Never paste Access tokens, cookies, storage state or Live View signed URLs into reports.**
- Public file/popup/iframe fixture: `https://the-internet.herokuapp.com`.
  This fixture may change; report unavailable instead of claiming a product regression.

## Ordered live smoke (one controller's real Browser Run)

The table names the actual public MCP tool/operation, actual input and required
**observable** receipt. An API being registered, TypeScript passing, or a 200
without a rendered UI is not an acceptance.

| Tool | Live action | Required proof |
|---|---|---|
| `browser_open` | `profile=rozaliya` (after profile setup) | Stable profile workspace ID, CRM origin, actual `state=open` |
| `browser_status` | Read current profile session | `state=open`, provider active session count >=1, profile status visible |
| `browser_session` | Read real `/api/session` plus Access identity | Verified expected email, actual role `admin`, HTTP 200, no service principal |
| `browser_snapshot` | Main document | Nonempty React navigation, client heading and form |
| `browser_tabs` | list; new `https://the-internet.herokuapp.com/windows`; select | Native tab IDs, two live tabs, external site loads |
| `browser_frames` | Navigate to `https://the-internet.herokuapp.com/iframe`; list | Main + actual iframe, `frameIndex=1` |
| `browser_file` | On `/upload` upload `hello` text to `#file-upload` and click Upload; on `/download` test both `download` and `download_link` with a real link; chunk/discard the second receipt | Real uploaded filename visible; exact nonempty bytes for both downloads, no CDP empty stream; verified SHA/chunk |
| `browser_inspect` | network; performance; accessibility; axe; pdf | Native HTTP events/timings, axe report, nonempty PDF bytes |
| `browser_visual` | capture; compare unchanged page; discard | `differenceRatio=0` and valid baseline lifecycle |
| `browser_viewport` | 900x650 | Exact dimensions returned |
| `browser_screenshot` | Screenshot current page | Actual image/png **image content**, not only a MIME receipt |
| `browser_action` | Navigate, click, fill or select actual form | Browser DOM change visible after action |
| `browser_wait` | Wait for existing visible heading | Bounded completed result |
| `browser_assert` | Title `CRM` true; deliberate wrong title false; iframe text | Pass/fail typed honestly, no false PASS |
| `browser_run` | At least 2 ordered assertions, e.g. current title and heading | `passed=true`, two step results |
| `browser_execute` | CDP `Runtime.evaluate` read `document.title` | Correct actual title, no second browser |
| `browser_diagnostics` | Read console/network | Real requests incl Connect; no MIME errors on CRM |
| `browser_recording` | In a separate normal workspace opened with `recording=true`; after Close: targets → har → chunk → discard | Real targets, sanitized HAR 1.2, nonempty entries, SHA receipt |
| `browser_live_view` | Mint readonly view while Open | Signed URL exists and is short-lived; do not log URL |
| `browser_handoff` | Start with 30s timeout and no human; poll `status` | `waiting_human` then real provider `timed_out`, no false `completed`; real Done is tested in profile setup |
| `browser_close` | Close a profile workspace | `closed`, its provider session closed, verified profile storage retained |

**Sequence:** use the Rozaliya profile for CRM read-only checks. Use a separate normal
workspace for recording and public fixture tests. Exercise main CRM, external
fixture tab, iframe, popup (click `Click Here` on `/windows` with
`followPopup=true`), files, snapshots, diagnostics, visuals and PDF while Open.
For handoff timeout, use a separate short test session and Close it. For HAR,
use the recording-enabled normal session, Close and fetch recording only then.
To test native `mobile` device, Close first, then `browser_open(profile="rozaliya", device=mobile)`
and assert the real CRM identity and React UI again.


### Saved CRM identity profiles (required)

For #505, the two required human profiles are Rozaliya (Admin) and Pollock (Viewer). pvisakp is optional additional coverage. Incognito is the required negative test.

1. Use the one connected, authorized MCP controller. Call `browser_open(profile="rozaliya")`. Require the stable profile workspace ID and `profile.status=setup_required` on first use.
2. Start the existing `browser_handoff` with instructions to complete Cloudflare Access login as `rozaliyazaleuskaya@gmail.com`. The human opens the short-lived Live View, signs in through the real Access flow and presses **Done**.
3. Poll `browser_handoff(status)`, then call `browser_session`. Require `profile.status=ready`, the exact verified email, and actual CRM role `admin`. Email must come from Access `/cdn-cgi/access/get-identity`; role must come from CRM `/api/session`, which returns `authenticated` and `role` but not email. Both endpoints use the same Access-authenticated browser context. A profile must not be marked ready from an email supplied by the caller or from a service principal.
4. Call `browser_close`, then reopen `browser_open(profile="rozaliya")` with the same workspace ID. Require the same verified email and role without another login.
5. Repeat first-time setup and verification for Pollock (`pollocklowrance801@gmail.com`, expected Viewer).
6. Confirm Rozaliya and Pollock have different stable workspace IDs and separate profile namespaces. Open both concurrently if current Browser Run limits permit; read `browser_session` in each and require no cross-contamination of email, role, page or cookies. If provider capacity is lower, report the exact limit and test sequentially without claiming parallel capacity. pvisakp is optional additional coverage; if used, record the actual role returned by CRM.
7. From another already-authorized MCP controller, optionally select an existing profile by its stable workspace ID. It must resolve to the same profile DO; the second controller does not need the CRM user's ChatGPT account. Every request must still pass MCP controller authentication.
8. Open `browser_open(profile="incognito")`. Require `profile.status=incognito` and an unauthenticated CRM session. Close and reopen the same Incognito profile; it must remain unauthenticated. No cookies/localStorage/IndexedDB may be loaded or saved.
9. Force or wait for Access expiry. Require `reauth_required`, complete a real human login through Live View, then call `browser_session` and require `ready` again. A wrong email must produce `identity_mismatch`, block all CRM operations except profile recovery, and must not replace the last verified storage state.

Do not mark profile LIVE PASS until both Rozaliya and Pollock have real Access identity + CRM role receipts, can be closed/reopened, and remain isolated. pvisakp is optional additional coverage. One controller with two ordinary workspaces is not equivalent to two named target profiles.


### Cloudflare-hosted Durable Object restart and Browser Run expiry (required)

**Worker/DO restart:**
1. Open a verified human profile (prefer Pollock) and retain its `workspaceId`, exact CRM page path, email and role. Do not use service-admin.
2. Keep the profile open; do not call Close/Open. Record its current page target identity through the existing read-only browser tools.
3. From the protected GitHub Actions workflow, dispatch **Universal Browser MCP CI**
   on branch `mcp` with `release_browser_mcp=true`, `expected_sha` equal to
   the exact current `mcp` HEAD, and `restart_do_immediately=true`. This is an
   explicit exact-SHA redeploy of the same Worker, not a feature-branch deploy.
4. After the deploy job reports success and Cloudflare shows its new Worker
   Version ID, use the same controller and same profile `workspaceId` for
   `browser_status`, `browser_snapshot` and `browser_session`.
5. Require the original tab/target to be reattached, the exact same CRM email and role, and a successful post-restart page action. Provider active-session count must not increase: recovery must reconnect the original Browser Run session, never acquire a replacement or create a new tab.
6. If the original target is missing, report FAIL/needs_reopen. Do not call `browser_open` to hide the failure. Close the profile workspace only after recording the result; verify its provider session is closed while the saved profile remains available.

**Browser Run idle expiry:**
1. Open a verified profile and make no browser requests for the configured `keep_alive` window (currently 600,000 ms).
2. Confirm the original provider session expired using `browser_status`/provider history.
3. Explicitly call `browser_open(profile=...)` with the same stable workspace ID. This is the one operation allowed to acquire a replacement Browser Run session.
4. Require the saved CRM Access identity to be restored without another human login; `browser_session` must confirm the same email and actual role.
5. Confirm the provider now has one active session for this profile, not duplicate orphan sessions. Close and verify provider cleanup.

The local workerd test proves persisted DO storage across a host restart; it is
not this Cloudflare-hosted test. A deploy receipt alone is not recovery proof.

### Pending Human Handoff after original-page loss (required regression)

1. Start a Human Handoff and leave its provider status at `waiting_human`.
2. While the original page is still alive, verify that another `browser_open`
   remains blocked and does not close the handoff or create a second browser.
3. Cause the original page target to be lost while the handoff record remains
   pending. A read-only Status may report `needs_reopen`; it must not acquire
   a browser or silently replace the page.
4. Explicitly call `browser_open` with the same profile and workspace. It may
   close the old Browser Run session, clear the stale handoff and acquire one
   replacement. If closing the old session fails, the replacement must not be
   acquired.
5. Verify the same saved human email and CRM role after Open. No new PIN is
   needed while the site's own Access session remains valid.

### Human Handoff — real Done and profile verification (required)

1. Open a profile whose status is `setup_required` and start `browser_handoff`
   with explicit instructions to sign in through Cloudflare Access using that
   profile's expected human email, then press Done.
2. The authorized human opens the short-lived Live View, completes the real
   Access login and presses **Done** before expiry.
3. Poll the provider's actual handoff status. Require the real terminal
   `completed` state, then call `browser_session`. Require the Access
   `get-identity` email and CRM `/api/session` role to match before the profile
   becomes `ready` and storage state is persisted.
4. A wrong email, service token, missing role or unavailable identity endpoint
   must fail closed; never infer success from a closed Live View tab.
5. Close the profile workspace and verify provider cleanup. Reopen the profile
   and require the same verified identity without another login.


---

### Provider limitations and truthfulness

- `@cloudflare/playwright` on Browser Run exposes a `download` event but
  `download.createReadStream()` can be empty even for nonempty files
  ([upstream issue](https://github.com/cloudflare/playwright/issues/93)).
  **Both** public download modes therefore use the **same browser-side
  same-origin anchor fetch**. This is native DOM Fetch with page credentials,
  **not** Worker-side HTTP proxy or new browser owner.
- `download` returns inline nonempty bytes up to **1MB**; `download_link`
  returns verified SHA-256/chunks up to **8MB**. Cross-origin and
  `blob:`-only event downloads are **not** represented as successful; report
  an explicit unsupported state rather than a false "downloaded" receipt.
- Real human `Done` requires a human participant. Unit tests cover Done,
  Failed, timeout and uncertain provider events; the unattended smoke proves
  the **real provider timeout** and owner action suspension.
- CI executes the production-compiled Worker in `workerd`, kills and restores
  persisted DO state; this does **not** substitute for a Cloudflare-hosted DO
  reattachment test. When testing live DO restart, keep an original test page
  open and perform a controlled exact-SHA redeploy with immediate DO update.
  Normal desktop workspaces use Chromium's native **persistent default context**.
  Named CRM profiles use a dedicated isolated BrowserContext and a verified
  storageState persisted in DO storage; after provider idle expiry they acquire
  a new Browser Run session and restore that state. Incognito never persists.
  Mobile/tablet use device-emulated contexts; verify the profile identity again
  after device switching and do not claim a tab survived if it did not.
  Report FAIL if an original tab disappears; never disguise fresh Open as restore.
- A configured service identity is never accepted as a human target profile.
  The existing Playwright request-header override remains a separate test-only
  mechanism. This profile work does not change Access policy or claim that the
  redirect-scoped credential transport is safe for production.

### Acceptance receipt

Record date, branch HEAD SHA, accepted PR, CI run, Worker Version ID, each
tool's LIVE PASS / PARTIAL / FAIL, links to the real CI and anonymized outcome.
Never report sensitive tokens, full querystrings or Live View URLs.


## Native cross-site input regression (15 November 2026)

- **Cross-site PASS:** Playwright TodoMVC (17/17 ordered UI steps), Selenium form,
  The Internet dynamic controls/iframe/popup/dialogs/files, Demoblaze full
  add-to-cart/remove, cross-site redirects, desktop and mobile smoke.
- **SauceDemo remains a provider compatibility issue, not an accepted PASS:**
  in a fresh browser and after a successful public `standard_user` login,
  `locator.click()` on `[data-test=add-to-cart-sauce-labs-backpack]`
  reports completion without any DOM `pointerdown`/`click` capture events
  or React change. Native `Input.dispatchMouseEvent` CDP also sends an ACK
  without DOM events. Explicit DOM `element.click()` produces an **untrusted**
  click and triggers React, proving different semantics. **Never silently
  substitute a JS synthetic click** for a native Playwright action.
- **Keyboard:** if `browser_action(action=press, target, key=Enter)` is
  requested, native Playwright `locator.press` focuses and presses that
  exact element. Without `target`, use `page.keyboard.press`. This is
  not a claim that SauceDemo accepts it: verify with a live assertion.
- **Scenario failure UX:** `browser_run(..., screenshotOnFailure=true)`
  returns one compact typed error receipt with
  `failureScreenshot=available_via_browser_screenshot` when it captured a
  PNG. Retrieve the exact failed-state image using
  `browser_screenshot(workspaceId, source=last_failure)` **before another
  browser_run or Close**. The separate `browser_diagnostics` provides HTTP
  events; do not embed repeated request logs or inline PNG data in an error.
- The screenshot receipt retains the page path captured **at the failed step**, even after a later navigate. The image must not be mislabeled as the currently open page.
- The screenshot is **workspace-local ephemeral state**; it is not persisted
  or claimed recoverable after Durable Object eviction.
- Distinguish the browser command returning `completed=true` from an
  application postcondition. Use `browser_wait` and `browser_assert`,
  and treat a failed postcondition as FAIL, not a successful click.

### Generic saved website profile — additional live acceptance

Use an authorized HTTPS test site with real login, not CRM identity mocks. Complete a legitimate human handoff, poll its completed status and require `saved_unverified`; assert a site-specific authenticated UI marker, then Close and reopen the same name/origin and assert the marker again. Repeat with another profile at the same origin and the same name on another origin. Require different workspace handles and no cross-account state, no service-token injection, and no raw cookie/storage output. A second authorized controller must resolve the same named website profile and workspace, without receiving a separate copy of the login. Confirm recording/raw CDP rejection in saved generic workspaces. Reauthenticate on actual site expiry. The test is not PASS merely because storage exists. Sites requiring unsupported domain-wide cookies or sessionStorage are not claimed compatible.

For generic saved profiles, verify Close refreshes savedAt and retains the latest same-origin storage only after a completed current-session human handoff. Confirm summary metadata does not expose cookie values and does not claim that null cookie expiry means never expires. Reopen must still verify a site-specific authenticated UI marker.

After Browser Run idle expiry, verify Status reports closure and explicit Open restores the saved profile without getting stuck on the provider's Session not found (status=404). For a named website, verify Open, Status, Session, Handoff and Close all use the same returned workspaceId, including after a second controller selects the same authorized test profile.
