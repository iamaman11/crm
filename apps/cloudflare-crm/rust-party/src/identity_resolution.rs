//! Original identity owner: email observations are not identity proof.
//! Governed lineage preserves all original owner IDs.
use crm_contact_points::{ContactPointKind, ContactPointStatus};
use crm_identity_resolution::{
    ActiveMergeEdge, CanonicalPartyGraph, CanonicalPartyPair, CreateMergeOperation,
    DecisionReference, EvidenceReference, FieldPath, LineageDecisionReasonCode,
    MAX_CANONICAL_RESOLUTION_HOPS, MergeOperation, MergeOperationId, MergeOperationStatus,
    PartyReference, RecordedEmailContact, SourceValueDigest, SurvivorshipSelection,
    UnmergeMergeOperation, decode_merge_operation_state, discover_shared_recorded_emails,
    encode_merge_operation_state,
};
use crm_module_sdk::ActorId;
use crm_parties::{Party, decode_party_state};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

use super::{access, bind, contact_points, now_nanos, parties};

#[derive(Deserialize)]
struct CandidateRow {
    first_state: String,
    second_state: String,
    first_party_state: Option<String>,
    second_party_state: Option<String>,
}

pub(super) enum CandidateError {
    SourceChanged,
}
pub(super) struct Candidate {
    pub(super) first: Party,
    pub(super) second: Party,
    pub(super) first_contact_point_id: String,
    pub(super) second_contact_point_id: String,
    pub(super) both_verified: bool,
    pub(super) first_contact_version: i64,
    pub(super) second_contact_version: i64,
}

fn observed_contact(state: &str, now: i64) -> Result<Option<RecordedEmailContact>> {
    let point = contact_points::decode(state)?;
    if point.kind() != ContactPointKind::Email
        || point.status() != ContactPointStatus::Active
        || !point.is_valid_at(now)
    {
        return Ok(None);
    }
    let party = PartyReference::try_new(point.party_ref().as_str())
        .map_err(|e| worker::Error::RustError(e.code))?;
    Ok(Some(RecordedEmailContact {
        party,
        contact_id: point.contact_point_id().as_str().to_owned(),
        normalized_email: point.normalized_value().to_owned(),
        verified: point.verification().is_verified(),
    }))
}

/// Keyset page of indexed potential witnesses, not a tenant-wide contact scan.
/// Prefer both verified contacts, then stable email/contact order. The original
/// identity owner validates each decoded observation; no email is identity proof.
pub(super) async fn candidates_typed(
    db: &D1Database,
    tenant: &str,
    after: (&str, &str),
    size: usize,
    kind: ContactPointKind,
) -> Result<std::result::Result<Vec<Candidate>, CandidateError>> {
    let now = now_nanos();
    let now_text = now.to_string();
    let kind_literal = match kind {
        ContactPointKind::Email => "email",
        ContactPointKind::Phone => "phone",
        _ => return Ok(Err(CandidateError::SourceChanged)),
    };
    let query = format!(
        "WITH witnesses AS (
          SELECT a.state AS first_state,b.state AS second_state,
            a.party_id AS first_party,b.party_id AS second_party,
            row_number() OVER (PARTITION BY a.party_id,b.party_id ORDER BY
              CASE WHEN json_extract(a.state,'$.verification.state')='verified'
                 AND json_extract(b.state,'$.verification.state')='verified' THEN 0 ELSE 1 END,
              json_extract(a.state,'$.normalized_value'),a.id,b.id) AS witness_rank
          FROM crm_contact_point_records a JOIN crm_contact_point_records b
            ON b.tenant=a.tenant AND a.party_id<b.party_id
            AND json_extract(a.state,'$.normalized_value')=json_extract(b.state,'$.normalized_value')
          WHERE a.tenant=? AND (a.party_id,b.party_id)>(?,?)
            AND json_extract(a.state,'$.kind')='{kind_literal}' AND json_extract(a.state,'$.status')='active'
            AND json_extract(b.state,'$.kind')='{kind_literal}' AND json_extract(b.state,'$.status')='active'
            AND (json_extract(a.state,'$.valid_from_unix_nanos') IS NULL OR
                 json_extract(a.state,'$.valid_from_unix_nanos')<=CAST(? AS INTEGER))
            AND (json_extract(a.state,'$.valid_until_unix_nanos') IS NULL OR
                 json_extract(a.state,'$.valid_until_unix_nanos')>CAST(? AS INTEGER))
            AND (json_extract(b.state,'$.valid_from_unix_nanos') IS NULL OR
                 json_extract(b.state,'$.valid_from_unix_nanos')<=CAST(? AS INTEGER))
            AND (json_extract(b.state,'$.valid_until_unix_nanos') IS NULL OR
                 json_extract(b.state,'$.valid_until_unix_nanos')>CAST(? AS INTEGER))
        ), page AS (
          SELECT first_state,second_state,first_party,second_party
          FROM witnesses WHERE witness_rank=1 ORDER BY first_party,second_party LIMIT ?
        )
        SELECT page.first_state,page.second_state,p.state AS first_party_state,
          q.state AS second_party_state FROM page
          LEFT JOIN crm_party_records p ON p.tenant=? AND p.id=page.first_party
          LEFT JOIN crm_party_records q ON q.tenant=p.tenant AND q.id=page.second_party
          ORDER BY page.first_party,page.second_party"
    );
    let rows = bind(
        db,
        &query,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(after.0),
            JsValue::from_str(after.1),
            JsValue::from_str(&now_text),
            JsValue::from_str(&now_text),
            JsValue::from_str(&now_text),
            JsValue::from_str(&now_text),
            JsValue::from_f64((size + 1) as f64),
            JsValue::from_str(tenant),
        ],
    )?
    .all()
    .await?
    .results::<CandidateRow>()?;
    let mut found = Vec::with_capacity(rows.len());
    for row in rows {
        // Phone observations use the original normalized ContactPoint values.
        // Never reinterpret a phone as an email or infer identity from it.
        if kind == ContactPointKind::Phone {
            let a = contact_points::decode(&row.first_state)?;
            let b = contact_points::decode(&row.second_state)?;
            let (Some(first_state), Some(second_state)) =
                (row.first_party_state, row.second_party_state)
            else {
                return Ok(Err(CandidateError::SourceChanged));
            };
            let first = decode_party_state(first_state.as_bytes())
                .map_err(|e| worker::Error::RustError(e.code))?;
            let second = decode_party_state(second_state.as_bytes())
                .map_err(|e| worker::Error::RustError(e.code))?;
            if a.kind() != kind
                || b.kind() != kind
                || a.status() != ContactPointStatus::Active
                || b.status() != ContactPointStatus::Active
                || !a.is_valid_at(now)
                || !b.is_valid_at(now)
                || a.normalized_value() != b.normalized_value()
                || a.party_ref().as_str() != first.party_id().as_str()
                || b.party_ref().as_str() != second.party_id().as_str()
                || first.party_id().as_str() >= second.party_id().as_str()
            {
                return Ok(Err(CandidateError::SourceChanged));
            }
            found.push(Candidate {
                first,
                second,
                first_contact_point_id: a.contact_point_id().as_str().to_owned(),
                second_contact_point_id: b.contact_point_id().as_str().to_owned(),
                both_verified: a.verification().is_verified() && b.verification().is_verified(),
                first_contact_version: a.version(),
                second_contact_version: b.version(),
            });
            continue;
        }
        let Some(first_contact) = observed_contact(&row.first_state, now)? else {
            return Ok(Err(CandidateError::SourceChanged));
        };
        let Some(second_contact) = observed_contact(&row.second_state, now)? else {
            return Ok(Err(CandidateError::SourceChanged));
        };
        let mut observations = discover_shared_recorded_emails(&[first_contact, second_contact])
            .map_err(|e| worker::Error::RustError(e.code))?;
        let Some(item) = observations.pop() else {
            return Ok(Err(CandidateError::SourceChanged));
        };
        let (Some(first_state), Some(second_state)) =
            (row.first_party_state, row.second_party_state)
        else {
            return Ok(Err(CandidateError::SourceChanged));
        };
        let first = decode_party_state(first_state.as_bytes())
            .map_err(|e| worker::Error::RustError(e.code))?;
        let second = decode_party_state(second_state.as_bytes())
            .map_err(|e| worker::Error::RustError(e.code))?;
        if first.party_id().as_str() != item.pair.left().as_str()
            || second.party_id().as_str() != item.pair.right().as_str()
        {
            return Ok(Err(CandidateError::SourceChanged));
        }
        found.push(Candidate {
            first,
            second,
            first_contact_point_id: item.left_contact_id,
            second_contact_point_id: item.right_contact_id,
            both_verified: item.both_verified,
            first_contact_version: contact_points::decode(&row.first_state)?.version(),
            second_contact_version: contact_points::decode(&row.second_state)?.version(),
        });
    }
    Ok(Ok(found))
}

/// Read-only inventory of known original owner references. No owner record is
/// redirected. The same tenant-constrained projection is run again before merge.
/// Do not enumerate provider-specific identifiers or disclose owner payloads.
pub(super) struct OriginalReferenceSummary {
    pub(super) party_id: String,
    pub(super) resource_kind: String,
    pub(super) reference_count: u64,
}

#[derive(Deserialize)]
struct ReferenceCountRow {
    reference_count: String,
}

// The statements are fixed, not constructed from caller-controlled identifiers.
// Separate owner projections avoid requiring one large cross-owner CTE.
const REFERENCE_COUNTS: &[(&str, &str, bool)] = &[
    (
        "account",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_account_records WHERE tenant=? AND (primary_party=? OR EXISTS (SELECT 1 FROM json_each(state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=?))",
        true,
    ),
    (
        "account_case",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_case'",
        false,
    ),
    (
        "account_contract",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_contract'",
        false,
    ),
    (
        "account_deal",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_deal'",
        false,
    ),
    (
        "account_document",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_document'",
        false,
    ),
    (
        "account_order",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_identity_account_link_scope WHERE tenant=? AND party_id=? AND resource_kind='account_order'",
        false,
    ),
    (
        "contact_point",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_contact_point_records WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "relationship",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_party_relationship_records WHERE tenant=? AND (from_party=? OR to_party=?)",
        true,
    ),
    (
        "consent",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_consent_records WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "source_identity",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_party_source_identities WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "source_field_observation",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_party_source_field_observations WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "candidate_case",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_identity_candidate_cases WHERE tenant=? AND (left_party=? OR right_party=?)",
        true,
    ),
    (
        "lead",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_sales_lead_records WHERE tenant=? AND original_party_id=?",
        false,
    ),
    (
        "lead_history",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_sales_lead_events WHERE tenant=? AND original_party_id=?",
        false,
    ),
    (
        "support_case",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_support_cases WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "quality_evaluation",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "quality_finding",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_data_quality_findings WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "export_selection",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_customer_data_export_selection WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "import_row",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_customer_data_import_rows WHERE tenant=? AND json_extract(state,'$.prepared_party.party_id')=?",
        false,
    ),
    (
        "privacy_case",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_privacy_case_records WHERE tenant=? AND (json_extract(state,'$.subject_binding.submitted_party_id')=? OR json_extract(state,'$.subject_binding.canonical_party_id')=?)",
        true,
    ),
    (
        "sync_outbound_ack",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_customer_data_sync_outbound WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "communication_restriction",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_privacy_communication_restrictions WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "legal_hold",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_privacy_legal_holds WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "enrichment_request",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_enrichment_requests WHERE tenant=? AND party_id=?",
        false,
    ),
    (
        "telegram_conversation",
        "SELECT CAST(COUNT(*) AS TEXT) AS reference_count FROM crm_telegram_conversations WHERE tenant=? AND party_id=?",
        false,
    ),
];

async fn original_reference_inventory(
    db: &D1Database,
    tenant: &str,
    first: &str,
    second: &str,
) -> Result<Vec<OriginalReferenceSummary>> {
    let mut statements = Vec::with_capacity(2 * REFERENCE_COUNTS.len());
    let mut keys = Vec::with_capacity(2 * REFERENCE_COUNTS.len());
    for party_id in [first, second] {
        for &(kind, sql, repeat_party) in REFERENCE_COUNTS {
            let mut values = vec![JsValue::from_str(tenant), JsValue::from_str(party_id)];
            if repeat_party {
                values.push(JsValue::from_str(party_id));
            }
            statements.push(bind(db, sql, &values)?);
            keys.push((party_id, kind));
        }
    }
    let results = db.batch(statements).await?;
    if results.len() != keys.len() {
        return Err(worker::Error::RustError(
            "IDENTITY_REFERENCE_COUNT_INCOMPLETE".into(),
        ));
    }
    let mut inventory = Vec::new();
    for ((party_id, kind), result) in keys.into_iter().zip(results) {
        let rows = result.results::<ReferenceCountRow>()?;
        let [row] = rows.as_slice() else {
            return Err(worker::Error::RustError(
                "IDENTITY_REFERENCE_COUNT_INCOMPLETE".into(),
            ));
        };
        let count = row
            .reference_count
            .parse::<u64>()
            .map_err(|_| worker::Error::RustError("IDENTITY_REFERENCE_COUNT_INVALID".into()))?;
        if count > 0 {
            inventory.push(OriginalReferenceSummary {
                party_id: party_id.to_owned(),
                resource_kind: kind.to_owned(),
                reference_count: count,
            });
        }
    }
    inventory.sort_by(|a, b| (&a.party_id, &a.resource_kind).cmp(&(&b.party_id, &b.resource_kind)));
    Ok(inventory)
}

#[derive(Deserialize)]
struct StoredReferenceSummary {
    party_id: String,
    resource_kind: String,
    reference_count: String,
}

#[derive(Deserialize)]
struct StoredReferenceSnapshot {
    scope_version: u32,
}

/// Read the immutable commit-time inventory. A legacy merge has no header;
/// do not reconstruct historical evidence from current owner records.
pub(super) async fn reference_snapshot(
    db: &D1Database,
    tenant: &str,
    operation_id: &str,
) -> Result<Option<(u32, Vec<OriginalReferenceSummary>)>> {
    let args = [JsValue::from_str(tenant), JsValue::from_str(operation_id)];
    let Some(header) = bind(
        db,
        "SELECT scope_version+account_scope_version AS scope_version
         FROM crm_identity_merge_reference_snapshots WHERE tenant=? AND operation_id=?",
        &args,
    )?
    .first::<StoredReferenceSnapshot>(None)
    .await?
    else {
        return Ok(None);
    };
    let rows = bind(
        db,
        "SELECT party_id,resource_kind,CAST(COUNT(*) AS TEXT) AS reference_count
         FROM crm_identity_merge_original_references
         WHERE tenant=? AND operation_id=?
         GROUP BY party_id,resource_kind ORDER BY party_id,resource_kind",
        &args,
    )?
    .all()
    .await?
    .results::<StoredReferenceSummary>()?;
    let mut summaries = Vec::with_capacity(rows.len());
    for row in rows {
        summaries.push(OriginalReferenceSummary {
            party_id: row.party_id,
            resource_kind: row.resource_kind,
            reference_count: row
                .reference_count
                .parse::<u64>()
                .map_err(|_| worker::Error::RustError("IDENTITY_REFERENCE_COUNT_INVALID".into()))?,
        });
    }
    Ok(Some((header.scope_version, summaries)))
}

pub(super) struct NameReview {
    pub(super) first_provenance: crm_identity_resolution::NameProvenance,
    pub(super) second_provenance: crm_identity_resolution::NameProvenance,
    pub(super) preference: crm_identity_resolution::NamePreference,
}

fn name_review(
    first: &Party,
    second: &Party,
    observations: &[parties::SourceFieldObservationSummary],
) -> NameReview {
    use crm_identity_resolution::{NameProvenance, name_preference};
    let provenance = |party: &Party| {
        observations
            .iter()
            .filter(|row| {
                row.party_id == party.party_id().as_str() && row.field_path == "display_name"
            })
            .map(|row| {
                NameProvenance::from_observation(
                    row.current_value_observed == 1,
                    row.current_value_created_from_source == 1,
                )
            })
            .max()
            .unwrap_or(NameProvenance::Unknown)
    };
    let first_provenance = provenance(first);
    let second_provenance = provenance(second);
    NameReview {
        first_provenance,
        second_provenance,
        preference: name_preference(
            first_provenance,
            second_provenance,
            first.kind() == second.kind(),
            first.display_name() == second.display_name(),
        ),
    }
}

pub(super) struct PartyComparison {
    pub(super) first: Party,
    pub(super) second: Party,
    pub(super) operator_confirmed: bool,
    pub(super) original_references: Vec<OriginalReferenceSummary>,
    pub(super) source_field_observations: Vec<parties::SourceFieldObservationSummary>,
    pub(super) name_review: NameReview,
}

/// Returns selected-first order and active governed lineage, not independent
/// identity verification.
pub(super) async fn compare_typed(
    db: &D1Database,
    tenant: &str,
    pair: &CanonicalPartyPair,
    first_id: &str,
) -> Result<Option<PartyComparison>> {
    let Some(left) = parties::stored(db, tenant, pair.left().as_str()).await? else {
        return Ok(None);
    };
    let Some(right) = parties::stored(db, tenant, pair.right().as_str()).await? else {
        return Ok(None);
    };
    let (first, second) = if first_id == pair.left().as_str() {
        (left, right)
    } else {
        (right, left)
    };
    let graph = canonical_paths(db, tenant, pair.left().as_str(), pair.right().as_str()).await?;
    let left = graph
        .resolve(pair.left())
        .map_err(|e| worker::Error::RustError(e.code))?;
    let right = graph
        .resolve(pair.right())
        .map_err(|e| worker::Error::RustError(e.code))?;
    let original_references = original_reference_inventory(
        db,
        tenant,
        first.party_id().as_str(),
        second.party_id().as_str(),
    )
    .await?;
    let mut source_field_observations =
        parties::source_field_observations(db, tenant, &first).await?;
    source_field_observations
        .extend(parties::source_field_observations(db, tenant, &second).await?);
    let name_review = name_review(&first, &second, &source_field_observations);
    Ok(Some(PartyComparison {
        first,
        second,
        name_review,
        operator_confirmed: left.canonical_party_ref() == right.canonical_party_ref(),
        original_references,
        source_field_observations,
    }))
}

/** The original merge-lineage owner never deletes/rewires business records.
 * D1 records active canonical edges plus strict original-domain JSON state. */
#[derive(Deserialize)]
struct MergeStateRow {
    state: String,
}
#[derive(Deserialize)]
pub(super) struct MergeReceipt {
    pub(super) digest: String,
    pub(super) state: String,
    pub(super) original_request_id: String,
}
pub(super) struct MergeCommit {
    pub(super) operation: MergeOperation,
    pub(super) replayed: bool,
    pub(super) original_request_id: String,
}
pub(super) use super::d1_write::OwnerFailure as MergeFault;
use connectrpc::ErrorCode;
fn committed_merge(
    receipt: MergeReceipt,
    digest: &str,
    operation_id: &str,
    version: i64,
    request_id: &str,
) -> Result<std::result::Result<MergeCommit, MergeFault>> {
    if receipt.digest != digest {
        return Ok(Err(MergeFault::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let operation = merge_decode(&receipt.state)?;
    if operation.operation_id().as_str() != operation_id || operation.version() != version {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_RECEIPT_MISMATCH",
            ErrorCode::Unavailable,
        )));
    }
    Ok(Ok(MergeCommit {
        operation,
        replayed: receipt.original_request_id != request_id,
        original_request_id: receipt.original_request_id,
    }))
}
fn merge_decode(state: &str) -> Result<MergeOperation> {
    decode_merge_operation_state(state.as_bytes()).map_err(|e| worker::Error::RustError(e.code))
}
fn merge_encode(operation: &MergeOperation) -> Result<String> {
    String::from_utf8(
        encode_merge_operation_state(operation).map_err(|e| worker::Error::RustError(e.code))?,
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))
}
fn merge_digest(values: &serde_json::Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(values).expect("static digest JSON"))
    )
}
pub(super) async fn stored_merge(
    db: &D1Database,
    tenant: &str,
    operation_id: &str,
) -> Result<Option<MergeOperation>> {
    let row = bind(
        db,
        "SELECT state FROM crm_identity_merge_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(operation_id)],
    )?
    .first::<MergeStateRow>(None)
    .await?;
    row.map(|r| merge_decode(&r.state)).transpose()
}
pub(super) async fn merge_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<MergeReceipt>> {
    bind(db,"SELECT digest,state,original_request_id FROM crm_identity_merge_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant),JsValue::from_str(key)])?
        .first::<MergeReceipt>(None).await
}
/// Scope verification must not treat a Party with any active lineage as a
/// generation-one isolated identity. Read the original owner's index.
pub(super) async fn has_active_lineage(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<bool> {
    let row = bind(
        db,
        "SELECT state FROM crm_identity_merge_records WHERE tenant=? AND status='active'
          AND (source_party=? OR survivor_party=?) LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(party_id),
            JsValue::from_str(party_id),
        ],
    )?
    .first::<MergeStateRow>(None)
    .await?;
    Ok(row.is_some())
}

#[derive(Deserialize)]
struct IndexedMergeState {
    id: String,
    source_party: String,
    survivor_party: String,
    state: String,
}

/// Read both forward paths from one tenant-scoped D1 statement. Unrelated
/// components never contribute rows or affect a canonical resolution.
/// UNION (distinct) terminates even if persisted topology is corrupted.
async fn canonical_paths(
    db: &D1Database,
    tenant: &str,
    first: &str,
    second: &str,
) -> Result<CanonicalPartyGraph> {
    let rows = bind(
        db,
        "WITH RECURSIVE paths(party_id) AS (
           SELECT ? UNION SELECT ?
           UNION SELECT edge.survivor_party
             FROM crm_identity_merge_records edge JOIN paths
               ON edge.source_party=paths.party_id
             WHERE edge.tenant=? AND edge.status='active'
         )
         SELECT edge.id,edge.source_party,edge.survivor_party,edge.state
         FROM paths JOIN crm_identity_merge_records edge
           ON edge.source_party=paths.party_id
         WHERE edge.tenant=? AND edge.status='active'
         ORDER BY edge.id LIMIT ?",
        &[
            JsValue::from_str(first),
            JsValue::from_str(second),
            JsValue::from_str(tenant),
            JsValue::from_str(tenant),
            JsValue::from_f64((2 * MAX_CANONICAL_RESOLUTION_HOPS + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<IndexedMergeState>()?;
    // Two valid owner paths contain at most twice the owner hop bound.
    // The extra row is a corruption sentinel, not a tenant-size limit.
    if rows.len() > 2 * MAX_CANONICAL_RESOLUTION_HOPS {
        return Err(worker::Error::RustError(
            "IDENTITY_RESOLUTION_MERGE_GRAPH_DEPTH_EXCEEDED".to_owned(),
        ));
    }
    let mut edges = Vec::<ActiveMergeEdge>::new();
    for row in rows {
        let operation = merge_decode(&row.state)?;
        let edge = operation.active_edge().ok_or_else(|| {
            worker::Error::RustError("IDENTITY_MERGE_INDEX_STATE_MISMATCH".to_owned())
        })?;
        if edge.operation_id().as_str() != row.id
            || edge.source_party_ref().as_str() != row.source_party
            || edge.survivor_party_ref().as_str() != row.survivor_party
        {
            return Err(worker::Error::RustError(
                "IDENTITY_MERGE_INDEX_STATE_MISMATCH".to_owned(),
            ));
        }
        edges.push(edge);
    }
    CanonicalPartyGraph::try_new(edges).map_err(|e| worker::Error::RustError(e.code))
}

#[derive(Deserialize)]
struct IncomingPath {
    party_id: String,
}

/// Appending a root edge increases all incoming paths by one hop. Check the
/// original owner's semantic depth before writing; migration 0083 repeats
/// the check atomically so concurrent merges cannot invalidate the preflight.
async fn incoming_path_at_limit(db: &D1Database, tenant: &str, root: &str) -> Result<bool> {
    let bound = JsValue::from_f64(MAX_CANONICAL_RESOLUTION_HOPS as f64);
    let row = bind(
        db,
        "WITH RECURSIVE incoming(party_id,depth) AS (
           SELECT ?,0
           UNION ALL SELECT edge.source_party,incoming.depth+1
             FROM crm_identity_merge_records edge JOIN incoming
               ON edge.survivor_party=incoming.party_id
             WHERE edge.tenant=? AND edge.status='active' AND incoming.depth<?
         )
         SELECT party_id FROM incoming WHERE depth=? LIMIT 1",
        &[
            JsValue::from_str(root),
            JsValue::from_str(tenant),
            bound.clone(),
            bound,
        ],
    )?
    .first::<IncomingPath>(None)
    .await?;
    Ok(row.is_some_and(|path| !path.party_id.is_empty()))
}

pub(super) struct CreateMergeInput {
    pub(super) operation_id: String,
    pub(super) source_party_id: String,
    pub(super) source_version: i64,
    pub(super) survivor_party_id: String,
    pub(super) survivor_version: i64,
    pub(super) reason: String,
    pub(super) reviewed_candidate: Option<(String, i64)>,
    pub(super) display_name_rule: Option<String>,
}

const REVIEWED_DECISION_PREFIX: &str = "candidate-review-v1/";
pub(super) fn reviewed_decision_ref(operation: &MergeOperation) -> Option<(&str, i64)> {
    let (id, version) = operation
        .decision_ref()
        .as_str()
        .strip_prefix(REVIEWED_DECISION_PREFIX)?
        .rsplit_once('/')?;
    Some((id, version.parse().ok()?))
}

pub(super) async fn create_merge_typed(
    db: &D1Database,
    actor: &access::Actor,
    input: CreateMergeInput,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<MergeCommit, MergeFault>> {
    let CreateMergeInput {
        operation_id,
        source_party_id,
        source_version,
        survivor_party_id,
        survivor_version,
        reason,
        reviewed_candidate,
        display_name_rule,
    } = input;
    let tenant = &actor.tenant;
    if !(8..=120).contains(&key.len()) {
        return Ok(Err(MergeFault::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = if let Some(rule) = &display_name_rule {
        if rule != crm_identity_resolution::NAME_AUTHORSHIP_RULE_V1 {
            return Ok(Err(MergeFault::domain(
                "IDENTITY_NAME_RULE_INVALID",
                ErrorCode::InvalidArgument,
            )));
        }
        merge_digest(&json!([
            "merge-name-rule-v1",
            operation_id,
            source_party_id,
            source_version,
            survivor_party_id,
            survivor_version,
            reason,
            reviewed_candidate,
            rule
        ]))
    } else if let Some((id, version)) = &reviewed_candidate {
        merge_digest(&json!([
            "merge-reviewed-v1",
            operation_id,
            source_party_id,
            source_version,
            survivor_party_id,
            survivor_version,
            reason,
            id,
            version
        ]))
    } else {
        merge_digest(&json!([
            "merge",
            operation_id,
            source_party_id,
            source_version,
            survivor_party_id,
            survivor_version,
            reason
        ]))
    };
    let existing = stored_merge(db, tenant, &operation_id).await;
    if let Some(old) = merge_receipt(db, tenant, key).await? {
        return committed_merge(old, &hash, &operation_id, 1, request_id);
    }
    if existing?.is_some() {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_OPERATION_EXISTS",
            ErrorCode::Aborted,
        )));
    }
    let Some(source) = parties::stored(db, tenant, &source_party_id).await? else {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_SOURCE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let Some(survivor) = parties::stored(db, tenant, &survivor_party_id).await? else {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_SURVIVOR_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if source.version() != source_version || survivor.version() != survivor_version {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_STALE_PARTY",
            ErrorCode::Aborted,
        )));
    }
    if super::customer_privacy::active_communication_restriction(db, tenant, &source_party_id)
        .await?
        .is_some()
        || super::customer_privacy::active_communication_restriction(db, tenant, &survivor_party_id)
            .await?
            .is_some()
    {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_RESTRICTION_ACTIVE",
            ErrorCode::FailedPrecondition,
        )));
    }
    if super::customer_privacy::has_active_legal_hold(db, tenant, &source_party_id).await?
        || super::customer_privacy::has_active_legal_hold(db, tenant, &survivor_party_id).await?
    {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_LEGAL_HOLD_ACTIVE",
            ErrorCode::FailedPrecondition,
        )));
    }
    if source.kind() != survivor.kind() {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_KIND_MISMATCH",
            ErrorCode::InvalidArgument,
        )));
    }
    let pair = match (|| {
        CanonicalPartyPair::try_new(
            PartyReference::try_new(source_party_id.clone())?,
            PartyReference::try_new(survivor_party_id.clone())?,
        )
    })() {
        Ok(pair) => pair,
        Err(error) => return Ok(Err(candidate_fault(error))),
    };
    let candidate_id = match candidate_domain::DuplicateCandidateCaseId::for_pair(&pair) {
        Ok(id) => id,
        Err(error) => return Ok(Err(candidate_fault(error))),
    };
    let candidate = candidate_case_row(db, tenant, candidate_id.as_str()).await?;
    let decision_ref = match (reviewed_candidate, candidate) {
        (None, None) => operation_id.clone(),
        (Some((id, version)), Some(row)) => {
            let case = row.case()?;
            let evidence = case.current_evidence();
            let (left_version, right_version) = if pair.left().as_str() == source_party_id {
                (source_version, survivor_version)
            } else {
                (survivor_version, source_version)
            };
            if id != candidate_id.as_str()
                || version != case.version()
                || candidate_status(&case) != "confirmed_duplicate"
                || evidence.left_party_version() != left_version
                || evidence.right_party_version() != right_version
            {
                return Ok(Err(candidate_conflict("IDENTITY_MERGE_REVIEW_STALE")));
            }
            if !row.witnesses_current(db, tenant).await? {
                return Ok(Err(candidate_conflict("IDENTITY_MERGE_REVIEW_STALE")));
            }
            format!("{REVIEWED_DECISION_PREFIX}{id}/{version}")
        }
        _ => return Ok(Err(candidate_conflict("IDENTITY_MERGE_REVIEW_REQUIRED"))),
    };
    // Repeat the known direct reference inventory before committing a canonical
    // link. Fail closed if its source cannot be read. All owner IDs stay intact.
    let _references =
        original_reference_inventory(db, tenant, &source_party_id, &survivor_party_id).await?;
    // Preserve the original value decision and source version; never copy
    // or overwrite a Party field. Old decisions remain explicitly unknown.
    let name_rule = if let Some(rule) = display_name_rule {
        let mut observations = parties::source_field_observations(db, tenant, &source).await?;
        observations.extend(parties::source_field_observations(db, tenant, &survivor).await?);
        if name_review(&source, &survivor, &observations).preference
            != crm_identity_resolution::NamePreference::Second
        {
            return Ok(Err(candidate_conflict("IDENTITY_NAME_RULE_NOT_SATISFIED")));
        }
        rule
    } else {
        "operator_selected_survivor_v1".to_owned()
    };
    let survivorship = (|| {
        let name = SurvivorshipSelection::try_new(
            FieldPath::try_new("display_name")?,
            PartyReference::try_new(survivor_party_id.clone())?,
            survivor_version,
            SourceValueDigest::sha256(survivor.display_name().as_bytes()),
            EvidenceReference::try_new(name_rule)?,
        )?;
        // Party kind is immutable, and cross-kind merges were rejected above.
        // Record owner agreement, not independent identity verification.
        let kind = SurvivorshipSelection::try_new(
            FieldPath::try_new("kind")?,
            PartyReference::try_new(survivor_party_id.clone())?,
            survivor_version,
            SourceValueDigest::sha256(parties::party_kind_key(survivor.kind()).as_bytes()),
            EvidenceReference::try_new("same_kind_owner_v1")?,
        )?;
        Ok::<_, crm_module_sdk::SdkError>(vec![name, kind])
    })();
    let selections = match survivorship {
        Ok(value) => value,
        Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
    };
    let command = CreateMergeOperation {
        operation_id: match MergeOperationId::try_new(operation_id.clone()) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        source_party_ref: match PartyReference::try_new(source_party_id.clone()) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        source_party_version: source_version,
        survivor_party_ref: match PartyReference::try_new(survivor_party_id.clone()) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        survivor_party_version: survivor_version,
        decision_ref: match DecisionReference::try_new(decision_ref) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        decided_by: match ActorId::try_new(actor.identity.clone()) {
            Ok(x) => x,
            Err(e) => {
                return Ok(Err(MergeFault::domain(
                    e.to_string(),
                    ErrorCode::InvalidArgument,
                )));
            }
        },
        reason: match LineageDecisionReasonCode::try_new(reason) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        survivorship: selections, // No field is copied or overwritten.
        occurred_at_unix_nanos: now_nanos(),
    };
    let operation = match MergeOperation::create(command) {
        Ok(x) => x,
        Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
    };
    let graph = canonical_paths(db, tenant, &source_party_id, &survivor_party_id).await?;
    if let Err(e) = graph.with_added_edge(operation.active_edge().expect("new operation active")) {
        return Ok(Err(MergeFault::domain(e.code, ErrorCode::Aborted)));
    }
    if incoming_path_at_limit(db, tenant, &source_party_id).await? {
        // This is a confirmed pre-write domain rejection, not an uncertain
        // D1 write. Preserve the owner code in the typed outcome detail.
        return Ok(Err(MergeFault::Write(super::d1_write::rejected(
            "IDENTITY_RESOLUTION_MERGE_GRAPH_DEPTH_EXCEEDED",
            crm_module_sdk::ErrorCategory::Conflict,
        ))));
    }
    let state = merge_encode(&operation)?;
    // The native BEFORE INSERT trigger guards both Party versions and roots
    // atomically. Use an ordinary D1 INSERT, not a conditional SELECT whose
    // changes metadata may be zero with an otherwise successful statement.
    let _acknowledgement = bind(
        db,
        "INSERT INTO crm_identity_merge_records(
            tenant,id,source_party,survivor_party,state,version,status,
            idem_key,idem_digest,request_id,actor)
         VALUES(?,?,?,?,?,1,'active',?,?,?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&operation_id),
            JsValue::from_str(&source_party_id),
            JsValue::from_str(&survivor_party_id),
            JsValue::from_str(&state),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .run()
    .await;
    // The atomic receipt also covers a lost acknowledgement and concurrent retries.
    let receipt = match super::d1_write::require_receipt(
        merge_receipt(db, tenant, key),
        "IDENTITY_MERGE_COMMIT_UNCONFIRMED",
    )
    .await
    {
        Ok(receipt) => receipt,
        Err(failure) => return Ok(Err(failure)),
    };
    committed_merge(receipt, &hash, &operation_id, 1, request_id)
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum UnmergeLinkKind {
    AccountCase,
    AccountContract,
    AccountDeal,
    AccountDocument,
    AccountOrder,
    SupportCase,
}

impl UnmergeLinkKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::AccountCase => "account_case",
            Self::AccountContract => "account_contract",
            Self::AccountDeal => "account_deal",
            Self::AccountDocument => "account_document",
            Self::AccountOrder => "account_order",
            Self::SupportCase => "support_case",
        }
    }
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, Deserialize)]
pub(super) struct UnmergeLinkReference {
    pub(super) resource_kind: UnmergeLinkKind,
    pub(super) resource_id: String,
    pub(super) party_id: String,
    pub(super) account_id: String,
    pub(super) resource_version: i64,
    pub(super) account_version: i64,
}

impl UnmergeLinkReference {
    fn key(&self) -> (&str, &str, &str) {
        (
            self.resource_kind.as_str(),
            self.resource_id.as_str(),
            self.party_id.as_str(),
        )
    }
}

pub(super) struct UnmergeLinkReview {
    pub(super) links: Vec<UnmergeLinkReference>,
    pub(super) next: String,
    pub(super) complete: bool,
    pub(super) committed: bool,
}

pub(super) async fn unmerge_link_review(
    db: &D1Database,
    tenant: &str,
    operation: &MergeOperation,
    after: (&str, &str, &str),
    size: usize,
) -> Result<UnmergeLinkReview> {
    let args = [
        JsValue::from_str(tenant),
        JsValue::from_str(operation.operation_id().as_str()),
    ];
    let active = operation.status() == MergeOperationStatus::Active;
    let mut links = if active {
        bind(
            db,
            "SELECT resource_kind,resource_id,party_id,account_id,resource_version,account_version
             FROM crm_identity_unmerge_link_review WHERE tenant=? AND operation_id=?
             AND (resource_kind,resource_id,party_id)>(?,?,?)
             ORDER BY resource_kind,resource_id,party_id LIMIT ?",
            &[
                args[0].clone(),
                args[1].clone(),
                JsValue::from_str(after.0),
                JsValue::from_str(after.1),
                JsValue::from_str(after.2),
                JsValue::from_f64((size + 1) as f64),
            ],
        )?
        .all()
        .await?
        .results::<UnmergeLinkReference>()?
    } else {
        #[derive(Deserialize)]
        struct Saved {
            unmerge_link_review: Option<String>,
        }
        let saved = bind(
            db,
            "SELECT unmerge_link_review FROM crm_identity_merge_records WHERE tenant=? AND id=?",
            &args,
        )?
        .first::<Saved>(None)
        .await?
        .ok_or_else(|| worker::Error::RustError("IDENTITY_MERGE_NOT_FOUND".into()))?;
        let Some(state) = saved.unmerge_link_review else {
            return Ok(UnmergeLinkReview {
                links: Vec::new(),
                next: String::new(),
                complete: false,
                committed: false,
            });
        };
        let saved: Vec<UnmergeLinkReference> = serde_json::from_str(&state)
            .map_err(|_| worker::Error::RustError("IDENTITY_UNMERGE_LINK_REVIEW_INVALID".into()))?;
        saved
            .into_iter()
            .filter(|link| link.key() > after)
            .take(size + 1)
            .collect()
    };
    let complete = links.len() <= size;
    links.truncate(size);
    let next = if complete {
        String::new()
    } else {
        serde_json::to_string(&links.last().expect("nonempty page").key())
            .map_err(|_| worker::Error::RustError("IDENTITY_UNMERGE_LINK_CURSOR_INVALID".into()))?
    };
    Ok(UnmergeLinkReview {
        links,
        next,
        complete,
        committed: !active,
    })
}

pub(super) struct UnmergeInput<'a> {
    pub(super) operation_id: &'a str,
    pub(super) expected_version: i64,
    pub(super) source_version: i64,
    pub(super) survivor_version: i64,
    pub(super) reason: String,
    pub(super) reviewed_links: Vec<UnmergeLinkReference>,
}
pub(super) async fn unmerge_typed(
    db: &D1Database,
    actor: &access::Actor,
    input: UnmergeInput<'_>,
    key: &str,
    request_id: &str,
) -> Result<std::result::Result<MergeCommit, MergeFault>> {
    let UnmergeInput {
        operation_id,
        expected_version,
        source_version,
        survivor_version,
        reason,
        mut reviewed_links,
    } = input;
    let tenant = &actor.tenant;
    if !(8..=120).contains(&key.len()) {
        return Ok(Err(MergeFault::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    reviewed_links.sort_by(|a, b| a.key().cmp(&b.key()));
    let review_state = serde_json::to_string(&reviewed_links)
        .map_err(|_| worker::Error::RustError("IDENTITY_UNMERGE_LINK_REVIEW_INVALID".into()))?;
    if review_state.len() > 524_288 {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_UNMERGE_LINK_REVIEW_SIZE_LIMIT",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = if reviewed_links.is_empty() {
        merge_digest(&json!([
            "unmerge",
            operation_id,
            expected_version,
            source_version,
            survivor_version,
            reason
        ]))
    } else {
        merge_digest(&json!([
            "unmerge-link-review-v1",
            operation_id,
            expected_version,
            source_version,
            survivor_version,
            reason,
            reviewed_links
        ]))
    };
    let existing = stored_merge(db, tenant, operation_id).await;
    if let Some(old) = merge_receipt(db, tenant, key).await? {
        return committed_merge(old, &hash, operation_id, 2, request_id);
    }
    let Some(mut operation) = existing? else {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let Some(source) = parties::stored(db, tenant, operation.source_party_ref().as_str()).await?
    else {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_SOURCE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let Some(survivor) =
        parties::stored(db, tenant, operation.survivor_party_ref().as_str()).await?
    else {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_SURVIVOR_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if source.version() != source_version || survivor.version() != survivor_version {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_MERGE_STALE_PARTY",
            ErrorCode::Aborted,
        )));
    }
    // Compare the full set before the atomic D1 guard repeats it at UPDATE.
    // Keyset reads have a bounded response, not a bounded business inventory.
    let mut after = (String::new(), String::new(), String::new());
    let mut matched = 0;
    loop {
        let page = unmerge_link_review(
            db,
            tenant,
            &operation,
            (&after.0, &after.1, &after.2),
            100,
        )
        .await?;
        let end = matched + page.links.len();
        if reviewed_links.get(matched..end) != Some(page.links.as_slice())
            || (page.complete && end != reviewed_links.len())
        {
            return Ok(Err(MergeFault::domain(
                "IDENTITY_UNMERGE_LINK_REVIEW_REQUIRED",
                ErrorCode::Aborted,
            )));
        }
        matched = end;
        if page.complete {
            break;
        }
        let Some(last) = page.links.last() else {
            return Err(worker::Error::RustError(
                "IDENTITY_UNMERGE_LINK_CURSOR_INVALID".into(),
            ));
        };
        let (kind, resource, party) = last.key();
        after = (kind.to_owned(), resource.to_owned(), party.to_owned());
    }
    let graph = canonical_paths(
        db,
        tenant,
        operation.source_party_ref().as_str(),
        operation.survivor_party_ref().as_str(),
    )
    .await?;
    if let Err(e) = graph.without_operation(operation.operation_id()) {
        return Ok(Err(MergeFault::domain(e.code, ErrorCode::Aborted)));
    }
    let input = UnmergeMergeOperation {
        expected_version,
        decision_ref: match DecisionReference::try_new(format!("unmerge-{}", request_id)) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        decided_by: match ActorId::try_new(actor.identity.clone()) {
            Ok(x) => x,
            Err(e) => {
                return Ok(Err(MergeFault::domain(
                    e.to_string(),
                    ErrorCode::InvalidArgument,
                )));
            }
        },
        reason: match LineageDecisionReasonCode::try_new(reason) {
            Ok(x) => x,
            Err(e) => return Ok(Err(MergeFault::domain(e.code, ErrorCode::InvalidArgument))),
        },
        occurred_at_unix_nanos: now_nanos().max(operation.updated_at_unix_nanos() + 1),
    };
    if let Err(e) = operation.unmerge(input) {
        return Ok(Err(MergeFault::domain(e.code, ErrorCode::Aborted)));
    }
    let state = merge_encode(&operation)?;
    let _acknowledgement = bind(
        db,
        "UPDATE crm_identity_merge_records SET state=?,version=2,status='unmerged',
           unmerge_link_review=?,idem_key=?,idem_digest=?,request_id=?,actor=?
         WHERE tenant=? AND id=? AND version=? AND status='active'
           AND EXISTS(SELECT 1 FROM crm_party_records WHERE tenant=? AND id=? AND version=?)
           AND EXISTS(SELECT 1 FROM crm_party_records WHERE tenant=? AND id=? AND version=?)",
        &[
            JsValue::from_str(&state),
            JsValue::from_str(&review_state),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(operation_id),
            JsValue::from_f64(expected_version as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(operation.source_party_ref().as_str()),
            JsValue::from_f64(source_version as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(operation.survivor_party_ref().as_str()),
            JsValue::from_f64(survivor_version as f64),
        ],
    )?
    .run()
    .await;
    // The atomic receipt also covers a lost acknowledgement and concurrent retries.
    let receipt = match super::d1_write::require_receipt(
        merge_receipt(db, tenant, key),
        "IDENTITY_UNMERGE_COMMIT_UNCONFIRMED",
    )
    .await
    {
        Ok(receipt) => receipt,
        Err(failure) => return Ok(Err(failure)),
    };
    committed_merge(receipt, &hash, operation_id, 2, request_id)
}

// Historical identity decisions disclose the subject's own role only.
pub(super) fn prepare_approved_disclosure(
    db: &D1Database,
    actor: &super::access::Actor,
    case_id: &str,
    case_version: u64,
    targets: &[(String, u64)],
) -> Result<worker::d1::D1PreparedStatement> {
    let targets = serde_json::to_string(targets)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    bind(
        db,
        "SELECT m.state FROM crm_identity_merge_records m
         JOIN crm_privacy_approved_party_export_target v
           ON v.tenant=m.tenant AND (m.source_party=v.party_id OR m.survivor_party=v.party_id)
         JOIN json_each(?) i ON m.id=json_extract(i.value,'$[0]')
           AND m.version=json_extract(i.value,'$[1]')
         WHERE m.tenant=? AND v.case_id=? AND v.case_version=? AND m.status<>'active'
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=m.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')
         ORDER BY m.id",
        &[
            JsValue::from_str(&targets),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&case_version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
}

pub(super) fn decode_approved_disclosure(result: &worker::D1Result) -> Result<Vec<MergeOperation>> {
    result
        .results::<MergeStateRow>()?
        .into_iter()
        .map(|row| merge_decode(&row.state))
        .collect()
}

pub(super) async fn list_merges(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<MergeOperation>, Option<String>)> {
    let rows = bind(
        db,
        "SELECT state FROM crm_identity_merge_records WHERE tenant=?
          AND (source_party=? OR survivor_party=?) AND id>? ORDER BY id LIMIT ?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(party_id),
            JsValue::from_str(party_id),
            JsValue::from_str(after),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<MergeStateRow>()?;
    let mut all = rows
        .iter()
        .take(size)
        .map(|r| merge_decode(&r.state))
        .collect::<Result<Vec<_>>>()?;
    let next = if rows.len() > size {
        all.last().map(|x| x.operation_id().as_str().to_owned())
    } else {
        None
    };
    Ok((std::mem::take(&mut all), next))
}
pub(super) async fn resolve_canonical(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<Option<crm_identity_resolution::CanonicalResolution>> {
    let party = parties::stored(db, tenant, party_id).await?;
    let Some(_) = party else {
        return Ok(None);
    };
    let party_ref = PartyReference::try_new(party_id.to_owned())
        .map_err(|e| worker::Error::RustError(e.code))?;
    let resolution = canonical_paths(db, tenant, party_id, party_id)
        .await?
        .resolve(&party_ref)
        .map_err(|e| worker::Error::RustError(e.code))?;
    if parties::stored(db, tenant, resolution.canonical_party_ref().as_str())
        .await?
        .is_none()
    {
        return Err(worker::Error::RustError(
            "IDENTITY_MERGE_CANONICAL_PARTY_MISSING".to_owned(),
        ));
    }
    Ok(Some(resolution))
}

use crm_identity_resolution as candidate_domain;

#[derive(Deserialize)]
pub(super) struct CandidateCaseRow {
    id: String,
    left_party: String,
    right_party: String,
    version: i64,
    status: String,
    state: String,
    left_contact: String,
    right_contact: String,
    left_contact_version: i64,
    right_contact_version: i64,
}
impl CandidateCaseRow {
    pub(super) fn case(&self) -> Result<candidate_domain::DuplicateCandidateCase> {
        let case = candidate_domain::decode_duplicate_candidate_case_state(self.state.as_bytes())
            .map_err(|e| worker::Error::RustError(e.code))?;
        if case.case_id().as_str() != self.id
            || case.pair().left().as_str() != self.left_party
            || case.pair().right().as_str() != self.right_party
            || case.version() != self.version
            || candidate_status(&case) != self.status
        {
            return Err(worker::Error::RustError(
                "IDENTITY_CANDIDATE_INDEX_STATE_MISMATCH".into(),
            ));
        }
        Ok(case)
    }

    async fn witnesses_current(&self, db: &D1Database, tenant: &str) -> Result<bool> {
        let left = contact_points::load(db, tenant, &self.left_contact).await?;
        let right = contact_points::load(db, tenant, &self.right_contact).await?;
        let now = now_nanos();
        let (Some(left), Some(right)) = (left, right) else {
            return Ok(false);
        };
        Ok(left.version() == self.left_contact_version
            && right.version() == self.right_contact_version
            && left.party_ref().as_str() == self.left_party
            && right.party_ref().as_str() == self.right_party
            && matches!(
                left.kind(),
                ContactPointKind::Email | ContactPointKind::Phone
            )
            && left.kind() == right.kind()
            && left.status() == ContactPointStatus::Active
            && right.status() == ContactPointStatus::Active
            && left.is_valid_at(now)
            && right.is_valid_at(now)
            && left.verification().is_verified()
            && right.verification().is_verified()
            && left.normalized_value() == right.normalized_value())
    }

    // Advisory projection of the original evidence; not a write authorization.
    pub(super) async fn review_freshness(
        &self,
        db: &D1Database,
        tenant: &str,
    ) -> Result<&'static str> {
        let case = self.case()?;
        if candidate_status(&case) != "confirmed_duplicate" {
            return Ok("not_confirmed");
        }
        let left = parties::stored(db, tenant, &self.left_party).await?;
        let right = parties::stored(db, tenant, &self.right_party).await?;
        let (Some(left), Some(right)) = (left, right) else {
            return Ok("party_changed");
        };
        let evidence = case.current_evidence();
        if left.version() != evidence.left_party_version()
            || right.version() != evidence.right_party_version()
            || left.kind() != right.kind()
        {
            return Ok("party_changed");
        }
        if !self.witnesses_current(db, tenant).await? {
            return Ok("witness_changed");
        }
        Ok("current")
    }
}
pub(super) async fn candidate_case_row(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<CandidateCaseRow>> {
    bind(
        db,
        "SELECT id,left_party,right_party,version,status,state,left_contact,right_contact,
         left_contact_version,right_contact_version FROM crm_identity_candidate_cases
         WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<CandidateCaseRow>(None)
    .await
}
pub(super) async fn candidate_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<MergeReceipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_identity_candidate_receipts
         WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<MergeReceipt>(None)
    .await
}
pub(super) fn candidate_status(case: &candidate_domain::DuplicateCandidateCase) -> &'static str {
    match case.status() {
        candidate_domain::DuplicateCandidateCaseStatus::Open => "open",
        candidate_domain::DuplicateCandidateCaseStatus::Dismissed => "dismissed",
        candidate_domain::DuplicateCandidateCaseStatus::ConfirmedDuplicate => "confirmed_duplicate",
    }
}
pub(super) struct CandidateReviewInput {
    pub(super) left_party: String,
    pub(super) right_party: String,
    pub(super) left_party_version: i64,
    pub(super) right_party_version: i64,
    pub(super) left_contact: String,
    pub(super) right_contact: String,
    pub(super) left_contact_version: i64,
    pub(super) right_contact_version: i64,
    pub(super) action: String,
    pub(super) expected_version: Option<i64>,
    pub(super) key: String,
}
pub(super) struct CandidateReviewCommit {
    pub(super) case: candidate_domain::DuplicateCandidateCase,
    pub(super) replayed: bool,
    pub(super) original_request_id: String,
}
fn candidate_fault(error: crm_module_sdk::SdkError) -> MergeFault {
    MergeFault::Write(super::diagnostics::MutationFailure::Rejected(Box::new(
        error,
    )))
}
fn candidate_conflict(code: &str) -> MergeFault {
    MergeFault::Write(super::d1_write::rejected(
        code,
        crm_module_sdk::ErrorCategory::Conflict,
    ))
}
fn candidate_committed(
    receipt: MergeReceipt,
    digest: &str,
    id: &str,
    request_id: &str,
) -> Result<std::result::Result<CandidateReviewCommit, MergeFault>> {
    if receipt.digest != digest {
        return Ok(Err(candidate_conflict("IDEMPOTENCY_CONFLICT")));
    }
    let case = candidate_domain::decode_duplicate_candidate_case_state(receipt.state.as_bytes())
        .map_err(|e| worker::Error::RustError(e.code))?;
    if case.case_id().as_str() != id {
        return Ok(Err(candidate_conflict(
            "IDENTITY_CANDIDATE_RECEIPT_MISMATCH",
        )));
    }
    Ok(Ok(CandidateReviewCommit {
        case,
        replayed: receipt.original_request_id != request_id,
        original_request_id: receipt.original_request_id,
    }))
}
pub(super) async fn review_candidate(
    db: &D1Database,
    actor: &access::Actor,
    input: CandidateReviewInput,
    request_id: &str,
) -> Result<std::result::Result<CandidateReviewCommit, MergeFault>> {
    use candidate_domain as d;
    let tenant = &actor.tenant;
    let CandidateReviewInput {
        left_party,
        right_party,
        left_party_version,
        right_party_version,
        mut left_contact,
        mut right_contact,
        mut left_contact_version,
        mut right_contact_version,
        action,
        expected_version,
        key,
    } = input;
    if left_party >= right_party
        || !(8..=120).contains(&key.len())
        || !matches!(
            action.as_str(),
            "register" | "refresh" | "confirm" | "dismiss" | "reopen"
        )
        || (action == "register") != expected_version.is_none()
    {
        return Ok(Err(MergeFault::domain(
            "IDENTITY_CANDIDATE_REQUEST_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let pair = (|| {
        d::CanonicalPartyPair::try_new(
            d::PartyReference::try_new(left_party.clone())?,
            d::PartyReference::try_new(right_party.clone())?,
        )
    })();
    let pair = match pair {
        Ok(pair) => pair,
        Err(error) => return Ok(Err(candidate_fault(error))),
    };
    let id = match d::DuplicateCandidateCaseId::for_pair(&pair) {
        Ok(id) => id,
        Err(error) => return Ok(Err(candidate_fault(error))),
    };
    let digest = merge_digest(&json!([
        "candidate-review-v1",
        left_party,
        right_party,
        left_party_version,
        right_party_version,
        left_contact,
        right_contact,
        left_contact_version,
        right_contact_version,
        action,
        expected_version
    ]));
    if let Some(receipt) = candidate_receipt(db, tenant, &key).await? {
        return candidate_committed(receipt, &digest, id.as_str(), request_id);
    }
    let row = candidate_case_row(db, tenant, id.as_str()).await?;
    if (action == "register") != row.is_none() {
        return Ok(Err(candidate_conflict(
            "IDENTITY_CANDIDATE_CASE_STATE_CONFLICT",
        )));
    }
    let old = row.as_ref().map(CandidateCaseRow::case).transpose()?;
    if let Some(case) = &old
        && (expected_version != Some(case.version())
            || (candidate_status(case) == "open") == (action == "reopen"))
    {
        return Ok(Err(candidate_conflict(
            "IDENTITY_CANDIDATE_VERSION_OR_STATUS_CONFLICT",
        )));
    }
    let now = now_nanos();
    let occurred = old.as_ref().map_or(now, |case| {
        now.max(case.updated_at_unix_nanos().saturating_add(1))
    });
    let decision = matches!(action.as_str(), "confirm" | "dismiss");
    if decision {
        // Decisions refer to the immutable observed witness, not arbitrary
        // new evidence supplied by the operator.
        let row = row.as_ref().expect("decision requires existing case");
        if action == "confirm"
            && (left_contact != row.left_contact
                || right_contact != row.right_contact
                || left_contact_version != row.left_contact_version
                || right_contact_version != row.right_contact_version)
        {
            return Ok(Err(candidate_conflict(
                "IDENTITY_CANDIDATE_REFRESH_REQUIRED",
            )));
        }
        left_contact = row.left_contact.clone();
        right_contact = row.right_contact.clone();
        left_contact_version = row.left_contact_version;
        right_contact_version = row.right_contact_version;
    }
    let evidence = if action == "dismiss" {
        None
    } else {
        let Some(left) = parties::stored(db, tenant, &left_party).await? else {
            return Ok(Err(MergeFault::domain(
                "IDENTITY_PARTY_NOT_FOUND",
                ErrorCode::NotFound,
            )));
        };
        let Some(right) = parties::stored(db, tenant, &right_party).await? else {
            return Ok(Err(MergeFault::domain(
                "IDENTITY_PARTY_NOT_FOUND",
                ErrorCode::NotFound,
            )));
        };
        let Some(a) = contact_points::load(db, tenant, &left_contact).await? else {
            return Ok(Err(MergeFault::domain(
                "IDENTITY_WITNESS_NOT_FOUND",
                ErrorCode::NotFound,
            )));
        };
        let Some(b) = contact_points::load(db, tenant, &right_contact).await? else {
            return Ok(Err(MergeFault::domain(
                "IDENTITY_WITNESS_NOT_FOUND",
                ErrorCode::NotFound,
            )));
        };
        if left.version() != left_party_version
            || right.version() != right_party_version
            || a.party_ref().as_str() != left_party
            || b.party_ref().as_str() != right_party
            || a.version() != left_contact_version
            || b.version() != right_contact_version
            || !matches!(a.kind(), ContactPointKind::Email | ContactPointKind::Phone)
            || a.kind() != b.kind()
            || a.status() != ContactPointStatus::Active
            || b.status() != ContactPointStatus::Active
            || !a.is_valid_at(now)
            || !b.is_valid_at(now)
            || a.normalized_value() != b.normalized_value()
        {
            return Ok(Err(candidate_conflict("IDENTITY_CANDIDATE_SOURCE_CHANGED")));
        }
        let verified = a.verification().is_verified() && b.verification().is_verified();
        if action == "confirm" && (!verified || left.kind() != right.kind()) {
            return Ok(Err(candidate_conflict(
                "IDENTITY_CANDIDATE_VERIFIED_WITNESS_REQUIRED",
            )));
        }
        let evidence_ref = merge_digest(&json!([
            "contact-observation-v1",
            left_contact,
            left_contact_version,
            right_contact,
            right_contact_version
        ]));
        let built = (|| {
            let signal = d::MatchSignal::try_new(
                d::SignalKindCode::try_new(match (a.kind(), verified) {
                    (ContactPointKind::Phone, true) => "shared_verified_phone_observation",
                    (ContactPointKind::Phone, false) => "shared_recorded_phone_observation",
                    (_, true) => "shared_verified_email_observation",
                    (_, false) => "shared_recorded_email_observation",
                })?,
                d::SignalSourceCode::try_new("contact_points")?,
                d::EvidenceReference::try_new(evidence_ref)?,
                0,
            )?;
            d::MatchEvidenceSnapshot::try_new(
                pair.left().clone(),
                left_party_version,
                pair.right().clone(),
                right_party_version,
                d::MatcherProfileCode::try_new("contact_observation_v1")?,
                0,
                vec![signal],
                occurred,
            )
        })();
        let snapshot = match built {
            Ok(snapshot) => snapshot,
            Err(error) => return Ok(Err(candidate_fault(error))),
        };
        if action == "confirm" {
            let previous = old.as_ref().expect("existing case").current_evidence();
            if previous.left_party_version() != snapshot.left_party_version()
                || previous.right_party_version() != snapshot.right_party_version()
                || previous.signals() != snapshot.signals()
            {
                return Ok(Err(candidate_conflict(
                    "IDENTITY_CANDIDATE_REFRESH_REQUIRED",
                )));
            }
        }
        Some(snapshot)
    };
    let case = if let Some(mut case) = old {
        let expected = case.version();
        let result = if action == "refresh" {
            case.refresh_evidence(d::RefreshDuplicateCandidateEvidence {
                expected_version: expected,
                evidence: evidence.expect("refresh evidence"),
                occurred_at_unix_nanos: occurred,
            })
        } else if action == "reopen" {
            case.supersede_decision(d::RefreshDuplicateCandidateEvidence {
                expected_version: expected,
                evidence: evidence.expect("superseding evidence"),
                occurred_at_unix_nanos: occurred,
            })
        } else {
            let reason = d::DecisionReasonCode::try_new(if action == "confirm" {
                "operator_confirmed_duplicate"
            } else {
                "distinct_or_insufficient_evidence"
            })
            .expect("static reason");
            let command = d::DecideDuplicateCandidateCase {
                expected_version: expected,
                reason,
                occurred_at_unix_nanos: occurred,
            };
            if action == "confirm" {
                case.confirm_duplicate(command)
            } else {
                case.dismiss(command)
            }
        };
        if let Err(error) = result {
            return Ok(Err(candidate_fault(error)));
        }
        case
    } else {
        match d::DuplicateCandidateCase::create(d::CreateDuplicateCandidateCase {
            evidence: evidence.expect("register evidence"),
            occurred_at_unix_nanos: occurred,
        }) {
            Ok(case) => case,
            Err(error) => return Ok(Err(candidate_fault(error))),
        }
    };
    let state = String::from_utf8(
        d::encode_duplicate_candidate_case_state(&case)
            .map_err(|e| worker::Error::RustError(e.code))?,
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))?;
    // State, indexed witnesses, CAS, receipt and audit share one D1 statement.
    let mut args = vec![
        JsValue::from_str(&left_contact),
        JsValue::from_str(&right_contact),
        JsValue::from_f64(left_contact_version as f64),
        JsValue::from_f64(right_contact_version as f64),
        JsValue::from_str(&state),
        JsValue::from_f64(case.version() as f64),
        JsValue::from_str(candidate_status(&case)),
        JsValue::from_str(&action),
        JsValue::from_str(&key),
        JsValue::from_str(&digest),
        JsValue::from_str(request_id),
        JsValue::from_str(&actor.identity),
        JsValue::from_str(tenant),
        JsValue::from_str(id.as_str()),
    ];
    let statement = if let Some(expected) = expected_version {
        args.push(JsValue::from_f64(expected as f64));
        "UPDATE crm_identity_candidate_cases SET left_contact=?,right_contact=?,left_contact_version=?,
         right_contact_version=?,state=?,version=?,status=?,last_action=?,idem_key=?,idem_digest=?,
         request_id=?,actor=? WHERE tenant=? AND id=? AND version=?"
    } else {
        args.push(JsValue::from_str(&left_party));
        args.push(JsValue::from_str(&right_party));
        "INSERT INTO crm_identity_candidate_cases(left_contact,right_contact,left_contact_version,
         right_contact_version,state,version,status,last_action,idem_key,idem_digest,request_id,
         actor,tenant,id,left_party,right_party) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    };
    let _acknowledgement = bind(db, statement, &args)?.run().await;
    let receipt = match super::d1_write::require_receipt(
        candidate_receipt(db, tenant, &key),
        "IDENTITY_CANDIDATE_COMMIT_UNCONFIRMED",
    )
    .await
    {
        Ok(receipt) => receipt,
        Err(failure) => return Ok(Err(failure)),
    };
    candidate_committed(receipt, &digest, id.as_str(), request_id)
}

pub(super) async fn candidate_privacy_inventory(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<(Vec<crm_customer_privacy::ScopeResource>, u32)> {
    use crm_customer_privacy::{EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};

    let invalid = || worker::Error::RustError("IDENTITY_CANDIDATE_PRIVACY_INVALID".into());
    let retention = RetentionPolicyId::try_new(
        candidate_domain::DUPLICATE_CANDIDATE_CASE_STATE_RETENTION_POLICY_ID,
    )
    .map_err(|_| invalid())?;
    let mut resources = Vec::new();
    let mut after = String::new();
    let mut pages = 0u32;
    loop {
        let rows = bind(
            db,
            "SELECT id,left_party,right_party,version,status,state,left_contact,right_contact,
             left_contact_version,right_contact_version FROM crm_identity_candidate_cases
             WHERE tenant=? AND (left_party=? OR right_party=?) AND id>? ORDER BY id LIMIT ?",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
                JsValue::from_f64(100.0),
            ],
        )?
        .all()
        .await?
        .results::<CandidateCaseRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let case = row.case()?;
            if row.id <= after
                || (case.pair().left().as_str() != party_id
                    && case.pair().right().as_str() != party_id)
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    "crm.identity-resolution.candidate-case",
                    RecordId::try_new(row.id.clone()).map_err(|_| invalid())?,
                    u64::try_from(case.version()).map_err(|_| invalid())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after = row.id;
        }
        if terminal {
            break;
        }
    }
    Ok((resources, pages))
}
