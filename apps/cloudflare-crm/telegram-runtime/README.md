# CRM Telegram Cloudflare runtime — STAGING

## Approved placement

The existing CRM Workers-rs Worker remains the sole API and business owner.
One Durable Object is assigned to each tenant/CRM Telegram account using an
opaque deterministic identity. That DO owns the account generation, Container
lifecycle, R2 scope and allowlisted TCP egress sockets.

A Linux Cloudflare Container runs the native Tokio/Grammers process. It has no
D1 access and no public endpoint. The browser only talks to the existing CRM
Connect API. No second Worker, self-managed VM, separate database or local
Windows installation is part of the runtime.

## Network boundary

- Container starts with `enableInternet: false`.
- Its only outbound HTTP interceptions are `crm-r2`, `crm-tcp` and the
  metadata-only `crm-updates` notification.
- Grammers is configured to use a local SOCKS5 adapter on
  `127.0.0.1:1080`; the adapter sends HTTP tunnel commands to the internal
  `TcpGateway` WorkerEntrypoint.
- `TcpGateway` is not a public route. It forwards to the same account DO.
- The account-scoped Durable Object opens TCP sockets with
  `cloudflare:sockets.connect()`.
- The Rust adapter and DO validate exact Telegram DC IP addresses and TCP
  port 443 against the shared `telegram-dc-allowlist.json`.
- Arbitrary IPs, hostnames, other ports and un-intercepted Container egress
  are denied.

The internal TCP gateway has bounded per-DO socket count, bounded queues,
single-reader long polling, a 1 MiB backpressure ceiling and 64 KiB write
chunks. There is no periodic heartbeat: real open/read/write/close requests
keep the Durable Object active, and Cloudflare measures the configured
Container inactivity timeout from the point the DO becomes inactive. Native
inactivity is a safety net, not the account's business idle clock. The
account DO also persists an explicit five-minute idle deadline: cold startup
establishes it, forwarded runtime work renews it, and diagnostic status,
health, invalid requests and replayed control attempts do not. TCP/R2
callbacks do not renew it. The same account alarm schedules idle shutdown
and the fixed ten-minute receive checks; committed outbound and live update
work may wake immediately.
The staging egress probe opens and immediately closes one allowlisted DC TCP
connection; it does not authenticate or exchange Telegram messages.

## R2 object contract

The native proof crate now provides `ProofStore::create_r2` and
`ProofStore::restore_r2`. Grammers Session and RecoveryJournal mutations
write an encrypted snapshot to a private ephemeral cache and synchronously
commit the same ciphertext to R2 with ETag compare-and-swap before returning.
A failed or ambiguous R2 commit poisons the store. A local mock-R2 test covers
create, journal mutation, restore and checkpoint.

The Worker gateway maps the R2 session object to the opaque DO ID, generation
and key version. It receives no R2 credentials. The Container's current
`/r2-probe` is a synthetic encrypted fixture. Account mode starts the real
`ProofRuntime` from the R2-backed store; probes are restricted to smoke scope. This proof store is not yet the final multi-peer production
session/journal schema. The object limit is 16 MiB and must be revisited
before production-scale history.

## Runtime lifecycle

One working account has one persistent MTProto authorization, with no
CRM-imposed session expiration or periodic QR/password prompt. Container and
DO restarts, idle shutdowns, updates and network interruptions restore the
same encrypted R2 session and retain its generation. QR/2FA is an explicit
owner action for initial connection or re-authorization, never a background
refresh of an already authorized account.

The DO configuration is immutable for one generation and key version.
Only an explicit authorized disconnect or confirmed provider invalidation
retires the current generation.
It fences the local session even if Telegram logout is unavailable or
unconfirmed; the external logout outcome remains distinct and must not be
reported as confirmed. A new generation can be configured only after this
retirement and successful stopping of the previous Container. The old R2
namespace and TCP bindings remain inaccessible. The internal TCP gateway
rejects stale Container bindings. Account-mode
Containers use the Cloudflare `standard-1` instance with a five-minute idle
timeout; the explicit durable deadline is renewed only by forwarded runtime
work. The staging smoke uses `lite` and a 60-second timeout.

Cloudflare's `durable_object` Container scheduling policy remains public
beta as of 2026-12-03. This architecture is STAGING-only until a separate
Production review. The optional local Unix proof operator remains a developer
harness; its platform limitation is not a CRM deployment prerequisite.

## Current acceptance boundary

Account-mode Container startup now creates or restores the real
Grammers ProofRuntime from the encrypted R2 snapshot and reports metadata-only
runtime status. This path requires the Worker secrets/configuration described
above; they have not been provisioned by this code change. The private v1 control interface exposes QR start/progress, binary 2FA,
status, recovery initialization, one difference step and session revocation. It validates
request ID, generation and protocol version, and refuses smoke scope.
The Container serializes provider operations and returns typed redacted
outcomes. CRM Connect handlers, owner authorization, inbound ingestion, replies and
outbox reconciliation are implemented in source; there is no public control
endpoint. These paths, physical revocation and reconnection are not yet
physically accepted. Do not authorize real accounts yet.

The CRM account disconnect first commits the D1 revocation_pending state and
advances its generation, denying message access. It then asks the previous
Runtime generation to retire. The receipt certifies the local intent only.
A confirmed Telegram logout allows the CRM record to become revoked; an
unconfirmed logout remains visible as pending and cannot release the live
identity for another tenant. A repeated request reads the durable retirement
barrier without repeating the provider logout.

## STAGING release through the existing crm-dev application

Decision of 2026-12-04: the existing `crm-dev` is the test environment.
Do not create a parallel Worker, D1 database, temporary Wrangler config,
deployment workflow or permanent Telegram test environment. The committed
root Wrangler configuration and protected `dev` release owner are canonical.

1. Complete review and exact-head CI on the Telegram feature branch.
2. Integrate the current `dev` into the feature branch only after the
   Telegram implementation review. Preserve both branches' changes and the
   existing D1 migration ledger; append unapplied migrations after all
   already allocated migrations. Verify the merged candidate with full CI.
3. Accept PR #551 and squash merge into `dev` only after integration CI
   and owner approval. Do not manually deploy the feature branch.
4. The existing `dev` push workflow builds and seals the exact merged SHA,
   verifies artifact integrity and applies canonical D1 migrations with its
   existing data-preservation and deployment readback gates. Do not weaken
   these gates or run a second release path.
5. Before enabling Telegram accounts, verify the existing `crm-dev` is
   authorized for test-only data and identities, the R2 bucket is exclusively
   for the approved test purpose, the DO namespace belongs to this Worker,
   the deployed Container digest and Worker version match the merged SHA,
   and Access protection and approved storage jurisdiction are confirmed.
   R2 WEUR is a location hint, not a jurisdiction guarantee.
6. Provision only the required test Worker secrets `TELEGRAM_API_ID`,
   `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_MASTER_KEY` through the native
   secret mechanism with approved credentials. Never commit or print values.
   No real customer, employee or production Telegram session may be used.
7. Perform the three-working-account test in
   [PHYSICAL-ACCEPTANCE.md](../telegram-mtproto-proof/PHYSICAL-ACCEPTANCE.md)
   against the actual deployed merged SHA. Code integration into `dev`
   does not certify physical Telegram behavior. Production remains out of
   scope until all acceptance criteria and independent release review pass.

If the current test data scope, resource bindings, migration ledger,
deployment or physical result cannot be confirmed, stop and record the
blocker. No bypass of the existing release gate, rollback or blind replay.
