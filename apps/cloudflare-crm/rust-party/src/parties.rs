//! Original crm-parties HTTP/D1 adapter. Business invariants belong only to
//! the existing crm-parties crate; this file owns transport/persistence only.
use super::{access, bind, now_nanos};
use crm_parties::{
    CreateParty, Party, PartyId, PartyKind, UpdateParty, decode_party_state, encode_party_state,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Deserialize)]
struct Stored {
    state: String,
}
#[derive(Deserialize)]
struct StoredVersioned {
    state: String,
    version: i64,
}
#[derive(Deserialize)]
pub(super) struct ImportSource {
    pub(super) id: String,
    pub(super) display_name: String,
}
#[derive(Deserialize)]
struct ImportSourceRecord {
    id: String,
    display_name: String,
    normalized_name: String,
}
#[derive(Deserialize)]
struct SourceIdentityRecord {
    party_id: String,
}
#[derive(Deserialize)]
struct ImportSourceReceiptRecord {
    source_id: String,
    request_id: String,
}
pub(super) struct SourceImportRow {
    pub(super) party_id: String,
    pub(super) kind: PartyKind,
    pub(super) display_name: String,
    pub(super) row_key: String,
    pub(super) external_id_sha256: String,
    pub(super) expected_version: Option<i64>,
}

#[derive(Clone, Copy)]
pub(super) struct SourceImportProof<'a> {
    pub(super) source_hash: &'a str,
    pub(super) preview_fingerprint: &'a str,
}
use super::d1_write::Receipt;
#[derive(Serialize, Deserialize)]
struct PartyRow {
    id: String,
    state: String,
}

fn digest(kind: &str, id: &str, name: &str, version: i64) -> String {
    let bytes = serde_json::to_vec(&json!([kind, id, name, version])).expect("static JSON");
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) async fn stored(db: &D1Database, tenant: &str, id: &str) -> Result<Option<Party>> {
    let row = bind(
        db,
        "SELECT state FROM crm_party_records WHERE tenant = ? AND id = ?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Stored>(None)
    .await?;
    row.map(|r| {
        decode_party_state(r.state.as_bytes()).map_err(|e| worker::Error::RustError(e.code))
    })
    .transpose()
}

// Privacy minimization retains exact original commit identity without the
// historical name. All consumers of Party receipts use this same decoder.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MinimizedPartyReceipt {
    receipt_kind: String,
    party_id: String,
    kind: String,
    version: i64,
}

pub(super) struct PartyReceiptSnapshot {
    pub(super) id: String,
    pub(super) kind: PartyKind,
    pub(super) version: i64,
    pub(super) display_name: Option<String>,
}

pub(super) fn receipt_snapshot(state: &str) -> Result<PartyReceiptSnapshot> {
    if let Ok(receipt) = serde_json::from_str::<MinimizedPartyReceipt>(state) {
        let invalid = || worker::Error::RustError("PARTY_PRIVACY_RECEIPT_INVALID".into());
        if receipt.receipt_kind != "privacy_minimized_v1"
            || receipt.version <= 0
            || PartyId::try_new(receipt.party_id.clone()).is_err()
        {
            return Err(invalid());
        }
        let kind = match receipt.kind.as_str() {
            "person" => PartyKind::Person,
            "organization" => PartyKind::Organization,
            _ => return Err(invalid()),
        };
        return Ok(PartyReceiptSnapshot {
            id: receipt.party_id,
            kind,
            version: receipt.version,
            display_name: None,
        });
    }
    let party = decode_party_state(state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(PartyReceiptSnapshot {
        id: party.party_id().as_str().to_owned(),
        kind: party.kind(),
        version: party.version(),
        display_name: Some(party.display_name().to_owned()),
    })
}

pub(super) fn receipt_identity(state: &str) -> Result<(String, i64)> {
    let saved = receipt_snapshot(state)?;
    Ok((saved.id, saved.version))
}

pub(super) async fn privacy_minimized(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<bool> {
    #[derive(Deserialize)]
    struct Evidence {
        version: i64,
    }
    let row = bind(
        db,
        "SELECT CAST(json_extract(party_state,'$.result_version') AS INTEGER) AS version
         FROM crm_privacy_case_completions WHERE tenant=? AND party_state IS NOT NULL
          AND json_extract(party_state,'$.party_id')=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<Evidence>(None)
    .await?;
    Ok(row.is_some_and(|evidence| evidence.version > 0))
}

// Prepare the original domain transition; the exact guarded D1 completion
// transaction commits it with the original owner receipt and audit.
pub(super) fn prepare_privacy_minimization(
    mut party: Party,
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    key: &str,
    at: i64,
) -> Result<Value> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    let invalid = || worker::Error::RustError("PARTY_PRIVACY_MINIMIZATION_INVALID".into());
    let source_version = party.version();
    if party.kind() != PartyKind::Person
        || party.party_id().as_str() != attempt.resource_id().as_str()
        || u64::try_from(source_version).ok() != Some(attempt.resource_version())
        || attempt.owner_module_id().as_str() != crm_parties::MODULE_ID
        || attempt.resource_type() != "crm.parties.party"
        || attempt.action_code() != "anonymize"
    {
        return Err(invalid());
    }
    let suffix = format!("{:x}", Sha256::digest(attempt.item_digest()));
    let mut name = format!("minimized person {}", &suffix[..24]);
    if name == party.display_name() {
        name.push_str("-v");
    }
    party
        .apply_update(UpdateParty {
            expected_version: source_version,
            display_name: name,
            occurred_at_unix_nanos: at,
        })
        .map_err(|error| worker::Error::RustError(error.code))?;
    let state = String::from_utf8(
        encode_party_state(&party).map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    let outcome =
        PrivacyOwnerActionOutcome::record(attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|error| worker::Error::RustError(error.code))?;
    let attempt_state = String::from_utf8(
        encode_owner_action_attempt_state(attempt)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    let outcome_state = String::from_utf8(
        encode_owner_action_outcome_state(&outcome)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    Ok(json!({
        "party_id": party.party_id().as_str(),
        "source_version": source_version,
        "result_version": party.version(),
        "state": state,
        "search_name": crm_core_contracts::nfc_text_key(party.display_name()),
        "attempt_state": attempt_state,
        "outcome_state": outcome_state,
        "idem_key": key,
        "idem_digest": digest("privacy-minimize", party.party_id().as_str(), party.display_name(), source_version)
    }))
}

/// Original Party payload read at the approved disclosure boundary.
pub(super) fn prepare_approved_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: u64,
) -> Result<worker::d1::D1PreparedStatement> {
    bind(
        db,
        "SELECT p.state FROM crm_party_records p
         JOIN crm_privacy_approved_party_export_target v
           ON v.tenant=p.tenant AND v.party_id=p.id AND v.party_resource_version=p.version
         WHERE p.tenant=? AND v.case_id=? AND v.case_version=?
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=p.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&case_version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
}

pub(super) fn decode_approved_disclosure(result: &worker::D1Result) -> Result<Vec<Party>> {
    result
        .results::<Stored>()?
        .into_iter()
        .map(|row| {
            decode_party_state(row.state.as_bytes())
                .map_err(|error| worker::Error::RustError(error.code))
        })
        .collect()
}

pub(super) async fn stored_versioned(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<(Party, i64)>> {
    let row = bind(
        db,
        "SELECT state,version FROM crm_party_records WHERE tenant = ? AND id = ?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<StoredVersioned>(None)
    .await?;
    row.map(|row| {
        decode_party_state(row.state.as_bytes())
            .map(|party| (party, row.version))
            .map_err(|error| worker::Error::RustError(error.code))
    })
    .transpose()
}

pub(super) async fn list_import_sources(
    db: &D1Database,
    tenant: &str,
) -> Result<Vec<ImportSource>> {
    bind(
        db,
        "SELECT id,display_name FROM crm_party_import_sources WHERE tenant=? ORDER BY normalized_name,id",
        &[JsValue::from_str(tenant)],
    )?
    .all()
    .await?
    .results::<ImportSource>()
}

async fn import_source_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<ImportSourceReceiptRecord>> {
    bind(
        db,
        "SELECT source_id,request_id FROM crm_party_import_source_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<ImportSourceReceiptRecord>(None)
    .await
}

async fn import_source_by_id(
    db: &D1Database,
    tenant: &str,
    source_id: &str,
) -> Result<Option<ImportSource>> {
    bind(
        db,
        "SELECT id,display_name FROM crm_party_import_sources WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(source_id)],
    )?
    .first::<ImportSource>(None)
    .await
}

pub(super) async fn register_import_source(
    db: &D1Database,
    actor: &access::Actor,
    source_id: &str,
    display_name: &str,
    normalized_name: &str,
    operation_key: &str,
    trace: &str,
) -> Result<std::result::Result<(ImportSource, ImportSaved), MutationFailure>> {
    let tenant = &actor.tenant;
    if !(8..=120).contains(&operation_key.len()) {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_PRECONDITION_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }

    if let Some(old) = import_source_receipt(db, tenant, operation_key).await? {
        if old.source_id != source_id {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let source = import_source_by_id(db, tenant, source_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CSV source receipt target missing".into()))?;
        return Ok(Ok((
            source,
            ImportSaved {
                created: 0,
                replayed: 1,
                operation_replayed: true,
                original_request_id: old.request_id,
            },
        )));
    }

    if let Some(existing) = bind(
        db,
        "SELECT id,display_name,normalized_name FROM crm_party_import_sources WHERE tenant=? AND normalized_name=?",
        &[JsValue::from_str(tenant), JsValue::from_str(normalized_name)],
    )?
    .first::<ImportSourceRecord>(None)
    .await?
        && (existing.id != source_id || existing.normalized_name != normalized_name)
    {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_SOURCE_IDENTITY_MISMATCH",
            ErrorCode::Aborted,
        )));
    }
    if let Some(existing) = bind(
        db,
        "SELECT id,display_name,normalized_name FROM crm_party_import_sources WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(source_id)],
    )?
    .first::<ImportSourceRecord>(None)
    .await?
        && existing.normalized_name != normalized_name
    {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_SOURCE_IDENTITY_MISMATCH",
            ErrorCode::Aborted,
        )));
    }

    let statements = vec![
        bind(
            db,
            "INSERT OR IGNORE INTO crm_party_import_sources(tenant,id,display_name,normalized_name,created_by,request_id) VALUES(?,?,?,?,?,?)",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(source_id),
                JsValue::from_str(display_name),
                JsValue::from_str(normalized_name),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(trace),
            ],
        )?,
        bind(
            db,
            "INSERT INTO crm_party_import_source_receipts(tenant,key,source_id,request_id) VALUES(?,?,?,?)",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(operation_key),
                JsValue::from_str(source_id),
                JsValue::from_str(trace),
            ],
        )?,
    ];
    let statement_count = statements.len();
    let acknowledged = db.batch(statements).await.is_ok_and(|results| {
        results.len() == statement_count && results.iter().all(|result| result.success())
    });
    if !acknowledged {
        let old = match super::d1_write::require_receipt(
            import_source_receipt(db, tenant, operation_key),
            "IMPORT_SOURCE_REGISTER_UNCONFIRMED",
        )
        .await
        {
            Ok(old) => old,
            Err(failure) => return Ok(Err(failure)),
        };
        if old.source_id != source_id {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let source = import_source_by_id(db, tenant, source_id)
            .await?
            .ok_or_else(|| worker::Error::RustError("CSV source receipt target missing".into()))?;
        return Ok(Ok((
            source,
            ImportSaved {
                created: 0,
                replayed: 1,
                operation_replayed: true,
                original_request_id: old.request_id,
            },
        )));
    }

    let inserted = bind(
        db,
        "SELECT id,display_name,normalized_name FROM crm_party_import_sources WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(source_id)],
    )?
    .first::<ImportSourceRecord>(None)
    .await?
    .ok_or_else(|| worker::Error::RustError("CSV source registration readback failed".into()))?;
    if inserted.normalized_name != normalized_name {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_SOURCE_IDENTITY_MISMATCH",
            ErrorCode::Aborted,
        )));
    }
    let receipt = import_source_receipt(db, tenant, operation_key)
        .await?
        .ok_or_else(|| worker::Error::RustError("CSV source receipt readback failed".into()))?;
    if receipt.source_id != source_id {
        return Ok(Err(MutationFailure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    Ok(Ok((
        ImportSource {
            id: inserted.id,
            display_name: inserted.display_name,
        },
        ImportSaved {
            created: 0,
            replayed: 0,
            operation_replayed: false,
            original_request_id: receipt.request_id,
        },
    )))
}

pub(super) async fn import_source_exists(
    db: &D1Database,
    tenant: &str,
    source_id: &str,
) -> Result<bool> {
    #[derive(Deserialize)]
    struct Exists {
        present: i64,
    }
    Ok(bind(
        db,
        "SELECT 1 AS present FROM crm_party_import_sources WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(source_id)],
    )?
    .first::<Exists>(None)
    .await?
    .is_some())
}

pub(super) async fn source_identity(
    db: &D1Database,
    tenant: &str,
    source_id: &str,
    external_id_sha256: &str,
) -> Result<Option<String>> {
    bind(
        db,
        "SELECT party_id FROM crm_party_source_identities WHERE tenant=? AND source_id=? AND external_id_sha256=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(source_id),
            JsValue::from_str(external_id_sha256),
        ],
    )?
    .first::<SourceIdentityRecord>(None)
    .await
    .map(|record| record.map(|record| record.party_id))
}
/// Resolve only exact registered source identifiers, without returning
/// raw identifiers or inferring identity from a proposed name.
pub(super) async fn source_identities_for_privacy(
    db: &D1Database,
    tenant: &str,
    source_id: &str,
    digests: &[String],
) -> Result<std::collections::BTreeMap<String, String>> {
    #[derive(Deserialize)]
    struct IdentityRow {
        external_id_sha256: String,
        party_id: String,
    }
    let invalid = || worker::Error::RustError("PARTY_PRIVACY_SOURCE_IDENTITY_INVALID".into());
    let mut identities = std::collections::BTreeMap::new();
    for page in digests.chunks(100) {
        let input = serde_json::to_string(page).map_err(|_| invalid())?;
        let rows = bind(
            db,
            "SELECT external_id_sha256,party_id FROM crm_party_source_identities
             WHERE tenant=? AND source_id=?
             AND external_id_sha256 IN (SELECT value FROM json_each(?))
             ORDER BY external_id_sha256",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(source_id),
                JsValue::from_str(&input),
            ],
        )?
        .all()
        .await?
        .results::<IdentityRow>()?;
        for row in rows {
            if !page.contains(&row.external_id_sha256)
                || row.party_id.is_empty()
                || identities
                    .insert(row.external_id_sha256, row.party_id)
                    .is_some()
            {
                return Err(invalid());
            }
        }
    }
    Ok(identities)
}

/// Only this Party adapter persists Party creation, including CSV import.
/// D1 batch is atomic: all Party states, receipts and audits or none.
pub(super) async fn import_receipt_matches(
    db: &D1Database,
    tenant: &str,
    key: &str,
    id: &str,
    kind: PartyKind,
    name: &str,
) -> Result<bool> {
    let Some(old) = previous(db, tenant, key).await? else {
        return Ok(false);
    };
    if old.digest != digest("create", id, name, 0) {
        return Ok(false);
    }
    let party = receipt_snapshot(&old.state)?;
    Ok(party.id == id && party.kind == kind)
}

pub(super) struct ImportSaved {
    pub(super) created: usize,
    pub(super) replayed: usize,
    pub(super) operation_replayed: bool,
    pub(super) original_request_id: String,
}
#[derive(Deserialize)]
pub(super) struct ImportReceipt {
    pub(super) source_sha256: String,
    pub(super) row_count: usize,
    pub(super) request_id: String,
    pub(super) source_id: Option<String>,
    pub(super) preview_fingerprint: Option<String>,
}
pub(super) async fn import_operation(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<ImportReceipt>> {
    bind(
        db,
        "SELECT source_sha256,row_count,request_id,source_id,preview_fingerprint FROM crm_party_import_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<ImportReceipt>(None)
    .await
}
pub(super) async fn import_batch(
    db: &D1Database,
    actor: &access::Actor,
    rows: Vec<(String, PartyKind, String, String)>,
    operation_key: &str,
    source_hash: &str,
    trace: &str,
) -> Result<std::result::Result<ImportSaved, MutationFailure>> {
    let tenant = &actor.tenant;
    if !(8..=120).contains(&operation_key.len()) || rows.is_empty() {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_PRECONDITION_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let replay = |old: ImportReceipt| {
        if old.source_sha256 != source_hash
            || old.row_count != rows.len()
            || old.source_id.is_some()
            || old.preview_fingerprint.is_some()
        {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(ImportSaved {
            created: 0,
            replayed: old.row_count,
            operation_replayed: true,
            original_request_id: old.request_id,
        }))
    };
    if let Some(old) = import_operation(db, tenant, operation_key).await? {
        return replay(old);
    }
    let mut statements = Vec::with_capacity(rows.len() + 1);
    let mut ids = BTreeSet::new();
    let mut receipts = 0;
    for (id, kind, name, key) in &rows {
        if !ids.insert(id.clone()) {
            return Ok(Err(MutationFailure::domain(
                "IMPORT_DUPLICATE_TARGET_ID",
                ErrorCode::InvalidArgument,
            )));
        }
        let hash = digest("create", id, name, 0);
        let current = stored(db, tenant, id).await;
        if let Some(old) = previous(db, tenant, key).await? {
            if old.digest != hash {
                return Ok(Err(MutationFailure::domain(
                    "IDEMPOTENCY_CONFLICT",
                    ErrorCode::Aborted,
                )));
            }
            let party = receipt_snapshot(&old.state)?;
            if party.id != *id || party.kind != *kind {
                return Ok(Err(MutationFailure::domain(
                    "IMPORT_RECEIPT_ID_CONFLICT",
                    ErrorCode::Aborted,
                )));
            }
            receipts += 1;
            continue;
        }
        if current?.is_some() {
            return Ok(Err(MutationFailure::domain(
                "IMPORT_TARGET_PARTY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let party = Party::create(CreateParty {
            party_id: PartyId::try_new(id.clone()).map_err(|e| worker::Error::RustError(e.code))?,
            kind: *kind,
            display_name: name.clone(),
            occurred_at_unix_nanos: now_nanos(),
        })
        .map_err(|e| worker::Error::RustError(e.code))?;
        let state = String::from_utf8(
            encode_party_state(&party).map_err(|e| worker::Error::RustError(e.code))?,
        )
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
        statements.push(bind(db,
            "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?)",
            &[JsValue::from_str(tenant),JsValue::from_str(id),
              JsValue::from_str(&state),JsValue::from_f64(1.0),
              JsValue::from_str(key),JsValue::from_str(&hash),
              JsValue::from_str(trace),JsValue::from_str(&actor.identity),JsValue::from_str(&crm_core_contracts::nfc_text_key(party.display_name()))])?);
    }
    if receipts > 0 && receipts != rows.len() {
        if let Some(old) = import_operation(db, tenant, operation_key).await? {
            return replay(old);
        }
        return Ok(Err(MutationFailure::domain(
            "IMPORT_PARTIAL_REPLAY_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    // Operation-key receipt and all original Party writes commit in one D1 batch.
    // The UNIQUE(tenant,key) constraint also serializes concurrent retry attempts.
    statements.push(bind(db,
        "INSERT INTO crm_party_import_receipts(tenant,key,source_sha256,row_count,request_id) VALUES(?,?,?,?,?)",
        &[JsValue::from_str(tenant),JsValue::from_str(operation_key),
          JsValue::from_str(source_hash),JsValue::from_f64(rows.len() as f64),
          JsValue::from_str(trace)])?);
    let statement_count = statements.len();
    let acknowledged = db.batch(statements).await.is_ok_and(|results| {
        results.len() == statement_count && results.iter().all(|result| result.success())
    });
    if !acknowledged {
        let old = match super::d1_write::require_receipt(
            import_operation(db, tenant, operation_key),
            "IMPORT_WRITE_UNCONFIRMED",
        )
        .await
        {
            Ok(old) => old,
            Err(failure) => return Ok(Err(failure)),
        };
        return replay(old);
    }
    Ok(Ok(ImportSaved {
        created: rows.len() - receipts,
        replayed: receipts,
        operation_replayed: receipts > 0,
        original_request_id: trace.to_owned(),
    }))
}

pub(super) async fn import_source_batch(
    db: &D1Database,
    actor: &access::Actor,
    source_id: &str,
    rows: Vec<SourceImportRow>,
    operation_key: &str,
    proof: SourceImportProof<'_>,
    trace: &str,
) -> Result<std::result::Result<ImportSaved, MutationFailure>> {
    let tenant = &actor.tenant;
    if !(8..=120).contains(&operation_key.len()) || rows.is_empty() {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_PRECONDITION_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let replay = |old: ImportReceipt| {
        if old.source_sha256 != proof.source_hash
            || old.row_count != rows.len()
            || old.source_id.as_deref() != Some(source_id)
            || old.preview_fingerprint.as_deref() != Some(proof.preview_fingerprint)
        {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(ImportSaved {
            created: 0,
            replayed: old.row_count,
            operation_replayed: true,
            original_request_id: old.request_id,
        }))
    };
    if let Some(old) = import_operation(db, tenant, operation_key).await? {
        return replay(old);
    }
    if !import_source_exists(db, tenant, source_id).await? {
        return Ok(Err(MutationFailure::domain(
            "IMPORT_SOURCE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    }

    let mut statements = Vec::with_capacity(rows.len() * 3 + 2);
    let mut observations = Vec::with_capacity(rows.len() * 2);
    let mut party_ids = BTreeSet::new();
    let mut external_ids = BTreeSet::new();
    let mut created = 0;
    let mut replayed = 0;
    for row in &rows {
        if !party_ids.insert(row.party_id.clone())
            || !external_ids.insert(row.external_id_sha256.clone())
        {
            return Ok(Err(MutationFailure::domain(
                "IMPORT_DUPLICATE_OR_EMPTY_SOURCE_ID",
                ErrorCode::InvalidArgument,
            )));
        }
        if super::customer_privacy::active_processing_restriction(db, tenant, &row.party_id).await?
        {
            return Ok(Err(MutationFailure::domain(
                "PRIVACY_PROCESSING_RESTRICTED",
                ErrorCode::FailedPrecondition,
            )));
        }
        let mapped = source_identity(db, tenant, source_id, &row.external_id_sha256).await?;
        let observed = if let Some(mapped_party_id) = mapped {
            let Some(expected_version) = row.expected_version else {
                return Ok(Err(MutationFailure::domain(
                    "IMPORT_PREVIEW_STALE",
                    ErrorCode::Aborted,
                )));
            };
            if mapped_party_id != row.party_id {
                return Ok(Err(MutationFailure::domain(
                    "IMPORT_PREVIEW_STALE",
                    ErrorCode::Aborted,
                )));
            }
            let Some((party, current_version)) =
                stored_versioned(db, tenant, &row.party_id).await?
            else {
                return Ok(Err(MutationFailure::domain(
                    "IMPORT_SOURCE_IDENTITY_TARGET_MISSING",
                    ErrorCode::Aborted,
                )));
            };
            if current_version != expected_version
                || party.kind() != row.kind
                || party.display_name() != row.display_name
            {
                return Ok(Err(MutationFailure::domain(
                    "IMPORT_PREVIEW_STALE",
                    ErrorCode::Aborted,
                )));
            }
            // The migration trigger turns this no-op CAS into a transactional
            // version guard. A Party update after preview aborts the whole batch.
            statements.push(bind(
                db,
                "UPDATE crm_party_source_identities SET party_version=? WHERE tenant=? AND source_id=? AND external_id_sha256=? AND party_id=?",
                &[
                    JsValue::from_f64(expected_version as f64),
                    JsValue::from_str(tenant),
                    JsValue::from_str(source_id),
                    JsValue::from_str(&row.external_id_sha256),
                    JsValue::from_str(&row.party_id),
                ],
            )?);
            replayed += 1;
            (
                expected_version,
                party.display_name().to_owned(),
                "matched_source_value",
            )
        } else {
            if row.expected_version.is_some()
                || stored_versioned(db, tenant, &row.party_id).await?.is_some()
            {
                return Ok(Err(MutationFailure::domain(
                    "IMPORT_PREVIEW_STALE",
                    ErrorCode::Aborted,
                )));
            }
            let hash = digest("create", &row.party_id, &row.display_name, 0);
            let party = Party::create(CreateParty {
                party_id: PartyId::try_new(row.party_id.clone())
                    .map_err(|error| worker::Error::RustError(error.code))?,
                kind: row.kind,
                display_name: row.display_name.clone(),
                occurred_at_unix_nanos: now_nanos(),
            })
            .map_err(|error| worker::Error::RustError(error.code))?;
            let state = String::from_utf8(
                encode_party_state(&party).map_err(|error| worker::Error::RustError(error.code))?,
            )
            .map_err(|error| worker::Error::RustError(error.to_string()))?;
            statements.push(bind(
                db,
                "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?)",
                &[
                    JsValue::from_str(tenant),
                    JsValue::from_str(&row.party_id),
                    JsValue::from_str(&state),
                    JsValue::from_f64(1.0),
                    JsValue::from_str(&row.row_key),
                    JsValue::from_str(&hash),
                    JsValue::from_str(trace),
                    JsValue::from_str(&actor.identity),
                    JsValue::from_str(&crm_core_contracts::nfc_text_key(party.display_name())),
                ],
            )?);
            statements.push(bind(
                db,
                "INSERT INTO crm_party_source_identities(tenant,source_id,external_id_sha256,party_id,party_version,request_id,actor) VALUES(?,?,?,?,?,?,?)",
                &[
                    JsValue::from_str(tenant),
                    JsValue::from_str(source_id),
                    JsValue::from_str(&row.external_id_sha256),
                    JsValue::from_str(&row.party_id),
                    JsValue::from_f64(1.0),
                    JsValue::from_str(trace),
                    JsValue::from_str(&actor.identity),
                ],
            )?);
            created += 1;
            (
                party.version(),
                party.display_name().to_owned(),
                "created_from_source",
            )
        };
        let (observed_version, observed_name, observation_kind) = observed;
        for (field_path, value) in [
            ("display_name", observed_name.as_str()),
            ("kind", party_kind_key(row.kind)),
        ] {
            let value_digest = format!("{:x}", Sha256::digest(value.as_bytes()));
            observations.push(bind(
                db,
                "INSERT INTO crm_party_source_field_observations(tenant,operation_key,source_id,external_id_sha256,party_id,party_version,field_path,value_sha256,observation_kind) VALUES(?,?,?,?,?,?,?,?,?)",
                &[
                    JsValue::from_str(tenant),
                    JsValue::from_str(operation_key),
                    JsValue::from_str(source_id),
                    JsValue::from_str(&row.external_id_sha256),
                    JsValue::from_str(&row.party_id),
                    JsValue::from_f64(observed_version as f64),
                    JsValue::from_str(field_path),
                    JsValue::from_str(&value_digest),
                    JsValue::from_str(observation_kind),
                ],
            )?);
        }
    }
    statements.push(bind(
        db,
        "INSERT INTO crm_party_import_receipts(tenant,key,source_sha256,row_count,request_id,source_id,preview_fingerprint) VALUES(?,?,?,?,?,?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(operation_key),
            JsValue::from_str(proof.source_hash),
            JsValue::from_f64(rows.len() as f64),
            JsValue::from_str(trace),
            JsValue::from_str(source_id),
            JsValue::from_str(proof.preview_fingerprint),
        ],
    )?);
    // The immutable field observation references the receipt inserted above.
    // Any failure rolls back Party, binding, receipt, evidence and audit together.
    statements.extend(observations);
    // The operation itself is auditable even when every external ID already
    // maps to an unchanged Party and no identity-binding trigger fires.
    statements.push(bind(
        db,
        "INSERT INTO crm_audit(id,tenant_id,action,subject_id,created_at,request_id,actor) VALUES(lower(hex(randomblob(16))),?,'customer_data.csv_import.apply',?,datetime('now'),?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(source_id),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
        ],
    )?);
    let statement_count = statements.len();
    let acknowledged = db.batch(statements).await.is_ok_and(|results| {
        results.len() == statement_count && results.iter().all(|result| result.success())
    });
    if !acknowledged {
        let old = match super::d1_write::require_receipt(
            import_operation(db, tenant, operation_key),
            "IMPORT_WRITE_UNCONFIRMED",
        )
        .await
        {
            Ok(old) => old,
            Err(failure) => return Ok(Err(failure)),
        };
        return replay(old);
    }
    Ok(Ok(ImportSaved {
        created,
        replayed,
        operation_replayed: false,
        original_request_id: trace.to_owned(),
    }))
}

async fn previous(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_party_receipts WHERE tenant = ? AND key = ?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}

// The ONLY Party persistence implementation. Both the historical (blocked)
// HTTP call and the generated Connect service use these original Rust owner
// commands. Do not add another Party aggregate or duplicate D1 writes.
pub(super) struct MutationOutcome {
    pub(super) party: Party,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}
pub(super) use super::d1_write::OwnerFailure as MutationFailure;
use connectrpc::ErrorCode;
pub(super) async fn create_typed(
    db: &D1Database,
    actor: &access::Actor,
    id: String,
    kind: PartyKind,
    name: String,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<MutationOutcome, MutationFailure>> {
    let tenant = &actor.tenant;
    if key.starts_with("customer-enrichment-apply-") || !(8..=120).contains(&key.len()) {
        return Ok(Err(MutationFailure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = digest("create", &id, &name, 0);
    let replay = |old: Receipt| {
        if old.digest != hash {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let identity = receipt_snapshot(&old.state)?;
        if identity.id != id || identity.kind != kind {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        if identity.display_name.is_none() {
            return Ok(Err(MutationFailure::domain(
                "PARTIES_RECEIPT_MINIMIZED",
                ErrorCode::Aborted,
            )));
        }
        let party = decode_party_state(old.state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))?;
        Ok(Ok(MutationOutcome {
            party,
            replayed: true,
            original_request_id: old.original_request_id,
        }))
    };
    if let Some(old) = previous(db, tenant, key).await? {
        return replay(old);
    }
    let id = match PartyId::try_new(id.clone()) {
        Ok(value) => value,
        Err(_) => {
            return Ok(Err(MutationFailure::domain(
                "PARTIES_PARTY_ID_INVALID",
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let party = match Party::create(CreateParty {
        party_id: id,
        kind,
        display_name: name,
        occurred_at_unix_nanos: now_nanos(),
    }) {
        Ok(value) => value,
        Err(e) => {
            return Ok(Err(MutationFailure::domain(
                e.code,
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let state = String::from_utf8(
        encode_party_state(&party).map_err(|e| worker::Error::RustError(e.code))?,
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))?;
    // Existing D1 triggers write the audit and idempotency receipt atomically.
    let result = bind(db,
        "INSERT INTO crm_party_records(tenant,id,state,version,idem_key,idem_digest,request_id,actor,search_name) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &[JsValue::from_str(tenant), JsValue::from_str(party.party_id().as_str()),
          JsValue::from_str(&state), JsValue::from_f64(1.0),
          JsValue::from_str(key), JsValue::from_str(&hash),
          JsValue::from_str(request_id), JsValue::from_str(&actor.identity), JsValue::from_str(&crm_core_contracts::nfc_text_key(party.display_name()))])?.run().await;
    match super::d1_write::confirm(
        result,
        previous(db, tenant, key),
        "PARTIES_PARTY_CREATE_CONFLICT",
        "PARTIES_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return replay(saved),
        Err(failure) => return Ok(Err(MutationFailure::Write(failure))),
    }
    Ok(Ok(MutationOutcome {
        party,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    }))
}
pub(super) async fn update_typed(
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
    name: String,
    expected_version: i64,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<MutationOutcome, MutationFailure>> {
    let tenant = &actor.tenant;
    if key.starts_with("customer-enrichment-apply-") || !(8..=120).contains(&key.len()) {
        return Ok(Err(MutationFailure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = digest("update", id, &name, expected_version);
    let replay = |old: Receipt| {
        if old.digest != hash {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let identity = receipt_snapshot(&old.state)?;
        if identity.id != id {
            return Ok(Err(MutationFailure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        if identity.display_name.is_none() {
            return Ok(Err(MutationFailure::domain(
                "PARTIES_RECEIPT_MINIMIZED",
                ErrorCode::Aborted,
            )));
        }
        let party = decode_party_state(old.state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))?;
        Ok(Ok(MutationOutcome {
            party,
            replayed: true,
            original_request_id: old.original_request_id,
        }))
    };
    let current = stored(db, tenant, id).await;
    if let Some(old) = previous(db, tenant, key).await? {
        return replay(old);
    }
    let Some(party) = current? else {
        return Ok(Err(MutationFailure::domain(
            "NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if privacy_minimized(db, tenant, id).await? {
        return Ok(Err(MutationFailure::domain(
            "PARTIES_PRIVACY_MINIMIZED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let (party, statement) = match prepare_update(
        db,
        actor,
        party,
        id,
        name,
        expected_version,
        key,
        &hash,
        request_id,
    )? {
        Ok(prepared) => prepared,
        Err(failure) => return Ok(Err(failure)),
    };
    let result = statement.run().await;
    match super::d1_write::confirm(
        result,
        previous(db, tenant, key),
        "PARTIES_PARTY_VERSION_CONFLICT",
        "PARTIES_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return replay(saved),
        Err(failure) => return Ok(Err(MutationFailure::Write(failure))),
    }
    Ok(Ok(MutationOutcome {
        party,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    }))
}
// The original Party owner prepares exactly the same domain mutation for its
// public command and the atomic Enrichment owner capability.
#[allow(clippy::too_many_arguments)]
fn prepare_update(
    db: &D1Database,
    actor: &access::Actor,
    mut party: Party,
    id: &str,
    name: String,
    expected_version: i64,
    key: &str,
    hash: &str,
    request_id: &str,
) -> Result<std::result::Result<(Party, worker::d1::D1PreparedStatement), MutationFailure>> {
    let tenant = &actor.tenant;
    if let Err(e) = party.apply_update(UpdateParty {
        expected_version,
        display_name: name,
        occurred_at_unix_nanos: now_nanos(),
    }) {
        let status = if e.code == "PARTIES_PARTY_VERSION_CONFLICT" {
            ErrorCode::Aborted
        } else {
            ErrorCode::InvalidArgument
        };
        return Ok(Err(MutationFailure::domain(e.code, status)));
    }
    let state = String::from_utf8(
        encode_party_state(&party).map_err(|e| worker::Error::RustError(e.code))?,
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let statement = bind(
        db,
        "UPDATE crm_party_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=?,search_name=? WHERE tenant=? AND id=? AND version=?",
        &[
            JsValue::from_str(&state),
            JsValue::from_f64(party.version() as f64),
            JsValue::from_str(key),
            JsValue::from_str(hash),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&crm_core_contracts::nfc_text_key(party.display_name())),
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_f64(expected_version as f64),
        ],
    )?;
    Ok(Ok((party, statement)))
}

// The last statement is the original Enrichment owner's guarded commit row.
// Its failure aborts the Party update, original receipt and both audit entries.
pub(super) async fn commit_enrichment_application(
    db: &D1Database,
    actor: &access::Actor,
    command: &crm_customer_enrichment::PartyDisplayNameApplicationRequest,
    trace: &str,
    completion: worker::d1::D1PreparedStatement,
) -> Result<std::result::Result<(), MutationFailure>> {
    if command.tenant_id.as_str() != actor.tenant
        || command.actor_id.as_str() != actor.identity
        || actor.role != "admin"
        || !command
            .target_idempotency_key
            .starts_with("customer-enrichment-apply-")
    {
        return Ok(Err(MutationFailure::domain(
            "ENRICHMENT_APPLICATION_OWNER_AUTHORITY_INVALID",
            ErrorCode::PermissionDenied,
        )));
    }
    let id = command.party_id.as_str();
    let Some(party) = stored(db, &actor.tenant, id).await? else {
        return Ok(Err(MutationFailure::domain(
            "NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let hash = digest(
        "update",
        id,
        &command.reviewed_display_name,
        command.expected_party_resource_version,
    );
    let (_, statement) = match prepare_update(
        db,
        actor,
        party,
        id,
        command.reviewed_display_name.clone(),
        command.expected_party_resource_version,
        &command.target_idempotency_key,
        &hash,
        trace,
    )? {
        Ok(prepared) => prepared,
        Err(failure) => return Ok(Err(failure)),
    };
    // Acknowledgement is not proof: the caller always reads the exact
    // Enrichment commit row after this batch, including an unknown outcome.
    let _ = db.batch(vec![statement, completion]).await;
    Ok(Ok(()))
}

pub(super) async fn list_page_typed(
    db: &D1Database,
    tenant: &str,
    after: &str,
    page_size: usize,
    kind: Option<PartyKind>,
    search: &str,
) -> Result<(Vec<Party>, Option<String>)> {
    // The original codec stores kind as top-level snake_case JSON.
    // Filter before LIMIT so a page cursor never skips matching records.
    let filter = kind.map(party_kind_key);
    let mut query = "SELECT id,state FROM crm_party_records WHERE tenant=? AND id>?".to_owned();
    let mut params = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    if let Some(value) = filter {
        query.push_str(" AND json_extract(state,'$.kind')=?");
        params.push(JsValue::from_str(value));
    }
    if !search.is_empty() {
        query.push_str(" AND (instr(search_name,?)>0 OR instr(id,?)>0)");
        params.extend([
            JsValue::from_str(&crm_core_contracts::nfc_text_key(search)),
            JsValue::from_str(search),
        ]);
    }
    query.push_str(" ORDER BY id LIMIT ?");
    params.push(JsValue::from_f64((page_size + 1) as f64));
    let rows = bind(db, &query, &params)?
        .all()
        .await?
        .results::<PartyRow>()?;
    let has_more = rows.len() > page_size;
    let next = if has_more {
        rows.get(page_size - 1).map(|r| r.id.clone())
    } else {
        None
    };
    let mut items = Vec::new();
    for row in rows.iter().take(page_size) {
        let party = decode_party_state(row.state.as_bytes())
            .map_err(|e| worker::Error::RustError(e.code))?;
        items.push(party);
    }
    Ok((items, next))
}

fn party_kind_key(kind: PartyKind) -> &'static str {
    match kind {
        PartyKind::Person => "person",
        PartyKind::Organization => "organization",
    }
}

#[derive(Deserialize)]
pub(super) struct SourceFieldObservationSummary {
    pub(super) party_id: String,
    pub(super) source_id: String,
    pub(super) field_path: String,
    pub(super) bound_party_version: i64,
    pub(super) latest_observed_party_version: i64,
    pub(super) observation_count: String,
    pub(super) current_value_observed: i64,
    pub(super) current_value_created_from_source: i64,
}

/// Project only source references and verified version/digest agreement.
/// A matching import observes a value; it does not become its author.
/// A legacy binding with zero observations explicitly has unknown evidence.
pub(super) async fn source_field_observations(
    db: &D1Database,
    tenant: &str,
    party: &Party,
) -> Result<Vec<SourceFieldObservationSummary>> {
    let name_digest = format!("{:x}", Sha256::digest(party.display_name().as_bytes()));
    let kind_digest = format!(
        "{:x}",
        Sha256::digest(party_kind_key(party.kind()).as_bytes())
    );
    bind(
        db,
        "WITH fields(field_path,value_sha256) AS (VALUES ('display_name',?),('kind',?))
         SELECT b.party_id,b.source_id,f.field_path,MAX(b.party_version) AS bound_party_version,
          COALESCE(MAX(o.party_version),0) AS latest_observed_party_version,
          CAST(COUNT(o.operation_key) AS TEXT) AS observation_count,
          MAX(CASE WHEN o.party_version=? AND o.value_sha256=f.value_sha256 THEN 1 ELSE 0 END)
            AS current_value_observed,
          MAX(CASE WHEN o.party_version=? AND o.value_sha256=f.value_sha256
            AND o.observation_kind='created_from_source' THEN 1 ELSE 0 END)
            AS current_value_created_from_source
         FROM crm_party_source_identities b CROSS JOIN fields f
         LEFT JOIN crm_party_source_field_observations o
           ON o.tenant=b.tenant AND o.source_id=b.source_id
           AND o.external_id_sha256=b.external_id_sha256 AND o.party_id=b.party_id
           AND o.field_path=f.field_path
         WHERE b.tenant=? AND b.party_id=?
         GROUP BY b.party_id,b.source_id,f.field_path ORDER BY b.source_id,f.field_path",
        &[
            JsValue::from_str(&name_digest),
            JsValue::from_str(&kind_digest),
            JsValue::from_f64(party.version() as f64),
            JsValue::from_f64(party.version() as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(party.party_id().as_str()),
        ],
    )?
    .all()
    .await?
    .results::<SourceFieldObservationSummary>()
}

#[derive(Deserialize)]
pub(super) struct PrivacySourceBindingRow {
    pub(super) source_id: String,
    pub(super) external_id_sha256: String,
    pub(super) party_version: i64,
}

pub(super) async fn privacy_source_binding_page(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    after_source: &str,
    after_external: &str,
) -> Result<Vec<PrivacySourceBindingRow>> {
    bind(
        db,
        "SELECT source_id,external_id_sha256,party_version
         FROM crm_party_source_identities
         WHERE tenant=? AND party_id=?
           AND (source_id>? OR (source_id=? AND external_id_sha256>?))
         ORDER BY source_id,external_id_sha256 LIMIT 100",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(party_id),
            JsValue::from_str(after_source),
            JsValue::from_str(after_source),
            JsValue::from_str(after_external),
        ],
    )?
    .all()
    .await?
    .results::<PrivacySourceBindingRow>()
}

#[derive(Deserialize)]
struct PrivacySourceObservationRow {
    operation_key: String,
    source_id: String,
    external_id_sha256: String,
    party_version: i64,
    field_path: String,
    binding_matches: i64,
    receipt_matches: i64,
}

/// Original Party source evidence is subject data even when only digests
/// are retained. The preview emits stable opaque reference IDs, never
/// source digests, receipt keys or raw values. These IDs are read-only
/// references, not an implemented owner action/deletion capability.
pub(super) async fn privacy_source_inventory(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<(Vec<crm_customer_privacy::ScopeResource>, u32)> {
    use crm_customer_privacy::{EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};

    let invalid = || worker::Error::RustError("PARTY_PRIVACY_SOURCE_EVIDENCE_INVALID".into());
    let retention = RetentionPolicyId::try_new(crm_parties::PARTY_STATE_RETENTION_POLICY_ID)
        .map_err(|_| invalid())?;
    let reference = |parts: &[&str]| -> Result<RecordId> {
        let bytes = serde_json::to_vec(parts).map_err(|_| invalid())?;
        let id = format!("source-evidence-{:x}", Sha256::digest(bytes));
        RecordId::try_new(id).map_err(|_| invalid())
    };
    let mut resources = Vec::new();
    let mut pages = 0u32;
    let mut after_source = String::new();
    let mut after_external = String::new();
    loop {
        let rows =
            privacy_source_binding_page(db, tenant, party_id, &after_source, &after_external)
                .await?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            if (row.source_id.as_str(), row.external_id_sha256.as_str())
                <= (after_source.as_str(), after_external.as_str())
                || row.party_version <= 0
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    "crm.parties.source-identity",
                    reference(&[
                        "crm.parties.source-identity/v1",
                        tenant,
                        party_id,
                        &row.source_id,
                        &row.external_id_sha256,
                    ])?,
                    u64::try_from(row.party_version).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::RetainMinimizedEvidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_source = row.source_id;
            after_external = row.external_id_sha256;
        }
        if terminal {
            break;
        }
    }
    let mut after_key = String::new();
    let mut after_field = String::new();
    loop {
        let rows = bind(
            db,
            "SELECT o.operation_key,o.source_id,o.external_id_sha256,o.party_version,o.field_path,
               EXISTS(SELECT 1 FROM crm_party_source_identities b WHERE b.tenant=o.tenant
                 AND b.source_id=o.source_id AND b.external_id_sha256=o.external_id_sha256
                 AND b.party_id=o.party_id) AS binding_matches,
               EXISTS(SELECT 1 FROM crm_party_import_receipts r WHERE r.tenant=o.tenant
                 AND r.key=o.operation_key AND r.source_id=o.source_id) AS receipt_matches
             FROM crm_party_source_field_observations o
             WHERE o.tenant=? AND o.party_id=?
               AND (o.operation_key>? OR (o.operation_key=? AND o.field_path>?))
             ORDER BY o.operation_key,o.field_path LIMIT ?",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after_key),
                JsValue::from_str(&after_key),
                JsValue::from_str(&after_field),
                JsValue::from_f64(100.0),
            ],
        )?
        .all()
        .await?
        .results::<PrivacySourceObservationRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            if (row.operation_key.as_str(), row.field_path.as_str())
                <= (after_key.as_str(), after_field.as_str())
                || row.binding_matches != 1
                || row.receipt_matches != 1
                || row.party_version <= 0
                || !matches!(row.field_path.as_str(), "display_name" | "kind")
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    "crm.parties.source-field-observation",
                    reference(&[
                        "crm.parties.source-field-observation/v1",
                        tenant,
                        party_id,
                        &row.operation_key,
                        &row.field_path,
                        &row.source_id,
                        &row.external_id_sha256,
                    ])?,
                    1,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after_key = row.operation_key;
            after_field = row.field_path;
        }
        if terminal {
            break;
        }
    }
    Ok((resources, pages))
}
