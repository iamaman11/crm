# Telegram MTProto physical acceptance — Cloudflare STAGING

## Status: SOURCE INTEGRATED — PHYSICAL ACCEPTANCE PENDING

The source contains the CRM Connect account and inbox handlers, owner-facing
QR/2FA UI, encrypted account-scoped R2 sessions, D1 message projection,
outbox dispatch and reconciliation, revocation and employee attribution.
Incoming recovery now has a source-level native update wake path: the
Container forwards metadata-only notifications to the account Durable Object,
whose alarm invokes the existing Communications projection. The five-minute
Cron remains the catch-up path; enqueue wakes outbound dispatch after a proven
D1 commit. The new path requires exact-head integration and latency tests.
Native waiting does not hold the command mutex; D1 still owns commit-before-ACK.

Do not run the physical procedure until the exact source has passed CI,
the runtime prerequisites are verified and STAGING deployment is approved.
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

1. Configure the Worker secret `TELEGRAM_SESSION_MASTER_KEY` as 32 random
   bytes encoded in hex, plus the Telegram application API ID and API hash.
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
7. Three consenting disposable Telegram accounts are available: two owners
   (A and B) and one independent recipient (C). Never use employee, customer,
   personal production or shared business accounts.

## Physical procedure once prerequisites are complete

Run everything through CRM UI and the Cloudflare runtime. The account owners
use the official Telegram clients to scan QR and enter any 2FA challenge.
No API hash, password, QR URI, session key or message content is copied into
logs, evidence files or this chat.

For each owner account A and B:

1. Create a separate CRM Telegram connection and obtain explicit owner consent.
2. Display the short-lived QR challenge in the authenticated owner UI.
   The owner scans it using the official Telegram client.
3. If Telegram requests 2FA, the owner submits it through the protected
   challenge UI. The secret is transient and never persisted to D1.
4. Verify `get_me` identity against the owner-confirmed account. Stop on any
   mismatch. Close the owner's official Telegram client.
5. Have recipient C send a new harmless message in the existing private chat.
   Verify it is received exactly once in the CRM Inbox and associated with
   the correct Telegram account and CRM Party.
6. Send one harmless reply from CRM. If the result is UNKNOWN or ambiguous,
   do not retry. Reconcile by the exact MTProto random ID.
7. C verifies the reply in the same private chat and confirms the sender in
   both official Telegram mobile and Desktop clients.
8. Stop and restart the Container without revoking the account. Verify R2
   restore, update catch-up from the durable cursor and exactly-once CRM
   ingestion. Repeat one inbound and one reply.
9. Revoke the CRM connection. Verify the Telegram authorization is revoked
   and that restore of the old generation fails closed.

After both accounts, verify tenant isolation, independent account fencing,
shared/personal grants, ReplyPermit, outbox idempotency, unknown-send
reconciliation, and audit attribution to the CRM employee who replied.
Verify an existing working conversation accepts a reply more than 24 hours
after the last inbound message without requiring a new incoming message.
The deterministic suite must also cover a 30-day-old conversation. Current
rights, explicit revocation, customer opt-out and Telegram limits still apply.
Measure incoming and outgoing latency; a five-minute Cron recovery path is
not evidence of immediate incoming delivery.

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
Container image digest, both account lifecycle results, independent recipient
verification, runtime recovery/fencing, network allowlist and safety
assertions. A local Node invocation validates only the evidence structure; it
does not authenticate Telegram or make the physical result true.

```text
node apps/cloudflare-crm/telegram-mtproto-proof/scripts/validate-physical-acceptance.mjs <sanitized-evidence.json> <worker-version-id> <container-image-digest>
```

The command must run from the exact checked-out source revision. The Worker
version ID and image digest must be copied from the Cloudflare release
metadata, not guessed.

## Acceptance boundary

A PASS proves only the bounded two-account STAGING scenario and exact tested
artifacts. It does not approve employee/customer accounts or Production.
Cloudflare Container scheduling policy remains public beta as of 2026-12-03;
Production requires a separate deployment, cost, residency, security and
availability review.
