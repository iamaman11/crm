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

## Isolated STAGING release preparation (no deployment approval implied)

The committed root `wrangler.jsonc` still names the existing `crm-dev`
Worker and its D1 database. It is the canonical integration configuration,
not a safe manual deployment target for this feature branch. The existing
CI deploy owner is restricted to pushes to `dev`; do not bypass that guard,
merge this branch, or apply migrations to the existing database to obtain
Telegram evidence.

Use the existing pinned Wrangler, the same native Worker entrypoint and
Container Dockerfile, and a separately approved isolated test environment:

| Resource | Required target |
| --- | --- |
| Worker | Unique Telegram STAGING script, never `crm-dev` or a production/preview script |
| D1 | New empty STAGING database; its ID must differ from the committed DB ID |
| R2 | `crm-telegram-staging-sessions` only after confirming exclusive test use and approved jurisdiction |
| Durable Object | New namespace owned by the STAGING Worker, no cross-script binding |
| Access | Dedicated protected STAGING application and its verified audience |
| Container | Native `TelegramRuntime`, built from the reviewed SHA; record deployed image digest |
| Secrets | STAGING-only `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_MASTER_KEY` and other required CRM bindings |

Before provisioning or changing any cloud resource, obtain explicit STAGING
approval and verify the account, resource names/IDs, data jurisdiction and
Access policy. R2's WEUR location hint is not an EU jurisdiction guarantee.
Never copy production messages, user sessions, encryption keys or identity
fixtures. Seed only consenting test identities and disposable accounts.

After approval and successful exact-head CI:

1. Check out the exact accepted SHA of this branch. Download the corresponding
   `crm-native-bundle-<SHA>-attempt-<N>` artifact from that successful run into
   `apps/cloudflare-crm`. In that directory check `git rev-parse HEAD`,
   `.release/source-sha.txt` and `sha256sum --check --strict .release/compiled-sha256.txt`.
   Do not substitute artifacts from an earlier green commit.
2. In the same directory derive a temporary, untracked STAGING Wrangler config
   from the canonical root config. Replace the Worker name, D1 database name/ID
   and Access audience with verified test-only values. Retain the native entrypoint,
   asset binding, account-scoped DO export/binding, Container images, R2 binding,
   cron and observability privacy configuration. Keep `workers_dev` and
   `preview_urls` disabled during preparation. Do not add a remote DO script_name,
   CI-local auth flag or committed secrets. Do not edit the canonical config.
3. Independently read back the proposed cloud resource identities. Fail closed
   if the Worker name or D1 database identity equals an existing CRM environment,
   the bucket is shared, the Access audience is unverified, or any secret is missing.
   Run Wrangler's native version-upload dry run with the explicit STAGING config
   and exact SHA. Review the printed bindings without secret values. A dry run
   is not deployment or proof of Container egress.
4. Apply the full canonical D1 migration ledger to the new empty STAGING database
   only, using the explicit STAGING config and `--remote`. Read back the database
   ID, migration ledger and schema; stop on mismatch. Supply secrets via the
   native Worker secret mechanism, never command-line values or Git.
5. Deploy with the explicit STAGING config and reviewed SHA only. Verify Worker
   version, D1/R2/DO bindings, Container image digest, storage jurisdiction and
   Access protection from actual Cloudflare metadata. Enable the approved test
   entry only after Access protection is independently verified. Confirm that
   anonymous requests cannot access CRM data or Telegram controls.
6. Run the synthetic R2/egress probes and then the three-working-account
   procedure in [PHYSICAL-ACCEPTANCE.md](../telegram-mtproto-proof/PHYSICAL-ACCEPTANCE.md).
   Treat an unconfirmed result as INCOMPLETE. No automatic replay, rollback,
   old snapshot restore or production deployment is authorized.

This procedure uses the same native release artifacts and Wrangler. It does
not introduce another application, transport, CI deployment owner or runtime
service. No STAGING resource identifiers, secrets, or successful live checks
are asserted until verified against the actual Cloudflare account.
