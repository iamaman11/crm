# Native Telegram MTProto transport proof

This isolated native crate belongs to #550. The existing Worker and
crm-communications remain the only CRM business authorities. It has no D1
access and is not part of the WASM dependency graph.

ProofRuntime drives the SenderPoolRunner. The local Unix harness uses a
private file-backed store; the Cloudflare Container uses the same typed
ProofStore and RecoveryJournal with the R2 snapshot adapter. R2 mutations use
ETag compare-and-swap and poison the store after an unconfirmed commit. The
Cloudflare Container now boots ProofRuntime from a CRM-scoped R2 snapshot.
Drive the update receiver in order; observing a QR notification must not
discard other updates. Never store or log LoginChallenge URIs, API credentials,
authorization keys, raw updates, or message bodies. Only show the short-lived
challenge to the consenting owner.

The proof transport uses one identity-verified ordinary test account and
supports multiple ordinary private-user conversations. Each reply intention
carries the exact peer user ID and inbound message ID; the provider reads back
that message in the same peer before sending. It records the preallocated
random_id before the write and treats any uncertain result as UNKNOWN. The
journal enforces the same durable intent across restarts.

For initial activation only, initialize the durable recovery checkpoint from
updates.getState before the test recipient sends a message. On restart use the
existing checkpoint, never overwrite it with getState. Recover using a single
updates.getDifference page per call; commit the filtered observations and next
cursor atomically through RecoveryJournal before asking for the next slice.
TooLong is an explicit persistent gap, not permission to reset the cursor.
Recovery projects ordinary private-user conversations for the verified
account. Group/channel and secret-chat content is not projected; non-bot
private peers are cached only when they are referenced by recovered messages.
An unresolved private peer or ambiguous deletion blocks cursor advancement. The proof does not expose
raw TL objects to CRM. The proof store implements local durable deduplication, cursor CAS, restart
fencing and tombstones. Cloudflare account coordination is not implemented. An edit or deletion is an observation, not an
instruction to edit/delete anything on Telegram. Sending remains blocked until
an actual catch-up page commits. The file lock is local to the proof volume; it is not a distributed lease.
The store has explicit create/restore modes, and an existing missing, corrupt
or wrong-key snapshot is a hard error. The local harness requires a trusted
owner-provisioned 0700 directory and separately supplied 256-bit key. The
Cloudflare runtime uses a per-tenant/account opaque Durable Object scope and a
256-bit HKDF-derived session key. AES-256-GCM binds the snapshot to that opaque
scope, session generation and key version; the Telegram numeric user ID is
stored only inside the encrypted snapshot after verified owner authorization.
Local atomic replacement or R2 ETag compare-and-swap precedes acknowledgement. Storage errors
poison the current handle; no fallback to older data. The proof permits one
reply intention per recovered inbound message and does not retry unknown sends.
This bounded proof is not the final multi-employee CRM outbox.
Use ProofRuntime::start to bind exactly one native transport and its journal. A new snapshot permits begin_qr; an existing snapshot permits only
resume_existing, which never exports a QR. Revocation durably marks the generation pending before the provider RPC,
then stops the sender and removes keys even when the provider result is unknown.
If the process crashes during revocation, restoring that generation is forbidden;
confirm the revoked session in the official Telegram client.
A lost or revoked generation is not recreated automatically.

ProofRuntime owns the transport, single runner, update receiver and bound
journal. It exposes explicit fresh QR / restore, baseline, one-page recovery,
notification-driven catch-up, reply and shutdown/revocation. It never accepts
an alternate journal. Only the trusted local owner may call the in-process
2FA method with a zeroizing password after a provider PasswordRequired
challenge. It expires after 120 seconds and allows one attempt; Grammers
handles SRP. There is no password collection endpoint. The local Unix operator is an
optional developer harness only, not the CRM deployment path. CRM physical
acceptance must use the Cloudflare Container runtime and owner-authenticated
CRM UI after those components are implemented. Exact live random-id mappings reconcile recorded intentions without
advancing the authoritative difference cursor. A live uncertain send releases
the transport gate only after successful catch-up and the exact durable
accepted receipt. Failed/ambiguous prewrite remains blocked for that instance;
restart does not bypass the durable journal. No provider trace logging.

Known provider holds (FLOOD_WAIT with optional provider seconds, PEER_FLOOD,
and invalid/revoked/expired authorizations) are typed and persisted with the
send intention. The bounded proof does not retry or automatically release a
hold, even after its duration; this is deliberately stricter than the future
CRM retry policy. A contradictory receipt fails closed. Unclassified responses
remain UNKNOWN. Provider authorization failures require a new explicit owner
attempt, not automatic QR. Local diagnostics expose scope, generation, runner,
auth phase, durable checkpoint, receipt counts and blocking reason without
message contents or credentials. Cancelling shutdown cannot detach the runner.
The Container now starts the R2-backed ProofRuntime and exposes metadata-only
internal status. Owner-only QR/2FA Connect operations and physical validation
of the owner-facing presentation/input remain open.

Do not deploy or use with employee/customer accounts. Physical proof requires the agreed disposable account setup, a verified
runner and restart cycle, and explicit owner confirmation. Compilation and native tests do not establish
a successful Telegram session or prove delivery.

Sources: https://core.telegram.org/api/qr-login and the versioned 0.12.0
Grammers client, session, and sender documentation on docs.rs.

## Local operator proof (not production)

Build the isolated crate with `cargo build --locked --manifest-path
apps/cloudflare-crm/telegram-mtproto-proof/Cargo.toml`. Run its binary in a
trusted native Unix terminal; no session recorder, CI, redirect, remote
terminal logging, screenshot or clipboard. Owner and recipient consent are
required. No employee or customer accounts. The QR is ephemeral on an alternate
screen; hidden input uses rpassword. The application hash, independent 256-bit
store key, 2FA password and test reply never go in arguments or environment.
Only non-secret scope and API ID are command arguments. Supply the key via a
trusted separate key custodian, not a password or a key stored in the account
directory. The operator must create the private 0700 directory beforehand.

```text
crm-telegram-mtproto-proof create <private-directory> <account-id> <generation> <key-version> <api-id>
crm-telegram-mtproto-proof restore <private-directory> <account-id> <generation> <key-version> <api-id>
```

Run `baseline` only after verified fresh authorization and before the independent
recipient writes. Use `recover` for one durable page, `wait 60` for an actual
update event, `inbound` for peer/message ID pairs, `reply <peer-user-id> <message-id>` for one explicitly
confirmed test reply, `outcome <random-id>` and `status` for metadata. `quit`
shuts down; `revoke` requires explicit confirmation. No send is automatic.
Do not overwrite a gap, remove the lock or recreate an unresolved generation.

The commands above are optional local developer-harness checks only. They do
not prove Cloudflare Container execution, owner-facing QR/2FA, R2-backed
runtime restoration, CRM inbox/outbox behavior or delivery. The actual CRM
physical acceptance procedure is [PHYSICAL-ACCEPTANCE.md](./PHYSICAL-ACCEPTANCE.md)
and must be run through Cloudflare and the CRM UI once its prerequisites are
implemented. Do not treat local operator success as CRM acceptance.

The native proof lock is committed from actual Cargo resolution. CI checks the
isolated graph using the existing pinned cargo-deny scanner and repository
policy, separately from root and Worker results. No advisory or license
exception is introduced by this proof. A successful dependency audit is not
proof of live Telegram behavior.


## Physical acceptance preparation

The Cloudflare-only disposable-account procedure is documented in
[PHYSICAL-ACCEPTANCE.md](./PHYSICAL-ACCEPTANCE.md). Physical acceptance is
not executable yet: Connect RPC handlers and owner-facing QR/2FA UI remain
open, as do live message ingestion, send, revoke and CRM outbox integration.
The local Unix operator is an optional developer harness, not a CRM deployment
dependency.

Completed evidence must be sanitized and checked with
`scripts/validate-physical-acceptance.mjs`. Its strict allowlist excludes
account identifiers, phone numbers, peer IDs, credentials, QR/session data,
message contents and free-form notes. The validator's tests run in Gate A
without Telegram credentials or network access.
