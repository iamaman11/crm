# CRM Communications owner

This module is the only business owner for Telegram account bindings, per-account
CRM grants, private conversations, encrypted message records, scoped reply
permits, outbox state and durable MTProto update checkpoints.

It deliberately does not depend on Grammers or Telegram TL types. The MTProto
adapter is a separate provider-edge process and must call the CRM through the
versioned internal Connect boundary. It has no raw D1 access and no business
database of its own.

Important invariants:

- A Telegram account is globally bound to at most one live CRM tenant.
- Shared accounts use explicit employee/team grants. Personal accounts have one
  employee/team assignment; grants cannot escape that assignment.
- Admin connection management is not an implicit READ or REPLY grant.
- REPLY implies READ, but a reply also requires an active conversation-scoped
  ReplyPermit and a successful Consent suppression check in application
  composition. A permit is not marketing consent. It has no time limit or
  24-hour reply window; an established support conversation can continue after
  days or months, subject to explicit revocation, current grants, conversation
  state and provider restrictions. Session and delivery leases are independent
  technical fences, not conversation time limits. Deleting the source message
  removes its content but does not revoke a previously established permit;
  the immutable source identity remains evidence. A deleted message cannot
  establish a new permit. The initial inbound projection establishes one
  durable support permit atomically in D1; subsequent inbound updates do not
  automatically restore revoked authorization. This is separate from the
  Consent owner and is not sufficient by itself to send.
- A CRM reply is attributed to the authenticated human Access actor and the
  membership version captured when the outbox item is created. Telegram-origin
  outbound messages have no CRM author.
- Message bodies and MTProto session blobs are encrypted outside this domain
  model. Session references and key versions are metadata only.
- Every outbox claim captures the account session lease owner and fencing
  generation. D1 rechecks that exact lease at claim and immediately before the
  MTProto write; a stale runtime cannot start a send after takeover.
- Provider acceptance is recorded even if the session lease expires after the
  write began. UNKNOWN outbox results are reconciled, never blindly resent with
  a new Telegram random_id.
- Update checkpoints advance only after all represented events are committed.
  differenceTooLong is a visible sync gap, not a successful cursor advance.

## Owner QR login presentation

`login_uri` is the canonical, one-time Telegram login URI produced by the MTProto
adapter. The CRM client must use it unchanged; it must never construct, persist
or log the token itself.

- Desktop CRM renders a QR code from the exact URI so the account owner can scan
  it with an already-authorized Telegram client on another device.
- Mobile CRM, when Telegram is installed on the same phone, presents an **Open
  Telegram** action that navigates to the same `tg://login?token=...` URI. It
  must not require the owner to scan a QR code displayed on that phone.
- If the OS/browser does not hand the URI to Telegram, offer retry and a
  second-device QR fallback. Do not collect Telegram OTP or 2FA credentials in
  the ordinary CRM form.
- The adapter follows Telegram's `updateLoginToken`, DC migration and token
  expiry flow. It does not refresh login tokens by polling
  `auth.exportLoginToken` in a loop. The account becomes active only after
  server-side `get_me` verifies the exact expected Telegram user ID.
- The URI and token are ephemeral credentials: never include them in logs,
  traces, audit records or persistent business data.

## Provider runtime boundary

The current runtime candidate is a narrow Rust/Tokio provider-edge process
in one Cloudflare Container per Telegram account, coordinated by one
account-scoped Durable Object. This is a deployment spike decision, not yet
production approval: the Containers `durable_object` scheduling policy is
currently public beta, and real account-count, placement, privacy and billing
limits must be verified before rollout. This is not a second CRM backend:

- The existing CRM Worker and D1 remain the only business-data owners. The
  adapter has no D1 binding and calls only the internal versioned Connect API
  through a narrowly scoped service principal.
- The Durable Object stores coordination/lease metadata and recovery alarms;
  encrypted MTProto session state is stored in R2. Container disk and process
  memory are disposable and must never be treated as durable session storage.
- Container restarts are normal. Disk and process memory are disposable;
  the adapter restores the encrypted session from R2, verifies its Telegram
  identity, reconciles the D1 update cursor, and resumes only under the current
  fenced account lease. Never depend on a shutdown hook to persist state.
- Outbound Internet is enabled only for the MTProto provider process. The
  account-scoped Durable Object stores coordination metadata and durable
  alarms; it does not own messages, grants, consent, or CRM business state.
- Use the `durable_object` scheduling policy, not the deprecated default
  policy. A Container has no fixed maximum runtime, but it can stop after its
  inactivity timeout (up to six hours), host maintenance, rollout, OOM or
  process exit. Reapply the timeout when the Durable Object restarts, observe
  process exit, and use durable alarms for bounded recovery—not a synthetic
  ping loop. A Telegram connection must reconnect from durable state.
- A running Container bills provisioned memory and disk for elapsed runtime;
  CPU is billed by active usage and network egress separately. A `lite`
  instance (1/16 vCPU, 256 MiB, 2 GB) running continuously for 30 days uses
  about 180 GiB-hours of memory and 1,440 GB-hours of disk before shared plan
  allowances. Measure actual instance sizing, active CPU, egress and logs with
  one, three and ten test accounts before production approval.
- Durable Object and Container placement are not guaranteed to be colocated.
  Select and verify the Durable Object jurisdiction for the tenant's data
  residency requirements; do not infer it from the operator's location.

## Common channel identity

The owner defines scoped Telegram and email identities, strict conservative email
address and Message-ID parsing, explicit unresolved/ambiguous reference threading,
and unavailable attachment metadata. Telegram projection uses the typed observation
key without changing previously persisted stable IDs. Telegram file observations
retain exact provider file identifiers and, for documents, validated MIME and
size when available. Photos do not invent a total byte count or MIME. A deleted
message clears its media metadata; the read path checks current access again
after asynchronous decryption. Older observations may have no file metadata.
No access hash, file reference token, file bytes or download URL is retained.

Email uses the same Communications owner: local account configuration,
explicit human employee/team grants, encrypted unsent drafts, local draft
continuations, read-only receipt recovery, and a typed Email screen. Configured
addresses are not verified mailbox identities; no external email adapter is
available and local records never claim sent, delivered or received status.
A manual draft association requires a live administrator with account access,
an exact active ContactPoint matching the recipient, and (if selected) an
active Account with the same primary Party. Original owner versions are
checked at the write boundary; no Party, Account or ContactPoint is created
or modified by Communications. Explicitly associated drafts contribute their
record references to the existing verified Privacy scope.

Stored Email observations are distinct from local drafts. Their encrypted
headers resolve RFC Message-ID/References within the exact mailbox; an
immutable, indexed reference projection supports ancestor and descendant
traversal without scanning plaintext or matching subjects. The Inbox pages one summary per resolved RFC thread with a stable keyset
cursor; pending/ambiguous messages remain separate. The summary authenticates
only the page's required roots in a single indexed lookup and returns the same
RFC root identity as detail. Search reuses already decrypted page rows and
fetches only additional ancestors. A detail read returns a chronological keyset page of exact thread members.
The existing indexed projection selects the page before decrypting message
bodies, with the selected observation and page ancestors authenticated by
the domain graph. The cursor is scoped to the resolved root. Detail classification traverses
only the indexed connected component, in both directions so conflicting and
missing references remain detectable. List classification still operates on
the visible mailbox graph; long connected components and large mailboxes
require workload validation.
Missing ancestors and conflicting roots remain explicit and isolated; identical
subjects never merge. The common channel Inbox uses the same scoped thread
projection, one representative per resolved RFC thread; a search for an older
member's opaque ID opens its thread. Local drafts remain distinct unsent records.
The mailbox Inbox supports exact, case-sensitive Message-ID
search using the mailbox-scoped keyed index after live access checks. Literal
case-insensitive subject/body/sender/recipient search decrypts only an authorized
candidate page, advances the cursor even when no matches occur, and rechecks
access before returning results. No plaintext search index or query persistence
is introduced; one search field selects exact Message-ID when enclosed in angle
brackets and otherwise performs content search. Both channels reuse the domain
MessageDirection enum; the opaque Email source ID is validated independently
of Party identity. The common Inbox skips Email graph work for Party-only reads. A local reply may
refer to a stored inbound observation but remains unsent. Optional attachment
metadata distinguishes unknown inventory from observed empty inventory, uses
opaque message-scoped identifiers, and never claims file bytes, scanning,
download authority or external delivery. The storage fixtures exercise reads,
not a configured Email ingress adapter.

Telegram conversation history uses the same literal ChannelContentQuery domain
validation as Email. Search decrypts only an authorized candidate page, includes
local outbox entries with their existing state, excludes tombstone text, and
rechecks current read access. Empty candidate pages retain their continuation.
No plaintext search index or additional search endpoint is introduced.

The native send boundary commits SENDING before its single provider invocation.
A lost response/cancelled future leaves the durable random ID uncertain; the
original journal rejects another invocation and only an exact mapping resolves
it. Concurrent CRM requests recover the immutable original request ID instead
of deriving replay from D1 change-count metadata. The native fault test injects
the provider response boundary, not a physical Telegram effect.

Email read status is a monotonic explicit local mark per authenticated human and
observation, with atomic original receipt and audit. Ordinary reads never mark
messages, and a local mark is not a remote mailbox flag or delivery receipt.

Revoking the exact reply grant atomically cancels its unsent queued, claimed
and retry-scheduled intents, so revoked work cannot block the next dispatch.
An already-started SENDING or UNKNOWN intent is preserved for reconciliation.
The D1 SENDING transition is the irreversible authorization boundary; a
later revoke cannot retract a provider effect that may already have occurred.

The Worker prepares the private single-use reply command and configures the
runtime before the final policy check and D1 SENDING fence. After that fence
there is no additional configure round-trip; the command is consumed once.
The DO and native journal still enforce session generation and replay fencing.
This narrows the pre-effect race window without claiming distributed atomicity
with the provider: a revoke after SENDING cannot guarantee no external effect.

The existing scheduled recovery also checks the oldest unsent intention against
the original Consent owner before contacting an unavailable runtime. A denied
intent is cancelled with its exact version and audited; no SENDING attempt is
created. Provider dispatch remains exclusively in the account alarm. This local
preflight does not replace the live policy check and D1 fence before sending.

The existing dispatcher and scheduled owner also retire the next unsent
intention whose pinned membership/team/grant/permit authority is stale. An
atomic D1 statement selects and cancels that item, using a read-only projection
of the original owner records; the original claim/send triggers remain final.
This prevents a stale authorization from indefinitely obstructing the queue,
without treating an expired lease as revoked authorization or touching started
and uncertain provider effects.

The common Inbox offers a separate literal content search across accessible
Telegram messages and local outbox entries, stored Email observations and
local drafts. It selects a single chronological keyset candidate page before
fetching encrypted payloads, reuses the existing channel decoders, and checks
all inspected identities and versions again in one live D1 read before
returning hits or a cursor. Empty pages may continue. Telegram hits open an
exact scoped history entry (with an action to return to the whole dialog);
Email hits open the exact observation in its thread or local draft. Metadata
search remains unchanged. No search terms or decrypted text are persisted or
put in routes. Party-filtered search uses the same explicit associations as
the existing Inbox; unassociated Email observations are not inferred to belong
to a Party from sender names or addresses.
