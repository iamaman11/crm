# Telegram MTProto physical acceptance

## Status

**Prepared, not executed.** CI and native unit tests are software evidence only.
A physical PASS requires two disposable owner accounts (A and B), one independent
recipient account (C), explicit consent from all three owners, and verification
in the official Telegram clients.

This proof operator and its encrypted local store are currently Unix-only.
The Windows build intentionally refuses to run; do not use WSL, a VM, a remote
terminal, or an untrusted host as a workaround. A native Windows operator and
Windows storage security implementation are a separate prerequisite before
this procedure can be executed on Windows.

Do not use employee, customer, personal production, or shared business accounts.
Do not deploy the proof as a service. Do not send any test message until the
account owner has scanned the QR and confirmed the displayed identity.

## Required test topology

- **A and B:** two different disposable Telegram user accounts. Each has its
  own private local proof directory, independent 256-bit storage key, session
  generation, and private chat with C.
- **C:** a third, independent disposable Telegram user account. It is the
  recipient and verifies that replies arrive in the existing private chat from
  the correct account.
- At least one of A or B must complete a real Telegram 2FA challenge.
- Use the official Telegram mobile and Desktop clients for owner and recipient
  identity checks. No Bot API accounts or bot tokens.

## Host and secret handling

1. Use a trusted, interactive native Unix terminal that is not recorded.
   Confirm stdin, stdout and stderr are terminals. Do not use CI, a remote
   terminal, shell transcript, terminal recorder, screen capture, clipboard,
   command logging, or redirected output.
2. Build the isolated binary:
   `cargo build --locked --manifest-path apps/cloudflare-crm/telegram-mtproto-proof/Cargo.toml`
3. Create two separate private directories, one for A and one for B, with
   owner-only access (0700). Never reuse a directory or key across accounts.
4. Obtain the Telegram application API ID/hash from the authorized application
   owner. The API ID is a non-secret command argument; enter the API hash only
   at the hidden prompt. Never put API hash, 2FA password, QR URI, session key,
   or message text in arguments, environment variables, files, shell history,
   logs, CI, or screenshots.
5. Generate and custody a separate random 256-bit storage key for each account
   outside the proof directory. Enter it only at the hidden prompt. Do not
   store the key beside the encrypted session.
6. Keep account and peer numeric IDs only in the operator's private command
   session. They are not acceptance evidence and must not be copied into the
   evidence JSON.

The binary's command shape is:

```text
crm-telegram-mtproto-proof create <private-directory> <account-id> <peer-id> <generation> <key-version> <api-id>
crm-telegram-mtproto-proof restore <private-directory> <account-id> <peer-id> <generation> <key-version> <api-id>
```

Run it from the repository root using the built binary. The API hash and
storage key are prompted interactively; the 2FA password and test reply are
also hidden prompts. The QR is shown only in the alternate terminal screen.

## Per-account test procedure

Run the following independently for A and B, using that account's own
directory, key, generation, account ID, peer ID and API ID:

1. Obtain explicit owner and recipient consent. Start with `create`.
2. The owner scans the short-lived QR with the official Telegram client.
   If challenged, the owner enters 2FA through the hidden local prompt.
3. Confirm the verified Telegram identity in the official client. Stop on any
   identity mismatch. Close the owner's official Telegram client before
   continuing.
4. Run `status`; confirm the account is verified and the runner is healthy.
5. Run `baseline` once, after fresh authorization and before C sends a test
   message. Never reinitialize a baseline during restore.
6. Have C send a new, harmless test message in the existing private chat with
   this account. Run `recover` and `inbound`; verify the recovered inbound
   belongs to the configured private peer.
7. Run `reply <message-id>`. Enter a harmless test reply at the hidden prompt.
   Send only after explicitly typing `SEND`. Never repeat a reply after an
   UNKNOWN or ambiguous outcome. Check `outcome <random-id>` and `status`.
8. C verifies the reply in the same existing chat in both official Telegram
   mobile and Desktop clients, including the sending account identity.
9. Shut down with `quit`. Start the same scope in `restore` mode with the
   same private directory and key. QR authorization must not be offered for a
   restored session.
10. Have C send a second distinct test message. Run `recover`, verify the
    inbound, and send one explicitly confirmed reply. C verifies the same
    sender and chat again in mobile and Desktop.
11. Test restart catch-up: stop the proof process cleanly. While it is stopped,
    have C send a new message. Restore the same generation and recover from
    the last durable cursor. The message must be recovered without resetting
    the cursor or skipping the observation. This proves catch-up for messages
    received while the process is offline; it does not simulate a crash between
    receiving a provider difference page and committing the journal. That
    mid-page failure boundary remains software fault-injection coverage, not
    physical acceptance evidence.
12. Run `revoke` and explicitly confirm. Verify in the official Telegram
    client that the session is logged out. A subsequent `restore` of the same
    generation must fail closed. Do not recreate that generation.

If any identity, peer, cursor, message mapping, sender, or delivery result is
ambiguous, stop immediately. Do not retry sends, reset a cursor, remove a lock,
reuse a generation, or fall back to an older snapshot. Record the outcome as
incomplete, not PASS.

## Sanitized evidence

The validator accepts only a strict allowlist. It deliberately rejects
account IDs, phone numbers, usernames, peer IDs, QR URIs, API credentials,
session material, message contents, passwords, tokens, and free-form notes.
Do not attach screenshots, terminal output, provider payloads, or database
exports.

The evidence must assert both A and B lifecycle/restart/revocation checks,
independent recipient verification on mobile and Desktop for both senders,
2FA on the selected account, durable cursor/fencing behavior, fail-closed
handling of ambiguous sends, and the safety requirements.

Validate the completed, sanitized evidence locally:

```text
node apps/cloudflare-crm/telegram-mtproto-proof/scripts/validate-physical-acceptance.mjs <sanitized-evidence.json>
```

A successful validator emits `TELEGRAM_PHYSICAL_ACCEPTANCE=PASS` and the
source SHA only. An incomplete result is not acceptance. The validator and
its negative tests run in Gate A CI without any Telegram credentials or
network access.

## Acceptance boundary

Passing this procedure proves only the bounded MTProto proof against the
disposable accounts and tested build. It does not approve employee/customer
accounts, production deployment, Cloudflare R2 as the final session store,
multi-employee CRM Outbox, Connect RPC, or the CRM UI. Those remain separate
implementation and acceptance stages.
