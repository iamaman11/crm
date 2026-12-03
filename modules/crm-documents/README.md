# Commercial documents — F3 bounded scope

This owner registers commercial proposals, order documents, contract representations, payment-request invoices, fulfillment acts and contract addenda. Quote, Order, Contract and Account remain authoritative. The document is not a payment, tax invoice, signature, delivery or accounting fact.

Published template revisions and issued HTML bytes are immutable. Draft revisions may explicitly refresh the same source identity to its current eligible version, select a published template of the same kind and edit buyer details. The operator must review the new snapshot before issuing. An ineligible or terminated source cannot be made eligible through Documents. A correction retains its original link and can refresh the same draft instead of creating duplicates.

Data is stored in tenant-scoped D1 events, template revisions and exact mutation receipts; issuance and audit are atomic. Admin writes, authorized Viewer reads; download uses the authenticated typed Connect method. HTML can be printed using the browser; no server-generated PDF or general attachment support.

## Privacy and retention

Seller and buyer names, addresses, registration and payment details, source references, commercial amounts and notes may be confidential or personal. Historical snapshots and receipts deliberately retain them, including after void. The active Privacy preview/export/erasure workflow does not provide complete coverage of this owner; do not claim a complete erasure or export based on that workflow. No automatic retention expiry, legal hold, deletion or redaction is implemented. A separate governed retention/Privacy decision is needed before implementing these operations. Do not enter unnecessary personal data in template or note fields. No external storage, public link, scanner or external delivery is introduced.

Migrations 0065 and 0066 are forward-only; 0066 replaces the draft transition guard without changing historical rows. Production A and independent Production B are required for acceptance.

Source selection reuses paged owner lists, including server-side deal search before quote selection. Text search in order/contract/quote options is explicitly limited to the current page because the corresponding owner list contracts have no global text search. A direct ID remains available for deep links. No additional read owner or query model is introduced.

F3.1 draft cancellation: an Admin can cancel any still-draft document with a reason, including one with a stale source. Cancellation is a terminal, unnumbered event, with a receipt and audit. Historical draft previews remain explicitly marked as such. Cancelled correction drafts do not occupy the single live replacement slot; original issued HTML is retained unchanged. Migration 0067 copies existing templates and events verbatim and recreates their constraints and audit triggers.

F3.1 template retirement/restoration uses immutable revisions (archived flag), with a commit-time fence against an archived family. Standard/compact layout is pinned in the template. Register supports server-side partial number search, half-open issue-date UTC ranges and stable date/id pagination; older callers retain ID order. Printable HTML has A4 page margins, repeated headers and bounded line wrapping. Native Chromium tests render actual PDF via its built-in print path; direct server PDF bytes are not claimed.

Two additional kinds are supported. Fulfillment acts require the actual Order owner to be fulfilled with an acknowledged accepted fulfillment operation; the recorded reference/date are pinned. Addenda require an executed Contract with an actual latest amendment; previous and new terms/revision/reason are pinned. They neither create fulfillment nor amend/sign a contract, and original commercial amounts are reference facts, not a new tax or payment calculation. The SQL guard independently checks both source prerequisites at append. The migration extends template and event kind constraints while retaining all existing rows and receipts.

The populated upgrade fixture copies actual synthetic typed-source records and invoice history into the old schema, normalizing only the isolated number/sequence to one. It verifies all tables, original issued HTML, receipts, audit, foreign keys and idempotent migration replay across 0067. The test is authored, not a local execution claim.

Correction navigation includes a tenant-scoped replacement filter and links to the original and existing correction chain. Cancelled corrections remain visible as history but do not block a new draft. Switching the form's source clears manually entered buyer details to prevent accidental reuse across customers.

F3.1 branding: optional embedded PNG (16 KiB, bounded header dimensions 1024 × 512) and six-digit RGB heading color are pinned in each published template and issued HTML. No remote image URL, SVG, arbitrary CSS, or separate attachment store. Older revisions omit both new fields in serialization, preserving their existing idempotency digests and SQL snapshot equality. The original HTML is still the authoritative export; browser print produces PDF, not a separately stored immutable PDF.
