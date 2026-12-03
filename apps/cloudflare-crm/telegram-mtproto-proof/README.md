# Native Telegram MTProto transport proof

This isolated native crate belongs to #550. The existing Worker and
crm-communications remain the only CRM business authorities. It is not a
deployable service, has no D1 access and is not part of the WASM dependency graph.

The caller supplies a single Session, the SenderPoolRunner, a durable encrypted
session repository and a durable ReplyJournal. Drive the update receiver in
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
raw TL objects to CRM. The proof caller owns durable deduplication, CAS,
restart fencing and tombstones. An edit or deletion is an observation, not an
instruction to edit/delete anything on Telegram. Sending remains blocked until
an actual catch-up page commits. No persistent journal implementation is
provided by this crate yet.

A 2FA-required result deliberately remains blocked until the secure owner-only
SRP challenge is implemented. No password collection endpoint is provided.

Do not deploy or use with employee/customer accounts. Physical proof requires
the agreed disposable account setup, encrypted durable state, update recovery,
and explicit owner confirmation. Compilation and native tests do not establish
a successful Telegram session or prove delivery.

Sources: https://core.telegram.org/api/qr-login and the versioned 0.12.0
Grammers client, session, and sender documentation on docs.rs.
