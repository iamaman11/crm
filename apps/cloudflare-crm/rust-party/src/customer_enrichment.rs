//! Original customer-enrichment immutable provider/mapping definitions and preflight.
//! Local request authorization uses original signed ContactPoint evidence.
//! Committed provider evidence is read via original owner codecs; no provider
//! network or Party mutation is inferred from a local authorization.
use super::{access, bind};
use crm_customer_enrichment::{
    MappingDraft, MappingNormalization, MappingVersion, ProviderProfileDraft,
    ProviderProfileVersion, RawPayloadPolicy, TargetField, decode_mapping_version_state,
    decode_provider_profile_version_state, encode_mapping_version_state,
    encode_provider_profile_version_state,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const PROFILES: &str = "crm_enrichment_profiles";
const MAPPINGS: &str = "crm_enrichment_mappings";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProfileInput {
    pub(super) provider_key: String,
    pub(super) adapter_kind: String,
    pub(super) adapter_contract_version: String,
    pub(super) purpose_codes: Vec<String>,
    pub(super) license_id: String,
    pub(super) permitted_use_class: String,
    pub(super) residency_region: String,
    pub(super) retention_days: u32,
    pub(super) raw_payload_policy: RawPayloadPolicy,
    pub(super) credential_handle_aliases: Vec<String>,
    pub(super) effective_at_unix_ms: u64,
    pub(super) expires_at_unix_ms: Option<u64>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MappingInput {
    pub(super) mapping_key: String,
    pub(super) provider_profile_version_id: String,
    pub(super) provider_response_field_path: String,
    pub(super) maximum_suggestions_per_response: u32,
    pub(super) confidence_required: bool,
}
#[derive(Deserialize)]
struct StateRow {
    state: String,
}
#[derive(Deserialize)]
struct Receipt {
    original_request_id: Option<String>,
    kind: String,
    digest: String,
    state: String,
}

fn encode_profile(p: &ProviderProfileVersion) -> Result<String> {
    String::from_utf8(
        encode_provider_profile_version_state(p).map_err(|e| worker::Error::RustError(e.code))?,
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))
}
fn decode_profile(s: &str) -> Result<ProviderProfileVersion> {
    decode_provider_profile_version_state(s.as_bytes())
        .map_err(|e| worker::Error::RustError(e.code))
}
fn encode_mapping(m: &MappingVersion) -> Result<String> {
    String::from_utf8(
        encode_mapping_version_state(m).map_err(|e| worker::Error::RustError(e.code))?,
    )
    .map_err(|e| worker::Error::RustError(e.to_string()))
}
fn decode_mapping(s: &str) -> Result<MappingVersion> {
    decode_mapping_version_state(s.as_bytes()).map_err(|e| worker::Error::RustError(e.code))
}
fn digest<T: Serialize>(kind: &str, input: &T) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&json!([kind, input])).expect("typed request serialization")
        )
    )
}
async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT r.kind,r.digest,r.state,
          CASE r.kind WHEN 'profile' THEN (SELECT request_id FROM crm_enrichment_profiles p
            WHERE p.tenant=r.tenant AND p.idem_key=r.key AND p.idem_digest=r.digest AND p.state=r.state)
          WHEN 'mapping' THEN (SELECT request_id FROM crm_enrichment_mappings m
            WHERE m.tenant=r.tenant AND m.idem_key=r.key AND m.idem_digest=r.digest AND m.state=r.state)
          END AS original_request_id
         FROM crm_enrichment_receipts r WHERE r.tenant=? AND r.key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}
async fn state(db: &D1Database, table: &str, tenant: &str, id: &str) -> Result<Option<String>> {
    // The table comes only from the fixed module constants, never the request.
    let sql = format!("SELECT state FROM {table} WHERE tenant=? AND id=?");
    Ok(bind(
        db,
        &sql,
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<StateRow>(None)
    .await?
    .map(|r| r.state))
}
pub(super) async fn publish_profile(
    input: ProfileInput,
    k: &str,
    db: &D1Database,
    actor: &access::Actor,
    trace: &str,
) -> Result<std::result::Result<Saved<ProviderProfileVersion>, Failure>> {
    let tenant = actor.tenant.as_str();
    if !(8..=120).contains(&k.len()) {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = digest("profile", &input);
    let replay = |r: Receipt| {
        if r.kind != "profile" || r.digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let profile = decode_profile(&r.state)?;
        Ok(Ok(Saved {
            value: profile,
            replayed: true,
            original_request_id: r.original_request_id,
        }))
    };
    if let Some(r) = receipt(db, tenant, k).await? {
        return replay(r);
    }
    let draft = ProviderProfileDraft {
        provider_key: input.provider_key,
        adapter_kind: input.adapter_kind,
        adapter_contract_version: input.adapter_contract_version,
        supported_target_fields: vec![TargetField::PartyDisplayName],
        purpose_codes: input.purpose_codes,
        license_id: input.license_id,
        permitted_use_class: input.permitted_use_class,
        residency_region: input.residency_region,
        retention_days: input.retention_days,
        raw_payload_policy: input.raw_payload_policy,
        credential_handle_aliases: input.credential_handle_aliases,
        effective_at_unix_ms: input.effective_at_unix_ms,
        expires_at_unix_ms: input.expires_at_unix_ms,
    };
    let profile = match ProviderProfileVersion::publish(draft) {
        Ok(x) => x,
        Err(e) => return Ok(Err(Failure::domain(e.code, ErrorCode::InvalidArgument))),
    };
    let saved = encode_profile(&profile)?;
    let inserted=bind(db,"INSERT INTO crm_enrichment_profiles (tenant,id,state,idem_key,idem_digest,request_id,created_by) VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &[JsValue::from_str(tenant),
          JsValue::from_str(profile.version_id().as_str()),
          JsValue::from_str(&saved),JsValue::from_str(k),
          JsValue::from_str(&hash),JsValue::from_str(trace),
          JsValue::from_str(&actor.identity)])?.run().await;
    match super::d1_write::confirm(
        inserted,
        receipt(db, tenant, k),
        "ENRICHMENT_PROFILE_CREATE_CONFLICT",
        "ENRICHMENT_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return replay(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(Saved {
        value: profile,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}
pub(super) async fn publish_mapping(
    input: MappingInput,
    k: &str,
    db: &D1Database,
    actor: &access::Actor,
    trace: &str,
) -> Result<std::result::Result<Saved<MappingVersion>, Failure>> {
    let tenant = actor.tenant.as_str();
    if !(8..=120).contains(&k.len()) {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = digest("mapping", &input);
    let replay = |r: Receipt| {
        if r.kind != "mapping" || r.digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(Saved {
            value: decode_mapping(&r.state)?,
            replayed: true,
            original_request_id: r.original_request_id,
        }))
    };
    if let Some(r) = receipt(db, tenant, k).await? {
        return replay(r);
    }
    let Some(source) = state(db, PROFILES, tenant, &input.provider_profile_version_id).await?
    else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_PROVIDER_PROFILE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let profile = decode_profile(&source)?;
    // The only allowed target for this first usable native slice. The owner
    // domain validates the target-normalization combination and immutable ID.
    if !profile
        .supported_target_fields()
        .contains(&TargetField::PartyDisplayName)
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_UNSUPPORTED_TARGET",
            ErrorCode::InvalidArgument,
        )));
    }
    let mapping = match MappingVersion::publish(MappingDraft {
        mapping_key: input.mapping_key,
        provider_profile_version_id: profile.version_id().clone(),
        provider_response_field_path: input.provider_response_field_path,
        target_field: TargetField::PartyDisplayName,
        normalization: MappingNormalization::CanonicalPartyDisplayNameV1,
        maximum_suggestions_per_response: input.maximum_suggestions_per_response,
        confidence_required: input.confidence_required,
    }) {
        Ok(x) => x,
        Err(e) => return Ok(Err(Failure::domain(e.code, ErrorCode::InvalidArgument))),
    };
    let saved = encode_mapping(&mapping)?;
    let inserted=bind(db,"INSERT INTO crm_enrichment_mappings (tenant,id,provider_profile_id,state,idem_key,idem_digest,request_id,created_by) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &[JsValue::from_str(tenant),
          JsValue::from_str(mapping.version_id().as_str()),
          JsValue::from_str(&input.provider_profile_version_id),
          JsValue::from_str(&saved),JsValue::from_str(k),
          JsValue::from_str(&hash),JsValue::from_str(trace),
          JsValue::from_str(&actor.identity)])?.run().await;
    match super::d1_write::confirm(
        inserted,
        receipt(db, tenant, k),
        "ENRICHMENT_MAPPING_CREATE_CONFLICT",
        "ENRICHMENT_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return replay(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(Saved {
        value: mapping,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}

pub(super) struct Saved<T> {
    pub(super) value: T,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}
pub(super) use super::d1_write::OwnerFailure as Failure;
use connectrpc::ErrorCode;
pub(super) async fn profile(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<ProviderProfileVersion>> {
    state(db, PROFILES, tenant, id)
        .await?
        .map(|s| decode_profile(&s))
        .transpose()
}
pub(super) async fn mapping(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<MappingVersion>> {
    state(db, MAPPINGS, tenant, id)
        .await?
        .map(|s| decode_mapping(&s))
        .transpose()
}

pub(super) struct RequestPreflight {
    pub(super) target: crm_customer_enrichment::TargetSnapshot,
    pub(super) profile: ProviderProfileVersion,
    pub(super) mapping: MappingVersion,
    pub(super) evaluated_at_unix_ms: u64,
    pub(super) blockers: Vec<&'static str>,
}

#[derive(Serialize, Clone, Copy)]
pub(super) struct RequestPreflightInput<'a> {
    pub(super) party_id: &'a str,
    pub(super) party_version: i64,
    pub(super) profile_id: &'a str,
    pub(super) mapping_id: &'a str,
    pub(super) purpose: &'a str,
}

/// Original Party and immutable owner definitions are the only sources.
/// This read is not legal-basis approval, provider readiness or dispatch.
pub(super) async fn request_preflight(
    db: &D1Database,
    tenant: &str,
    input: RequestPreflightInput<'_>,
) -> Result<std::result::Result<RequestPreflight, Failure>> {
    let Some(party) = super::parties::stored(db, tenant, input.party_id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_PARTY_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let Some(profile) = profile(db, tenant, input.profile_id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_PROVIDER_PROFILE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let Some(mapping) = mapping(db, tenant, input.mapping_id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_MAPPING_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let target = match crm_customer_enrichment::TargetSnapshot::try_new(
        party.party_id().as_str(),
        party.version() as u64,
        mapping.target_field(),
    ) {
        Ok(target) => target,
        Err(error) => return Ok(Err(Failure::domain(error.code, ErrorCode::InvalidArgument))),
    };
    let now = super::now_nanos() as u64 / 1_000_000;
    let mut blockers = Vec::new();
    if party.version() != input.party_version {
        blockers.push("party_version_changed");
    }
    if mapping.provider_profile_version_id() != profile.version_id() {
        blockers.push("mapping_profile_mismatch");
    }
    if !profile
        .supported_target_fields()
        .contains(&mapping.target_field())
    {
        blockers.push("target_field_not_supported");
    }
    if !profile.is_effective_at(now) {
        blockers.push("provider_profile_not_effective");
    }
    if !profile
        .purpose_codes()
        .iter()
        .any(|purpose| purpose == input.purpose)
    {
        blockers.push("purpose_not_permitted_by_profile");
    }
    if super::identity_resolution::has_active_lineage(db, tenant, input.party_id).await? {
        blockers.push("governed_identity_review_required");
    }
    if super::customer_privacy::active_processing_restriction(db, tenant, input.party_id).await? {
        blockers.push("privacy_processing_restricted");
    }
    if super::parties::stored(db, tenant, input.party_id)
        .await?
        .is_none_or(|current| current.version() != party.version())
        && !blockers.contains(&"party_version_changed")
    {
        blockers.push("party_version_changed");
    }
    Ok(Ok(RequestPreflight {
        target,
        profile,
        mapping,
        evaluated_at_unix_ms: now,
        blockers,
    }))
}

#[derive(Deserialize)]
struct CommitRow {
    state: String,
    request_id: String,
}
async fn committed_row(
    db: &D1Database,
    table: &str,
    kind: &str,
    tenant: &str,
    key: &str,
) -> Result<Option<CommitRow>> {
    // The immutable owner row carries the original request id and digest.
    // Its existing trigger receipt must match tenant, kind, digest and snapshot.
    // No parallel receipt table or migration is required.
    let query = format!(
        "SELECT record.state,record.request_id FROM {table} AS record INNER JOIN crm_enrichment_receipts AS receipt ON receipt.tenant=record.tenant AND receipt.key=record.idem_key AND receipt.kind=? AND receipt.digest=record.idem_digest AND receipt.state=record.state WHERE record.tenant=? AND record.idem_key=? AND length(trim(record.request_id))>0"
    );
    bind(
        db,
        &query,
        &[
            JsValue::from_str(kind),
            JsValue::from_str(tenant),
            JsValue::from_str(key),
        ],
    )?
    .first::<CommitRow>(None)
    .await
}
pub(super) async fn profile_by_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<(ProviderProfileVersion, String)>> {
    let Some(row) = committed_row(db, PROFILES, "profile", tenant, key).await? else {
        return Ok(None);
    };
    Ok(Some((decode_profile(&row.state)?, row.request_id)))
}
pub(super) async fn mapping_by_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<(MappingVersion, String)>> {
    let Some(row) = committed_row(db, MAPPINGS, "mapping", tenant, key).await? else {
        return Ok(None);
    };
    Ok(Some((decode_mapping(&row.state)?, row.request_id)))
}
#[derive(Deserialize)]
struct PageRow {
    id: String,
    state: String,
}
async fn page(
    db: &D1Database,
    table: &str,
    tenant: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<String>, Option<String>)> {
    // Table is supplied only by the two private constants above.
    let query = format!("SELECT id,state FROM {table} WHERE tenant=? AND id>? ORDER BY id LIMIT ?");
    let mut rows = bind(
        db,
        &query,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(after),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<PageRow>()?;
    let next = if rows.len() > size {
        rows.truncate(size);
        rows.last().map(|r| r.id.clone())
    } else {
        None
    };
    Ok((rows.into_iter().map(|r| r.state).collect(), next))
}
pub(super) async fn profiles(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<ProviderProfileVersion>, Option<String>)> {
    let (states, next) = page(db, PROFILES, tenant, after, size).await?;
    Ok((
        states
            .iter()
            .map(|s| decode_profile(s))
            .collect::<Result<Vec<_>>>()?,
        next,
    ))
}
pub(super) async fn mappings(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<MappingVersion>, Option<String>)> {
    let (states, next) = page(db, MAPPINGS, tenant, after, size).await?;
    Ok((
        states
            .iter()
            .map(|s| decode_mapping(s))
            .collect::<Result<Vec<_>>>()?,
        next,
    ))
}

// Persist only the original request aggregate; no copied Party value or
// fabricated provider/consent evidence. An unassessed draft cannot dispatch.
use crm_customer_enrichment::{
    EnrichmentRequest, EnrichmentRequestDraft, EnrichmentRequestStatus, RequestPolicyEvidence,
    decode_enrichment_request_state, encode_enrichment_request_state,
};
use crm_module_sdk::{ActorId, IdempotencyKey, TenantId};

#[derive(Deserialize)]
pub(super) struct RequestRow {
    state: String,
    pub(super) version: i64,
    authorization_contact_id: Option<String>,
    authorization_contact_version: Option<i64>,
}

impl RequestRow {
    pub(super) fn value(&self) -> Result<EnrichmentRequest> {
        decode_enrichment_request_state(self.state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))
    }
}

#[derive(Deserialize)]
struct RequestReceipt {
    digest: String,
    state: String,
    version: i64,
    original_request_id: String,
}

pub(super) struct RequestSaved {
    pub(super) value: EnrichmentRequest,
    pub(super) version: i64,
    pub(super) replayed: bool,
    pub(super) original_request_id: String,
}

fn request_state(value: &EnrichmentRequest) -> Result<String> {
    String::from_utf8(
        encode_enrichment_request_state(value)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| worker::Error::RustError("ENRICHMENT_REQUEST_ENCODING_INVALID".into()))
}

async fn request_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<RequestReceipt>> {
    bind(
        db,
        "SELECT digest,state,version,original_request_id FROM crm_enrichment_request_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<RequestReceipt>(None)
    .await
}

fn replay_request(
    row: RequestReceipt,
    hash: &str,
) -> Result<std::result::Result<RequestSaved, Failure>> {
    if row.digest != hash {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let value = decode_enrichment_request_state(row.state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(Ok(RequestSaved {
        value,
        version: row.version,
        replayed: true,
        original_request_id: row.original_request_id,
    }))
}

pub(super) async fn request_by_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<RequestSaved>> {
    let Some(row) = request_receipt(db, tenant, key).await? else {
        return Ok(None);
    };
    let hash = row.digest.clone();
    replay_request(row, &hash)?
        .map(Some)
        .map_err(|_| worker::Error::RustError("ENRICHMENT_REQUEST_RECEIPT_INVALID".into()))
}

pub(super) async fn stored_request(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<RequestRow>> {
    bind(
        db,
        "SELECT state,version,authorization_contact_id,authorization_contact_version FROM crm_enrichment_requests WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<RequestRow>(None)
    .await
}

#[derive(Clone, Copy, Serialize)]
pub(super) enum RequestAuthorization<'a> {
    Unassessed,
    OwnSubject { contact_point_id: &'a str },
}

pub(super) async fn create_request(
    db: &D1Database,
    actor: &access::Actor,
    input: RequestPreflightInput<'_>,
    authorization: RequestAuthorization<'_>,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<RequestSaved, Failure>> {
    let tenant = actor.tenant.as_str();
    if key.starts_with("runtime-enrichment-dispatch-") {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_KEY_RESERVED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = match authorization {
        RequestAuthorization::Unassessed => digest("request-draft-v1", &input),
        RequestAuthorization::OwnSubject { .. } => digest(
            "own-authorized-request-v1",
            &(&input, authorization, &actor.identity),
        ),
    };
    if let Some(row) = request_receipt(db, tenant, key).await? {
        return replay_request(row, &hash);
    }
    let preview = match request_preflight(db, tenant, input).await? {
        Ok(preview) => preview,
        Err(failure) => return Ok(Err(failure)),
    };
    if !preview.blockers.is_empty() {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_PREFLIGHT_BLOCKED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let now = preview.evaluated_at_unix_ms;
    let tenant_id = TenantId::try_new(tenant.to_owned())
        .map_err(|_| worker::Error::RustError("ENRICHMENT_TENANT_INVALID".into()))?;
    let requested_by = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("ENRICHMENT_ACTOR_INVALID".into()))?;
    let idempotency_key = match IdempotencyKey::try_new(key.to_owned()) {
        Ok(value) => value,
        Err(_) => {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_KEY_INVALID",
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let mut contact_id = None;
    let mut contact_version = None;
    let mut evidence_reference = None;
    let basis = match authorization {
        RequestAuthorization::Unassessed => "not_assessed",
        RequestAuthorization::OwnSubject { contact_point_id } => {
            let Some(email) = super::contact_points::signed_human_email(&actor.identity) else {
                return Ok(Err(Failure::domain(
                    "ENRICHMENT_SIGNED_HUMAN_REQUIRED",
                    ErrorCode::PermissionDenied,
                )));
            };
            let Some(point) = super::contact_points::load(db, tenant, contact_point_id).await?
            else {
                return Ok(Err(Failure::domain(
                    "ENRICHMENT_SUBJECT_OWNERSHIP_REQUIRED",
                    ErrorCode::PermissionDenied,
                )));
            };
            let at = super::now_nanos();
            if !super::contact_points::has_signed_human_email_proof(
                &point,
                input.party_id,
                email,
                at,
            ) || super::parties::stored(db, tenant, input.party_id)
                .await?
                .is_none_or(|party| party.kind() != crm_parties::PartyKind::Person)
            {
                return Ok(Err(Failure::domain(
                    "ENRICHMENT_SUBJECT_OWNERSHIP_REQUIRED",
                    ErrorCode::PermissionDenied,
                )));
            }
            // This evidence records the subject's affirmative action for
            // this immutable request, not a general communication grant.
            // No provider dispatch policy decision is inferred from it.
            evidence_reference = Some(format!(
                "own-enrichment:{}",
                digest(
                    "own-enrichment-consent-v1",
                    &(
                        tenant,
                        &actor.identity,
                        &input,
                        contact_point_id,
                        point.version(),
                        key,
                    )
                )
            ));
            contact_id = Some(contact_point_id);
            contact_version = Some(point.version());
            "consent.affirmative"
        }
    };
    let policy_evidence =
        match RequestPolicyEvidence::try_new(input.purpose, basis, evidence_reference, "1.0.0") {
            Ok(value) => value,
            Err(error) => return Ok(Err(Failure::domain(error.code, ErrorCode::InvalidArgument))),
        };
    let mut value = match EnrichmentRequest::create(EnrichmentRequestDraft {
        tenant_id,
        requested_by,
        idempotency_key,
        target: preview.target,
        provider_profile_version_id: preview.profile.version_id().clone(),
        mapping_version_id: preview.mapping.version_id().clone(),
        requested_fields: vec![TargetField::PartyDisplayName],
        policy_evidence,
        created_at_unix_ms: now,
        deadline_at_unix_ms: now + 86_400_000,
        expires_at_unix_ms: now + 86_400_000,
    }) {
        Ok(value) => value,
        Err(error) => return Ok(Err(Failure::domain(error.code, ErrorCode::InvalidArgument))),
    };
    let status = if contact_id.is_some() {
        if let Err(error) = value.queue(now) {
            return Ok(Err(Failure::domain(
                error.code,
                ErrorCode::FailedPrecondition,
            )));
        }
        "queued"
    } else {
        "created"
    };
    let encoded = request_state(&value)?;
    let result = bind(
        db,
        "INSERT INTO crm_enrichment_requests(tenant,id,party_id,state,version,status,idem_key,idem_digest,request_id,actor,authorization_contact_id,authorization_contact_version)
         SELECT ?,?,?,?,1,?,?,?,?,?,?,? WHERE EXISTS(
          SELECT 1 FROM crm_party_records WHERE tenant=? AND id=? AND version=?)
         AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records WHERE tenant=? AND status='active'
          AND (source_party=? OR survivor_party=?))",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(value.request_id().as_str()),
            JsValue::from_str(input.party_id),
            JsValue::from_str(&encoded),
            JsValue::from_str(status),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
            contact_id.map_or(JsValue::NULL, JsValue::from_str),
            contact_version.map_or(JsValue::NULL, |version| JsValue::from_f64(version as f64)),
            JsValue::from_str(tenant),
            JsValue::from_str(input.party_id),
            JsValue::from_f64(input.party_version as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(input.party_id),
            JsValue::from_str(input.party_id),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        request_receipt(db, tenant, key),
        "ENRICHMENT_REQUEST_SOURCE_CHANGED",
        "ENRICHMENT_REQUEST_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(row)) => return replay_request(row, &hash),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(RequestSaved {
        value,
        version: 1,
        replayed: false,
        original_request_id: trace.to_owned(),
    }))
}

#[derive(Clone, Copy)]
pub(super) enum AuthorizationStatus {
    NotRecorded,
    Current,
    RequestClosed,
    WindowElapsed,
    ContactChanged,
    SubjectProofInvalid,
}

pub(super) struct AuthorizationCheck {
    pub(super) status: AuthorizationStatus,
    pub(super) configuration_blockers: Vec<&'static str>,
    pub(super) evaluated_at_unix_ms: u64,
}

// A historical authorization receipt is not a current authorization decision.
// This read never grants dispatch or records any external effect.
pub(super) async fn check_request_authorization(
    db: &D1Database,
    tenant: &str,
    row: &RequestRow,
    value: &EnrichmentRequest,
) -> Result<AuthorizationCheck> {
    let now_nanos = super::now_nanos();
    let now = now_nanos as u64 / 1_000_000;
    let status = if value.policy_evidence().legal_basis_code != "consent.affirmative" {
        AuthorizationStatus::NotRecorded
    } else if !matches!(
        value.status(),
        EnrichmentRequestStatus::Queued
            | EnrichmentRequestStatus::FailedRetryable
            | EnrichmentRequestStatus::Dispatched
            | EnrichmentRequestStatus::SuggestionsMaterialized
    ) {
        AuthorizationStatus::RequestClosed
    } else if now >= value.expires_at_unix_ms()
        || value.status() != EnrichmentRequestStatus::SuggestionsMaterialized
            && now >= value.deadline_at_unix_ms()
    {
        AuthorizationStatus::WindowElapsed
    } else if let (Some(contact_id), Some(expected)) = (
        row.authorization_contact_id.as_deref(),
        row.authorization_contact_version,
    ) {
        match super::contact_points::load(db, tenant, contact_id).await? {
            Some(point) if point.version() != expected => AuthorizationStatus::ContactChanged,
            Some(point)
                if super::contact_points::has_signed_human_email_proof(
                    &point,
                    &value.target().resource_id,
                    value.requested_by().as_str(),
                    now_nanos,
                ) =>
            {
                AuthorizationStatus::Current
            }
            _ => AuthorizationStatus::SubjectProofInvalid,
        }
    } else {
        AuthorizationStatus::SubjectProofInvalid
    };
    let configuration_blockers = match request_preflight(
        db,
        tenant,
        RequestPreflightInput {
            party_id: &value.target().resource_id,
            party_version: i64::try_from(value.target().resource_version).map_err(|_| {
                worker::Error::RustError("ENRICHMENT_TARGET_VERSION_INVALID".into())
            })?,
            profile_id: value.provider_profile_version_id().as_str(),
            mapping_id: value.mapping_version_id().as_str(),
            purpose: &value.policy_evidence().purpose_code,
        },
    )
    .await?
    {
        Ok(preflight) => preflight.blockers,
        Err(_) => vec!["configuration_unavailable"],
    };
    Ok(AuthorizationCheck {
        status,
        configuration_blockers,
        evaluated_at_unix_ms: now,
    })
}

#[derive(Clone, Copy)]
pub(super) enum DraftCompletion {
    Cancel,
    Expire,
}

pub(super) async fn finish_request_draft(
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
    expected: i64,
    key: &str,
    trace: &str,
    completion: DraftCompletion,
) -> Result<std::result::Result<RequestSaved, Failure>> {
    let tenant = actor.tenant.as_str();
    if key.starts_with("runtime-enrichment-dispatch-") {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_KEY_RESERVED",
            ErrorCode::InvalidArgument,
        )));
    }
    let (operation, status) = match completion {
        DraftCompletion::Cancel => ("request-draft-cancel-v1", "cancelled"),
        DraftCompletion::Expire => ("request-draft-expire-v1", "expired"),
    };
    let hash = digest(operation, &(id, expected));
    if let Some(row) = request_receipt(db, tenant, key).await? {
        return replay_request(row, &hash);
    }
    let Some(row) = stored_request(db, tenant, id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REQUEST_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let mut value = row.value()?;
    if row.version != expected
        || !matches!(
            value.status(),
            EnrichmentRequestStatus::Created | EnrichmentRequestStatus::Queued
        )
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REQUEST_VERSION_OR_STATUS_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let now = super::now_nanos() as u64 / 1_000_000;
    let transition = match completion {
        DraftCompletion::Cancel => value.cancel(now),
        DraftCompletion::Expire => value.expire(now),
    };
    if let Err(error) = transition {
        let code = if error.code == "CUSTOMER_ENRICHMENT_REQUEST_NOT_EXPIRED" {
            ErrorCode::FailedPrecondition
        } else {
            ErrorCode::Aborted
        };
        return Ok(Err(Failure::domain(error.code, code)));
    }
    let encoded = request_state(&value)?;
    let result = bind(
        db,
        "UPDATE crm_enrichment_requests SET state=?,version=version+1,status=?,
         idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? AND status IN ('created','queued')",
        &[
            JsValue::from_str(&encoded),
            JsValue::from_str(status),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(id),
            JsValue::from_f64(expected as f64),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        request_receipt(db, tenant, key),
        "ENRICHMENT_REQUEST_VERSION_OR_STATUS_CONFLICT",
        "ENRICHMENT_REQUEST_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(row)) => return replay_request(row, &hash),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(RequestSaved {
        value,
        version: expected + 1,
        replayed: false,
        original_request_id: trace.to_owned(),
    }))
}

pub(super) async fn list_request_drafts(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    status: Option<&str>,
    after: &str,
    size: usize,
) -> Result<(Vec<RequestRow>, Option<String>)> {
    let mut query =
        "SELECT state,version,authorization_contact_id,authorization_contact_version FROM crm_enrichment_requests WHERE tenant=? AND id>?"
            .to_owned();
    let mut params = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    if !party_id.is_empty() {
        query.push_str(" AND party_id=?");
        params.push(JsValue::from_str(party_id));
    }
    if let Some(status) = status {
        query.push_str(" AND status=?");
        params.push(JsValue::from_str(status));
    }
    query.push_str(" ORDER BY id LIMIT ?");
    params.push(JsValue::from_f64((size + 1) as f64));
    let mut rows = bind(db, &query, &params)?
        .all()
        .await?
        .results::<RequestRow>()?;
    let next = if rows.len() > size {
        rows.truncate(size);
        rows.last()
            .map(|row| {
                row.value()
                    .map(|value| value.request_id().as_str().to_owned())
            })
            .transpose()?
    } else {
        None
    };
    Ok((rows, next))
}

#[derive(Deserialize)]
struct StoredProviderResponse {
    state: String,
    provider_receipt_id: String,
    provider_generation: u32,
    provider_response_state: String,
    suggestion_states: String,
}

pub(super) struct ResponseEvidence {
    pub(super) receipt: crm_customer_enrichment::ProviderResponseReceipt,
    pub(super) generation: u32,
    pub(super) suggestions: Vec<crm_customer_enrichment::Suggestion>,
}

fn invalid_response_evidence() -> worker::Error {
    worker::Error::RustError("ENRICHMENT_RESPONSE_EVIDENCE_INVALID".into())
}

fn decode_persisted_suggestion(bytes: &[u8]) -> Result<crm_customer_enrichment::Suggestion> {
    crm_customer_enrichment::decode_suggestion_state(bytes)
        .or_else(|_| crm_customer_enrichment::decode_minimized_suggestion_state(bytes))
        .map_err(|_| invalid_response_evidence())
}

fn decode_response_evidence(
    row: StoredProviderResponse,
    current: &EnrichmentRequest,
) -> Result<ResponseEvidence> {
    use crm_customer_enrichment::{ProviderResponseClass, decode_provider_response_receipt_state};
    let transition = decode_enrichment_request_state(row.state.as_bytes())
        .map_err(|_| invalid_response_evidence())?;
    let receipt = decode_provider_response_receipt_state(row.provider_response_state.as_bytes())
        .map_err(|_| invalid_response_evidence())?;
    if transition.request_id() != current.request_id()
        || transition.tenant_id() != current.tenant_id()
        || transition.target() != current.target()
        || transition.provider_profile_version_id() != current.provider_profile_version_id()
        || transition.mapping_version_id() != current.mapping_version_id()
        || transition.policy_evidence() != current.policy_evidence()
        || transition.retry_generation() != row.provider_generation
        || row.provider_generation > current.retry_generation()
        || receipt.receipt_id().as_str() != row.provider_receipt_id
        || receipt.request_id() != transition.request_id()
        || receipt.provider_profile_version_id() != transition.provider_profile_version_id()
        || receipt.mapping_version_id() != transition.mapping_version_id()
        || receipt.retrieved_at_unix_ms() > transition.updated_at_unix_ms()
    {
        return Err(invalid_response_evidence());
    }
    let states: Vec<String> =
        serde_json::from_str(&row.suggestion_states).map_err(|_| invalid_response_evidence())?;
    let suggestions = states
        .iter()
        .map(|state| decode_persisted_suggestion(state.as_bytes()))
        .collect::<Result<Vec<_>>>()?;
    let mut ids = std::collections::BTreeSet::new();
    if suggestions.iter().any(|suggestion| {
        !suggestion.matches_request_response(&transition, &receipt)
            || !ids.insert(suggestion.suggestion_id().clone())
    }) {
        return Err(invalid_response_evidence());
    }
    let valid = match receipt.response_class() {
        ProviderResponseClass::Success | ProviderResponseClass::NoMatch => {
            transition.status() == EnrichmentRequestStatus::SuggestionsMaterialized
                && transition.response_receipt_id() == Some(receipt.receipt_id())
                && (receipt.response_class() == ProviderResponseClass::Success)
                    != suggestions.is_empty()
        }
        ProviderResponseClass::RetryableFailure => {
            transition.status() == EnrichmentRequestStatus::FailedRetryable
                && transition.response_receipt_id().is_none()
                && suggestions.is_empty()
        }
        ProviderResponseClass::TerminalFailure => {
            transition.status() == EnrichmentRequestStatus::FailedTerminal
                && transition.response_receipt_id().is_none()
                && suggestions.is_empty()
        }
    };
    if !valid {
        return Err(invalid_response_evidence());
    }
    Ok(ResponseEvidence {
        receipt,
        generation: row.provider_generation,
        suggestions,
    })
}

pub(super) async fn latest_response_evidence(
    db: &D1Database,
    tenant: &str,
    current: &EnrichmentRequest,
    current_version: i64,
) -> Result<Option<ResponseEvidence>> {
    if current.tenant_id().as_str() != tenant || current_version <= 0 {
        return Err(invalid_response_evidence());
    }
    let row = bind(
        db,
        "SELECT state,provider_receipt_id,provider_generation,provider_response_state,suggestion_states
         FROM crm_enrichment_request_receipts WHERE tenant=? AND json_extract(state,'$.request_id')=?
         AND provider_receipt_id IS NOT NULL AND version<=? ORDER BY provider_generation DESC LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(current.request_id().as_str()),
            JsValue::from_f64(current_version as f64),
        ],
    )?
    .first::<StoredProviderResponse>(None)
    .await?;
    let evidence = row
        .map(|row| decode_response_evidence(row, current))
        .transpose()?;
    if current.response_receipt_id().is_some_and(|id| {
        evidence
            .as_ref()
            .is_none_or(|value| value.receipt.receipt_id() != id)
    }) || matches!(
        current.status(),
        EnrichmentRequestStatus::FailedRetryable | EnrichmentRequestStatus::FailedTerminal
    ) && evidence
        .as_ref()
        .is_none_or(|value| value.generation != current.retry_generation())
    {
        return Err(invalid_response_evidence());
    }
    Ok(evidence)
}

// The adapter returns only the original typed sanitized result and mapped
// candidates. It is selected by immutable configuration inside the Worker,
// never by a URL, a response body or credentials supplied by the browser.
type AdapterResult = (
    crm_customer_enrichment::SanitizedProviderResponse,
    Vec<crm_customer_enrichment::SuggestionCandidateDraft>,
);
type RuntimeAdapter = for<'a> fn(
    &'a crm_customer_enrichment::ProviderDispatchRequest,
    &'a EnrichmentRequest,
    &'a ProviderProfileVersion,
    &'a MappingVersion,
) -> crm_module_sdk::PortFuture<
    'a,
    std::result::Result<AdapterResult, crm_module_sdk::SdkError>,
>;

fn runtime_adapter(profile: &ProviderProfileVersion) -> Option<RuntimeAdapter> {
    #[cfg(feature = "native-ci")]
    if profile.provider_key() == "native_ci_enrichment_fixture"
        && profile.adapter_kind() == "native_ci_fixture_v1"
        && profile.adapter_contract_version() == "1.0.0"
        && profile.raw_payload_policy() == RawPayloadPolicy::DigestOnly
    {
        return Some(native_fixture_adapter);
    }
    // No production adapter is enrolled in the current deployment. Do not
    // manufacture provider success, resolve credentials or change state.
    let _ = profile;
    None
}

#[cfg(feature = "native-ci")]
fn native_fixture_adapter<'a>(
    dispatch: &'a crm_customer_enrichment::ProviderDispatchRequest,
    request: &'a EnrichmentRequest,
    profile: &'a ProviderProfileVersion,
    _mapping: &'a MappingVersion,
) -> crm_module_sdk::PortFuture<'a, std::result::Result<AdapterResult, crm_module_sdk::SdkError>> {
    Box::pin(async move {
        use crm_customer_enrichment::{
            ProviderResponseClass, SanitizedProviderResponse, SuggestionCandidateDraft,
        };
        let now = request.updated_at_unix_ms();
        let failed = dispatch.retry_generation == 0;
        let candidates = if failed {
            Vec::new()
        } else {
            vec![SuggestionCandidateDraft {
                target: request.target().clone(),
                proposed_value: "Native CI runtime proposal".to_owned(),
                observed_at_unix_ms: Some(now),
                effective_at_unix_ms: now,
                fresh_until_unix_ms: now + 3_600_000,
                expires_at_unix_ms: now + 7_200_000,
                confidence_basis_points: Some(9000),
                license_id: profile.license_id().to_owned(),
                permitted_use_class: profile.permitted_use_class().to_owned(),
                residency_region: profile.residency_region().to_owned(),
                retention_days: profile.retention_days(),
                consent_evidence_reference: request
                    .policy_evidence()
                    .consent_evidence_reference
                    .clone(),
                evidence_references: Vec::new(),
            }]
        };
        Ok((
            SanitizedProviderResponse {
                replay_key: dispatch.provider_idempotency_key.clone(),
                provider_correlation_id: None,
                response_class: if failed {
                    ProviderResponseClass::RetryableFailure
                } else {
                    ProviderResponseClass::Success
                },
                canonical_response_digest: Sha256::digest(
                    dispatch.provider_idempotency_key.as_bytes(),
                )
                .into(),
                provider_observed_at_unix_ms: Some(now as i64),
                retrieved_at_unix_ms: now as i64,
                metered_units: 0,
                protected_evidence_reference: None,
                safe_provider_code: failed.then(|| "fixture_retryable".to_owned()),
            },
            candidates,
        ))
    })
}

pub(super) async fn runtime_available(
    db: &D1Database,
    tenant: &str,
    value: &EnrichmentRequest,
) -> Result<bool> {
    Ok(
        profile(db, tenant, value.provider_profile_version_id().as_str())
            .await?
            .as_ref()
            .and_then(runtime_adapter)
            .is_some(),
    )
}

// Execution recovery is a distinct immutable response receipt, not a
// dispatch reservation or a historical draft mutation.
pub(super) async fn execution_by_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<RequestSaved>> {
    let row = bind(
        db,
        "SELECT digest,state,version,original_request_id FROM crm_enrichment_request_receipts
         WHERE tenant=? AND key=? AND provider_receipt_id IS NOT NULL",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<RequestReceipt>(None)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let hash = row.digest.clone();
    let saved = replay_request(row, &hash)?.map_err(|_| invalid_response_evidence())?;
    if saved.value.tenant_id().as_str() != tenant
        || latest_response_evidence(db, tenant, &saved.value, saved.version)
            .await?
            .is_none_or(|evidence| evidence.generation != saved.value.retry_generation())
    {
        return Err(invalid_response_evidence());
    }
    Ok(Some(saved))
}

pub(super) struct RuntimeInput<'a> {
    pub(super) request_id: &'a str,
    pub(super) expected_request_version: i64,
    pub(super) expected_generation: u32,
}

pub(super) async fn execute_request(
    db: &D1Database,
    actor: &access::Actor,
    input: RuntimeInput<'_>,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<RequestSaved, Failure>> {
    use crm_customer_enrichment::{
        PartySnapshot, ProviderDispatchExpectation, encode_provider_response_receipt_state,
        encode_suggestion_state, prepare_provider_dispatch_attempt,
        record_and_materialize_provider_response, recover_provider_dispatch_attempt,
    };
    let tenant = actor.tenant.as_str();
    if actor.role != "admin" || super::contact_points::signed_human_email(&actor.identity).is_none()
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_HUMAN_EXECUTION_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    if key.starts_with("runtime-enrichment-dispatch-") {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_KEY_RESERVED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = digest(
        "enrichment-runtime-v1",
        &(
            input.request_id,
            input.expected_request_version,
            input.expected_generation,
            key,
            &actor.identity,
        ),
    );
    // A replay of an already committed response does not touch the provider.
    if let Some(row) = request_receipt(db, tenant, key).await? {
        if row.digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let saved = execution_by_receipt(db, tenant, key)
            .await?
            .ok_or_else(invalid_response_evidence)?;
        return Ok(Ok(saved));
    }
    let Some(row) = stored_request(db, tenant, input.request_id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REQUEST_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let mut value = row.value()?;
    let Some(profile) = profile(db, tenant, value.provider_profile_version_id().as_str()).await?
    else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_PROVIDER_PROFILE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let Some(adapter) = runtime_adapter(&profile) else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_PROVIDER_NOT_CONNECTED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let Some(mapping) = mapping(db, tenant, value.mapping_version_id().as_str()).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_MAPPING_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let authorization = check_request_authorization(db, tenant, &row, &value).await?;
    if !matches!(authorization.status, AuthorizationStatus::Current)
        || !authorization.configuration_blockers.is_empty()
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_AUTHORIZATION_BLOCKED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let party = super::parties::stored(db, tenant, &value.target().resource_id)
        .await?
        .ok_or_else(invalid_response_evidence)?;
    let now = super::now_nanos() as u64 / 1_000_000;
    let snapshot = PartySnapshot {
        party_id: crm_module_sdk::RecordId::try_new(party.party_id().as_str())
            .map_err(|_| invalid_response_evidence())?,
        display_name: party.display_name().to_owned(),
        resource_version: party.version(),
        observed_at_unix_ms: now as i64,
    };
    let actor_id =
        ActorId::try_new(actor.identity.clone()).map_err(|_| invalid_response_evidence())?;
    let status = value.status();
    let generation = value.retry_generation();
    let (dispatch, dispatched_version) = if status == EnrichmentRequestStatus::Dispatched {
        // Explicit resume of the currently dispatched generation or replay of
        // the original start command that durably reserved that generation.
        let dispatch = match recover_provider_dispatch_attempt(
            &value, generation, &profile, &snapshot, actor_id, now,
        ) {
            Ok(dispatch) => dispatch,
            Err(error) => {
                return Ok(Err(Failure::domain(
                    error.code,
                    ErrorCode::FailedPrecondition,
                )));
            }
        };
        let dispatch_key = format!("runtime-{}", dispatch.provider_idempotency_key);
        let reservation = request_receipt(db, tenant, &dispatch_key).await?;
        let valid = reservation.as_ref().is_some_and(|saved| {
            saved.version == row.version
                && saved.state == row.state
                && ((input.expected_request_version == row.version
                    && input.expected_generation == generation)
                    || (input.expected_request_version.checked_add(1) == Some(row.version)
                        && saved.digest == hash))
        });
        if !valid {
            return Ok(Err(Failure::domain(
                "ENRICHMENT_RUNTIME_DISPATCH_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        (dispatch, row.version)
    } else {
        if row.version != input.expected_request_version
            || generation != input.expected_generation
            || !matches!(
                status,
                EnrichmentRequestStatus::Queued | EnrichmentRequestStatus::FailedRetryable
            )
        {
            return Ok(Err(Failure::domain(
                "ENRICHMENT_RUNTIME_REQUEST_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let dispatch = match prepare_provider_dispatch_attempt(
            &mut value,
            ProviderDispatchExpectation {
                status,
                retry_generation: generation,
            },
            &profile,
            &snapshot,
            actor_id,
            now,
        ) {
            Ok(dispatch) => dispatch,
            Err(error) => {
                return Ok(Err(Failure::domain(
                    error.code,
                    ErrorCode::FailedPrecondition,
                )));
            }
        };
        let dispatch_key = format!("runtime-{}", dispatch.provider_idempotency_key);
        let encoded = request_state(&value)?;
        let result = bind(
            db,
            "UPDATE crm_enrichment_requests SET state=?,version=version+1,status='dispatched',
             idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? AND status=?",
            &[
                JsValue::from_str(&encoded),
                JsValue::from_str(&dispatch_key),
                JsValue::from_str(&hash),
                JsValue::from_str(trace),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(tenant),
                JsValue::from_str(input.request_id),
                JsValue::from_f64(row.version as f64),
                JsValue::from_str(status.as_str()),
            ],
        )?
        .run()
        .await;
        match super::d1_write::confirm(
            result,
            request_receipt(db, tenant, &dispatch_key),
            "ENRICHMENT_RUNTIME_DISPATCH_CONFLICT",
            "ENRICHMENT_RUNTIME_DISPATCH_UNCONFIRMED",
        )
        .await
        {
            Ok(super::d1_write::Confirmation::Applied) => {}
            Ok(super::d1_write::Confirmation::Replayed(saved)) => {
                if saved.digest != hash
                    || saved.state != encoded
                    || saved.version != row.version + 1
                {
                    return Ok(Err(Failure::domain(
                        "ENRICHMENT_RUNTIME_DISPATCH_CONFLICT",
                        ErrorCode::Aborted,
                    )));
                }
            }
            Err(failure) => return Ok(Err(Failure::Write(failure))),
        }
        (dispatch, row.version + 1)
    };

    // Confirm the current reservation and recheck policy before invoking the
    // exact adapter. Unknown provider delivery remains Dispatched; a resume
    // uses the same deterministic provider-side idempotency key.
    let Some(current) = stored_request(db, tenant, input.request_id).await? else {
        return Err(invalid_response_evidence());
    };
    if current.version != dispatched_version || current.value()? != value {
        if let Some(saved) = request_receipt(db, tenant, key).await? {
            return replay_request(saved, &hash);
        }
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_DISPATCH_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let authorization = check_request_authorization(db, tenant, &current, &value).await?;
    if !matches!(authorization.status, AuthorizationStatus::Current)
        || !authorization.configuration_blockers.is_empty()
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_AUTHORIZATION_BLOCKED",
            ErrorCode::FailedPrecondition,
        )));
    }
    // Check the signed actor's current membership as close as possible to
    // external invocation. The SQL reservation and response guards also
    // check membership inside their own atomic write.
    #[derive(Deserialize)]
    struct ActiveMembership {
        active: i64,
    }
    let membership = bind(
        db,
        "SELECT active FROM crm_users WHERE email=? AND tenant_id=? AND active=1 AND role='admin'",
        &[
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
        ],
    )?
    .first::<ActiveMembership>(None)
    .await?;
    if membership.is_none_or(|member| member.active != 1) {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_HUMAN_EXECUTION_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    let (response, candidates) = match adapter(&dispatch, &value, &profile, &mapping).await {
        Ok(result) => result,
        Err(_) => {
            return Ok(Err(Failure::Write(
                super::diagnostics::MutationFailure::CommitUnconfirmed {
                    code: "ENRICHMENT_PROVIDER_OUTCOME_UNCONFIRMED",
                    reason: super::diagnostics::ReceiptUncertainty::NotFound,
                },
            )));
        }
    };
    if response.replay_key != dispatch.provider_idempotency_key {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_RESPONSE_REPLAY_KEY_MISMATCH",
            ErrorCode::FailedPrecondition,
        )));
    }
    let now = super::now_nanos() as u64 / 1_000_000;
    let (receipt, suggestions) = match record_and_materialize_provider_response(
        &mut value, &dispatch, &profile, &mapping, response, candidates, now,
    ) {
        Ok(result) => result,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code,
                ErrorCode::FailedPrecondition,
            )));
        }
    };
    let encoded = request_state(&value)?;
    let response_state = String::from_utf8(
        encode_provider_response_receipt_state(&receipt)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid_response_evidence())?;
    let states = suggestions
        .iter()
        .map(|suggestion| {
            String::from_utf8(
                encode_suggestion_state(suggestion)
                    .map_err(|error| worker::Error::RustError(error.code))?,
            )
            .map_err(|_| invalid_response_evidence())
        })
        .collect::<Result<Vec<_>>>()?;
    let suggestion_states =
        serde_json::to_string(&states).map_err(|_| invalid_response_evidence())?;
    let result = bind(
        db,
        "INSERT INTO crm_enrichment_request_receipts(tenant,key,digest,state,version,original_request_id,
         provider_receipt_id,provider_generation,provider_response_state,suggestion_states,provider_actor)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(&encoded),
            JsValue::from_f64((dispatched_version + 1) as f64),
            JsValue::from_str(trace),
            JsValue::from_str(receipt.receipt_id().as_str()),
            JsValue::from_f64(f64::from(dispatch.retry_generation)),
            JsValue::from_str(&response_state),
            JsValue::from_str(&suggestion_states),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        request_receipt(db, tenant, key),
        "ENRICHMENT_RUNTIME_RESPONSE_CONFLICT",
        "ENRICHMENT_RUNTIME_RESPONSE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => {
            if saved.digest != hash {
                return Ok(Err(Failure::domain(
                    "IDEMPOTENCY_CONFLICT",
                    ErrorCode::Aborted,
                )));
            }
        }
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    let mut saved = match super::d1_write::require_receipt(
        execution_by_receipt(db, tenant, key),
        "ENRICHMENT_RUNTIME_RESPONSE_UNCONFIRMED",
    )
    .await
    {
        Ok(saved) => saved,
        Err(failure) => return Ok(Err(failure)),
    };
    let evidence = latest_response_evidence(db, tenant, &saved.value, saved.version)
        .await?
        .ok_or_else(invalid_response_evidence)?;
    if saved.version != dispatched_version + 1
        || evidence.receipt != receipt
        || evidence.suggestions != suggestions
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_RUNTIME_RESPONSE_EVIDENCE_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    saved.replayed = saved.original_request_id != trace;
    Ok(Ok(saved))
}

#[derive(Deserialize)]
struct StoredReview {
    request_id: String,
    response_receipt_id: String,
    suggestion_id: String,
    version: i64,
    decision_id: String,
    state: String,
    idem_digest: String,
    trace: String,
}

pub(super) struct ReviewSaved {
    pub(super) request_id: String,
    pub(super) response_receipt_id: String,
    pub(super) decision: crm_customer_enrichment::ReviewDecision,
    pub(super) version: i64,
    pub(super) replayed: bool,
    pub(super) original_request_id: String,
}

fn decode_review(row: StoredReview, replayed: bool) -> Result<ReviewSaved> {
    let decision = crm_customer_enrichment::decode_review_decision_state(row.state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    if decision.decision_id().as_str() != row.decision_id
        || decision.suggestion_id().as_str() != row.suggestion_id
        || row.version <= 0
    {
        return Err(invalid_response_evidence());
    }
    Ok(ReviewSaved {
        request_id: row.request_id,
        response_receipt_id: row.response_receipt_id,
        decision,
        version: row.version,
        replayed,
        original_request_id: row.trace,
    })
}

const REVIEW_COLUMNS: &str =
    "request_id,response_receipt_id,suggestion_id,version,decision_id,state,idem_digest,trace";

async fn stored_review_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<StoredReview>> {
    bind(
        db,
        &format!("SELECT {REVIEW_COLUMNS} FROM crm_enrichment_review_decisions WHERE tenant=? AND idem_key=?"),
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<StoredReview>(None)
    .await
}

pub(super) async fn review_by_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<ReviewSaved>> {
    stored_review_receipt(db, tenant, key)
        .await?
        .map(|row| decode_review(row, true))
        .transpose()
}

pub(super) async fn latest_review(
    db: &D1Database,
    tenant: &str,
    suggestion: &crm_customer_enrichment::Suggestion,
) -> Result<Option<ReviewSaved>> {
    let row = bind(
        db,
        &format!("SELECT {REVIEW_COLUMNS} FROM crm_enrichment_review_decisions WHERE tenant=? AND suggestion_id=? ORDER BY version DESC LIMIT 1"),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(suggestion.suggestion_id().as_str()),
        ],
    )?
    .first::<StoredReview>(None)
    .await?;
    let saved = row.map(|row| decode_review(row, false)).transpose()?;
    if saved.as_ref().is_some_and(|review| {
        review.request_id != suggestion.request_id().as_str()
            || review.response_receipt_id != suggestion.response_receipt_id().as_str()
            || !review.decision.matches_suggestion(suggestion)
    }) {
        return Err(invalid_response_evidence());
    }
    Ok(saved)
}

// One bounded indexed read for the entire stored response, not one network
// round trip per suggestion. Every decoded decision is checked against its
// exact original immutable suggestion.
pub(super) async fn reviews_for_response(
    db: &D1Database,
    tenant: &str,
    request: &EnrichmentRequest,
    evidence: &ResponseEvidence,
) -> Result<std::collections::BTreeMap<String, ReviewSaved>> {
    let rows = bind(
        db,
        &format!(
            "SELECT {REVIEW_COLUMNS} FROM crm_enrichment_review_decisions d
          WHERE d.tenant=? AND d.request_id=? AND d.response_receipt_id=?
            AND d.version=(SELECT MAX(history.version) FROM crm_enrichment_review_decisions history
              WHERE history.tenant=d.tenant AND history.suggestion_id=d.suggestion_id)"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(request.request_id().as_str()),
            JsValue::from_str(evidence.receipt.receipt_id().as_str()),
        ],
    )?
    .all()
    .await?
    .results::<StoredReview>()?;
    let mut reviews = std::collections::BTreeMap::new();
    for row in rows {
        let saved = decode_review(row, false)?;
        let suggestion = evidence
            .suggestions
            .iter()
            .find(|suggestion| suggestion.suggestion_id() == saved.decision.suggestion_id())
            .ok_or_else(invalid_response_evidence)?;
        if saved.request_id != request.request_id().as_str()
            || saved.response_receipt_id != evidence.receipt.receipt_id().as_str()
            || !saved.decision.matches_suggestion(suggestion)
            || reviews
                .insert(saved.decision.suggestion_id().as_str().to_owned(), saved)
                .is_some()
        {
            return Err(invalid_response_evidence());
        }
    }
    Ok(reviews)
}

pub(super) struct ReviewInput<'a> {
    pub(super) request_id: &'a str,
    pub(super) suggestion_id: &'a str,
    pub(super) request_version: i64,
    pub(super) expected_review_version: i64,
    pub(super) kind: crm_customer_enrichment::ReviewDecisionKind,
}

// This is the local human review policy only. It cannot grant dispatch or
// owner application. A negative decision remains possible for stale values.
pub(super) async fn review_suggestion(
    db: &D1Database,
    actor: &access::Actor,
    input: ReviewInput<'_>,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<ReviewSaved, Failure>> {
    use crm_customer_enrichment::{
        ApprovalRequirement, ReviewDecision, ReviewDecisionKind, SuggestionReviewPolicyDecision,
        encode_review_decision_state,
    };
    let tenant = actor.tenant.as_str();
    if actor.role != "admin" || super::contact_points::signed_human_email(&actor.identity).is_none()
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_HUMAN_REVIEW_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    let hash = digest(
        "enrichment-review-v1",
        &(
            input.request_id,
            input.suggestion_id,
            input.request_version,
            input.expected_review_version,
            input.kind,
            &actor.identity,
        ),
    );
    let replay = |row: StoredReview| {
        if row.idem_digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(decode_review(row, true)?))
    };
    if let Some(row) = stored_review_receipt(db, tenant, key).await? {
        return replay(row);
    }
    let Some(row) = stored_request(db, tenant, input.request_id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REQUEST_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let value = row.value()?;
    if row.version != input.request_version
        || value.status() != EnrichmentRequestStatus::SuggestionsMaterialized
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REVIEW_REQUEST_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let evidence = latest_response_evidence(db, tenant, &value, row.version)
        .await?
        .ok_or_else(invalid_response_evidence)?;
    let Some(suggestion) = evidence
        .suggestions
        .iter()
        .find(|suggestion| suggestion.suggestion_id().as_str() == input.suggestion_id)
    else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_SUGGESTION_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if suggestion.privacy_minimized() {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_SUGGESTION_MINIMIZED",
            ErrorCode::FailedPrecondition,
        )));
    }
    if applications_for_response(
        db,
        tenant,
        &value,
        &evidence,
        &reviews_for_response(db, tenant, &value, &evidence).await?,
    )
    .await?
    .contains_key(input.suggestion_id)
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_SUGGESTION_ALREADY_APPLIED",
            ErrorCode::Aborted,
        )));
    }
    if latest_review(db, tenant, suggestion)
        .await?
        .map_or(0, |review| review.version)
        != input.expected_review_version
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REVIEW_VERSION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let now = super::now_nanos() as u64 / 1_000_000;
    if input.kind == ReviewDecisionKind::Accepted {
        let authorization = check_request_authorization(db, tenant, &row, &value).await?;
        if !matches!(authorization.status, AuthorizationStatus::Current)
            || !authorization.configuration_blockers.is_empty()
            || !suggestion.is_fresh_at(now)
        {
            return Ok(Err(Failure::domain(
                "ENRICHMENT_REVIEW_ACCEPTANCE_BLOCKED",
                ErrorCode::FailedPrecondition,
            )));
        }
    }
    let expires_at = match input.kind {
        ReviewDecisionKind::Accepted => suggestion.fresh_until_unix_ms(),
        ReviewDecisionKind::Rejected => suggestion.expires_at_unix_ms(),
    };
    let policy = SuggestionReviewPolicyDecision::Allowed {
        decision_id: format!(
            "enrichment-review-policy:{}",
            digest("review-policy-v1", &hash)
        ),
        policy_version: "1.0.0".to_owned(),
        acceptance_approval_requirement: ApprovalRequirement::NotRequired,
    };
    let reviewed_by = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("ENRICHMENT_REVIEW_ACTOR_INVALID".into()))?;
    let decision = match ReviewDecision::decide(
        suggestion,
        reviewed_by,
        input.kind,
        policy.policy_version(),
        match input.kind {
            ReviewDecisionKind::Accepted => "review.accepted",
            ReviewDecisionKind::Rejected => "review.rejected",
        },
        policy
            .acceptance_approval_requirement()
            .expect("allowed local review"),
        None,
        now,
        Some(expires_at),
    ) {
        Ok(decision) => decision,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code,
                ErrorCode::FailedPrecondition,
            )));
        }
    };
    let encoded = String::from_utf8(
        encode_review_decision_state(&decision)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid_response_evidence())?;
    let result = bind(
        db,
        "INSERT INTO crm_enrichment_review_decisions(tenant,request_id,response_receipt_id,suggestion_id,request_version,version,decision_id,state,idem_key,idem_digest,trace,actor,policy_decision_id)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ?=COALESCE((SELECT MAX(version) FROM crm_enrichment_review_decisions WHERE tenant=? AND suggestion_id=?),0)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(input.request_id),
            JsValue::from_str(evidence.receipt.receipt_id().as_str()),
            JsValue::from_str(input.suggestion_id),
            JsValue::from_f64(input.request_version as f64),
            JsValue::from_f64((input.expected_review_version + 1) as f64),
            JsValue::from_str(decision.decision_id().as_str()),
            JsValue::from_str(&encoded),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(policy.decision_id()),
            JsValue::from_f64(input.expected_review_version as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(input.suggestion_id),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        stored_review_receipt(db, tenant, key),
        "ENRICHMENT_REVIEW_VERSION_CONFLICT",
        "ENRICHMENT_REVIEW_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(row)) => return replay(row),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(ReviewSaved {
        request_id: input.request_id.to_owned(),
        response_receipt_id: evidence.receipt.receipt_id().as_str().to_owned(),
        decision,
        version: input.expected_review_version + 1,
        replayed: false,
        original_request_id: trace.to_owned(),
    }))
}

#[derive(Deserialize)]
struct StoredApplication {
    request_id: String,
    suggestion_id: String,
    decision_id: String,
    attempt_id: String,
    state: String,
    target_key: String,
    idem_digest: String,
    trace: String,
    owner_state: String,
    owner_trace: String,
    suggestion_state: String,
    review_state: String,
}

pub(super) struct ApplicationSaved {
    pub(super) request_id: String,
    pub(super) attempt: crm_customer_enrichment::ApplicationAttempt,
    pub(super) resulting_party_version: i64,
    pub(super) replayed: bool,
    pub(super) original_request_id: String,
}

const APPLICATION_COLUMNS: &str =
    "a.request_id,a.suggestion_id,a.decision_id,a.attempt_id,a.state,a.target_key,a.idem_digest,a.trace,
     r.state AS owner_state,r.original_request_id AS owner_trace,
     s.value AS suggestion_state,d.state AS review_state";

const APPLICATION_JOINS: &str =
    "JOIN crm_party_receipts r ON r.tenant=a.tenant AND r.key=a.target_key
     JOIN crm_enrichment_review_decisions d ON d.tenant=a.tenant AND d.decision_id=a.decision_id
     JOIN crm_enrichment_request_receipts source ON source.tenant=d.tenant AND source.provider_receipt_id=d.response_receipt_id
     JOIN json_each(source.suggestion_states) s ON json_extract(s.value,'$.suggestion_id')=a.suggestion_id";

fn decode_application(
    row: StoredApplication,
    tenant: &str,
    replayed: bool,
) -> Result<ApplicationSaved> {
    use crm_customer_enrichment::{ApplicationOutcome, decode_application_attempt_state};
    let attempt = decode_application_attempt_state(row.state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    let owner = super::parties::receipt_snapshot(&row.owner_state)?;
    let suggestion = decode_persisted_suggestion(row.suggestion_state.as_bytes())?;
    let decision =
        crm_customer_enrichment::decode_review_decision_state(row.review_state.as_bytes())
            .map_err(|_| invalid_response_evidence())?;
    let Some(recorded) = attempt.recorded_outcome() else {
        return Err(invalid_response_evidence());
    };
    let ApplicationOutcome::Succeeded {
        business_transaction_id,
        resulting_target_version,
    } = &recorded.outcome
    else {
        return Err(invalid_response_evidence());
    };
    if attempt.tenant_id().as_str() != tenant
        || attempt.attempt_id().as_str() != row.attempt_id
        || attempt.suggestion_id().as_str() != row.suggestion_id
        || attempt.review_decision_id().as_str() != row.decision_id
        || attempt.target_idempotency_key().as_str() != row.target_key
        || business_transaction_id.as_str() != row.trace
        || row.owner_trace != row.trace
        || owner.id != attempt.target().resource_id
        || row.request_id != suggestion.request_id().as_str()
        || !attempt.matches_review(&suggestion, &decision)
        || decision.kind() != crm_customer_enrichment::ReviewDecisionKind::Accepted
        || owner
            .display_name
            .as_deref()
            .is_some_and(|name| !suggestion.matches_proposed_value(name))
        || u64::try_from(owner.version).ok() != Some(*resulting_target_version)
        || attempt.target().resource_version.checked_add(1) != Some(*resulting_target_version)
    {
        return Err(invalid_response_evidence());
    }
    Ok(ApplicationSaved {
        request_id: row.request_id,
        attempt,
        resulting_party_version: owner.version,
        replayed,
        original_request_id: row.trace,
    })
}

async fn stored_application_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<StoredApplication>> {
    bind(
        db,
        &format!(
            "SELECT {APPLICATION_COLUMNS} FROM crm_enrichment_applications a
             {APPLICATION_JOINS}
             WHERE a.tenant=? AND a.idem_key=?"
        ),
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<StoredApplication>(None)
    .await
}

pub(super) async fn application_by_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<ApplicationSaved>> {
    stored_application_receipt(db, tenant, key)
        .await?
        .map(|row| decode_application(row, tenant, true))
        .transpose()
}

pub(super) async fn applications_for_response(
    db: &D1Database,
    tenant: &str,
    request: &EnrichmentRequest,
    evidence: &ResponseEvidence,
    reviews: &std::collections::BTreeMap<String, ReviewSaved>,
) -> Result<std::collections::BTreeMap<String, ApplicationSaved>> {
    let rows = bind(
        db,
        &format!(
            "SELECT {APPLICATION_COLUMNS} FROM crm_enrichment_applications a
             {APPLICATION_JOINS}
             WHERE a.tenant=? AND a.request_id=?"
        ),
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(request.request_id().as_str()),
        ],
    )?
    .all()
    .await?
    .results::<StoredApplication>()?;
    let mut applications = std::collections::BTreeMap::new();
    for row in rows {
        let saved = decode_application(row, tenant, false)?;
        let suggestion = evidence
            .suggestions
            .iter()
            .find(|suggestion| suggestion.suggestion_id() == saved.attempt.suggestion_id())
            .ok_or_else(invalid_response_evidence)?;
        let review = reviews
            .get(suggestion.suggestion_id().as_str())
            .ok_or_else(invalid_response_evidence)?;
        if saved.request_id != request.request_id().as_str()
            || !saved.attempt.matches_review(suggestion, &review.decision)
            || applications
                .insert(suggestion.suggestion_id().as_str().to_owned(), saved)
                .is_some()
        {
            return Err(invalid_response_evidence());
        }
    }
    Ok(applications)
}

pub(super) struct ApplicationInput<'a> {
    pub(super) request_id: &'a str,
    pub(super) suggestion_id: &'a str,
    pub(super) decision_id: &'a str,
    pub(super) request_version: i64,
    pub(super) review_version: i64,
}

pub(super) async fn apply_suggestion(
    db: &D1Database,
    actor: &access::Actor,
    input: ApplicationInput<'_>,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<ApplicationSaved, Failure>> {
    use crm_customer_enrichment::{
        ApplicationAttempt, EnrichmentPolicyDecision, PartyDisplayNameApplicationResult,
        PartySnapshot, ReviewDecisionKind, encode_application_attempt_state,
    };
    let tenant = actor.tenant.as_str();
    if actor.role != "admin" || super::contact_points::signed_human_email(&actor.identity).is_none()
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_HUMAN_APPLICATION_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    let hash = digest(
        "enrichment-application-v1",
        &(
            input.request_id,
            input.suggestion_id,
            input.decision_id,
            input.request_version,
            input.review_version,
            &actor.identity,
        ),
    );
    let replay = |row: StoredApplication, replayed: bool| {
        if row.idem_digest != hash {
            return Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        Ok(Ok(decode_application(row, tenant, replayed)?))
    };
    // Read immutable success first, even if the current authorization has
    // since been withdrawn. Never perform a second write for an unknown result.
    if let Some(row) = stored_application_receipt(db, tenant, key).await? {
        return replay(row, true);
    }
    let Some(row) = stored_request(db, tenant, input.request_id).await? else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_REQUEST_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let value = row.value()?;
    if row.version != input.request_version
        || value.status() != EnrichmentRequestStatus::SuggestionsMaterialized
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_APPLICATION_REQUEST_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let evidence = latest_response_evidence(db, tenant, &value, row.version)
        .await?
        .ok_or_else(invalid_response_evidence)?;
    let Some(suggestion) = evidence
        .suggestions
        .iter()
        .find(|suggestion| suggestion.suggestion_id().as_str() == input.suggestion_id)
    else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_SUGGESTION_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if suggestion.privacy_minimized() {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_SUGGESTION_MINIMIZED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let reviews = reviews_for_response(db, tenant, &value, &evidence).await?;
    let applications = applications_for_response(db, tenant, &value, &evidence, &reviews).await?;
    if applications.contains_key(input.suggestion_id) {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_SUGGESTION_ALREADY_APPLIED",
            ErrorCode::Aborted,
        )));
    }
    let Some(review) = reviews.get(input.suggestion_id) else {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_ACCEPTED_REVIEW_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if review.version != input.review_version
        || review.decision.decision_id().as_str() != input.decision_id
        || review.decision.kind() != ReviewDecisionKind::Accepted
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_APPLICATION_REVIEW_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let authorization = check_request_authorization(db, tenant, &row, &value).await?;
    if !matches!(authorization.status, AuthorizationStatus::Current)
        || !authorization.configuration_blockers.is_empty()
    {
        return Ok(Err(Failure::domain(
            "ENRICHMENT_APPLICATION_AUTHORIZATION_BLOCKED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let party = super::parties::stored(db, tenant, &value.target().resource_id)
        .await?
        .ok_or_else(invalid_response_evidence)?;
    let now = super::now_nanos() as u64 / 1_000_000;
    let snapshot = PartySnapshot {
        party_id: crm_module_sdk::RecordId::try_new(party.party_id().as_str())
            .map_err(|_| invalid_response_evidence())?,
        display_name: party.display_name().to_owned(),
        resource_version: party.version(),
        observed_at_unix_ms: now as i64,
    };
    let actor_id =
        ActorId::try_new(actor.identity.clone()).map_err(|_| invalid_response_evidence())?;
    let policy = EnrichmentPolicyDecision::Allowed {
        decision_id: format!(
            "enrichment-application-policy:{}",
            digest("application-policy-v1", &hash)
        ),
        policy_version: "1.0.0".to_owned(),
    };
    let mut attempt = match ApplicationAttempt::plan(
        value.tenant_id().clone(),
        suggestion,
        &review.decision,
        0,
        now,
    ) {
        Ok(attempt) => attempt,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code,
                ErrorCode::FailedPrecondition,
            )));
        }
    };
    let command = match attempt.party_display_name_command(
        &value,
        suggestion,
        &review.decision,
        &snapshot,
        actor_id,
        &policy,
        now,
    ) {
        Ok(command) => command,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code,
                ErrorCode::FailedPrecondition,
            )));
        }
    };
    let resulting_version = command
        .expected_party_resource_version
        .checked_add(1)
        .ok_or_else(invalid_response_evidence)?;
    // Prepare the expected outcome, not a reported effect. The SQL guard
    // requires the exact original Party receipt, value, version and trace;
    // only successful readback of that atomic row can confirm this outcome.
    attempt
        .record_party_display_name_result(
            PartyDisplayNameApplicationResult::Applied {
                business_transaction_id: trace.to_owned(),
                resulting_party_resource_version: resulting_version,
            },
            now,
        )
        .map_err(|error| worker::Error::RustError(error.code))?;
    let encoded = String::from_utf8(
        encode_application_attempt_state(&attempt)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid_response_evidence())?;
    let completion = bind(
        db,
        "INSERT INTO crm_enrichment_applications(tenant,request_id,suggestion_id,decision_id,request_version,review_version,attempt_id,state,target_key,policy_decision_id,idem_key,idem_digest,trace,actor)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(input.request_id),
            JsValue::from_str(input.suggestion_id),
            JsValue::from_str(input.decision_id),
            JsValue::from_f64(input.request_version as f64),
            JsValue::from_f64(input.review_version as f64),
            JsValue::from_str(attempt.attempt_id().as_str()),
            JsValue::from_str(&encoded),
            JsValue::from_str(attempt.target_idempotency_key().as_str()),
            JsValue::from_str(policy.decision_id()),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
        ],
    )?;
    let result =
        super::parties::commit_enrichment_application(db, actor, &command, trace, completion).await;
    // Even a concurrent retry may have committed between preparation and
    // owner CAS. Read the original application receipt before classifying it.
    match stored_application_receipt(db, tenant, key).await {
        Ok(Some(saved)) => {
            let replayed = saved.trace != trace;
            replay(saved, replayed)
        }
        Ok(None) => match result {
            Ok(Err(failure)) => Ok(Err(failure)),
            _ => Ok(Err(Failure::Write(
                super::diagnostics::MutationFailure::CommitUnconfirmed {
                    code: "ENRICHMENT_APPLICATION_WRITE_UNCONFIRMED",
                    reason: super::diagnostics::ReceiptUncertainty::NotFound,
                },
            ))),
        },
        Err(_) => Ok(Err(Failure::Write(
            super::diagnostics::MutationFailure::CommitUnconfirmed {
                code: "ENRICHMENT_APPLICATION_WRITE_UNCONFIRMED",
                reason: super::diagnostics::ReceiptUncertainty::ReadFailed,
            },
        ))),
    }
}

// Exact subject-linked requests and immutable receipt snapshots, including
// canonical response and suggestion evidence. Full privacy execution is separate.
fn local_request_policy_valid(value: &EnrichmentRequest) -> bool {
    match value.policy_evidence().legal_basis_code.as_str() {
        "not_assessed" => value.policy_evidence().consent_evidence_reference.is_none(),
        "consent.affirmative" => value
            .policy_evidence()
            .consent_evidence_reference
            .as_ref()
            .is_some_and(|reference| reference.starts_with("own-enrichment:")),
        _ => false,
    }
}

// Independent census detects rows lost by a broken historical join.
#[derive(Debug, Deserialize, PartialEq, Eq)]
struct PrivacyInventoryCensus {
    requests: u64,
    request_versions: u64,
    receipts: u64,
    responses: u64,
    suggestions: u64,
    reviews: u64,
    applications: u64,
}

async fn privacy_inventory_census(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<PrivacyInventoryCensus> {
    bind(
        db,
        "WITH subject_requests AS (
           SELECT id,version FROM crm_enrichment_requests WHERE tenant=?1 AND party_id=?2
         ), subject_receipts AS (
           SELECT provider_receipt_id,suggestion_states FROM crm_enrichment_request_receipts
           WHERE tenant=?1 AND json_extract(state,'$.target.resource_id')=?2
         )
         SELECT (SELECT COUNT(*) FROM subject_requests) AS requests,
           (SELECT COALESCE(SUM(version),0) FROM subject_requests) AS request_versions,
           (SELECT COUNT(*) FROM subject_receipts) AS receipts,
           (SELECT COUNT(*) FROM subject_receipts WHERE provider_receipt_id IS NOT NULL) AS responses,
           (SELECT COALESCE(SUM(json_array_length(suggestion_states)),0) FROM subject_receipts) AS suggestions,
           (SELECT COUNT(*) FROM crm_enrichment_review_decisions d JOIN subject_requests q ON q.id=d.request_id WHERE d.tenant=?1) AS reviews,
           (SELECT COUNT(*) FROM crm_enrichment_applications a JOIN subject_requests q ON q.id=a.request_id WHERE a.tenant=?1) AS applications",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id)],
    )?
    .first::<PrivacyInventoryCensus>(None)
    .await?
    .ok_or_else(invalid_response_evidence)
}

pub(super) fn prepare_approved_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: u64,
    targets: &[(String, u64)],
) -> Result<worker::d1::D1PreparedStatement> {
    let targets = serde_json::to_string(targets)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    bind(
        db,
        "SELECT q.state,q.version,q.authorization_contact_id,q.authorization_contact_version
         FROM crm_enrichment_requests q
         JOIN crm_privacy_approved_party_export_target v ON v.tenant=q.tenant AND v.party_id=q.party_id
         JOIN json_each(?) i ON q.id=json_extract(i.value,'$[0]') AND q.version=json_extract(i.value,'$[1]')
         WHERE q.tenant=? AND v.case_id=? AND v.case_version=?
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=q.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')
         ORDER BY q.id",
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
) -> Result<Vec<(EnrichmentRequest, i64)>> {
    result
        .results::<RequestRow>()?
        .into_iter()
        .map(|row| Ok((row.value()?, row.version)))
        .collect()
}

fn privacy_receipt_reference(
    tenant: &str,
    party_id: &str,
    request_id: &str,
    key: &str,
    version: u64,
) -> Result<String> {
    Ok(format!(
        "enrichment-receipt-{:x}",
        Sha256::digest(
            serde_json::to_vec(&(
                "crm.customer-enrichment.request-receipt/v1",
                tenant,
                party_id,
                request_id,
                key,
                version,
            ))
            .map_err(|_| invalid_response_evidence())?
        )
    ))
}

pub(super) fn prepare_approved_history_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: u64,
    requested: bool,
) -> Result<worker::d1::D1PreparedStatement> {
    bind(
        db,
        "SELECT r.key,r.state,CAST(r.version AS TEXT) AS version,q.id AS request_id
         FROM crm_enrichment_request_receipts r
         JOIN crm_enrichment_requests q ON q.tenant=r.tenant AND q.id=json_extract(r.state,'$.request_id')
         JOIN crm_privacy_approved_party_export_target v ON v.tenant=q.tenant AND v.party_id=q.party_id
         WHERE r.tenant=? AND v.case_id=? AND v.case_version=?
           AND json_extract(r.state,'$.target.resource_id')=v.party_id
           AND r.version<=q.version AND ?='1'
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=q.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')
         ORDER BY r.key",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&case_version.to_string()),
            JsValue::from_str(if requested { "1" } else { "0" }),
            JsValue::from_str(&actor.identity),
        ],
    )
}

pub(super) fn decode_approved_history_disclosure(
    result: &worker::D1Result,
    tenant: &str,
    party_id: &str,
    targets: &[(String, u64)],
) -> Result<Vec<(String, EnrichmentRequest, i64)>> {
    #[derive(Deserialize)]
    struct HistoryRow {
        key: String,
        state: String,
        version: String,
        request_id: String,
    }
    let mut expected = targets
        .iter()
        .cloned()
        .collect::<std::collections::BTreeMap<_, _>>();
    let mut selected = Vec::new();
    for row in result.results::<HistoryRow>()? {
        let version = row
            .version
            .parse::<u64>()
            .map_err(|_| invalid_response_evidence())?;
        let reference =
            privacy_receipt_reference(tenant, party_id, &row.request_id, &row.key, version)?;
        let Some(expected_version) = expected.remove(&reference) else {
            continue;
        };
        let request = decode_enrichment_request_state(row.state.as_bytes())
            .map_err(|_| invalid_response_evidence())?;
        if expected_version != version
            || version == 0
            || request.request_id().as_str() != row.request_id
            || request.tenant_id().as_str() != tenant
            || request.target().resource_id != party_id
            || !local_request_policy_valid(&request)
        {
            return Err(invalid_response_evidence());
        }
        selected.push((
            reference,
            request,
            i64::try_from(version).map_err(|_| invalid_response_evidence())?,
        ));
    }
    if !expected.is_empty() {
        return Err(invalid_response_evidence());
    }
    selected.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(selected)
}

#[derive(Default)]
pub(super) struct PrivacyEnrichmentDisclosure {
    pub(super) responses: Vec<(crm_customer_enrichment::ProviderResponseReceipt, u32)>,
    pub(super) suggestions: Vec<crm_customer_enrichment::Suggestion>,
    pub(super) reviews: Vec<ReviewSaved>,
    pub(super) applications: Vec<ApplicationSaved>,
}

impl PrivacyEnrichmentDisclosure {
    pub(super) fn len(&self) -> usize {
        self.responses.len() + self.suggestions.len() + self.reviews.len() + self.applications.len()
    }
}

// Read the original owner history within the same approved D1 snapshot as
// the rest of the subject export. Never expose raw provider or staff evidence.
pub(super) fn prepare_approved_evidence_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    case_version: u64,
    targets: &[(String, String, u64)],
) -> Result<Vec<worker::d1::D1PreparedStatement>> {
    let targets = serde_json::to_string(targets).map_err(|_| invalid_response_evidence())?;
    let params = [
        JsValue::from_str(&targets),
        JsValue::from_str(&actor.tenant),
        JsValue::from_str(case_id),
        JsValue::from_str(&case_version.to_string()),
        JsValue::from_str(&actor.identity),
    ];
    let guard = " WHERE v.tenant=? AND v.case_id=? AND v.case_version=?
           AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=v.tenant
            AND u.email=? AND u.active=1 AND u.role='admin')";
    let response = format!(
        "WITH wanted AS (SELECT value FROM json_each(?))
         SELECT r.state,r.provider_receipt_id,r.provider_generation,r.provider_response_state,r.suggestion_states
         FROM crm_enrichment_request_receipts r
         JOIN crm_enrichment_requests q ON q.tenant=r.tenant AND q.id=json_extract(r.state,'$.request_id')
         JOIN crm_privacy_approved_party_export_target v ON v.tenant=q.tenant AND v.party_id=q.party_id
         {guard} AND r.provider_receipt_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM wanted w WHERE
           (json_extract(w.value,'$[0]')='customer_enrichment.provider_response_receipt'
            AND json_extract(w.value,'$[1]')=r.provider_receipt_id)
           OR (json_extract(w.value,'$[0]')='customer_enrichment.suggestion'
            AND EXISTS(SELECT 1 FROM json_each(r.suggestion_states) s
             WHERE json_extract(s.value,'$.suggestion_id')=json_extract(w.value,'$[1]'))))
         ORDER BY r.provider_receipt_id"
    );
    let reviews = format!(
        "WITH wanted AS (SELECT value FROM json_each(?))
         SELECT d.request_id,d.response_receipt_id,d.suggestion_id,d.version,d.decision_id,d.state,d.idem_digest,d.trace,
          s.value AS suggestion_state
         FROM crm_enrichment_review_decisions d
         JOIN crm_enrichment_requests q ON q.tenant=d.tenant AND q.id=d.request_id
         JOIN crm_enrichment_request_receipts r ON r.tenant=d.tenant AND r.provider_receipt_id=d.response_receipt_id
         JOIN json_each(r.suggestion_states) s ON json_extract(s.value,'$.suggestion_id')=d.suggestion_id
         JOIN crm_privacy_approved_party_export_target v ON v.tenant=q.tenant AND v.party_id=q.party_id
         {guard} AND EXISTS(SELECT 1 FROM wanted w WHERE json_extract(w.value,'$[0]')='customer_enrichment.review_decision'
           AND json_extract(w.value,'$[1]')=d.decision_id) ORDER BY d.decision_id"
    );
    let applications = format!(
        "WITH wanted AS (SELECT value FROM json_each(?))
         SELECT {APPLICATION_COLUMNS} FROM crm_enrichment_applications a
         JOIN crm_enrichment_requests q ON q.tenant=a.tenant AND q.id=a.request_id
         {APPLICATION_JOINS}
         JOIN crm_privacy_approved_party_export_target v ON v.tenant=q.tenant AND v.party_id=q.party_id
         {guard} AND EXISTS(SELECT 1 FROM wanted w WHERE json_extract(w.value,'$[0]')='customer_enrichment.application_attempt'
           AND json_extract(w.value,'$[1]')=a.attempt_id) ORDER BY a.attempt_id"
    );
    [&response, &reviews, &applications]
        .into_iter()
        .map(|sql| bind(db, sql, &params))
        .collect()
}

pub(super) fn decode_approved_evidence_disclosure(
    results: &[worker::D1Result],
    tenant: &str,
    party_id: &str,
    targets: &[(String, String, u64)],
) -> Result<PrivacyEnrichmentDisclosure> {
    use crm_customer_enrichment::{
        APPLICATION_ATTEMPT_RECORD_TYPE, PROVIDER_RESPONSE_RECEIPT_RECORD_TYPE,
        REVIEW_DECISION_RECORD_TYPE, SUGGESTION_RECORD_TYPE,
    };
    let invalid = invalid_response_evidence;
    let mut expected = targets
        .iter()
        .map(|(kind, id, version)| ((kind.clone(), id.clone()), *version))
        .collect::<std::collections::BTreeMap<_, _>>();
    let mut take = |kind: &str, id: &str, version: u64| -> Result<bool> {
        match expected.remove(&(kind.to_owned(), id.to_owned())) {
            Some(wanted) if wanted == version => Ok(true),
            None => Ok(false),
            _ => Err(invalid()),
        }
    };
    let mut selected = PrivacyEnrichmentDisclosure::default();
    for row in results[0].results::<StoredProviderResponse>()? {
        let request =
            decode_enrichment_request_state(row.state.as_bytes()).map_err(|_| invalid())?;
        if request.tenant_id().as_str() != tenant || request.target().resource_id != party_id {
            return Err(invalid());
        }
        let evidence = decode_response_evidence(row, &request)?;
        if take(
            PROVIDER_RESPONSE_RECEIPT_RECORD_TYPE,
            evidence.receipt.receipt_id().as_str(),
            1,
        )? {
            selected
                .responses
                .push((evidence.receipt, evidence.generation));
        }
        for suggestion in evidence.suggestions {
            if take(
                SUGGESTION_RECORD_TYPE,
                suggestion.suggestion_id().as_str(),
                if suggestion.privacy_minimized() { 2 } else { 1 },
            )? {
                selected.suggestions.push(suggestion);
            }
        }
    }
    #[derive(Deserialize)]
    struct ReviewRow {
        #[serde(flatten)]
        review: StoredReview,
        suggestion_state: String,
    }
    for row in results[1].results::<ReviewRow>()? {
        let suggestion = decode_persisted_suggestion(row.suggestion_state.as_bytes())?;
        let saved = decode_review(row.review, false)?;
        if suggestion.target().resource_id != party_id
            || suggestion.request_id().as_str() != saved.request_id
            || suggestion.response_receipt_id().as_str() != saved.response_receipt_id
            || !saved.decision.matches_suggestion(&suggestion)
            || !take(
                REVIEW_DECISION_RECORD_TYPE,
                saved.decision.decision_id().as_str(),
                1,
            )?
        {
            return Err(invalid());
        }
        selected.reviews.push(saved);
    }
    for row in results[2].results::<StoredApplication>()? {
        let saved = decode_application(row, tenant, false)?;
        if saved.attempt.target().resource_id != party_id
            || !take(
                APPLICATION_ATTEMPT_RECORD_TYPE,
                saved.attempt.attempt_id().as_str(),
                1,
            )?
        {
            return Err(invalid());
        }
        selected.applications.push(saved);
    }
    if !expected.is_empty() || selected.len() != targets.len() {
        return Err(invalid());
    }
    Ok(selected)
}

pub(super) async fn prepare_privacy_suggestion_minimization(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
    attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
    at: i64,
) -> Result<serde_json::Value> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    let invalid = invalid_response_evidence;
    let id = attempt.resource_id().as_str();
    if attempt.tenant_id().as_str() != tenant
        || attempt.owner_module_id().as_str() != crm_customer_enrichment::MODULE_ID
        || attempt.resource_type() != crm_customer_enrichment::SUGGESTION_RECORD_TYPE
        || attempt.action_code() != "anonymize"
        || attempt.resource_version() != 1
    {
        return Err(invalid());
    }
    #[derive(Deserialize)]
    struct Row {
        provider_receipt_id: String,
        suggestion_state: String,
    }
    let row = bind(
        db,
        "SELECT r.provider_receipt_id,s.value AS suggestion_state
         FROM crm_enrichment_request_receipts r
         JOIN crm_enrichment_requests q ON q.tenant=r.tenant AND q.id=json_extract(r.state,'$.request_id')
         JOIN json_each(r.suggestion_states) s
         WHERE r.tenant=? AND q.party_id=? AND json_extract(s.value,'$.suggestion_id')=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(party_id),
            JsValue::from_str(id),
        ],
    )?
    .first::<Row>(None)
    .await?
    .ok_or_else(invalid)?;
    let value = crm_customer_enrichment::decode_suggestion_state(row.suggestion_state.as_bytes())
        .map_err(|_| invalid())?;
    if value.suggestion_id().as_str() != id
        || value.target().resource_id != party_id
        || value.response_receipt_id().as_str() != row.provider_receipt_id
    {
        return Err(invalid());
    }
    let state = String::from_utf8(
        crm_customer_enrichment::encode_suggestion_state(&value.minimize_for_privacy())
            .map_err(|_| invalid())?,
    )
    .map_err(|_| invalid())?;
    let outcome =
        PrivacyOwnerActionOutcome::record(attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|_| invalid())?;
    let attempt_state =
        String::from_utf8(encode_owner_action_attempt_state(attempt).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
    let outcome_state =
        String::from_utf8(encode_owner_action_outcome_state(&outcome).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
    Ok(json!({
        "provider_receipt_id": row.provider_receipt_id,
        "suggestion_id": id,
        "state": state,
        "attempt_state": attempt_state,
        "outcome_state": outcome_state
    }))
}

pub(super) async fn privacy_scope_inventory(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<(
    Vec<crm_customer_privacy::ScopeResource>,
    crm_customer_privacy::ContributionCompletenessProof,
)> {
    use crm_customer_enrichment::{
        APPLICATION_ATTEMPT_RECORD_TYPE, ENRICHMENT_REQUEST_RECORD_TYPE,
        LIFECYCLE_STATE_RETENTION_POLICY_ID, PROVIDER_RESPONSE_RECEIPT_RECORD_TYPE,
        REVIEW_DECISION_RECORD_TYPE, SUGGESTION_RECORD_TYPE,
    };
    use crm_customer_privacy::{ContributionCompletenessProof, EvidenceClass, ScopeResource};
    use crm_module_sdk::{DataClass, RecordId, RetentionPolicyId};

    #[derive(Deserialize)]
    struct InventoryRow {
        id: String,
        version: String,
        state: String,
        status: String,
    }

    let invalid = || worker::Error::RustError("ENRICHMENT_PRIVACY_SCOPE_INVALID".into());
    let retention =
        RetentionPolicyId::try_new(LIFECYCLE_STATE_RETENTION_POLICY_ID).map_err(|_| invalid())?;
    let census_before = privacy_inventory_census(db, tenant, party_id).await?;
    let mut expected = std::collections::BTreeMap::new();
    let mut observed = std::collections::BTreeMap::<String, std::collections::BTreeSet<u64>>::new();
    let mut external_evidence_unresolved = false;
    let mut resources = Vec::new();
    let mut after = String::new();
    let mut pages = 0u32;
    loop {
        let rows = bind(
            db,
            "SELECT id,CAST(version AS TEXT) AS version,state,status FROM crm_enrichment_requests
             WHERE tenant=? AND party_id=? AND id>? ORDER BY id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<InventoryRow>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let value = decode_enrichment_request_state(row.state.as_bytes())
                .map_err(|error| worker::Error::RustError(error.code))?;
            let version = row.version.parse::<u64>().map_err(|_| invalid())?;
            if row.id <= after
                || value.request_id().as_str() != row.id
                || value.tenant_id().as_str() != tenant
                || value.target().resource_id != party_id
                || !local_request_policy_valid(&value)
                || value.status().as_str() != row.status
                || version == 0
            {
                return Err(invalid());
            }
            if value.status() == EnrichmentRequestStatus::Dispatched {
                // Unknown delivery may have produced evidence outside CRM.
                external_evidence_unresolved = true;
            }
            if expected
                .insert(row.id.clone(), (version, row.state.clone()))
                .is_some()
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    ENRICHMENT_REQUEST_RECORD_TYPE,
                    RecordId::try_new(row.id.clone()).map_err(|_| invalid())?,
                    version,
                    DataClass::Personal,
                    EvidenceClass::RetainMinimizedEvidence,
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
    let request_cursor = after;
    #[derive(Deserialize)]
    struct InventoryReceipt {
        key: String,
        version: String,
        state: String,
        live_version: String,
        provider_receipt_id: Option<String>,
        provider_generation: Option<u32>,
        provider_response_state: Option<String>,
        suggestion_states: Option<String>,
    }
    let mut after = String::new();
    loop {
        let rows = bind(
            db,
            "SELECT r.key,CAST(r.version AS TEXT) AS version,r.state,
             CAST(q.version AS TEXT) AS live_version,r.provider_receipt_id,
             r.provider_generation,r.provider_response_state,r.suggestion_states
             FROM crm_enrichment_request_receipts r
             JOIN crm_enrichment_requests q
               ON q.tenant=r.tenant AND q.id=json_extract(r.state,'$.request_id')
             WHERE r.tenant=? AND json_extract(r.state,'$.target.resource_id')=?
               AND q.party_id=? AND r.key>? ORDER BY r.key LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<InventoryReceipt>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let value = decode_enrichment_request_state(row.state.as_bytes())
                .map_err(|error| worker::Error::RustError(error.code))?;
            let version = row.version.parse::<u64>().map_err(|_| invalid())?;
            let live_version = row.live_version.parse::<u64>().map_err(|_| invalid())?;
            if row.key <= after
                || value.tenant_id().as_str() != tenant
                || value.target().resource_id != party_id
                || !local_request_policy_valid(&value)
                || version > live_version
                || version == 0
            {
                return Err(invalid());
            }
            let Some((expected_version, current_state)) = expected.get(value.request_id().as_str())
            else {
                return Err(invalid());
            };
            if live_version != *expected_version
                || version == live_version && &row.state != current_state
                || !observed
                    .entry(value.request_id().as_str().to_owned())
                    .or_default()
                    .insert(version)
            {
                return Err(invalid());
            }
            // Never disclose the mutation key or its original request ID.
            let opaque = privacy_receipt_reference(
                tenant,
                party_id,
                value.request_id().as_str(),
                &row.key,
                version,
            )?;
            resources.push(
                ScopeResource::new(
                    "customer_enrichment.request-receipt",
                    RecordId::try_new(opaque).map_err(|_| invalid())?,
                    version,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            match (
                row.provider_receipt_id,
                row.provider_generation,
                row.provider_response_state,
                row.suggestion_states,
            ) {
                (Some(id), Some(generation), Some(response), Some(suggestions)) => {
                    let evidence = decode_response_evidence(
                        StoredProviderResponse {
                            state: row.state,
                            provider_receipt_id: id,
                            provider_generation: generation,
                            provider_response_state: response,
                            suggestion_states: suggestions,
                        },
                        &value,
                    )?;
                    if evidence.receipt.protected_evidence_reference().is_some()
                        || evidence
                            .suggestions
                            .iter()
                            .any(|suggestion| suggestion.has_evidence_references())
                    {
                        external_evidence_unresolved = true;
                    }
                    resources.push(
                        ScopeResource::new(
                            PROVIDER_RESPONSE_RECEIPT_RECORD_TYPE,
                            RecordId::try_new(evidence.receipt.receipt_id().as_str())
                                .map_err(|_| invalid())?,
                            1,
                            DataClass::Personal,
                            EvidenceClass::ImmutableRequiredEvidence,
                            retention.clone(),
                        )
                        .map_err(|_| invalid())?,
                    );
                    for suggestion in evidence.suggestions {
                        resources.push(
                            ScopeResource::new(
                                SUGGESTION_RECORD_TYPE,
                                RecordId::try_new(suggestion.suggestion_id().as_str())
                                    .map_err(|_| invalid())?,
                                if suggestion.privacy_minimized() { 2 } else { 1 },
                                DataClass::Personal,
                                if suggestion.privacy_minimized() {
                                    EvidenceClass::ImmutableRequiredEvidence
                                } else {
                                    EvidenceClass::RetainMinimizedEvidence
                                },
                                retention.clone(),
                            )
                            .map_err(|_| invalid())?,
                        );
                    }
                }
                (None, None, None, None) => {}
                _ => return Err(invalid()),
            }
            after = row.key;
        }
        if terminal {
            break;
        }
    }
    let receipt_cursor = after;
    #[derive(Deserialize)]
    struct InventoryReview {
        request_id: String,
        response_receipt_id: String,
        suggestion_id: String,
        version: String,
        decision_id: String,
        state: String,
        suggestion_state: String,
    }
    let mut after = String::new();
    loop {
        let rows = bind(
            db,
            "SELECT d.request_id,d.response_receipt_id,d.suggestion_id,CAST(d.version AS TEXT) AS version,
             d.decision_id,d.state,s.value AS suggestion_state
             FROM crm_enrichment_review_decisions d
             JOIN crm_enrichment_requests q ON q.tenant=d.tenant AND q.id=d.request_id
             JOIN crm_enrichment_request_receipts r ON r.tenant=d.tenant AND r.provider_receipt_id=d.response_receipt_id
             JOIN json_each(r.suggestion_states) s ON json_extract(s.value,'$.suggestion_id')=d.suggestion_id
             WHERE d.tenant=? AND q.party_id=? AND d.decision_id>? ORDER BY d.decision_id LIMIT 100",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<InventoryReview>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let decision =
                crm_customer_enrichment::decode_review_decision_state(row.state.as_bytes())
                    .map_err(|_| invalid())?;
            let suggestion = decode_persisted_suggestion(row.suggestion_state.as_bytes())?;
            let version = row.version.parse::<u64>().map_err(|_| invalid())?;
            if row.decision_id <= after
                || decision.decision_id().as_str() != row.decision_id
                || suggestion.suggestion_id().as_str() != row.suggestion_id
                || suggestion.request_id().as_str() != row.request_id
                || suggestion.response_receipt_id().as_str() != row.response_receipt_id
                || suggestion.target().resource_id != party_id
                || !decision.matches_suggestion(&suggestion)
                || version == 0
            {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    REVIEW_DECISION_RECORD_TYPE,
                    RecordId::try_new(row.decision_id.clone()).map_err(|_| invalid())?,
                    1,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after = row.decision_id;
        }
        if terminal {
            break;
        }
    }
    let review_cursor = after;
    let mut after = String::new();
    loop {
        let rows = bind(
            db,
            &format!(
                "SELECT {APPLICATION_COLUMNS} FROM crm_enrichment_applications a
                 JOIN crm_enrichment_requests q ON q.tenant=a.tenant AND q.id=a.request_id
                 {APPLICATION_JOINS}
                 WHERE a.tenant=? AND q.party_id=? AND a.attempt_id>? ORDER BY a.attempt_id LIMIT 100"
            ),
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(party_id),
                JsValue::from_str(&after),
            ],
        )?
        .all()
        .await?
        .results::<StoredApplication>()?;
        pages = pages.checked_add(1).ok_or_else(invalid)?;
        let terminal = rows.len() < 100;
        for row in rows {
            let saved = decode_application(row, tenant, false)?;
            let id = saved.attempt.attempt_id().as_str();
            if id <= after.as_str() || saved.attempt.target().resource_id != party_id {
                return Err(invalid());
            }
            resources.push(
                ScopeResource::new(
                    APPLICATION_ATTEMPT_RECORD_TYPE,
                    RecordId::try_new(id).map_err(|_| invalid())?,
                    1,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention.clone(),
                )
                .map_err(|_| invalid())?,
            );
            after = id.to_owned();
        }
        if terminal {
            break;
        }
    }
    if expected.iter().any(|(id, (version, _))| {
        observed.get(id).is_none_or(|versions| {
            u64::try_from(versions.len()).ok() != Some(*version)
                || versions.first() != Some(&1)
                || versions.last() != Some(version)
        })
    }) {
        return Err(invalid());
    }
    let count = u64::try_from(resources.len()).map_err(|_| invalid())?;
    let census_after = privacy_inventory_census(db, tenant, party_id).await?;
    let expected_count = [
        census_after.requests,
        census_after.receipts,
        census_after.responses,
        census_after.suggestions,
        census_after.reviews,
        census_after.applications,
    ]
    .into_iter()
    .try_fold(0u64, u64::checked_add)
    .ok_or_else(invalid)?;
    if census_before != census_after
        || census_after.requests != u64::try_from(expected.len()).map_err(|_| invalid())?
        || census_after.request_versions != census_after.receipts
        || count != expected_count
    {
        return Err(worker::Error::RustError(
            "ENRICHMENT_PRIVACY_INVENTORY_CHANGED_OR_INCOMPLETE".into(),
        ));
    }
    // Complete for connected owner storage only, with no unresolved
    // external evidence or unknown delivery.
    let complete = !external_evidence_unresolved;
    let digest: [u8; 32] = Sha256::digest(
        serde_json::to_vec(&(
            "enrichment-local-inventory-census-v7",
            request_cursor,
            receipt_cursor,
            review_cursor,
            tenant,
            party_id,
            after,
            pages,
            count,
            complete,
        ))
        .map_err(|_| invalid())?,
    )
    .into();
    let proof = ContributionCompletenessProof::new(complete, pages, count, count, digest)
        .map_err(|_| invalid())?;
    Ok((resources, proof))
}
