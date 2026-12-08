//! Communications owner contribution to the ordinary verified Privacy scope.
//! References only. No account credentials, plaintext, raw provider data or
//! unrelated employee accounts may be returned by this read.
use super::bind;
use crm_customer_privacy::{ContributionCompletenessProof, EvidenceClass, ScopeResource};
use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const PAGE_SIZE: u32 = 128;
#[derive(Deserialize)]
struct ResourceRow {
    kind: String,
    id: String,
    version: String,
}
pub(super) struct ScopeInventory {
    pub resources: Vec<ScopeResource>,
    pub proof: ContributionCompletenessProof,
}

fn invalid() -> worker::Error {
    worker::Error::RustError("PRIVACY_COMMUNICATIONS_SCOPE_INVALID".into())
}

// Static phases only: never emit D1 error text, account IDs, Party IDs,
// provider data, or plaintext. Preserve failure propagation.
fn inventory_failure(phase: &'static str, error: Option<&worker::Error>) -> worker::Error {
    // Classify only stable SQLite failure categories. Never log the raw D1
    // error because providers may echo bound values or query text.
    let reason = error
        .map(|error| {
            let message = format!("{error} {error:?}").to_ascii_lowercase();
            if message.contains("no such table") {
                "schema_table"
            } else if message.contains("no such column") {
                "schema_column"
            } else if message.contains("ambiguous column") {
                "schema_ambiguous_column"
            } else if message.contains("syntax error") || message.contains("near \\x22") {
                "sql_syntax"
            } else if message.contains("no such function") {
                "sql_function"
            } else if message.contains("wrong number of arguments")
                || message.contains("binding parameter")
                || message.contains("bind parameter")
            {
                "sql_binding"
            } else if message.contains("datatype mismatch") {
                "sql_type"
            } else if message.contains("too many sql variables") {
                "sql_parameter_limit"
            } else if message.contains("database is locked") || message.contains("busy") {
                "database_busy"
            } else if message.contains("constraint") {
                "constraint"
            } else {
                "other"
            }
        })
        .unwrap_or("domain");
    worker::console_log!(
        "COMMUNICATIONS_PRIVACY_INVENTORY_FAILURE phase={} reason={}",
        phase,
        reason
    );
    invalid()
}

/// The verified Party is supplied by the existing Customer Privacy owner.
/// Expand its explicitly linked provider identity to the same peer across
/// working accounts in this tenant, including conversations not yet linked.
/// Do not infer identity from username or phone, and do not enumerate the
/// working account's session or other customers.
async fn resource_rows(
    db: &D1Database,
    phase: &'static str,
    sql: &str,
    values: &[JsValue],
) -> Result<Vec<ResourceRow>> {
    let statement =
        bind(db, sql, values).map_err(|error| inventory_failure("bind", Some(&error)))?;
    let response = statement
        .all()
        .await
        .map_err(|error| inventory_failure(phase, Some(&error)))?;
    response
        .results::<ResourceRow>()
        .map_err(|error| inventory_failure("decode", Some(&error)))
}

/// The verified Party is supplied by the existing Customer Privacy owner.
/// Expand its explicitly linked provider identity to the same peer across
/// working accounts in this tenant, including conversations not yet linked.
/// Do not infer identity from username or phone, and do not enumerate the
/// working account's session or other customers.
pub(super) async fn inventory(
    db: &D1Database,
    tenant: &str,
    party: &str,
) -> Result<ScopeInventory> {
    let mut resources = Vec::new();
    let mut pages = 0u32;
    let mut scanned = 0u64;
    let mut after_kind = String::new();
    let mut after_id = String::new();
    let retention =
        RetentionPolicyId::try_new(crm_communications::PRIVACY_RECORD_RETENTION_POLICY_ID)
            .map_err(|_| inventory_failure("retention", None))?;
    let limit = f64::from(PAGE_SIZE + 1);

    // Keep each owner table query independent. This avoids a large mixed
    // UNION/CTE at the D1 boundary while preserving one deterministic global
    // keyset. Fetching N+1 per fixed resource kind is sufficient to determine
    // the first N global rows without silently truncating any owner table.
    loop {
        let mut rows = Vec::new();
        if "conversation" >= after_kind.as_str() {
            let cursor = if after_kind == "conversation" {
                JsValue::from_str(&after_id)
            } else {
                JsValue::NULL
            };
            rows.extend(
                resource_rows(
                    db,
                    "conversation_query",
                    concat!(
                        "SELECT 'conversation' AS kind,c.conversation_id AS id,CAST(c.version AS TEXT) AS version ",
                        "FROM crm_telegram_conversations c ",
                        "WHERE c.tenant=?1 AND (c.party_id IS NULL OR c.party_id=?2) ",
                        "AND EXISTS(SELECT 1 FROM crm_telegram_conversations p ",
                        "WHERE p.tenant=c.tenant AND p.party_id=?2 AND p.peer_user_id=c.peer_user_id) ",
                        "AND (?3 IS NULL OR c.conversation_id>?3) ",
                        "ORDER BY c.conversation_id LIMIT ?4"
                    ),
                    &[
                        JsValue::from_str(tenant),
                        JsValue::from_str(party),
                        cursor,
                        JsValue::from_f64(limit),
                    ],
                )
                .await?,
            );
        }
        if "email_draft" >= after_kind.as_str() {
            let cursor = if after_kind == "email_draft" {
                JsValue::from_str(&after_id)
            } else {
                JsValue::NULL
            };
            rows.extend(
                resource_rows(
                    db,
                    "email_draft_query",
                    concat!(
                        "SELECT 'email_draft' AS kind,d.draft_id AS id,CAST(d.version AS TEXT) AS version ",
                        "FROM crm_email_drafts d WHERE d.tenant=?1 AND d.party_id=?2 ",
                        "AND (?3 IS NULL OR d.draft_id>?3) ORDER BY d.draft_id LIMIT ?4"
                    ),
                    &[
                        JsValue::from_str(tenant),
                        JsValue::from_str(party),
                        cursor,
                        JsValue::from_f64(limit),
                    ],
                )
                .await?,
            );
        }
        if "email_observation" >= after_kind.as_str() {
            let cursor = if after_kind == "email_observation" {
                JsValue::from_str(&after_id)
            } else {
                JsValue::NULL
            };
            rows.extend(
                resource_rows(
                    db,
                    "email_observation_query",
                    concat!(
                        "SELECT 'email_observation' AS kind,o.message_key AS id,'1' AS version ",
                        "FROM crm_email_observations o WHERE o.tenant=?1 AND EXISTS(",
                        "SELECT 1 FROM crm_email_drafts d WHERE d.tenant=o.tenant ",
                        "AND d.account_id=o.account_id AND d.parent_observation_id=o.message_key ",
                        "AND d.party_id=?2) AND (?3 IS NULL OR o.message_key>?3) ",
                        "ORDER BY o.message_key LIMIT ?4"
                    ),
                    &[
                        JsValue::from_str(tenant),
                        JsValue::from_str(party),
                        cursor,
                        JsValue::from_f64(limit),
                    ],
                )
                .await?,
            );
        }
        if "message" >= after_kind.as_str() {
            let cursor = if after_kind == "message" {
                JsValue::from_str(&after_id)
            } else {
                JsValue::NULL
            };
            rows.extend(
                resource_rows(
                    db,
                    "message_query",
                    concat!(
                        "SELECT 'message' AS kind,m.message_id AS id,CAST(m.version AS TEXT) AS version ",
                        "FROM crm_telegram_messages m WHERE m.tenant=?1 AND EXISTS(",
                        "SELECT 1 FROM crm_telegram_conversations c WHERE c.tenant=m.tenant ",
                        "AND c.conversation_id=m.conversation_id AND (c.party_id IS NULL OR c.party_id=?2) ",
                        "AND EXISTS(SELECT 1 FROM crm_telegram_conversations p ",
                        "WHERE p.tenant=c.tenant AND p.party_id=?2 AND p.peer_user_id=c.peer_user_id)) ",
                        "AND (?3 IS NULL OR m.message_id>?3) ORDER BY m.message_id LIMIT ?4"
                    ),
                    &[
                        JsValue::from_str(tenant),
                        JsValue::from_str(party),
                        cursor,
                        JsValue::from_f64(limit),
                    ],
                )
                .await?,
            );
        }
        if "outbox" >= after_kind.as_str() {
            let cursor = if after_kind == "outbox" {
                JsValue::from_str(&after_id)
            } else {
                JsValue::NULL
            };
            rows.extend(
                resource_rows(
                    db,
                    "outbox_query",
                    concat!(
                        "SELECT 'outbox' AS kind,o.outbox_id AS id,CAST(o.version AS TEXT) AS version ",
                        "FROM crm_telegram_outbox o WHERE o.tenant=?1 AND EXISTS(",
                        "SELECT 1 FROM crm_telegram_conversations c WHERE c.tenant=o.tenant ",
                        "AND c.conversation_id=o.conversation_id AND (c.party_id IS NULL OR c.party_id=?2) ",
                        "AND EXISTS(SELECT 1 FROM crm_telegram_conversations p ",
                        "WHERE p.tenant=c.tenant AND p.party_id=?2 AND p.peer_user_id=c.peer_user_id)) ",
                        "AND (?3 IS NULL OR o.outbox_id>?3) ORDER BY o.outbox_id LIMIT ?4"
                    ),
                    &[
                        JsValue::from_str(tenant),
                        JsValue::from_str(party),
                        cursor,
                        JsValue::from_f64(limit),
                    ],
                )
                .await?,
            );
        }
        if "reply_permit" >= after_kind.as_str() {
            let cursor = if after_kind == "reply_permit" {
                JsValue::from_str(&after_id)
            } else {
                JsValue::NULL
            };
            rows.extend(
                resource_rows(
                    db,
                    "reply_permit_query",
                    concat!(
                        "SELECT 'reply_permit' AS kind,p.permit_id AS id,CAST(p.version AS TEXT) AS version ",
                        "FROM crm_telegram_reply_permits p WHERE p.tenant=?1 AND EXISTS(",
                        "SELECT 1 FROM crm_telegram_conversations c WHERE c.tenant=p.tenant ",
                        "AND c.conversation_id=p.conversation_id AND (c.party_id IS NULL OR c.party_id=?2) ",
                        "AND EXISTS(SELECT 1 FROM crm_telegram_conversations peer ",
                        "WHERE peer.tenant=c.tenant AND peer.party_id=?2 AND peer.peer_user_id=c.peer_user_id)) ",
                        "AND (?3 IS NULL OR p.permit_id>?3) ORDER BY p.permit_id LIMIT ?4"
                    ),
                    &[
                        JsValue::from_str(tenant),
                        JsValue::from_str(party),
                        cursor,
                        JsValue::from_f64(limit),
                    ],
                )
                .await?,
            );
        }

        rows.sort_by(|left, right| {
            left.kind
                .cmp(&right.kind)
                .then_with(|| left.id.cmp(&right.id))
        });
        let scanned_page = u64::try_from(rows.len()).map_err(|_| invalid())?;
        scanned = scanned.checked_add(scanned_page).ok_or_else(invalid)?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() <= PAGE_SIZE as usize;
        if !terminal {
            rows.truncate(PAGE_SIZE as usize);
        }
        for row in rows {
            if (row.kind.as_str(), row.id.as_str()) <= (after_kind.as_str(), after_id.as_str()) {
                return Err(invalid());
            }
            let (record_type, data_class, evidence) = match row.kind.as_str() {
                "conversation" => (
                    crm_communications::CONVERSATION_RECORD_TYPE,
                    DataClass::Personal,
                    EvidenceClass::RetainMinimizedEvidence,
                ),
                "email_draft" => (
                    crm_communications::EMAIL_DRAFT_RECORD_TYPE,
                    DataClass::SensitivePersonal,
                    EvidenceClass::DestroyableSubjectData,
                ),
                "email_observation" => (
                    crm_communications::EMAIL_OBSERVATION_RECORD_TYPE,
                    DataClass::SensitivePersonal,
                    EvidenceClass::DestroyableSubjectData,
                ),
                "message" => (
                    crm_communications::MESSAGE_RECORD_TYPE,
                    DataClass::SensitivePersonal,
                    EvidenceClass::DestroyableSubjectData,
                ),
                "outbox" => (
                    crm_communications::OUTBOX_RECORD_TYPE,
                    DataClass::SensitivePersonal,
                    EvidenceClass::DestroyableSubjectData,
                ),
                "reply_permit" => (
                    crm_communications::REPLY_PERMIT_RECORD_TYPE,
                    DataClass::Personal,
                    EvidenceClass::RetainMinimizedEvidence,
                ),
                _ => return Err(invalid()),
            };
            resources.push(
                ScopeResource::new(
                    record_type,
                    RecordId::try_new(row.id.clone()).map_err(|_| invalid())?,
                    row.version.parse::<u64>().map_err(|_| invalid())?,
                    data_class,
                    evidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_kind = row.kind;
            after_id = row.id;
        }
        if terminal {
            break;
        }
    }
    let emitted = u64::try_from(resources.len()).map_err(|_| invalid())?;
    // This is a current D1 inventory, not durable export authorization.
    // The existing Privacy owner must still finalize and approve a scope.
    let digest: [u8; 32] = Sha256::digest(
        serde_json::to_vec(&(
            "communications-scope-v1",
            tenant,
            party,
            &after_kind,
            &after_id,
            pages,
            scanned,
            emitted,
        ))
        .map_err(|_| invalid())?,
    )
    .into();
    let proof = ContributionCompletenessProof::new(true, pages, scanned, emitted, digest)
        .map_err(|_| invalid())?;
    worker::console_log!("COMMUNICATIONS_PRIVACY_INVENTORY_COMPLETE");
    Ok(ScopeInventory { resources, proof })
}
