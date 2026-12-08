//! Original crm-data-quality owner adapter. The domain crate owns every
//! invariant; this module owns only tenant-bound D1 persistence and orchestration.
use super::{access, access_members, bind, parties};
use crm_data_quality::{
    EvaluatedPartyKind, PartyCompletenessProfileVersion, PartyCompletenessResult,
    PartyEvaluationInputSnapshot, PartyEvaluationJob, PartyFinding, PartyFindingObservation,
    PartyQualityInput, PartyRuleOutcome, PartyRuleSetVersion, QualitySeverity,
    builtin_party_name_review_rules_v1, decode_finding_observation_state, decode_finding_state,
    decode_party_completeness_profile_version_state, decode_party_completeness_result_state,
    decode_party_evaluation_input_state, decode_party_evaluation_job_state,
    decode_party_rule_set_version_state, decode_rule_outcome_state,
    encode_finding_observation_state, encode_finding_state,
    encode_party_completeness_profile_version_state, encode_party_completeness_result_state,
    encode_party_evaluation_input_state, encode_party_evaluation_job_state,
    encode_party_rule_set_version_state, encode_rule_outcome_state,
    party_completeness_profile_rule_set_version_id_from_state,
};
use crm_module_sdk::{ActorId, RecordId, TenantId};
use crm_parties::{Party, PartyKind};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement, Result};

#[derive(Deserialize)]
struct StoredState {
    state: String,
}
#[derive(Deserialize)]
struct StoredVersioned {
    state: String,
    version: i64,
    request_id: String,
}
#[derive(Deserialize)]
struct StoredReceipt {
    operation: String,
    digest: String,
    state: String,
    original_request_id: String,
}
#[derive(Deserialize)]
struct StoredFindingView {
    id: String,
    state: String,
    version: i64,
    observation_state: String,
}

pub(super) struct Saved<T> {
    pub(super) value: T,
    pub(super) version: i64,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}
pub(super) struct CommitEvidence {
    pub(super) operation: String,
    pub(super) resource_id: String,
    pub(super) resource_version: i64,
    pub(super) original_request_id: String,
}

pub(super) struct FindingRecord {
    pub(super) finding: PartyFinding,
    pub(super) observation: PartyFindingObservation,
    pub(super) version: i64,
}
pub(super) struct FindingPage {
    pub(super) items: Vec<FindingRecord>,
    pub(super) next: Option<String>,
}

#[derive(Clone, Copy)]
struct FindingWriteContext<'a> {
    action: &'a str,
    request_id: &'a str,
    idem_key: Option<&'a str>,
    idem_digest: Option<&'a str>,
}

pub(super) struct EvaluationRequest<'a> {
    pub(super) party_id: &'a str,
    pub(super) expected_party_version: i64,
    pub(super) rule_set_id: &'a str,
    pub(super) profile_id: &'a str,
    pub(super) key: &'a str,
    pub(super) request_id: &'a str,
}

struct FindingListFilter<'a> {
    party_id: Option<&'a str>,
    assigned: Option<&'a str>,
    status: Option<&'a str>,
    severity: Option<&'a str>,
    after: &'a str,
    size: usize,
}

pub(super) struct FindingMutationCommand<'a> {
    pub(super) finding_id: &'a str,
    pub(super) expected_version: i64,
    pub(super) action: &'a str,
    pub(super) assigned_actor: Option<&'a str>,
    pub(super) expected_observation: Option<&'a str>,
    pub(super) waiver_reason: Option<&'a str>,
    pub(super) key: &'a str,
    pub(super) request_id: &'a str,
}

fn error(code: impl Into<String>) -> worker::Error {
    worker::Error::RustError(code.into())
}
fn encode_text(bytes: Vec<u8>) -> Result<String> {
    String::from_utf8(bytes).map_err(|_| error("DATA_QUALITY_STATE_ENCODING_INVALID"))
}
fn digest(operation: &str, bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(operation.as_bytes());
    hasher.update([0]);
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}
fn valid_key(key: &str) -> Result<()> {
    if (8..=120).contains(&key.len()) {
        Ok(())
    } else {
        Err(error("IDEMPOTENCY_KEY_REQUIRED"))
    }
}
async fn prior_receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<StoredReceipt>> {
    bind(db,
        "SELECT operation,digest,state,original_request_id FROM crm_data_quality_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)])?
        .first::<StoredReceipt>(None).await
}
fn check_receipt(receipt: &StoredReceipt, operation: &str, expected_digest: &str) -> Result<()> {
    if receipt.operation == operation && receipt.digest == expected_digest {
        Ok(())
    } else {
        Err(error("DATA_QUALITY_IDEMPOTENCY_CONFLICT"))
    }
}
async fn receipt_alias(
    db: &D1Database,
    tenant: &str,
    key: &str,
    operation: &str,
    digest: &str,
    state: &str,
    original_request_id: &str,
) -> Result<()> {
    bind(db,
        "INSERT OR IGNORE INTO crm_data_quality_receipts(tenant,key,operation,digest,state,original_request_id) VALUES(?,?,?,?,?,?)",
        &[JsValue::from_str(tenant), JsValue::from_str(key), JsValue::from_str(operation),
          JsValue::from_str(digest), JsValue::from_str(state), JsValue::from_str(original_request_id)])?
        .run().await?;
    let stored = prior_receipt(db, tenant, key)
        .await?
        .ok_or_else(|| error("DATA_QUALITY_RECEIPT_WRITE_FAILED"))?;
    check_receipt(&stored, operation, digest)?;
    if stored.original_request_id != original_request_id {
        return Err(error("DATA_QUALITY_IDEMPOTENCY_CONFLICT"));
    }
    Ok(())
}
fn receipt_id(state: &str, field: &str) -> Result<String> {
    let value: Value =
        serde_json::from_str(state).map_err(|_| error("DATA_QUALITY_RECEIPT_STATE_INVALID"))?;
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| error("DATA_QUALITY_RECEIPT_STATE_INVALID"))
}
pub(super) async fn commit_evidence(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<CommitEvidence>> {
    let Some(receipt) = prior_receipt(db, tenant, key).await? else {
        return Ok(None);
    };
    if receipt.original_request_id.is_empty() {
        return Ok(None);
    }
    let (field, default_version) = match receipt.operation.as_str() {
        "publish_rule_set" => ("rule_set_version_id", 1),
        "publish_completeness_profile" => ("completeness_profile_version_id", 1),
        "request_evaluation" => ("evaluation_job_id", 1),
        "assign" | "acknowledge" | "waive" => ("finding_id", 0),
        _ => return Ok(None),
    };
    let resource_id = receipt_id(&receipt.state, field)?;
    let resource_version = if default_version == 0 {
        serde_json::from_str::<Value>(&receipt.state)
            .ok()
            .and_then(|value| value.get("version").and_then(Value::as_i64))
            .unwrap_or_default()
    } else {
        default_version
    };
    if resource_version <= 0 {
        return Err(error("DATA_QUALITY_RECEIPT_STATE_INVALID"));
    }
    Ok(Some(CommitEvidence {
        operation: receipt.operation,
        resource_id,
        resource_version,
        original_request_id: receipt.original_request_id,
    }))
}
fn tenant_id(actor: &access::Actor) -> Result<TenantId> {
    TenantId::try_new(actor.tenant.clone()).map_err(|_| error("DATA_QUALITY_TENANT_INVALID"))
}
fn record_id(value: &str) -> Result<RecordId> {
    RecordId::try_new(value.to_owned()).map_err(|_| error("DATA_QUALITY_RECORD_ID_INVALID"))
}
fn encode_party_rule_set(value: &PartyRuleSetVersion) -> Result<String> {
    encode_text(encode_party_rule_set_version_state(value).map_err(|e| error(e.code))?)
}
fn encode_party_profile(value: &PartyCompletenessProfileVersion) -> Result<String> {
    encode_text(encode_party_completeness_profile_version_state(value).map_err(|e| error(e.code))?)
}
fn encode_job(value: &PartyEvaluationJob) -> Result<String> {
    encode_text(encode_party_evaluation_job_state(value).map_err(|e| error(e.code))?)
}
fn encode_input(value: &PartyEvaluationInputSnapshot) -> Result<String> {
    encode_text(encode_party_evaluation_input_state(value).map_err(|e| error(e.code))?)
}
fn encode_outcome(value: &PartyRuleOutcome) -> Result<String> {
    encode_text(encode_rule_outcome_state(value).map_err(|e| error(e.code))?)
}
fn encode_completeness(value: &PartyCompletenessResult) -> Result<String> {
    encode_text(encode_party_completeness_result_state(value).map_err(|e| error(e.code))?)
}
fn encode_finding(value: &PartyFinding) -> Result<String> {
    encode_text(encode_finding_state(value).map_err(|e| error(e.code))?)
}
fn encode_observation(value: &PartyFindingObservation) -> Result<String> {
    encode_text(encode_finding_observation_state(value).map_err(|e| error(e.code))?)
}

async fn rule_set_row(db: &D1Database, tenant: &str, id: &str) -> Result<Option<StoredVersioned>> {
    bind(db,
        "SELECT state,1 AS version,request_id FROM crm_data_quality_rule_set_versions WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)])?
        .first::<StoredVersioned>(None).await
}
pub(super) async fn get_rule_set(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<PartyRuleSetVersion>> {
    rule_set_row(db, tenant, id)
        .await?
        .map(|row| {
            decode_party_rule_set_version_state(row.state.as_bytes()).map_err(|e| error(e.code))
        })
        .transpose()
}
pub(super) async fn latest_rule_set(
    db: &D1Database,
    tenant: &str,
) -> Result<Option<PartyRuleSetVersion>> {
    let row = bind(db,
        "SELECT state,1 AS version,request_id FROM crm_data_quality_rule_set_versions WHERE tenant=? ORDER BY created_at_unix_nanos DESC,id DESC LIMIT 1",
        &[JsValue::from_str(tenant)])?
        .first::<StoredVersioned>(None).await?;
    row.map(|value| {
        decode_party_rule_set_version_state(value.state.as_bytes()).map_err(|e| error(e.code))
    })
    .transpose()
}
pub(super) async fn publish_rule_set(
    db: &D1Database,
    actor: &access::Actor,
    value: &PartyRuleSetVersion,
    key: &str,
    request_id: &str,
) -> Result<Saved<PartyRuleSetVersion>> {
    valid_key(key)?;
    let state = encode_party_rule_set(value)?;
    let hash = digest("publish_rule_set", state.as_bytes());
    if let Some(old) = prior_receipt(db, &actor.tenant, key).await? {
        check_receipt(&old, "publish_rule_set", &hash)?;
        let id = receipt_id(&old.state, "rule_set_version_id")?;
        let saved = get_rule_set(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| error("DATA_QUALITY_RULE_SET_NOT_FOUND"))?;
        return Ok(Saved {
            value: saved,
            version: 1,
            replayed: true,
            original_request_id: Some(old.original_request_id),
        });
    }
    let id = value.version_id().as_str();
    if let Some(old) = rule_set_row(db, &actor.tenant, id).await? {
        let saved =
            decode_party_rule_set_version_state(old.state.as_bytes()).map_err(|e| error(e.code))?;
        receipt_alias(
            db,
            &actor.tenant,
            key,
            "publish_rule_set",
            &hash,
            &serde_json::json!({"rule_set_version_id": id}).to_string(),
            &old.request_id,
        )
        .await?;
        return Ok(Saved {
            value: saved,
            version: 1,
            replayed: true,
            original_request_id: Some(old.request_id),
        });
    }
    let result = bind(db,
        "INSERT INTO crm_data_quality_rule_set_versions(tenant,id,state,created_at_unix_nanos,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?)",
        &[JsValue::from_str(&actor.tenant), JsValue::from_str(id), JsValue::from_str(&state),
          JsValue::from_f64(super::now_nanos() as f64), JsValue::from_str(key),
          JsValue::from_str(&hash), JsValue::from_str(request_id), JsValue::from_str(&actor.identity)])?
        .run().await?;
    if !result.success() {
        if let Some(old) = rule_set_row(db, &actor.tenant, id).await? {
            let saved = decode_party_rule_set_version_state(old.state.as_bytes())
                .map_err(|e| error(e.code))?;
            receipt_alias(
                db,
                &actor.tenant,
                key,
                "publish_rule_set",
                &hash,
                &serde_json::json!({"rule_set_version_id": id}).to_string(),
                &old.request_id,
            )
            .await?;
            return Ok(Saved {
                value: saved,
                version: 1,
                replayed: true,
                original_request_id: Some(old.request_id),
            });
        }
        return Err(error("DATA_QUALITY_RULE_SET_WRITE_FAILED"));
    }
    Ok(Saved {
        value: value.clone(),
        version: 1,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    })
}

async fn profile_row(db: &D1Database, tenant: &str, id: &str) -> Result<Option<StoredVersioned>> {
    bind(db,
        "SELECT state,1 AS version,request_id FROM crm_data_quality_completeness_profile_versions WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)])?
        .first::<StoredVersioned>(None).await
}
pub(super) async fn get_profile(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<PartyCompletenessProfileVersion>> {
    let Some(row) = profile_row(db, tenant, id).await? else {
        return Ok(None);
    };
    let rule_id = party_completeness_profile_rule_set_version_id_from_state(row.state.as_bytes())
        .map_err(|e| error(e.code))?;
    let Some(rule_set) = get_rule_set(db, tenant, &rule_id).await? else {
        return Err(error("DATA_QUALITY_RULE_SET_NOT_FOUND"));
    };
    decode_party_completeness_profile_version_state(row.state.as_bytes(), &rule_set)
        .map(Some)
        .map_err(|e| error(e.code))
}
pub(super) async fn latest_profile(
    db: &D1Database,
    tenant: &str,
) -> Result<Option<PartyCompletenessProfileVersion>> {
    let row = bind(db,
        "SELECT id,state,1 AS version,request_id FROM crm_data_quality_completeness_profile_versions WHERE tenant=? ORDER BY created_at_unix_nanos DESC,id DESC LIMIT 1",
        &[JsValue::from_str(tenant)])?
        .first::<StoredVersioned>(None).await?;
    match row {
        None => Ok(None),
        Some(value) => {
            let id = serde_json::from_str::<Value>(&value.state)
                .ok()
                .and_then(|v| {
                    v.get("version_id")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .unwrap_or_default();
            if id.is_empty() {
                return Err(error("DATA_QUALITY_PROFILE_STATE_INVALID"));
            }
            get_profile(db, tenant, &id).await
        }
    }
}
pub(super) async fn publish_profile(
    db: &D1Database,
    actor: &access::Actor,
    value: &PartyCompletenessProfileVersion,
    key: &str,
    request_id: &str,
) -> Result<Saved<PartyCompletenessProfileVersion>> {
    valid_key(key)?;
    let state = encode_party_profile(value)?;
    let hash = digest("publish_completeness_profile", state.as_bytes());
    if let Some(old) = prior_receipt(db, &actor.tenant, key).await? {
        check_receipt(&old, "publish_completeness_profile", &hash)?;
        let id = receipt_id(&old.state, "completeness_profile_version_id")?;
        let saved = get_profile(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| error("DATA_QUALITY_PROFILE_NOT_FOUND"))?;
        return Ok(Saved {
            value: saved,
            version: 1,
            replayed: true,
            original_request_id: Some(old.original_request_id),
        });
    }
    let id = value.version_id().as_str();
    if let Some(old) = profile_row(db, &actor.tenant, id).await? {
        let saved = get_profile(db, &actor.tenant, id)
            .await?
            .ok_or_else(|| error("DATA_QUALITY_PROFILE_NOT_FOUND"))?;
        receipt_alias(
            db,
            &actor.tenant,
            key,
            "publish_completeness_profile",
            &hash,
            &serde_json::json!({"completeness_profile_version_id": id}).to_string(),
            &old.request_id,
        )
        .await?;
        return Ok(Saved {
            value: saved,
            version: 1,
            replayed: true,
            original_request_id: Some(old.request_id),
        });
    }
    let result = bind(db,
        "INSERT INTO crm_data_quality_completeness_profile_versions(tenant,id,rule_set_version_id,state,created_at_unix_nanos,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?)",
        &[JsValue::from_str(&actor.tenant), JsValue::from_str(id),
          JsValue::from_str(value.rule_set_version_id().as_str()), JsValue::from_str(&state),
          JsValue::from_f64(super::now_nanos() as f64), JsValue::from_str(key),
          JsValue::from_str(&hash), JsValue::from_str(request_id), JsValue::from_str(&actor.identity)])?
        .run().await?;
    if !result.success() {
        if let Some(old) = profile_row(db, &actor.tenant, id).await? {
            let saved = get_profile(db, &actor.tenant, id)
                .await?
                .ok_or_else(|| error("DATA_QUALITY_PROFILE_NOT_FOUND"))?;
            receipt_alias(
                db,
                &actor.tenant,
                key,
                "publish_completeness_profile",
                &hash,
                &serde_json::json!({"completeness_profile_version_id": id}).to_string(),
                &old.request_id,
            )
            .await?;
            return Ok(Saved {
                value: saved,
                version: 1,
                replayed: true,
                original_request_id: Some(old.request_id),
            });
        }
        return Err(error("DATA_QUALITY_PROFILE_WRITE_FAILED"));
    }
    Ok(Saved {
        value: value.clone(),
        version: 1,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    })
}

async fn job_row(db: &D1Database, tenant: &str, id: &str) -> Result<Option<StoredVersioned>> {
    bind(db,
        "SELECT state,version,request_id FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)])?
        .first::<StoredVersioned>(None).await
}
pub(super) async fn get_job(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<PartyEvaluationJob>> {
    job_row(db, tenant, id)
        .await?
        .map(|row| {
            decode_party_evaluation_job_state(row.state.as_bytes()).map_err(|e| error(e.code))
        })
        .transpose()
}
pub(super) async fn latest_job_for_party(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<Option<PartyEvaluationJob>> {
    let row = bind(
        db,
        "SELECT state,version,request_id FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=? ORDER BY party_version DESC,created_at_unix_nanos DESC,id DESC LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id)],
    )?
    .first::<StoredVersioned>(None)
    .await?;
    row.map(|value| {
        decode_party_evaluation_job_state(value.state.as_bytes()).map_err(|e| error(e.code))
    })
    .transpose()
}
pub(super) async fn get_completeness(
    db: &D1Database,
    tenant: &str,
    job_id: &str,
) -> Result<Option<PartyCompletenessResult>> {
    let row = bind(
        db,
        "SELECT state FROM crm_data_quality_completeness_results WHERE tenant=? AND job_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(job_id)],
    )?
    .first::<StoredState>(None)
    .await?;
    row.map(|value| {
        decode_party_completeness_result_state(value.state.as_bytes()).map_err(|e| error(e.code))
    })
    .transpose()
}

async fn find_by_rule(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    rule_set_id: &str,
    rule_key: &str,
) -> Result<Option<StoredVersioned>> {
    bind(db,
        "SELECT state,version,request_id FROM crm_data_quality_findings WHERE tenant=? AND party_id=? AND rule_set_version_id=? AND rule_key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id),
          JsValue::from_str(rule_set_id), JsValue::from_str(rule_key)])?
        .first::<StoredVersioned>(None).await
}
async fn finding_row(db: &D1Database, tenant: &str, id: &str) -> Result<Option<StoredVersioned>> {
    bind(
        db,
        "SELECT state,version,request_id FROM crm_data_quality_findings WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<StoredVersioned>(None)
    .await
}
async fn insert_finding_statements(
    db: &D1Database,
    statements: &mut Vec<D1PreparedStatement>,
    actor: &access::Actor,
    finding: &PartyFinding,
    version: i64,
    context: FindingWriteContext<'_>,
) -> Result<()> {
    let state = encode_finding(finding)?;
    statements.push(bind(db,
        "INSERT INTO crm_data_quality_findings(tenant,id,party_id,rule_set_version_id,rule_key,state,version,last_action,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        &[JsValue::from_str(&actor.tenant), JsValue::from_str(finding.finding_id()),
          JsValue::from_str(finding.party_id().as_str()), JsValue::from_str(finding.rule_set_version_id()),
          JsValue::from_str(finding.rule_key().as_str()), JsValue::from_str(&state),
          JsValue::from_f64(version as f64), JsValue::from_str(context.action),
          context.idem_key.map(JsValue::from_str).unwrap_or(JsValue::NULL),
          context.idem_digest.map(JsValue::from_str).unwrap_or(JsValue::NULL),
          JsValue::from_str(context.request_id), JsValue::from_str(&actor.identity)])?);
    Ok(())
}
async fn update_finding_statements(
    db: &D1Database,
    statements: &mut Vec<D1PreparedStatement>,
    actor: &access::Actor,
    finding: &PartyFinding,
    old_version: i64,
    context: FindingWriteContext<'_>,
) -> Result<()> {
    let state = encode_finding(finding)?;
    statements.push(bind(db,
        "UPDATE crm_data_quality_findings SET state=?,version=version+1,last_action=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=?",
        &[JsValue::from_str(&state), JsValue::from_str(context.action),
          context.idem_key.map(JsValue::from_str).unwrap_or(JsValue::NULL),
          context.idem_digest.map(JsValue::from_str).unwrap_or(JsValue::NULL),
          JsValue::from_str(context.request_id), JsValue::from_str(&actor.identity),
          JsValue::from_str(&actor.tenant), JsValue::from_str(finding.finding_id()),
          JsValue::from_f64(old_version as f64)])?);
    Ok(())
}

pub(super) async fn request_evaluation(
    db: &D1Database,
    actor: &access::Actor,
    request: EvaluationRequest<'_>,
) -> Result<Saved<PartyEvaluationJob>> {
    let EvaluationRequest {
        party_id,
        expected_party_version,
        rule_set_id,
        profile_id,
        key,
        request_id,
    } = request;
    valid_key(key)?;
    if expected_party_version <= 0 {
        return Err(error("DATA_QUALITY_PARTY_VERSION_INVALID"));
    }
    let payload = serde_json::to_vec(&(party_id, expected_party_version, rule_set_id, profile_id))
        .map_err(|_| error("DATA_QUALITY_REQUEST_INVALID"))?;
    let hash = digest("request_evaluation", &payload);
    if let Some(old) = prior_receipt(db, &actor.tenant, key).await? {
        check_receipt(&old, "request_evaluation", &hash)?;
        let id = receipt_id(&old.state, "evaluation_job_id")?;
        let saved = get_job(db, &actor.tenant, &id)
            .await?
            .ok_or_else(|| error("DATA_QUALITY_EVALUATION_JOB_NOT_FOUND"))?;
        return Ok(Saved {
            value: saved,
            version: 1,
            replayed: true,
            original_request_id: Some(old.original_request_id),
        });
    }
    let (party, party_version) = parties::stored_versioned(db, &actor.tenant, party_id)
        .await?
        .ok_or_else(|| error("PARTIES_NOT_FOUND"))?;
    if party_version != expected_party_version || party.version() != expected_party_version {
        return Err(error("DATA_QUALITY_PARTY_VERSION_CONFLICT"));
    }
    let rule_set = get_rule_set(db, &actor.tenant, rule_set_id)
        .await?
        .ok_or_else(|| error("DATA_QUALITY_RULE_SET_NOT_FOUND"))?;
    let profile = get_profile(db, &actor.tenant, profile_id)
        .await?
        .ok_or_else(|| error("DATA_QUALITY_PROFILE_NOT_FOUND"))?;
    if profile.rule_set_version_id() != rule_set.version_id() {
        return Err(error("DATA_QUALITY_PROFILE_RULE_SET_MISMATCH"));
    }
    let identity = format!(
        "{}|{}|{}|{}|{}",
        actor.tenant, party_id, party_version, rule_set_id, profile_id
    );
    let identity_hash = digest("evaluation_identity", identity.as_bytes());
    let job_id = format!("dq-eval-{}", &identity_hash[..32]);
    if let Some(old) = job_row(db, &actor.tenant, &job_id).await? {
        let saved =
            decode_party_evaluation_job_state(old.state.as_bytes()).map_err(|e| error(e.code))?;
        receipt_alias(
            db,
            &actor.tenant,
            key,
            "request_evaluation",
            &hash,
            &serde_json::json!({"evaluation_job_id": job_id}).to_string(),
            &old.request_id,
        )
        .await?;
        return Ok(Saved {
            value: saved,
            version: old.version,
            replayed: true,
            original_request_id: Some(old.request_id),
        });
    }
    let now = super::now_nanos().max(1);
    let tenant = tenant_id(actor)?;
    let job_id_record = record_id(&job_id)?;
    let party_id_record = record_id(party_id)?;
    let created =
        PartyEvaluationJob::create(job_id_record, party_id_record, &rule_set, &profile, now)
            .map_err(|e| error(e.code))?;
    let kind = match party.kind() {
        PartyKind::Person => EvaluatedPartyKind::Person,
        PartyKind::Organization => EvaluatedPartyKind::Organization,
    };
    let (staged, input) = created
        .stage(
            kind,
            party.display_name().to_owned(),
            party_version,
            now + 1,
        )
        .map_err(|e| error(e.code))?;
    let quality_input = PartyQualityInput::try_new(kind, party.display_name().to_owned())
        .map_err(|e| error(e.code))?;
    let evaluations = rule_set.evaluate(&quality_input);
    let mut outcomes = Vec::with_capacity(evaluations.len());
    for evaluation in &evaluations {
        outcomes.push(
            PartyRuleOutcome::evaluate(&staged, evaluation, now + 2).map_err(|e| error(e.code))?,
        );
    }
    let failed = outcomes.iter().filter(|outcome| !outcome.passed()).count() as u32;
    let materialized = staged
        .record_materialized_outcomes(outcomes.len() as u32, failed, now + 2)
        .map_err(|e| error(e.code))?;
    let completeness =
        PartyCompletenessResult::compute(&materialized, &profile, &outcomes, now + 2)
            .map_err(|e| error(e.code))?;
    let completed = materialized
        .complete(outcomes.len() as u32, failed, now + 2)
        .map_err(|e| error(e.code))?;
    let job_state = encode_job(&completed)?;
    let input_state = encode_input(&input)?;
    let completeness_state = encode_completeness(&completeness)?;
    let mut statements = Vec::new();
    statements.push(bind(db,
        "INSERT INTO crm_data_quality_evaluation_jobs(tenant,id,party_id,party_version,rule_set_version_id,profile_version_id,state,version,created_at_unix_nanos,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        &[JsValue::from_str(&actor.tenant), JsValue::from_str(&job_id),
          JsValue::from_str(party_id), JsValue::from_f64(party_version as f64),
          JsValue::from_str(rule_set_id), JsValue::from_str(profile_id), JsValue::from_str(&job_state),
          JsValue::from_f64(1.0), JsValue::from_f64(now as f64), JsValue::from_str(key),
          JsValue::from_str(&hash), JsValue::from_str(request_id), JsValue::from_str(&actor.identity)])?);
    statements.push(bind(
        db,
        "INSERT INTO crm_data_quality_evaluation_inputs(tenant,job_id,state) VALUES(?,?,?)",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&job_id),
            JsValue::from_str(&input_state),
        ],
    )?);
    for outcome in &outcomes {
        let state = encode_outcome(outcome)?;
        statements.push(bind(db,
            "INSERT INTO crm_data_quality_rule_outcomes(tenant,job_id,outcome_id,rule_key,state) VALUES(?,?,?,?,?)",
            &[JsValue::from_str(&actor.tenant), JsValue::from_str(&job_id),
              JsValue::from_str(outcome.outcome_id()), JsValue::from_str(outcome.rule_key().as_str()),
              JsValue::from_str(&state)])?);
    }
    statements.push(bind(
        db,
        "INSERT INTO crm_data_quality_completeness_results(tenant,job_id,id,state) VALUES(?,?,?,?)",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&job_id),
            JsValue::from_str(completeness.result_id()),
            JsValue::from_str(&completeness_state),
        ],
    )?);

    for (rule, outcome) in rule_set.rules().iter().zip(outcomes.iter()) {
        let existing = find_by_rule(
            db,
            &actor.tenant,
            party_id,
            rule_set_id,
            rule.rule_key().as_str(),
        )
        .await?;
        if !outcome.passed() {
            let observation =
                PartyFindingObservation::observe_failure(tenant.clone(), rule, outcome)
                    .map_err(|e| error(e.code))?;
            let observation_state = encode_observation(&observation)?;
            match existing {
                None => {
                    let finding =
                        PartyFinding::open(rule, &observation).map_err(|e| error(e.code))?;
                    insert_finding_statements(
                        db,
                        &mut statements,
                        actor,
                        &finding,
                        1,
                        FindingWriteContext {
                            action: "open",
                            request_id,
                            idem_key: None,
                            idem_digest: None,
                        },
                    )
                    .await?;
                    statements.push(bind(db,
                        "INSERT INTO crm_data_quality_finding_observations(tenant,finding_id,id,party_version,state,request_id,actor) VALUES(?,?,?,?,?,?,?)",
                        &[JsValue::from_str(&actor.tenant), JsValue::from_str(finding.finding_id()),
                          JsValue::from_str(observation.observation_id()),
                          JsValue::from_f64(party_version as f64), JsValue::from_str(&observation_state),
                          JsValue::from_str(request_id), JsValue::from_str(&actor.identity)])?);
                }
                Some(old) => {
                    let finding =
                        decode_finding_state(old.state.as_bytes()).map_err(|e| error(e.code))?;
                    if party_version < finding.evaluated_party_resource_version() {
                        return Err(error("DATA_QUALITY_STALE_OBSERVATION"));
                    }
                    let updated = finding
                        .apply_failed_observation(&observation)
                        .map_err(|e| error(e.code))?;
                    if updated != finding {
                        update_finding_statements(
                            db,
                            &mut statements,
                            actor,
                            &updated,
                            old.version,
                            FindingWriteContext {
                                action: "observe",
                                request_id,
                                idem_key: None,
                                idem_digest: None,
                            },
                        )
                        .await?;
                        statements.push(bind(db,
                            "INSERT INTO crm_data_quality_finding_observations(tenant,finding_id,id,party_version,state,request_id,actor) VALUES(?,?,?,?,?,?,?)",
                            &[JsValue::from_str(&actor.tenant), JsValue::from_str(updated.finding_id()),
                              JsValue::from_str(observation.observation_id()),
                              JsValue::from_f64(party_version as f64), JsValue::from_str(&observation_state),
                              JsValue::from_str(request_id), JsValue::from_str(&actor.identity)])?);
                    }
                }
            }
        } else if let Some(old) = existing {
            let finding = decode_finding_state(old.state.as_bytes()).map_err(|e| error(e.code))?;
            if party_version < finding.evaluated_party_resource_version() {
                return Err(error("DATA_QUALITY_STALE_OBSERVATION"));
            }
            if party_version > finding.evaluated_party_resource_version() {
                let updated = finding
                    .apply_passing_outcome(outcome)
                    .map_err(|e| error(e.code))?;
                update_finding_statements(
                    db,
                    &mut statements,
                    actor,
                    &updated,
                    old.version,
                    FindingWriteContext {
                        action: "remediate",
                        request_id,
                        idem_key: None,
                        idem_digest: None,
                    },
                )
                .await?;
            }
        }
    }

    let batch = db.batch(statements).await;
    if let Err(batch_error) = &batch
        && format!("{batch_error:?}").contains("DATA_QUALITY_STALE_OBSERVATION")
    {
        return Err(error("DATA_QUALITY_STALE_OBSERVATION"));
    }
    if batch.is_err()
        || batch
            .as_ref()
            .is_ok_and(|results| results.iter().any(|result| !result.success()))
    {
        if let Some(old) = job_row(db, &actor.tenant, &job_id).await? {
            let saved = decode_party_evaluation_job_state(old.state.as_bytes())
                .map_err(|e| error(e.code))?;
            receipt_alias(
                db,
                &actor.tenant,
                key,
                "request_evaluation",
                &hash,
                &serde_json::json!({"evaluation_job_id": job_id}).to_string(),
                &old.request_id,
            )
            .await?;
            return Ok(Saved {
                value: saved,
                version: old.version,
                replayed: true,
                original_request_id: Some(old.request_id),
            });
        }
        let Some((current_party, current_version)) =
            parties::stored_versioned(db, &actor.tenant, party_id).await?
        else {
            return Err(error("PARTIES_NOT_FOUND"));
        };
        if current_version != expected_party_version
            || current_party.version() != expected_party_version
        {
            return Err(error("DATA_QUALITY_PARTY_VERSION_CONFLICT"));
        }
        return Err(error("DATA_QUALITY_EVALUATION_WRITE_FAILED"));
    }
    Ok(Saved {
        value: completed,
        version: 1,
        replayed: false,
        original_request_id: Some(request_id.to_owned()),
    })
}

async fn observation_by_id(
    db: &D1Database,
    tenant: &str,
    finding_id: &str,
    observation_id: &str,
) -> Result<PartyFindingObservation> {
    let row = bind(db,
        "SELECT state FROM crm_data_quality_finding_observations WHERE tenant=? AND finding_id=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(finding_id), JsValue::from_str(observation_id)])?
        .first::<StoredState>(None).await?
        .ok_or_else(|| error("DATA_QUALITY_FINDING_OBSERVATION_NOT_FOUND"))?;
    decode_finding_observation_state(row.state.as_bytes()).map_err(|e| error(e.code))
}
pub(super) async fn get_finding(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<FindingRecord>> {
    let Some(row) = finding_row(db, tenant, id).await? else {
        return Ok(None);
    };
    let finding = decode_finding_state(row.state.as_bytes()).map_err(|e| error(e.code))?;
    let observation = observation_by_id(db, tenant, id, finding.current_observation_id()).await?;
    Ok(Some(FindingRecord {
        finding,
        observation,
        version: row.version,
    }))
}
async fn list_findings(
    db: &D1Database,
    tenant: &str,
    filter: FindingListFilter<'_>,
) -> Result<FindingPage> {
    let FindingListFilter {
        party_id,
        assigned,
        status,
        severity,
        after,
        size,
    } = filter;
    let mut sql = String::from(
        "SELECT f.id,f.state,f.version,o.state AS observation_state FROM crm_data_quality_findings f JOIN crm_data_quality_finding_observations o ON o.tenant=f.tenant AND o.finding_id=f.id AND o.id=json_extract(f.state,'$.current_observation_id') WHERE f.tenant=?",
    );
    let mut params = vec![JsValue::from_str(tenant)];
    if let Some(id) = party_id {
        sql.push_str(" AND f.party_id=?");
        params.push(JsValue::from_str(id));
    }
    if let Some(email) = assigned {
        sql.push_str(" AND json_extract(f.state,'$.assigned_actor_id')=?");
        params.push(JsValue::from_str(email));
    }
    if let Some(value) = status {
        sql.push_str(" AND json_extract(f.state,'$.status')=?");
        params.push(JsValue::from_str(value));
    }
    if let Some(value) = severity {
        sql.push_str(" AND json_extract(f.state,'$.severity')=?");
        params.push(JsValue::from_str(value));
    }
    sql.push_str(" AND f.id>? ORDER BY f.id LIMIT ?");
    params.push(JsValue::from_str(after));
    params.push(JsValue::from_f64((size + 1) as f64));
    let rows = bind(db, &sql, &params)?
        .all()
        .await?
        .results::<StoredFindingView>()?;
    let has_more = rows.len() > size;
    let next = if has_more {
        rows.get(size - 1).map(|row| row.id.clone())
    } else {
        None
    };
    let mut items = Vec::with_capacity(size);
    for row in rows.into_iter().take(size) {
        let finding = decode_finding_state(row.state.as_bytes()).map_err(|e| error(e.code))?;
        let observation = decode_finding_observation_state(row.observation_state.as_bytes())
            .map_err(|e| error(e.code))?;
        items.push(FindingRecord {
            finding,
            observation,
            version: row.version,
        });
    }
    Ok(FindingPage { items, next })
}
pub(super) async fn list_findings_by_party(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    status: Option<&str>,
    severity: Option<&str>,
    after: &str,
    size: usize,
) -> Result<FindingPage> {
    list_findings(
        db,
        tenant,
        FindingListFilter {
            party_id: Some(party_id),
            assigned: None,
            status,
            severity,
            after,
            size,
        },
    )
    .await
}
pub(super) async fn list_assigned_findings(
    db: &D1Database,
    tenant: &str,
    actor_id: &str,
    status: Option<&str>,
    severity: Option<&str>,
    after: &str,
    size: usize,
) -> Result<FindingPage> {
    list_findings(
        db,
        tenant,
        FindingListFilter {
            party_id: None,
            assigned: Some(actor_id),
            status,
            severity,
            after,
            size,
        },
    )
    .await
}

fn receipt_finding_state(receipt: &StoredReceipt) -> Result<(PartyFinding, i64, String)> {
    let value: Value = serde_json::from_str(&receipt.state)
        .map_err(|_| error("DATA_QUALITY_RECEIPT_STATE_INVALID"))?;
    let version = value
        .get("version")
        .and_then(Value::as_i64)
        .ok_or_else(|| error("DATA_QUALITY_RECEIPT_STATE_INVALID"))?;
    let state = value
        .get("state")
        .and_then(Value::as_str)
        .ok_or_else(|| error("DATA_QUALITY_RECEIPT_STATE_INVALID"))?;
    let actor = value
        .get("actor")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| error("DATA_QUALITY_RECEIPT_STATE_INVALID"))?
        .to_owned();
    let finding = decode_finding_state(state.as_bytes()).map_err(|e| error(e.code))?;
    Ok((finding, version, actor))
}
fn replay_finding_receipt(
    receipt: StoredReceipt,
    actor: &access::Actor,
    action: &str,
    hash: &str,
) -> Result<Saved<PartyFinding>> {
    check_receipt(&receipt, action, hash)?;
    let (finding, version, original_actor) = receipt_finding_state(&receipt)?;
    if original_actor != actor.identity {
        return Err(if action == "acknowledge" || action == "waive" {
            error("DATA_QUALITY_STEWARD_ACTOR_MISMATCH")
        } else {
            error("DATA_QUALITY_IDEMPOTENCY_ACTOR_MISMATCH")
        });
    }
    Ok(Saved {
        value: finding,
        version,
        replayed: true,
        original_request_id: Some(receipt.original_request_id),
    })
}
pub(super) async fn mutate_finding(
    db: &D1Database,
    actor: &access::Actor,
    command: FindingMutationCommand<'_>,
) -> Result<Saved<PartyFinding>> {
    let FindingMutationCommand {
        finding_id,
        expected_version,
        action,
        assigned_actor,
        expected_observation,
        waiver_reason,
        key,
        request_id,
    } = command;
    valid_key(key)?;
    if actor.role != "admin" {
        return Err(error("DATA_QUALITY_ADMIN_REQUIRED"));
    }
    if expected_version <= 0 {
        return Err(error("DATA_QUALITY_FINDING_VERSION_INVALID"));
    }
    let payload = serde_json::to_vec(&(
        finding_id,
        expected_version,
        action,
        assigned_actor,
        expected_observation,
        waiver_reason,
    ))
    .map_err(|_| error("DATA_QUALITY_REQUEST_INVALID"))?;
    let hash = digest(action, &payload);
    if action == "acknowledge" || action == "waive" {
        let current = finding_row(db, &actor.tenant, finding_id)
            .await?
            .ok_or_else(|| error("DATA_QUALITY_FINDING_NOT_FOUND"))?;
        let current = decode_finding_state(current.state.as_bytes()).map_err(|e| error(e.code))?;
        if actor.identity.starts_with("service:")
            || current.assigned_actor_id().map(|value| value.as_str())
                != Some(actor.identity.as_str())
        {
            return Err(error("DATA_QUALITY_STEWARD_ACTOR_MISMATCH"));
        }
    }
    if let Some(old) = prior_receipt(db, &actor.tenant, key).await? {
        return replay_finding_receipt(old, actor, action, &hash);
    }
    let old = finding_row(db, &actor.tenant, finding_id)
        .await?
        .ok_or_else(|| error("DATA_QUALITY_FINDING_NOT_FOUND"))?;
    if old.version != expected_version {
        // The same idempotent command may have committed between the first
        // receipt lookup and this version read. Reconcile before returning CAS.
        if let Some(receipt) = prior_receipt(db, &actor.tenant, key).await? {
            return replay_finding_receipt(receipt, actor, action, &hash);
        }
        return Err(error("DATA_QUALITY_FINDING_VERSION_CONFLICT"));
    }
    let current = decode_finding_state(old.state.as_bytes()).map_err(|e| error(e.code))?;
    if action == "waive" && privacy_finding_minimized(db, &actor.tenant, finding_id).await? {
        return Err(error("DATA_QUALITY_FINDING_STEWARDSHIP_INVALID"));
    }
    let now = super::now_nanos().max(current.updated_at());
    let updated = match action {
        "assign" => {
            let target = assigned_actor.ok_or_else(|| error("DATA_QUALITY_ASSIGNEE_REQUIRED"))?;
            if target.starts_with("service:") {
                return Err(error("DATA_QUALITY_ASSIGNEE_NOT_ACTIVE_ADMIN"));
            }
            let email = access_members::email(target)
                .map_err(|_| error("DATA_QUALITY_ASSIGNEE_INVALID"))?;
            let member = access_members::get(db, &actor.tenant, &email)
                .await?
                .ok_or_else(|| error("DATA_QUALITY_ASSIGNEE_NOT_ACTIVE_ADMIN"))?;
            if member.active != 1 || member.role != "admin" || member.email.starts_with("service:")
            {
                return Err(error("DATA_QUALITY_ASSIGNEE_NOT_ACTIVE_ADMIN"));
            }
            current
                .assign(
                    Some(
                        ActorId::try_new(email)
                            .map_err(|_| error("DATA_QUALITY_ASSIGNEE_INVALID"))?,
                    ),
                    now,
                )
                .map_err(|e| error(e.code))?
        }
        "acknowledge" | "waive" => {
            if actor.identity.starts_with("service:")
                || current.assigned_actor_id().map(|value| value.as_str())
                    != Some(actor.identity.as_str())
            {
                return Err(error("DATA_QUALITY_STEWARD_ACTOR_MISMATCH"));
            }
            let observation = expected_observation
                .ok_or_else(|| error("DATA_QUALITY_FINDING_OBSERVATION_REQUIRED"))?;
            if action == "acknowledge" {
                current
                    .acknowledge(observation, now)
                    .map_err(|e| error(e.code))?
            } else {
                let reason =
                    waiver_reason.ok_or_else(|| error("DATA_QUALITY_WAIVER_REASON_REQUIRED"))?;
                current
                    .waive(observation, reason, now)
                    .map_err(|e| error(e.code))?
            }
        }
        _ => return Err(error("DATA_QUALITY_FINDING_ACTION_INVALID")),
    };
    let state = encode_finding(&updated)?;
    let saved = match bind(db,
        "UPDATE crm_data_quality_findings SET state=?,version=version+1,last_action=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? RETURNING state,version,request_id",
        &[JsValue::from_str(&state), JsValue::from_str(action), JsValue::from_str(key),
          JsValue::from_str(&hash), JsValue::from_str(request_id), JsValue::from_str(&actor.identity),
          JsValue::from_str(&actor.tenant), JsValue::from_str(finding_id),
          JsValue::from_f64(expected_version as f64)])?
        .first::<StoredVersioned>(None).await {
        Ok(saved) => saved,
        Err(write_error) => {
            // A concurrent command with the same key but a different payload
            // can fail in the receipt trigger before UPDATE ... RETURNING yields
            // a row. Re-read the committed receipt to return a stable conflict
            // instead of leaking a generic D1 error.
            if let Some(receipt) = prior_receipt(db, &actor.tenant, key).await? {
                return replay_finding_receipt(receipt, actor, action, &hash);
            }
            return Err(write_error);
        }
    };
    let Some(saved) = saved else {
        // A concurrent request may have committed the exact same idempotency key
        // after our initial receipt read. Reconcile that receipt before reporting
        // a CAS conflict; a zero-row UPDATE is never a successful mutation.
        if let Some(receipt) = prior_receipt(db, &actor.tenant, key).await? {
            return replay_finding_receipt(receipt, actor, action, &hash);
        }
        return Err(error("DATA_QUALITY_FINDING_VERSION_CONFLICT"));
    };
    let saved_finding = decode_finding_state(saved.state.as_bytes()).map_err(|e| error(e.code))?;
    Ok(Saved {
        value: saved_finding,
        version: saved.version,
        replayed: false,
        original_request_id: Some(saved.request_id),
    })
}

/// The v2 read-only contract is intentionally unchanged and never writes D1.
pub(super) struct RuleCheck {
    pub(super) rule_key: String,
    pub(super) title: String,
    pub(super) remediation: String,
    pub(super) severity_code: &'static str,
    pub(super) passed: bool,
    pub(super) reason_code: String,
}
pub(super) struct ContactCoverage {
    pub(super) kind: &'static str,
    pub(super) recorded: u64,
    pub(super) usable: u64,
    pub(super) verified: u64,
}
impl ContactCoverage {
    pub(super) fn status(&self) -> &'static str {
        if self.recorded == 0 {
            "missing"
        } else if self.usable == 0 {
            "not_current"
        } else if self.verified == 0 {
            "unverified"
        } else {
            "verified_available"
        }
    }
}

pub(super) struct CustomerCoverage {
    pub(super) contacts: Vec<ContactCoverage>,
    pub(super) name_provenance: &'static str,
    pub(super) name_source_ids: Vec<String>,
    pub(super) kind_provenance: &'static str,
    pub(super) kind_source_ids: Vec<String>,
    pub(super) evaluated_at_unix_nanos: i64,
}

/// Keep current evidence isolated by field; observing one field cannot
/// establish authorship of another, even for the same source and version.
fn field_coverage(
    observations: &[parties::SourceFieldObservationSummary],
    field_path: &str,
) -> (&'static str, Vec<String>) {
    use crm_identity_resolution::NameProvenance;

    let mut provenance = NameProvenance::Unknown;
    let mut source_ids = std::collections::BTreeSet::new();
    for row in observations
        .iter()
        .filter(|row| row.field_path == field_path)
    {
        provenance = provenance.max(NameProvenance::from_observation(
            row.current_value_observed == 1,
            row.current_value_created_from_source == 1,
        ));
        if row.current_value_observed == 1 {
            source_ids.insert(row.source_id.clone());
        }
    }
    (provenance.as_str(), source_ids.into_iter().collect())
}

/// Advisory source coverage, not the persisted completeness score. The
/// original contact owner decodes and filters tenant/Party before every page.
/// No missing field is inferred from a truncated page or preferred flag.
async fn customer_coverage(
    db: &D1Database,
    tenant: &str,
    party: &Party,
) -> Result<CustomerCoverage> {
    use crm_contact_points::{ContactPointKind, ContactPointStatus};

    let now = super::now_nanos();
    let mut contacts: Vec<_> = ["email", "phone", "postal", "web", "messaging", "social"]
        .into_iter()
        .map(|kind| ContactCoverage {
            kind,
            recorded: 0,
            usable: 0,
            verified: 0,
        })
        .collect();
    let mut cursor = String::new();
    loop {
        let (page, next) = super::contact_points::list_page_typed(
            db,
            tenant,
            &cursor,
            100,
            super::contact_points::ContactListFilters {
                party: Some(party.party_id().as_str()),
                kind: None,
                status: None,
            },
        )
        .await?;
        for point in page {
            let index = match point.kind() {
                ContactPointKind::Email => 0,
                ContactPointKind::Phone => 1,
                ContactPointKind::Postal => 2,
                ContactPointKind::Web => 3,
                ContactPointKind::Messaging => 4,
                ContactPointKind::Social => 5,
            };
            let count = &mut contacts[index];
            count.recorded += 1;
            if point.status() == ContactPointStatus::Active && point.is_valid_at(now) {
                count.usable += 1;
                if point.verification().is_verified() {
                    count.verified += 1;
                }
            }
        }
        let Some(next) = next else {
            break;
        };
        cursor = next;
    }
    let observations = parties::source_field_observations(db, tenant, party).await?;
    let (name_provenance, name_source_ids) = field_coverage(&observations, "display_name");
    let (kind_provenance, kind_source_ids) = field_coverage(&observations, "kind");
    // Reject a Party mutation during a multi-owner read rather than present
    // old evidence as current. Contact coverage remains a read-time advisory.
    if parties::stored(db, tenant, party.party_id().as_str())
        .await?
        .is_none_or(|current| current.version() != party.version())
    {
        return Err(worker::Error::RustError(
            "DATA_QUALITY_COVERAGE_SOURCE_CHANGED".into(),
        ));
    }
    Ok(CustomerCoverage {
        contacts,
        name_provenance,
        name_source_ids,
        kind_provenance,
        kind_source_ids,
        evaluated_at_unix_nanos: now,
    })
}

pub(super) struct Evaluation {
    pub(super) party: Party,
    pub(super) coverage: CustomerCoverage,
    pub(super) rule_set_version: String,
    pub(super) checks: Vec<RuleCheck>,
    pub(super) failed_count: u32,
}
pub(super) async fn evaluate_typed(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<Evaluation>> {
    let Some(party) = parties::stored(db, tenant, id).await? else {
        return Ok(None);
    };
    let kind = match party.kind() {
        PartyKind::Person => EvaluatedPartyKind::Person,
        PartyKind::Organization => EvaluatedPartyKind::Organization,
    };
    let input = PartyQualityInput::try_new(kind, party.display_name().to_owned())
        .map_err(|e| worker::Error::RustError(e.code))?;
    let rules =
        builtin_party_name_review_rules_v1().map_err(|e| worker::Error::RustError(e.code))?;
    let results = rules.evaluate(&input);
    let failed_count = results.iter().filter(|result| !result.passed()).count() as u32;
    let checks = rules
        .rules()
        .iter()
        .zip(results.iter())
        .map(|(rule, result)| RuleCheck {
            rule_key: result.rule_key().as_str().to_owned(),
            title: rule.title().to_owned(),
            remediation: rule.remediation_guidance().to_owned(),
            severity_code: match rule.severity() {
                QualitySeverity::Info => "info",
                QualitySeverity::Warning => "warning",
                QualitySeverity::Error => "error",
                QualitySeverity::Critical => "critical",
            },
            passed: result.passed(),
            reason_code: result.reason_code().to_owned(),
        })
        .collect();
    let coverage = customer_coverage(db, tenant, &party).await?;
    Ok(Some(Evaluation {
        party,
        coverage,
        rule_set_version: rules.version_id().as_str().to_owned(),
        checks,
        failed_count,
    }))
}

#[derive(Deserialize)]
struct PrivacyQualityRow {
    id: String,
    version: String,
    state: String,
    #[serde(default)]
    needs_minimization: i64,
}

/// Current reference-only contribution from the original Data Quality
/// owner. Shared rule/profile definitions are not subject records. Include
/// every persisted evaluation and observation, not just the latest result.
// Original owner payloads for all six supported quality resource kinds.
// Selection is exact manifest identity/version and the same live D1 guard.
// This is retained evidence, not a fabricated replacement evaluation input.
#[derive(serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MinimizedQualityInput {
    receipt_kind: String,
    pub(super) job_id: String,
    pub(super) party_id: String,
    kind: EvaluatedPartyKind,
    pub(super) party_resource_version: i64,
    pub(super) captured_at: String,
    original_sha256: String,
}

impl MinimizedQualityInput {
    fn decode(state: &str) -> Result<Self> {
        let invalid = || error("DATA_QUALITY_MINIMIZED_INPUT_INVALID");
        let value: Self = serde_json::from_str(state).map_err(|_| invalid())?;
        let captured = value.captured_at.parse::<i64>().map_err(|_| invalid())?;
        if value.receipt_kind != "privacy_minimized_v1"
            || record_id(&value.job_id).is_err()
            || record_id(&value.party_id).is_err()
            || value.party_resource_version <= 0
            || captured < 0
            || captured.to_string() != value.captured_at
            || value.original_sha256.len() != 64
            || !value
                .original_sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            || serde_json::to_string(&value).map_err(|_| invalid())? != state
        {
            return Err(invalid());
        }
        Ok(value)
    }
}

pub(super) async fn prepare_privacy_input_minimization(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    at: i64,
) -> Result<Value> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    #[derive(Deserialize)]
    struct InputRow {
        state: String,
        version: i64,
    }
    let invalid = || error("DATA_QUALITY_MINIMIZATION_SOURCE_INVALID");
    if attempt.tenant_id().as_str() != tenant
        || attempt.owner_module_id().as_str() != crm_data_quality::MODULE_ID
        || attempt.resource_type() != "crm.data-quality.evaluation-input"
        || attempt.resource_version() != 1
        || attempt.action_code() != "anonymize"
    {
        return Err(invalid());
    }
    let job_id = attempt.resource_id().as_str();
    let row = bind(
        db,
        "SELECT i.state,i.privacy_version AS version FROM crm_data_quality_evaluation_inputs i
         JOIN crm_data_quality_evaluation_jobs j ON j.tenant=i.tenant AND j.id=i.job_id
         WHERE i.tenant=? AND i.job_id=? AND j.party_id=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(job_id),
            JsValue::from_str(party_id),
        ],
    )?
    .first::<InputRow>(None)
    .await?
    .ok_or_else(invalid)?;
    if row.version != 1 {
        return Err(invalid());
    }
    let input = decode_party_evaluation_input_state(row.state.as_bytes())
        .map_err(|failure| error(failure.code))?;
    if input.job_id().as_str() != job_id || input.party_id().as_str() != party_id {
        return Err(invalid());
    }
    let minimized = MinimizedQualityInput {
        receipt_kind: "privacy_minimized_v1".to_owned(),
        job_id: job_id.to_owned(),
        party_id: party_id.to_owned(),
        kind: input.kind(),
        party_resource_version: input.party_resource_version(),
        captured_at: input.captured_at().to_string(),
        original_sha256: format!("{:x}", Sha256::digest(row.state.as_bytes())),
    };
    let state = serde_json::to_string(&minimized).map_err(|_| invalid())?;
    MinimizedQualityInput::decode(&state)?;
    let outcome =
        PrivacyOwnerActionOutcome::record(attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|failure| error(failure.code))?;
    let attempt_state =
        String::from_utf8(encode_owner_action_attempt_state(attempt).map_err(|e| error(e.code))?)
            .map_err(|_| invalid())?;
    let outcome_state =
        String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(|e| error(e.code))?)
            .map_err(|_| invalid())?;
    Ok(serde_json::json!({
        "job_id": job_id,
        "source_version": 1,
        "result_version": 2,
        "state": state,
        "attempt_state": attempt_state,
        "outcome_state": outcome_state
    }))
}

async fn privacy_finding_minimized(db: &D1Database, tenant: &str, id: &str) -> Result<bool> {
    Ok(bind(
        db,
        "SELECT state FROM crm_privacy_quality_finding_minimizations WHERE tenant=? AND finding_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<StoredState>(None)
    .await?
    .is_some())
}

/// Retain the original decision and observation, but remove free-text
/// waiver evidence from the current finding and its historical receipts.
pub(super) async fn prepare_privacy_finding_minimization(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    at: i64,
) -> Result<Value> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    let invalid = || error("DATA_QUALITY_MINIMIZATION_SOURCE_INVALID");
    let id = attempt.resource_id().as_str();
    let row = finding_row(db, tenant, id).await?.ok_or_else(invalid)?;
    let finding = decode_finding_state(row.state.as_bytes()).map_err(|e| error(e.code))?;
    if attempt.tenant_id().as_str() != tenant
        || attempt.owner_module_id().as_str() != crm_data_quality::MODULE_ID
        || attempt.resource_type() != "crm.data-quality.finding"
        || u64::try_from(row.version).ok() != Some(attempt.resource_version())
        || attempt.action_code() != "anonymize"
        || finding.tenant_id().as_str() != tenant
        || finding.party_id().as_str() != party_id
        || finding.finding_id() != id
        || privacy_finding_minimized(db, tenant, id).await?
    {
        return Err(invalid());
    }
    let minimized = if finding.waiver_reason().is_some() {
        finding
            .waive(
                finding.current_observation_id(),
                "privacy_minimized",
                finding.updated_at(),
            )
            .map_err(|e| error(e.code))?
    } else {
        finding
    };
    let state = encode_finding(&minimized)?;
    let outcome =
        PrivacyOwnerActionOutcome::record(attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|e| error(e.code))?;
    let attempt_state =
        String::from_utf8(encode_owner_action_attempt_state(attempt).map_err(|e| error(e.code))?)
            .map_err(|_| invalid())?;
    let outcome_state =
        String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(|e| error(e.code))?)
            .map_err(|_| invalid())?;
    Ok(serde_json::json!({
        "finding_id": id,
        "source_version": row.version,
        "result_version": row.version.checked_add(1).ok_or_else(invalid)?,
        "state": state,
        "attempt_state": attempt_state,
        "outcome_state": outcome_state
    }))
}

pub(super) enum PrivacyQualityDisclosure {
    Job(PartyEvaluationJob, i64),
    Input(PartyEvaluationInputSnapshot),
    MinimizedInput(MinimizedQualityInput),
    Outcome(PartyRuleOutcome),
    Completeness(PartyCompletenessResult),
    Finding(PartyFinding, i64),
    Observation(PartyFindingObservation),
}

impl PrivacyQualityDisclosure {
    pub(super) fn coordinate(&self) -> (&'static str, &str, &str, i64) {
        match self {
            Self::Job(value, version) => (
                "crm.data-quality.evaluation-job",
                value.job_id().as_str(),
                value.party_id().as_str(),
                *version,
            ),
            Self::Input(value) => (
                "crm.data-quality.evaluation-input",
                value.job_id().as_str(),
                value.party_id().as_str(),
                1,
            ),
            Self::MinimizedInput(value) => (
                "crm.data-quality.evaluation-input",
                &value.job_id,
                &value.party_id,
                2,
            ),
            Self::Outcome(value) => (
                "crm.data-quality.rule-outcome",
                value.outcome_id(),
                value.party_id().as_str(),
                1,
            ),
            Self::Completeness(value) => (
                "crm.data-quality.completeness-result",
                value.result_id(),
                value.party_id().as_str(),
                1,
            ),
            Self::Finding(value, version) => (
                "crm.data-quality.finding",
                value.finding_id(),
                value.party_id().as_str(),
                *version,
            ),
            Self::Observation(value) => (
                "crm.data-quality.finding-observation",
                value.observation_id(),
                value.party_id().as_str(),
                1,
            ),
        }
    }
}

pub(super) fn prepare_approved_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: u64,
    targets: &[(String, String, u64)],
) -> Result<D1PreparedStatement> {
    let targets =
        serde_json::to_string(targets).map_err(|_| error("DATA_QUALITY_PRIVACY_TARGET_INVALID"))?;
    // D1 permits at most five SELECT terms per compound statement.
    // Keep both owner projections in the same authorized read statement.
    bind(
        db,
        "WITH wanted AS (
          SELECT v.tenant,v.party_id,json_extract(i.value,'$[0]') AS kind,
           json_extract(i.value,'$[1]') AS id,json_extract(i.value,'$[2]') AS version
          FROM crm_privacy_approved_party_export_target v JOIN json_each(?) i
          WHERE v.tenant=? AND v.case_id=? AND v.case_version=?
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=v.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')),
         evaluations AS (
         SELECT w.kind,w.id,w.version,j.state FROM wanted w
          JOIN crm_data_quality_evaluation_jobs j ON j.tenant=w.tenant AND j.party_id=w.party_id
           AND j.id=w.id AND j.version=w.version WHERE w.kind='crm.data-quality.evaluation-job'
         UNION ALL SELECT w.kind,w.id,w.version,i.state FROM wanted w
          JOIN crm_data_quality_evaluation_inputs i ON i.tenant=w.tenant AND i.job_id=w.id
          JOIN crm_data_quality_evaluation_jobs j ON j.tenant=i.tenant AND j.id=i.job_id AND j.party_id=w.party_id
          WHERE w.kind='crm.data-quality.evaluation-input' AND w.version=i.privacy_version
         UNION ALL SELECT w.kind,w.id,w.version,o.state FROM wanted w
          JOIN crm_data_quality_rule_outcomes o ON o.tenant=w.tenant AND o.outcome_id=w.id
          JOIN crm_data_quality_evaluation_jobs j ON j.tenant=o.tenant AND j.id=o.job_id AND j.party_id=w.party_id
          WHERE w.kind='crm.data-quality.rule-outcome' AND w.version=1),
         stewardship AS (
         SELECT w.kind,w.id,w.version,c.state FROM wanted w
          JOIN crm_data_quality_completeness_results c ON c.tenant=w.tenant AND c.id=w.id
          JOIN crm_data_quality_evaluation_jobs j ON j.tenant=c.tenant AND j.id=c.job_id AND j.party_id=w.party_id
          WHERE w.kind='crm.data-quality.completeness-result' AND w.version=1
         UNION ALL SELECT w.kind,w.id,w.version,f.state FROM wanted w
          JOIN crm_data_quality_findings f ON f.tenant=w.tenant AND f.party_id=w.party_id
           AND f.id=w.id AND f.version=w.version WHERE w.kind='crm.data-quality.finding'
         UNION ALL SELECT w.kind,w.id,w.version,o.state FROM wanted w
          JOIN crm_data_quality_finding_observations o ON o.tenant=w.tenant AND o.id=w.id
          JOIN crm_data_quality_findings f ON f.tenant=o.tenant AND f.id=o.finding_id AND f.party_id=w.party_id
          WHERE w.kind='crm.data-quality.finding-observation' AND w.version=1)
         SELECT kind,id,version,state FROM evaluations
         UNION ALL SELECT kind,id,version,state FROM stewardship
         ORDER BY kind,id",
        &[
            JsValue::from_str(&targets),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&case_version.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
}

pub(super) fn decode_approved_disclosure(
    result: &worker::D1Result,
) -> Result<Vec<PrivacyQualityDisclosure>> {
    #[derive(Deserialize)]
    struct Row {
        kind: String,
        id: String,
        version: i64,
        state: String,
    }
    result
        .results::<Row>()?
        .into_iter()
        .map(|row| {
            let bytes = row.state.as_bytes();
            let value = match row.kind.as_str() {
                "crm.data-quality.evaluation-job" => PrivacyQualityDisclosure::Job(
                    decode_party_evaluation_job_state(bytes).map_err(|e| error(e.code))?,
                    row.version,
                ),
                "crm.data-quality.evaluation-input" if row.version == 1 => {
                    PrivacyQualityDisclosure::Input(
                        decode_party_evaluation_input_state(bytes).map_err(|e| error(e.code))?,
                    )
                }
                "crm.data-quality.evaluation-input" if row.version == 2 => {
                    PrivacyQualityDisclosure::MinimizedInput(MinimizedQualityInput::decode(
                        &row.state,
                    )?)
                }
                "crm.data-quality.rule-outcome" => PrivacyQualityDisclosure::Outcome(
                    decode_rule_outcome_state(bytes).map_err(|e| error(e.code))?,
                ),
                "crm.data-quality.completeness-result" => PrivacyQualityDisclosure::Completeness(
                    decode_party_completeness_result_state(bytes).map_err(|e| error(e.code))?,
                ),
                "crm.data-quality.finding" => PrivacyQualityDisclosure::Finding(
                    decode_finding_state(bytes).map_err(|e| error(e.code))?,
                    row.version,
                ),
                "crm.data-quality.finding-observation" => PrivacyQualityDisclosure::Observation(
                    decode_finding_observation_state(bytes).map_err(|e| error(e.code))?,
                ),
                _ => return Err(error("DATA_QUALITY_PRIVACY_TYPE_INVALID")),
            };
            let (kind, id, _, version) = value.coordinate();
            if kind != row.kind || id != row.id || version != row.version {
                return Err(error("DATA_QUALITY_PRIVACY_DISCLOSURE_MISMATCH"));
            }
            Ok(value)
        })
        .collect()
}

pub(super) async fn privacy_scope_inventory(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<(Vec<crm_customer_privacy::ScopeResource>, u32)> {
    use crm_customer_privacy::{EvidenceClass, ScopeResource};
    use crm_data_quality as quality;
    use crm_module_sdk::{DataClass, RetentionPolicyId};

    // Each fixed query uses the original owner's foreign keys and applies
    // the tenant and subject predicates before the ordered keyset limit.
    // Immutable child records have version 1; Party version is not a
    // substitute for their resource version.
    let queries = [
        (
            "evaluation-job",
            "SELECT id,CAST(version AS TEXT) AS version,state FROM crm_data_quality_evaluation_jobs WHERE tenant=? AND party_id=? AND id>? ORDER BY id LIMIT ?",
            quality::PARTY_EVALUATION_JOB_STATE_RETENTION_POLICY_ID,
        ),
        (
            "evaluation-input",
            "SELECT i.job_id AS id,CAST(i.privacy_version AS TEXT) AS version,i.state FROM crm_data_quality_evaluation_inputs i JOIN crm_data_quality_evaluation_jobs j ON j.tenant=i.tenant AND j.id=i.job_id WHERE j.tenant=? AND j.party_id=? AND i.job_id>? ORDER BY i.job_id LIMIT ?",
            quality::PARTY_EVALUATION_INPUT_STATE_RETENTION_POLICY_ID,
        ),
        (
            "rule-outcome",
            "SELECT o.outcome_id AS id,'1' AS version,o.state FROM crm_data_quality_rule_outcomes o JOIN crm_data_quality_evaluation_jobs j ON j.tenant=o.tenant AND j.id=o.job_id WHERE j.tenant=? AND j.party_id=? AND o.outcome_id>? ORDER BY o.outcome_id LIMIT ?",
            quality::RULE_OUTCOME_STATE_RETENTION_POLICY_ID,
        ),
        (
            "completeness-result",
            "SELECT c.id,'1' AS version,c.state FROM crm_data_quality_completeness_results c JOIN crm_data_quality_evaluation_jobs j ON j.tenant=c.tenant AND j.id=c.job_id WHERE j.tenant=? AND j.party_id=? AND c.id>? ORDER BY c.id LIMIT ?",
            quality::PARTY_COMPLETENESS_RESULT_STATE_RETENTION_POLICY_ID,
        ),
        (
            "finding",
            "SELECT f.id,CAST(f.version AS TEXT) AS version,f.state,
             CASE WHEN EXISTS(SELECT 1 FROM crm_privacy_quality_finding_minimizations m WHERE m.tenant=f.tenant AND m.finding_id=f.id) THEN 0
             WHEN json_extract(f.state,'$.waiver_reason') IS NOT NULL OR EXISTS(
              SELECT 1 FROM crm_data_quality_receipts r WHERE r.tenant=f.tenant
               AND json_extract(r.state,'$.finding_id')=f.id
               AND json_extract(json_extract(r.state,'$.state'),'$.waiver_reason') IS NOT NULL)
             THEN 1 ELSE 0 END AS needs_minimization
             FROM crm_data_quality_findings f WHERE f.tenant=? AND f.party_id=? AND f.id>? ORDER BY f.id LIMIT ?",
            quality::FINDING_STATE_RETENTION_POLICY_ID,
        ),
        (
            "finding-observation",
            "SELECT o.id,'1' AS version,o.state FROM crm_data_quality_finding_observations o JOIN crm_data_quality_findings f ON f.tenant=o.tenant AND f.id=o.finding_id WHERE f.tenant=? AND f.party_id=? AND o.id>? ORDER BY o.id LIMIT ?",
            quality::FINDING_OBSERVATION_STATE_RETENTION_POLICY_ID,
        ),
    ];
    let mut resources = Vec::new();
    let mut pages = 0u32;
    for (kind, sql, retention_id) in queries {
        let retention = RetentionPolicyId::try_new(retention_id)
            .map_err(|_| error("DATA_QUALITY_PRIVACY_RETENTION_INVALID"))?;
        let mut after = String::new();
        loop {
            let rows = bind(
                db,
                sql,
                &[
                    JsValue::from_str(tenant),
                    JsValue::from_str(party_id),
                    JsValue::from_str(&after),
                    JsValue::from_f64(100.0),
                ],
            )?
            .all()
            .await?
            .results::<PrivacyQualityRow>()?;
            pages = pages
                .checked_add(1)
                .ok_or_else(|| error("DATA_QUALITY_PRIVACY_PAGE_OVERFLOW"))?;
            let terminal = rows.len() < 100;
            for row in rows {
                let state = row.state.as_bytes();
                // Validate original typed snapshots against the indexed
                // identity and tenant before projecting only references.
                let matches = match kind {
                    "evaluation-job" => {
                        let value =
                            decode_party_evaluation_job_state(state).map_err(|e| error(e.code))?;
                        value.job_id().as_str() == row.id && value.party_id().as_str() == party_id
                    }
                    "evaluation-input" if row.version == "1" => {
                        let value = decode_party_evaluation_input_state(state)
                            .map_err(|e| error(e.code))?;
                        value.job_id().as_str() == row.id && value.party_id().as_str() == party_id
                    }
                    "evaluation-input" if row.version == "2" => {
                        let value = MinimizedQualityInput::decode(&row.state)?;
                        value.job_id == row.id && value.party_id == party_id
                    }
                    "rule-outcome" => {
                        let value = decode_rule_outcome_state(state).map_err(|e| error(e.code))?;
                        value.outcome_id() == row.id && value.party_id().as_str() == party_id
                    }
                    "completeness-result" => {
                        let value = decode_party_completeness_result_state(state)
                            .map_err(|e| error(e.code))?;
                        value.result_id() == row.id && value.party_id().as_str() == party_id
                    }
                    "finding" => {
                        let value = decode_finding_state(state).map_err(|e| error(e.code))?;
                        value.finding_id() == row.id
                            && value.party_id().as_str() == party_id
                            && value.tenant_id().as_str() == tenant
                    }
                    "finding-observation" => {
                        let value =
                            decode_finding_observation_state(state).map_err(|e| error(e.code))?;
                        value.observation_id() == row.id
                            && value.party_id().as_str() == party_id
                            && value.tenant_id().as_str() == tenant
                    }
                    _ => false,
                };
                if !matches || row.id <= after {
                    return Err(error("DATA_QUALITY_PRIVACY_SCOPE_MISMATCH"));
                }
                let evidence = if (kind == "finding" && row.needs_minimization == 1)
                    || (kind == "evaluation-input" && row.version == "1")
                {
                    EvidenceClass::RetainMinimizedEvidence
                } else {
                    EvidenceClass::ImmutableRequiredEvidence
                };
                resources.push(
                    ScopeResource::new(
                        format!("crm.data-quality.{kind}"),
                        record_id(&row.id)?,
                        row.version
                            .parse::<u64>()
                            .map_err(|_| error("DATA_QUALITY_PRIVACY_VERSION_INVALID"))?,
                        DataClass::Personal,
                        evidence,
                        retention.clone(),
                    )
                    .map_err(|e| error(e.code()))?,
                );
                after = row.id;
            }
            if terminal {
                break;
            }
        }
    }
    Ok((resources, pages))
}
