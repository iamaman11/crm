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
  composition. A permit is not marketing consent.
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
