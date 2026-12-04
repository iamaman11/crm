# Telegram MTProto physical acceptance — Cloudflare STAGING

## Status: SOURCE INTEGRATED — PHYSICAL ACCEPTANCE PENDING

The source contains the CRM Connect account and inbox handlers, owner-facing
QR/2FA UI, encrypted account-scoped R2 sessions, D1 message projection,
outbox dispatch and reconciliation, revocation and employee attribution.
Incoming recovery now has a source-level native update wake path: the
Container forwards metadata-only notifications to the account Durable Object,
whose alarm invokes the existing Communications projection. An idle account
checks Telegram every ten minutes; the Container stops after five minutes
without useful work. The five-minute Cron repairs missed alarms only.
Enqueue wakes outbound dispatch immediately after a proven D1 commit.
The new path requires exact-head integration and latency tests.
Native waiting does not hold the command mutex; D1 still owns commit-before-ACK.

Do not run the physical procedure until the reviewed integration candidate
has passed CI, PR #551 has been accepted into `dev`, and the existing protected
`dev` release has deployed and verified the exact merged SHA to `crm-dev`.
Follow the [STAGING release through the existing crm-dev application](../telegram-runtime/README.md#staging-release-through-the-existing-crm-dev-application).
Verify the runtime prerequisites and test-only data scope before connecting accounts.
Do not manually deploy the feature branch or create a separate environment.
A passing runtime health or egress probe is not Telegram login or delivery
acceptance. No live result is claimed by this document.

The local Unix proof operator is an optional developer harness only. It is not
part of the CRM runtime and is not a prerequisite. There is no Windows porting
requirement, WSL requirement or VM requirement.

## Target architecture

- Browser: CRM UI on the existing Workers.dev application.
- Control plane: existing CRM Workers-rs Worker, Connect RPC, central policy,
  D1 business state and outbox.
- Runtime: one Cloudflare Durable Object per tenant/CRM Telegram account,
  owning generation, fencing and Container lifecycle.
- Transport: native Grammers inside a Linux Cloudflare Container.
- Session/update persistence: encrypted R2 snapshots and RecoveryJournal.
- Network: Container `enableInternet: false`; only `crm-r2` and internal
  `crm-tcp` and metadata-only `crm-updates` HTTP intercepts. The local SOCKS5 adapter tunnels through the
  internal `TcpGateway`; the account DO opens Workers TCP sockets only to
  exact IPs in the shared `telegram-dc-allowlist.json`, port 443.
- No separate VM, Bot API fallback, local desktop operator or direct
  Container internet access.

## Prerequisites before physical execution

1. Configure the STAGING Worker secrets `TELEGRAM_SESSION_MASTER_KEY` as 32 random
   bytes encoded in hex, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`.
   Confirm the existing crm-dev D1 database, test R2 bucket, DO namespace, Container image
   and approved data jurisdiction before deployment. Never configure Production.
   Account-mode startup fails closed if any are absent. The DO derives a
   per-account HKDF-SHA256 key; no root key is stored in R2 or DO storage.
2. The Container starts the real `ProofRuntime` using
   `ProofStore::restore_r2` or `ProofStore::create_r2`; no synthetic session
   or fixed test identity may be used.
3. Connect RPC handlers exist for creating a connection, retrieving a
   short-lived QR challenge, submitting a 2FA challenge, reading connection
   state, and revoking a connection.
4. The CRM UI exposes these operations to the account owner. QR and 2FA
   challenge material is delivered only to the owner, with no-store semantics,
   short expiry and no logging. It is never stored in D1.
5. The Worker verifies the authenticated Telegram identity with `get_me`
   before marking a connection active.
6. Verify exact-head CI and runtime integration of Grammers updates, outbox
   sends, UNKNOWN reconciliation, generation fencing and shutdown/restart
   recovery. Verify durable D1 projection before journal acknowledgement and
   measure the actual inbound latency.
7. Four consenting test-only Telegram accounts are available: three working
   accounts A (Shared), B (Personal employee), C (Personal team), and one
   independent recipient D. A has two distinct CRM employees with reply grants;
   B and C have the corresponding employee/team grants. Include a read-only
   employee and a second tenant in the CRM test fixtures. Never use employee,
   customer, personal production or shared business accounts.

## Physical procedure once prerequisites are complete

Run everything through CRM UI and the Cloudflare runtime. The account owners
use the official Telegram clients to scan QR and enter any 2FA challenge.
No API hash, password, QR URI, session key or message content is copied into
logs, evidence files or this chat.

For each working account A, B and C:

1. Create a separate CRM Telegram connection and obtain explicit owner consent.
2. Display the short-lived QR challenge in the authenticated owner UI.
   The owner scans it using the official Telegram client.
3. If Telegram requests 2FA, the owner submits it through the protected
   challenge UI. The secret is transient and never persisted to D1.
4. Verify `get_me` identity against the owner-confirmed account. Stop on any
   mismatch. Close the owner's official Telegram client.
5. Have recipient D send a new harmless message in the existing private chat.
   Verify it is received exactly once in the CRM Inbox and associated with
   the correct Telegram account and CRM Party.
6. Send one harmless reply from CRM. If the result is UNKNOWN or ambiguous,
   do not retry. Reconcile by the exact MTProto random ID.
7. D verifies the reply in the same private chat and confirms the sender in
   both official Telegram mobile and Desktop clients.
8. Stop and restart the Container without revoking the account. Verify R2
   restore, update catch-up from the durable cursor and exactly-once CRM
   ingestion. Repeat one inbound and one reply.
9. Revoke the CRM connection. Verify the Telegram authorization is revoked
   and that restore of the old generation fails closed.

Before revoking the three accounts, verify the same recipient D produces
three independent conversations, Shared account A supports two CRM employees,
and Personal accounts B and C enforce the distinct employee/team assignments.
Verify tenant isolation, read-only denial of reply, unauthorized administration
denial, direct URL after reload, assignment/Party/Interaction, grant removal
before send, outbox idempotency, UNKNOWN reconciliation, and exact author audit.
The employee device must use only the CRM browser; the owner's Telegram
client remains closed. After idle shutdown, verify the scheduled ten-minute
catch-up without QR, immediate outgoing wake, and five-minute idle shutdown.
Exercise failed alarm recovery without changing those normal deadlines.
Verify an existing working conversation accepts a reply more than 24 hours
after the last inbound message without requiring a new incoming message.
The deterministic suite must also cover a 30-day-old conversation. Current
rights, explicit revocation, customer opt-out and Telegram limits still apply.
Measure incoming and outgoing latency and cold restart duration in milliseconds;
record the three observed measurements without imposing an unapproved SLA.
An offline MTProto connection does not receive messages until recovery.

Any identity mismatch, unexpected peer, stale generation, cursor regression,
unconfirmed send, secret exposure or cross-tenant result is an immediate STOP.
Record INCOMPLETE, not PASS. Do not reset cursors, retry ambiguous sends,
reuse generations or fall back to an older snapshot.

## Sanitized evidence

The validator accepts only an exact allowlist. It deliberately rejects
account IDs, phone numbers, usernames, peer IDs, QR URIs, API credentials,
session material, passwords, tokens, message contents, screenshots and
free-form notes.

Evidence includes the exact source SHA, Cloudflare Worker version ID,
Container image digest, three account lifecycle results, independent recipient
verification, rights and CRM workflow assertions, runtime recovery/fencing,
network allowlist, measured latencies and safety assertions. Schema version 2
does not accept the previous two-account evidence. A local Node invocation validates only the evidence structure; it
does not authenticate Telegram or make the physical result true.

```text
node apps/cloudflare-crm/telegram-mtproto-proof/scripts/validate-physical-acceptance.mjs <sanitized-evidence.json> <worker-version-id> <container-image-digest>
```

The command must run from the exact checked-out source revision. The Worker
version ID and image digest must be copied from the Cloudflare release
metadata, not guessed.

## Acceptance boundary

A PASS proves only the bounded three-working-account STAGING scenario and exact
tested artifacts; it is not the independent Production Gate B or the optional
ten-account scaling test. It does not approve employee/customer accounts or Production.
Cloudflare Container scheduling policy remains public beta as of 2026-12-03;
Production requires a separate deployment, cost, residency, security and
availability review.
