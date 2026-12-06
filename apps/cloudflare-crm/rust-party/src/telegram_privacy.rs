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
pub(super) async fn inventory(
    db: &D1Database,
    tenant: &str,
    party: &str,
) -> Result<ScopeInventory> {
    let mut resources = Vec::new();
    let mut pages = 0u32;
    let mut after_kind = String::new();
    let mut after_id = String::new();
    let retention =
        RetentionPolicyId::try_new(crm_communications::PRIVACY_RECORD_RETENTION_POLICY_ID)
            .map_err(|_| inventory_failure("retention", None))?;
    loop {
        // One statement per page, exact stable key ordering. No message
        // ciphertext, provider username or customer content is selected.
        let statement=bind(db,
            "WITH peers AS (SELECT DISTINCT peer_user_id FROM crm_telegram_conversations WHERE tenant=? AND party_id=?),\
             conversations AS (SELECT c.* FROM crm_telegram_conversations c JOIN peers p ON p.peer_user_id=c.peer_user_id \
               WHERE c.tenant=? AND (c.party_id IS NULL OR c.party_id=?)),\
             resources AS (\
               SELECT 'conversation' AS kind,c.conversation_id AS id,c.version AS version FROM conversations c \
               UNION ALL SELECT 'message',m.message_id,m.version FROM crm_telegram_messages m JOIN conversations c ON c.tenant=m.tenant AND c.conversation_id=m.conversation_id \
               UNION ALL SELECT 'outbox',o.outbox_id,o.version FROM crm_telegram_outbox o JOIN conversations c ON c.tenant=o.tenant AND c.conversation_id=o.conversation_id \
               UNION ALL SELECT 'reply_permit',p.permit_id,p.version FROM crm_telegram_reply_permits p JOIN conversations c ON c.tenant=p.tenant AND c.conversation_id=p.conversation_id \
               UNION ALL SELECT 'email_draft',d.draft_id,d.version FROM crm_email_drafts d WHERE d.tenant=? AND d.party_id=? \
               UNION ALL SELECT DISTINCT 'email_observation',o.message_key,1 FROM crm_email_observations o \
                 JOIN crm_email_drafts d ON d.tenant=o.tenant AND d.account_id=o.account_id AND d.parent_observation_id=o.message_key \
                 WHERE d.tenant=? AND d.party_id=?) \
             SELECT kind,id,CAST(version AS TEXT) AS version FROM resources \
             WHERE kind>? OR (kind=? AND id>?) ORDER BY kind,id LIMIT ?",
            &[JsValue::from_str(tenant),JsValue::from_str(party),JsValue::from_str(tenant),JsValue::from_str(party),
              JsValue::from_str(tenant),JsValue::from_str(party),
              JsValue::from_str(tenant),JsValue::from_str(party),
              JsValue::from_str(&after_kind),JsValue::from_str(&after_kind),JsValue::from_str(&after_id),
              JsValue::from_f64(f64::from(PAGE_SIZE))])
            .map_err(|error| inventory_failure("bind", Some(&error)))?;
        let response = statement
            .all()
            .await
            .map_err(|error| inventory_failure("query", Some(&error)))?;
        let rows = response
            .results::<ResourceRow>()
            .map_err(|error| inventory_failure("decode", Some(&error)))?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < PAGE_SIZE as usize;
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
    let count = u64::try_from(resources.len()).map_err(|_| invalid())?;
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
            count,
        ))
        .map_err(|_| invalid())?,
    )
    .into();
    let proof = ContributionCompletenessProof::new(true, pages, count, count, digest)
        .map_err(|_| invalid())?;
    worker::console_log!("COMMUNICATIONS_PRIVACY_INVENTORY_COMPLETE");
    Ok(ScopeInventory { resources, proof })
}
