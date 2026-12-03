# Native Telegram MTProto transport proof

This isolated native crate belongs to #550. The existing Worker and
crm-communications remain the only CRM business authorities. It is not a
deployable service, has no D1 access and is not part of the WASM dependency graph.

ProofRuntime drives the SenderPoolRunner. The Unix-only proof store provides a
Session and a single journal sharing one encrypted atomic snapshot and one
native file lock. It is local test infrastructure, not an R2 production store. Drive the update receiver in
order; observing a QR notification must not discard other updates. Never store
or log LoginChallenge URIs, API credentials, authorization keys, raw updates,
or message bodies. Only show the short-lived challenge to the consenting owner.

The proof transport allows only a separately configured ordinary test account
and a distinct allowlisted private test peer. It verifies the current provider
identity, reads back an existing inbound message, records the preallocated
random_id before the write, and conservatively treats any uncertain result as
UNKNOWN. The journal must enforce the same durable intent across restarts.

For initial activation only, initialize the durable recovery checkpoint from
updates.getState before the test recipient sends a message. On restart use the
existing checkpoint, never overwrite it with getState. Recover using a single
updates.getDifference page per call; commit the filtered observations and next
cursor atomically through RecoveryJournal before asking for the next slice.
TooLong is an explicit persistent gap, not permission to reset the cursor.
Recovery uses only the configured private test peer; unrelated message bodies,
secret chats and unrelated users are not projected. The proof does not expose
raw TL objects to CRM. The proof store implements local durable deduplication, cursor CAS, restart
fencing and tombstones. Cloudflare account coordination is not implemented. An edit or deletion is an observation, not an
instruction to edit/delete anything on Telegram. Sending remains blocked until
an actual catch-up page commits. The file lock is local to the proof volume; it is not a distributed lease.
The store has explicit create/open modes, and an existing missing, corrupt or
wrong-key snapshot is a hard error. Only a trusted owner-provisioned 0700
directory and separately supplied 256-bit key may be used. AES-256-GCM binds
the snapshot to the account, peer, session generation and key version. Atomic
replacement and file/directory sync precede acknowledgement. Storage errors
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
handles SRP. There is no password collection endpoint or operator terminal
yet. Exact live random-id mappings reconcile recorded intentions without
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
Physical validation of the owner-only presentation/input and 2FA is open.

Do not deploy or use with employee/customer accounts. Physical proof requires the agreed disposable account setup, a verified
runner and restart cycle, and explicit owner confirmation. Compilation and native tests do not establish
a successful Telegram session or prove delivery.

Sources: https://core.telegram.org/api/qr-login and the versioned 0.12.0
Grammers client, session, and sender documentation on docs.rs.
