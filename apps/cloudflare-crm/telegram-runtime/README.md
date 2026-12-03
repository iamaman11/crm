# CRM Telegram native runtime — STAGING

This is an internal Container attached to the existing `crm-dev` Worker.
It is not a second Worker, public API, CRM business service or D1 consumer.
The Durable Object controls one Container lifecycle; the existing Worker
remains the only business/API entrypoint.

## Resources

- Existing Worker: `crm-dev` (same script, no new Worker)
- Durable Object class: `TelegramRuntime`, SQLite-backed
- Container application: `TelegramRuntime`, `durable_object` scheduling policy
- R2 bucket: `crm-telegram-staging-sessions` (WEUR location hint, default jurisdiction)
- R2 gateway: internal WorkerEntrypoint outbound HTTP intercept; the
  container receives no R2 API credentials.
- Container size: `lite` (1/16 vCPU, 256 MiB RAM, 2 GB disk)
- STAGING inactivity timeout: 60 seconds after the Durable Object becomes idle
- Platform maturity: Cloudflare's `durable_object` Container scheduling policy is beta; this is a STAGING proof, not Production approval

The one-minute idle timeout is only for infrastructure proof. It is not
suitable for real-time Telegram updates. The production session runtime must
remain connected while an account is active and recover updates after
Cloudflare stops or replaces a Container.

## R2 object contract

The container can access only two fixed paths:

- `/session/state.enc`: one encrypted snapshot for the DO/account/generation
  supplied by the owning Durable Object. Create uses `If-None-Match: *`;
  replacement uses `If-Match` with the exact ETag. Session objects cannot
  be deleted through the container gateway.
- `/probe/{32 lowercase hex chars}`: unique synthetic probe objects. The
  gateway scopes the key under the current DO ID and allows conditional cleanup.

The Rust `R2SnapshotStore` validates the existing `CRMTGP01` envelope,
uses conditional R2 writes, reconciles ambiguous responses by reading the
expected ciphertext, and fails closed on ETag conflicts. The container probe
creates, reads, CAS-replaces, decrypts and validates a synthetic AES-GCM
snapshot, then deletes the probe object. No real session key or Telegram
credential is used.

The current local `ProofStore` still uses its private Unix directory and
exclusive file lock. The asynchronous R2 snapshot repository is a separate
native storage primitive; wiring it into the Grammers Session and journal
requires the next explicit async-storage refactor. Do not claim that a live
Telegram session already persists to R2.

## Deployment and one-time probe

The existing `crm-dev` Wrangler configuration builds this image from
`telegram-runtime/Dockerfile`; the existing Worker script exports the DO
class and internal R2 gateway. The Worker has no new public route. Its
existing scheduled handler checks for a one-time R2 object at
`staging/probe-trigger`; when present, it deletes the trigger, starts one
Container, performs health/R2/TCP probes, and writes sanitized results to
`staging/probe-results/latest.json`. Without that trigger, no Container is
started by the scheduled handler.

## Safety and open work

- No Telegram API ID/hash, owner account, 2FA password or session key in
  source, Worker variables, build arguments, image or CI.
- No real Telegram account is authorized by the smoke binary.
- Outbound Internet is enabled only for the staging probe's TCP reachability
  check. Before real MTProto use, restrict outbound destinations to documented
  Telegram DC endpoints and review the network policy.
- R2 bucket has a WEUR location hint but default jurisdiction; it is not an
  EU-jurisdiction storage guarantee. Do not store real personal Telegram
  sessions here until the data-residency decision is made.
