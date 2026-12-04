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
- Its only outbound HTTP interceptions are `crm-r2` and `crm-tcp`.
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
Only an explicit authorized disconnect retires the current generation.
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
outcomes. The CRM Connect handlers and owner authorization are still required;
there is no public control endpoint. Inbound ingestion, replies, outbox
reconciliation remain open. Physical revocation and reconnection have not been accepted. No physical account acceptance has
been performed. Do not authorize real accounts yet.

The CRM account disconnect first commits the D1 revocation_pending state and
advances its generation, denying message access. It then asks the previous
Runtime generation to retire. The receipt certifies the local intent only.
A confirmed Telegram logout allows the CRM record to become revoked; an
unconfirmed logout remains visible as pending and cannot release the live
identity for another tenant. A repeated request reads the durable retirement
barrier without repeating the provider logout.
