//! D1 operations for the original PrivacyCase domain. No HTTP/JSON business API.
//! Signed own-scope preview is reference-only, not an execution authorization.
use super::{
    access, accounts, bind, consents, contact_points, now_nanos, parties, party_relationships,
};
use crm_consents::CONSENT_AUTHORIZATION_STATE_RETENTION_POLICY_ID;
use crm_contact_points::CONTACT_POINT_STATE_RETENTION_POLICY_ID;
use crm_customer_accounts::ACCOUNT_STATE_RETENTION_POLICY_ID;
use crm_customer_privacy::{
    ContributionCompletenessProof, EvidenceClass, OwnerScopeContribution, OwnerScopeRegistry,
    PrivacyCase, PrivacyCaseKind, PrivacyCaseStatus, PrivacyDomainError, ScopeResource,
    decode_privacy_case_state, encode_privacy_case_state,
};
use crm_identity_resolution::{MERGE_OPERATION_STATE_RETENTION_POLICY_ID, MergeOperationStatus};
use crm_module_sdk::{ActorId, DataClass, RecordId, RetentionPolicyId, SchemaVersion, TenantId};
use crm_parties::{PARTY_STATE_RETENTION_POLICY_ID, PartyKind};
use crm_party_relationships::PARTY_RELATIONSHIP_STATE_RETENTION_POLICY_ID;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};
#[derive(Deserialize)]
struct CreatorRow {
    created_by: String,
}
#[derive(Deserialize)]
struct StateRow {
    state: String,
}
use super::d1_write::Receipt;
#[derive(Deserialize)]
struct PageRow {
    id: String,
    state: String,
}
pub(super) struct Saved {
    pub(super) case: PrivacyCase,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}
pub(super) use super::d1_write::OwnerFailure as Failure;
use connectrpc::ErrorCode;
pub(super) enum Transition {
    Submit,
    Cancel,
    VerifyOwnSubject {
        submitted_party_id: RecordId,
        contact_point_id: RecordId,
    },
}
fn encode(c: &PrivacyCase) -> Result<String> {
    String::from_utf8(encode_privacy_case_state(c).map_err(|e| worker::Error::RustError(e.code))?)
        .map_err(|e| worker::Error::RustError(e.to_string()))
}
fn decode(s: &str) -> Result<PrivacyCase> {
    decode_privacy_case_state(s.as_bytes()).map_err(|e| worker::Error::RustError(e.code))
}
fn digest(op: &str, id: &str, payload: &Value) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&json!([op, id, payload])).expect("static digest serialization")
        )
    )
}

async fn receipt(db: &D1Database, tenant: &str, k: &str) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_privacy_case_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(k)],
    )?
    .first::<Receipt>(None)
    .await
}
pub(super) async fn stored(db: &D1Database, tenant: &str, id: &str) -> Result<Option<PrivacyCase>> {
    let row = bind(
        db,
        "SELECT state FROM crm_privacy_case_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|x| decode(&x.state)).transpose()
}

async fn replay(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
) -> Result<Option<std::result::Result<Saved, Failure>>> {
    receipt(db, tenant, key)
        .await?
        .map(|r| -> Result<std::result::Result<Saved, Failure>> {
            if r.digest != hash {
                return Ok(Err(Failure::domain(
                    "IDEMPOTENCY_CONFLICT",
                    ErrorCode::Aborted,
                )));
            }
            Ok(Ok(Saved {
                case: decode(&r.state)?,
                replayed: true,
                original_request_id: r.original_request_id,
            }))
        })
        .transpose()
}
pub(super) async fn create_typed(
    id: RecordId,
    kind: PrivacyCaseKind,
    key: &str,
    db: &D1Database,
    actor: &access::Actor,
    trace: &str,
) -> Result<std::result::Result<Saved, Failure>> {
    let tenant = actor.tenant.as_str();
    if !(8..=120).contains(&key.len()) {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = digest("create", id.as_str(), &json!([kind]));
    if let Some(saved) = replay(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    let tenant_id =
        TenantId::try_new(tenant).map_err(|e| worker::Error::RustError(e.to_string()))?;
    let policy =
        SchemaVersion::try_new("1.0.0").map_err(|e| worker::Error::RustError(e.to_string()))?;
    let case = match PrivacyCase::new(id, tenant_id, kind, policy, now_nanos(), None) {
        Ok(case) => case,
        Err(e) => return Ok(Err(Failure::domain(e.code(), ErrorCode::InvalidArgument))),
    };
    let state = encode(&case)?;
    let inserted=bind(db,
        "INSERT INTO crm_privacy_case_records(tenant,id,state,version,idem_key,idem_digest,request_id,created_by,actor) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &[JsValue::from_str(tenant),JsValue::from_str(case.case_id().as_str()),
          JsValue::from_str(&state),JsValue::from_str(&case.version().to_string()),
          JsValue::from_str(key),JsValue::from_str(&hash),JsValue::from_str(trace),
          JsValue::from_str(&actor.identity),JsValue::from_str(&actor.identity)])?.run().await;
    match super::d1_write::confirm(
        inserted,
        replay(db, tenant, key, &hash),
        "PRIVACY_CASE_CREATE_CONFLICT",
        "PRIVACY_CASE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(Saved {
        case,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}
pub(super) async fn transition_typed(
    id: &str,
    action: Transition,
    expected_version: u64,
    key: &str,
    db: &D1Database,
    actor: &access::Actor,
    trace: &str,
) -> Result<std::result::Result<Saved, Failure>> {
    let tenant = actor.tenant.as_str();
    if !(8..=120).contains(&key.len()) {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let (operation, payload) = match &action {
        Transition::Submit => ("submit", json!([expected_version])),
        Transition::Cancel => ("cancel", json!([expected_version])),
        Transition::VerifyOwnSubject {
            submitted_party_id,
            contact_point_id,
        } => (
            "verify-own-subject",
            json!([
                expected_version,
                submitted_party_id.as_str(),
                contact_point_id.as_str()
            ]),
        ),
    };
    let hash = digest(operation, id, &payload);
    // This is a human self-verification, not a staff claim: never accept a
    // signed service token, dev-agent evidence, or a merely listed email.
    // Revalidate even on receipt replay so withdrawn ownership cannot be used.
    let contact_guard = if let Transition::VerifyOwnSubject {
        submitted_party_id,
        contact_point_id,
    } = &action
    {
        let Some(email) = contact_points::signed_human_email(&actor.identity) else {
            return Ok(Err(Failure::domain(
                "PRIVACY_SIGNED_HUMAN_EMAIL_REQUIRED",
                ErrorCode::PermissionDenied,
            )));
        };
        let Some(point) = contact_points::load(db, tenant, contact_point_id.as_str()).await? else {
            return Ok(Err(Failure::domain(
                "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
                ErrorCode::PermissionDenied,
            )));
        };
        if !contact_points::has_signed_human_email_proof(
            &point,
            submitted_party_id.as_str(),
            email,
            now_nanos(),
        ) {
            return Ok(Err(Failure::domain(
                "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
                ErrorCode::PermissionDenied,
            )));
        }
        // A submitted case must belong to this exact signed human, not
        // merely be an unrelated admin-created case that happens to be visible.
        let creator = bind(
            db,
            "SELECT created_by FROM crm_privacy_case_records WHERE tenant=? AND id=?",
            &[JsValue::from_str(tenant), JsValue::from_str(id)],
        )?
        .first::<CreatorRow>(None)
        .await?;
        if creator.is_none_or(|row| row.created_by != actor.identity) {
            return Ok(Err(Failure::domain(
                "PRIVACY_CASE_OWNERSHIP_REQUIRED",
                ErrorCode::PermissionDenied,
            )));
        }
        let Some(party) = parties::stored(db, tenant, submitted_party_id.as_str()).await? else {
            return Ok(Err(Failure::domain(
                "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
                ErrorCode::PermissionDenied,
            )));
        };
        if party.kind() != PartyKind::Person {
            return Ok(Err(Failure::domain(
                "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
                ErrorCode::PermissionDenied,
            )));
        }
        if super::identity_resolution::has_active_lineage(db, tenant, submitted_party_id.as_str())
            .await?
        {
            return Ok(Err(Failure::domain(
                "PRIVACY_SCOPE_CANONICAL_GENERATION_REQUIRED",
                ErrorCode::FailedPrecondition,
            )));
        }
        Some((
            submitted_party_id.as_str().to_owned(),
            contact_point_id.as_str().to_owned(),
            point.version(),
        ))
    } else {
        None
    };
    let current = stored(db, tenant, id).await;
    if let Some(saved) = replay(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    let Some(mut case) = current? else {
        return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound)));
    };
    let cancelling = matches!(&action, Transition::Cancel);
    let now = now_nanos();
    let result = match action {
        Transition::Submit => case.submit(expected_version, now),
        Transition::Cancel => case.cancel(expected_version, now),
        Transition::VerifyOwnSubject {
            submitted_party_id, ..
        } => {
            let verified_by = ActorId::try_new(actor.identity.clone())
                .map_err(|_| worker::Error::RustError("PRIVACY_ACTOR_INVALID".into()))?;
            // Generation 1 is valid only for an isolated original Party.
            // Revalidate the identity owner's topology in the same D1 write.
            case.verify_subject(
                expected_version,
                submitted_party_id.clone(),
                submitted_party_id,
                1,
                crm_customer_privacy::SubjectVerificationMethod::AuthenticatedPortal,
                verified_by,
                now,
            )
        }
    };
    if let Err(error) = result {
        return Ok(Err(Failure::domain(
            error.code(),
            match error {
                PrivacyDomainError::InvalidArgument { .. } => ErrorCode::InvalidArgument,
                PrivacyDomainError::InvalidTransition { .. } => ErrorCode::FailedPrecondition,
                PrivacyDomainError::VersionConflict { .. } => ErrorCode::Aborted,
            },
        )));
    }
    if cancelling {
        #[derive(Deserialize)]
        struct CommittedEffect {
            present: i64,
        }
        let committed = bind(
            db,
            "SELECT 1 AS present FROM crm_privacy_contact_redactions WHERE tenant=?1 AND case_id=?2
             UNION ALL SELECT 1 FROM crm_customer_data_privacy_exports WHERE tenant=?1 AND erase_case_id=?2 LIMIT 1",
            &[JsValue::from_str(tenant), JsValue::from_str(id)],
        )?
        .first::<CommittedEffect>(None)
        .await?;
        if committed.is_some_and(|effect| effect.present != 0) {
            return Ok(Err(Failure::domain(
                "PRIVACY_CASE_IRREVERSIBLE_EFFECT_COMMITTED",
                ErrorCode::FailedPrecondition,
            )));
        }
    }
    let state = encode(&case)?;
    let mut values = vec![
        JsValue::from_str(&state),
        JsValue::from_str(&case.version().to_string()),
        JsValue::from_str(key),
        JsValue::from_str(&hash),
        JsValue::from_str(trace),
        JsValue::from_str(&actor.identity),
        JsValue::from_str(tenant),
        JsValue::from_str(id),
        JsValue::from_str(&expected_version.to_string()),
    ];
    // Same D1 statement atomically checks that the already validated contact
    // was not changed between read and case commit (no second persistence path).
    let sql = if let Some((party_id, contact_id, point_version)) = contact_guard {
        values.extend([
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(&contact_id),
            JsValue::from_str(&party_id),
            JsValue::from_f64(point_version as f64),
            JsValue::from_str(tenant),
            JsValue::from_str(&party_id),
            JsValue::from_str(&party_id),
        ]);
        "UPDATE crm_privacy_case_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? AND created_by=? AND EXISTS (SELECT 1 FROM crm_contact_point_records WHERE tenant=? AND id=? AND party_id=? AND version=?) AND NOT EXISTS (SELECT 1 FROM crm_identity_merge_records WHERE tenant=? AND status='active' AND (source_party=? OR survivor_party=?))"
    } else if cancelling {
        // Cancellation and an irreversible owner effect are mutually exclusive
        // in D1 even if both requests passed their earlier reads.
        "UPDATE crm_privacy_case_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? AND NOT EXISTS (SELECT 1 FROM crm_privacy_contact_redactions e WHERE e.tenant=crm_privacy_case_records.tenant AND e.case_id=crm_privacy_case_records.id) AND NOT EXISTS (SELECT 1 FROM crm_customer_data_privacy_exports e WHERE e.tenant=crm_privacy_case_records.tenant AND e.erase_case_id=crm_privacy_case_records.id)"
    } else {
        "UPDATE crm_privacy_case_records SET state=?,version=?,idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=?"
    };
    let result = bind(db, sql, &values)?.run().await;
    match super::d1_write::confirm(
        result,
        replay(db, tenant, key, &hash),
        "PRIVACY_CASE_VERSION_CONFLICT",
        "PRIVACY_CASE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(Saved {
        case,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}
// Read-only current scope preview. The historical nine-owner registry is
// unchanged; the current registry adds Communications. Other missing owners
// remain explicit. Never finalize a ScopeSnapshot or authorize execution here.
pub(super) struct ScopePreview {
    pub(super) case: PrivacyCase,
    pub(super) registry_digest: [u8; 32],
    pub(super) contributions: Vec<OwnerScopeContribution>,
    pub(super) missing_owner_module_ids: Vec<String>,
    pub(super) active_holds: Vec<CustomerDataLegalHold>,
    pub(super) hold_evaluated_at: i64,
    ownership_contact_id: String,
    ownership_contact_version: i64,
}

struct VerifiedScopeSubject {
    case: PrivacyCase,
    party: crm_parties::Party,
    contacts: Vec<crm_contact_points::ContactPoint>,
    contact_pages: u32,
    ownership_contact_id: String,
}

async fn verify_own_scope_subject(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
) -> Result<std::result::Result<VerifiedScopeSubject, Failure>> {
    verify_own_scope_subject_at_stage(db, actor, case_id, false).await
}

async fn verify_own_scope_subject_at_stage(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    allow_planned: bool,
) -> Result<std::result::Result<VerifiedScopeSubject, Failure>> {
    verify_scope_subject_at_stage(db, &actor.tenant, &actor.identity, case_id, allow_planned).await
}

async fn verify_scope_subject_at_stage(
    db: &D1Database,
    tenant: &str,
    subject_identity: &str,
    case_id: &str,
    allow_planned: bool,
) -> Result<std::result::Result<VerifiedScopeSubject, Failure>> {
    let Some(email) = contact_points::signed_human_email(subject_identity) else {
        return Ok(Err(Failure::domain(
            "PRIVACY_SIGNED_HUMAN_EMAIL_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    };
    let Some(case) = stored(db, tenant, case_id).await? else {
        return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound)));
    };
    if case.status() != PrivacyCaseStatus::SubjectVerified
        && !(allow_planned
            && matches!(
                case.status(),
                PrivacyCaseStatus::Scoped
                    | PrivacyCaseStatus::AwaitingApproval
                    | PrivacyCaseStatus::Planned
            ))
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_NOT_READY_FOR_SCOPE",
            ErrorCode::FailedPrecondition,
        )));
    }
    let Some(subject) = case.subject_binding() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_UNVERIFIED",
            ErrorCode::FailedPrecondition,
        )));
    };
    // Only signed-human own-case reads, never shared-tenant admin reads. A
    // previous verified email is not permission to inspect a different case.
    let creator = bind(
        db,
        "SELECT created_by FROM crm_privacy_case_records WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(case_id)],
    )?
    .first::<CreatorRow>(None)
    .await?;
    if creator.is_none_or(|row| row.created_by != subject_identity)
        || subject.verified_by.as_str() != subject_identity
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_OWNERSHIP_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    // A generation-one preview covers only the isolated original Person.
    // Active lineage must not widen self-verified access to another Party.
    if subject.identity_resolution_generation != 1
        || subject.canonical_party_id != subject.submitted_party_id
        || super::identity_resolution::has_active_lineage(
            db,
            tenant,
            subject.canonical_party_id.as_str(),
        )
        .await?
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_SCOPE_CANONICAL_GENERATION_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let id = subject.canonical_party_id.as_str();
    let Some(party) = parties::stored(db, tenant, id).await? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    };
    if party.kind() != PartyKind::Person {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    // Each original owner filters by the verified tenant and exact Party
    // before paging. The preview does not authorize or mutate any resource.
    let mut contacts = Vec::new();
    let mut contact_pages = 0u32;
    let mut after = String::new();
    loop {
        let (page, next) = contact_points::list_page_typed(
            db,
            tenant,
            &after,
            100,
            contact_points::ContactListFilters {
                party: Some(id),
                kind: None,
                status: None,
            },
        )
        .await?;
        contact_pages += 1;
        if contact_pages > 10 {
            return Ok(Err(Failure::domain(
                "PRIVACY_SCOPE_OWNER_BOUND_EXCEEDED",
                ErrorCode::FailedPrecondition,
            )));
        }
        if page.iter().any(|point| point.party_ref().as_str() != id) {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CONTACT_OWNER_MISMATCH".into(),
            ));
        }
        contacts.extend(page);
        let Some(next) = next else { break };
        if next <= after {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CURSOR_INVALID".into(),
            ));
        }
        after = next;
    }
    let now = now_nanos();
    let Some(ownership_contact_id) = contacts
        .iter()
        .find(|point| contact_points::has_signed_human_email_proof(point, id, email, now))
        .map(|point| point.contact_point_id().as_str().to_owned())
    else {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    };
    Ok(Ok(VerifiedScopeSubject {
        case,
        party,
        contacts,
        contact_pages,
        ownership_contact_id,
    }))
}

pub(super) async fn preview_own_scope(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
) -> Result<std::result::Result<ScopePreview, Failure>> {
    preview_scope_at_stage(db, &actor.tenant, &actor.identity, case_id, false).await
}

async fn preview_scope_at_stage(
    db: &D1Database,
    tenant: &str,
    subject_identity: &str,
    case_id: &str,
    allow_planned: bool,
) -> Result<std::result::Result<ScopePreview, Failure>> {
    let VerifiedScopeSubject {
        case,
        party,
        contacts,
        contact_pages,
        ownership_contact_id,
    } = match verify_scope_subject_at_stage(db, tenant, subject_identity, case_id, allow_planned)
        .await?
    {
        Ok(subject) => subject,
        Err(failure) => return Ok(Err(failure)),
    };
    let subject = case
        .subject_binding()
        .ok_or_else(|| worker::Error::RustError("PRIVACY_SUBJECT_UNVERIFIED".into()))?;
    let id = subject.canonical_party_id.as_str();
    let email = contact_points::signed_human_email(subject_identity)
        .ok_or_else(|| worker::Error::RustError("PRIVACY_SIGNED_HUMAN_EMAIL_REQUIRED".into()))?;
    let as_scope_error = |error: crm_customer_privacy::PrivacyScopeError| {
        worker::Error::RustError(error.code().into())
    };
    let id_as_record = |raw: &str| {
        RecordId::try_new(raw.to_owned())
            .map_err(|_| worker::Error::RustError("PRIVACY_SCOPE_RECORD_INVALID".into()))
    };
    let retention = |raw: &str| {
        RetentionPolicyId::try_new(raw.to_owned())
            .map_err(|_| worker::Error::RustError("PRIVACY_SCOPE_RETENTION_INVALID".into()))
    };
    let version = |raw: i64| {
        u64::try_from(raw)
            .ok()
            .filter(|value| *value > 0)
            .ok_or_else(|| worker::Error::RustError("PRIVACY_SCOPE_VERSION_INVALID".into()))
    };
    let mut party_resources = vec![
        ScopeResource::new(
            "crm.parties.party",
            id_as_record(id)?,
            version(party.version())?,
            DataClass::Personal,
            if parties::privacy_minimized(db, tenant, id).await? {
                EvidenceClass::ImmutableRequiredEvidence
            } else {
                EvidenceClass::RetainMinimizedEvidence
            },
            retention(PARTY_STATE_RETENTION_POLICY_ID)?,
        )
        .map_err(as_scope_error)?,
    ];
    let (source_resources, source_pages) =
        parties::privacy_source_inventory(db, tenant, id).await?;
    party_resources.extend(source_resources);
    let party_pages = source_pages
        .checked_add(1)
        .ok_or_else(|| worker::Error::RustError("PRIVACY_SCOPE_PAGE_OVERFLOW".into()))?;
    let mut contact_resources = Vec::with_capacity(contacts.len());
    for point in &contacts {
        contact_resources.push(
            ScopeResource::new(
                "crm.contact-points.contact-point",
                id_as_record(point.contact_point_id().as_str())?,
                version(point.version())?,
                DataClass::Personal,
                if point.is_redacted() {
                    EvidenceClass::ImmutableRequiredEvidence
                } else {
                    EvidenceClass::DestroyableSubjectData
                },
                retention(CONTACT_POINT_STATE_RETENTION_POLICY_ID)?,
            )
            .map_err(as_scope_error)?,
        );
    }
    // Consent evidence is retained, including withdrawals; no raw evidence
    // token or communication permission is projected into the privacy response.
    let mut consent_resources = Vec::new();
    let mut consent_pages = 0u32;
    let mut after = String::new();
    loop {
        let (page, next) = consents::list_page_typed(db, tenant, &after, 100, Some(id)).await?;
        consent_pages += 1;
        if consent_pages > 10 {
            return Ok(Err(Failure::domain(
                "PRIVACY_SCOPE_OWNER_BOUND_EXCEEDED",
                ErrorCode::FailedPrecondition,
            )));
        }
        for authorization in &page {
            if authorization.party_ref().as_str() != id {
                return Err(worker::Error::RustError(
                    "PRIVACY_SCOPE_CONSENT_OWNER_MISMATCH".into(),
                ));
            }
            consent_resources.push(
                ScopeResource::new(
                    "crm.consents.authorization",
                    id_as_record(authorization.authorization_id().as_str())?,
                    version(authorization.version())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention(CONSENT_AUTHORIZATION_STATE_RETENTION_POLICY_ID)?,
                )
                .map_err(as_scope_error)?,
            );
        }
        let Some(next) = next else { break };
        if next <= after {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CURSOR_INVALID".into(),
            ));
        }
        after = next;
    }
    // Both endpoints are authoritative original-owner references. Expose the
    // relationship ID/version only, never the counterparty's personal data.
    let mut relationship_resources = Vec::new();
    let mut relationship_pages = 0u32;
    let mut after = String::new();
    loop {
        let (page, next) =
            party_relationships::list_page_typed(db, tenant, &after, 100, Some(id), None).await?;
        relationship_pages += 1;
        if relationship_pages > 10 {
            return Ok(Err(Failure::domain(
                "PRIVACY_SCOPE_OWNER_BOUND_EXCEEDED",
                ErrorCode::FailedPrecondition,
            )));
        }
        for relationship in &page {
            if relationship.from_party_ref().as_str() != id
                && relationship.to_party_ref().as_str() != id
            {
                return Err(worker::Error::RustError(
                    "PRIVACY_SCOPE_RELATIONSHIP_OWNER_MISMATCH".into(),
                ));
            }
            relationship_resources.push(
                ScopeResource::new(
                    "crm.party-relationships.party-relationship",
                    id_as_record(relationship.party_relationship_id().as_str())?,
                    version(relationship.version())?,
                    DataClass::Personal,
                    if party_relationships::privacy_minimized(
                        db,
                        tenant,
                        relationship.party_relationship_id().as_str(),
                    )
                    .await?
                    {
                        EvidenceClass::ImmutableRequiredEvidence
                    } else {
                        EvidenceClass::RetainMinimizedEvidence
                    },
                    retention(PARTY_RELATIONSHIP_STATE_RETENTION_POLICY_ID)?,
                )
                .map_err(as_scope_error)?,
            );
        }
        let Some(next) = next else { break };
        if next <= after {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CURSOR_INVALID".into(),
            ));
        }
        after = next;
    }
    // A linked business record is not a second personal master. Return only
    // its original Account ID/version and retention classification; never
    // disclose its name, other members, or downstream commercial payload.
    let mut account_resources = Vec::new();
    let mut account_pages = 0u32;
    let mut after = String::new();
    loop {
        let (page, next) = accounts::list_by_party_typed(db, tenant, id, &after, 100).await?;
        account_pages += 1;
        for account in &page {
            account_resources.push(
                ScopeResource::new(
                    "crm.customer-accounts.account",
                    id_as_record(account.account_id().as_str())?,
                    version(account.version())?,
                    DataClass::Personal,
                    if accounts::privacy_minimized(db, tenant, account.account_id().as_str())
                        .await?
                    {
                        EvidenceClass::ImmutableRequiredEvidence
                    } else {
                        EvidenceClass::RetainMinimizedEvidence
                    },
                    retention(ACCOUNT_STATE_RETENTION_POLICY_ID)?,
                )
                .map_err(as_scope_error)?,
            );
        }
        let Some(next) = next else { break };
        if next <= after {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CURSOR_INVALID".into(),
            ));
        }
        after = next;
    }
    // Historical undone merges remain immutable evidence of an original
    // subject's identity history. Active lineage requires re-verification;
    // never traverse it to disclose another Party's records or identifiers.
    let mut identity_resources = Vec::new();
    let mut identity_pages = 0u32;
    let mut after = String::new();
    loop {
        let (page, next) =
            super::identity_resolution::list_merges(db, tenant, id, &after, 100).await?;
        identity_pages += 1;
        for operation in &page {
            if operation.status() == MergeOperationStatus::Active {
                return Ok(Err(Failure::domain(
                    "PRIVACY_SCOPE_CANONICAL_GENERATION_REQUIRED",
                    ErrorCode::FailedPrecondition,
                )));
            }
            if operation.source_party_ref().as_str() != id
                && operation.survivor_party_ref().as_str() != id
            {
                return Err(worker::Error::RustError(
                    "PRIVACY_SCOPE_IDENTITY_OWNER_MISMATCH".into(),
                ));
            }
            identity_resources.push(
                ScopeResource::new(
                    "crm.identity-resolution.merge-operation",
                    id_as_record(operation.operation_id().as_str())?,
                    version(operation.version())?,
                    DataClass::Personal,
                    EvidenceClass::ImmutableRequiredEvidence,
                    retention(MERGE_OPERATION_STATE_RETENTION_POLICY_ID)?,
                )
                .map_err(as_scope_error)?,
            );
        }
        let Some(next) = next else { break };
        if next <= after {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CURSOR_INVALID".into(),
            ));
        }
        after = next;
    }
    let (candidate_resources, candidate_pages) =
        super::identity_resolution::candidate_privacy_inventory(db, tenant, id).await?;
    identity_resources.extend(candidate_resources);
    identity_pages = identity_pages
        .checked_add(candidate_pages)
        .ok_or_else(|| worker::Error::RustError("PRIVACY_SCOPE_PAGE_OVERFLOW".into()))?;
    let registry = OwnerScopeRegistry::canonical_v2().map_err(as_scope_error)?;
    let communications = super::telegram_privacy::inventory(db, tenant, id).await?;
    let (quality_resources, quality_pages) =
        super::data_quality::privacy_scope_inventory(db, tenant, id).await?;
    let (data_resources, data_proof) =
        super::customer_data_operations_jobs::privacy_scope_inventory(db, tenant, id).await?;
    let (enrichment_resources, enrichment_proof) =
        super::customer_enrichment::privacy_scope_inventory(db, tenant, id).await?;
    let tenant_id = TenantId::try_new(tenant.to_owned())
        .map_err(|_| worker::Error::RustError("PRIVACY_SCOPE_TENANT_INVALID".into()))?;
    let cursor_digest: [u8; 32] = Sha256::digest(b"").into();
    let mut contributions = Vec::with_capacity(10);
    let mut missing_owner_module_ids = Vec::new();
    for contract in registry.contracts() {
        let owner = contract.owner_module_id().as_str();
        if owner == crm_communications::MODULE_ID {
            contributions.push(
                OwnerScopeContribution::new(
                    contract.clone(),
                    tenant_id.clone(),
                    subject.canonical_party_id.clone(),
                    subject.identity_resolution_generation,
                    communications.resources.clone(),
                    communications.proof.clone(),
                )
                .map_err(as_scope_error)?,
            );
            continue;
        }
        if owner == crm_customer_data_operations::MODULE_ID {
            contributions.push(
                OwnerScopeContribution::new(
                    contract.clone(),
                    tenant_id.clone(),
                    subject.canonical_party_id.clone(),
                    subject.identity_resolution_generation,
                    data_resources.clone(),
                    data_proof.clone(),
                )
                .map_err(as_scope_error)?,
            );
            continue;
        }
        if owner == crm_customer_enrichment::MODULE_ID {
            contributions.push(
                OwnerScopeContribution::new(
                    contract.clone(),
                    tenant_id.clone(),
                    subject.canonical_party_id.clone(),
                    subject.identity_resolution_generation,
                    enrichment_resources.clone(),
                    enrichment_proof.clone(),
                )
                .map_err(as_scope_error)?,
            );
            continue;
        }
        let resources = match owner {
            "crm.parties" => Some((party_resources.clone(), party_pages)),
            "crm.contact-points" => Some((contact_resources.clone(), contact_pages)),
            "crm.consents" => Some((consent_resources.clone(), consent_pages)),
            "crm.party-relationships" => Some((relationship_resources.clone(), relationship_pages)),
            "crm.customer-accounts" => Some((account_resources.clone(), account_pages)),
            "crm.identity-resolution" => Some((identity_resources.clone(), identity_pages)),
            "crm.data-quality" => Some((quality_resources.clone(), quality_pages)),
            _ => None,
        };
        let Some((resources, pages)) = resources else {
            missing_owner_module_ids.push(owner.to_owned());
            continue;
        };
        let count = resources.len() as u64;
        let proof = ContributionCompletenessProof::new(true, pages, count, count, cursor_digest)
            .map_err(as_scope_error)?;
        contributions.push(
            OwnerScopeContribution::new(
                contract.clone(),
                tenant_id.clone(),
                subject.canonical_party_id.clone(),
                subject.identity_resolution_generation,
                resources,
                proof,
            )
            .map_err(as_scope_error)?,
        );
    }
    // This is a read-only preview, not a durable authorization. Fail closed
    // if the canonical scope has changed while collecting owner reads.
    if super::identity_resolution::has_active_lineage(db, tenant, id).await? {
        return Ok(Err(Failure::domain(
            "PRIVACY_SCOPE_CANONICAL_GENERATION_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let current_contact = contact_points::load(db, tenant, &ownership_contact_id).await?;
    let Some(current_contact) = current_contact.filter(|point| {
        contact_points::has_signed_human_email_proof(point, id, email, now_nanos())
    }) else {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_OWNERSHIP_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    };
    if stored(db, tenant, case_id)
        .await?
        .is_none_or(|current| current.version() != case.version())
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_SCOPE_CASE_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let active_holds = active_holds_for_preview(db, tenant, id).await?;
    let hold_evaluated_at = now_nanos();
    if active_holds
        .iter()
        .any(|hold| !hold.is_active_at(hold_evaluated_at))
    {
        return Err(worker::Error::RustError(
            "PRIVACY_HOLD_ACTIVE_STATE_INVALID".into(),
        ));
    }
    Ok(Ok(ScopePreview {
        case,
        registry_digest: *registry.digest(),
        contributions,
        missing_owner_module_ids,
        active_holds,
        hold_evaluated_at,
        ownership_contact_id,
        ownership_contact_version: current_contact.version(),
    }))
}

// Immutable observation of known owner receipts. This is deliberately not a
// complete discovery snapshot, an approved action plan or execution authority.
#[derive(serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ScopeCaptureState {
    case_state: String,
    registry_digest: [u8; 32],
    contributions: Vec<String>,
    missing_owner_module_ids: Vec<String>,
    active_holds: Vec<String>,
    hold_evaluated_at: i64,
    ownership_contact_id: String,
    ownership_contact_version: i64,
}

impl ScopeCaptureState {
    fn encode(preview: &ScopePreview) -> Result<String> {
        let contributions = preview
            .contributions
            .iter()
            .map(|contribution| {
                crm_customer_privacy::encode_owner_scope_contribution_state(contribution)
                    .map_err(|error| worker::Error::RustError(error.code))
                    .and_then(|bytes| {
                        String::from_utf8(bytes).map_err(|_| {
                            worker::Error::RustError(
                                "PRIVACY_SCOPE_CAPTURE_ENCODING_INVALID".into(),
                            )
                        })
                    })
            })
            .collect::<Result<Vec<_>>>()?;
        let state = Self {
            case_state: encode(&preview.case)?,
            registry_digest: preview.registry_digest,
            contributions,
            missing_owner_module_ids: preview.missing_owner_module_ids.clone(),
            active_holds: preview
                .active_holds
                .iter()
                .map(encode_hold)
                .collect::<Result<Vec<_>>>()?,
            hold_evaluated_at: preview.hold_evaluated_at,
            ownership_contact_id: preview.ownership_contact_id.clone(),
            ownership_contact_version: preview.ownership_contact_version,
        };
        let encoded = serde_json::to_string(&state).map_err(|_| {
            worker::Error::RustError("PRIVACY_SCOPE_CAPTURE_ENCODING_INVALID".into())
        })?;
        Ok(encoded)
    }

    fn decode(encoded: &str) -> Result<ScopePreview> {
        let invalid = || worker::Error::RustError("PRIVACY_SCOPE_CAPTURE_STATE_INVALID".into());
        let state: Self = serde_json::from_str(encoded).map_err(|_| invalid())?;
        let case = decode(&state.case_state)?;
        let subject = case.subject_binding().ok_or_else(invalid)?;
        let registry = OwnerScopeRegistry::canonical_v2().map_err(|_| invalid())?;
        if state.registry_digest != *registry.digest()
            || case.status() != PrivacyCaseStatus::SubjectVerified
            || state.hold_evaluated_at <= 0
            || state.ownership_contact_version <= 0
            || RecordId::try_new(state.ownership_contact_id.clone()).is_err()
        {
            return Err(invalid());
        }
        let contributions = state
            .contributions
            .iter()
            .map(|encoded| {
                crm_customer_privacy::decode_owner_scope_contribution_state(encoded.as_bytes())
                    .map_err(|error| worker::Error::RustError(error.code))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut missing = Vec::new();
        let mut matched = 0usize;
        for contract in registry.contracts() {
            if let Some(contribution) = contributions.get(matched)
                && contribution.contract() == contract
            {
                if contribution.tenant_id() != case.tenant_id()
                    || contribution.canonical_party_id() != &subject.canonical_party_id
                    || contribution.identity_resolution_generation()
                        != subject.identity_resolution_generation
                {
                    return Err(invalid());
                }
                matched += 1;
            } else {
                missing.push(contract.owner_module_id().as_str().to_owned());
            }
        }
        if matched != contributions.len() || missing != state.missing_owner_module_ids {
            return Err(invalid());
        }
        let active_holds = state
            .active_holds
            .iter()
            .map(|encoded| decode_hold(encoded))
            .collect::<Result<Vec<_>>>()?;
        if active_holds.iter().any(|hold| {
            hold.tenant_id() != case.tenant_id()
                || hold.canonical_party_id() != &subject.canonical_party_id
                || !hold.is_active_at(state.hold_evaluated_at)
        }) {
            return Err(invalid());
        }
        let preview = ScopePreview {
            case,
            registry_digest: state.registry_digest,
            contributions,
            missing_owner_module_ids: missing,
            active_holds,
            hold_evaluated_at: state.hold_evaluated_at,
            ownership_contact_id: state.ownership_contact_id,
            ownership_contact_version: state.ownership_contact_version,
        };
        if Self::encode(&preview)? != encoded {
            return Err(invalid());
        }
        Ok(preview)
    }
}

#[derive(Deserialize)]
struct ScopeCaptureRow {
    id: String,
    case_id: String,
    case_version: u64,
    party_id: String,
    state: String,
    source_capture_id: Option<String>,
    discovery_state: Option<String>,
    idem_key: String,
    idem_digest: String,
    request_id: String,
    actor: String,
}

pub(super) struct ScopeCapture {
    pub(super) id: String,
    pub(super) preview: ScopePreview,
    pub(super) original_request_id: String,
    pub(super) replayed: bool,
    pub(super) idem_key: String,
    pub(super) source_capture_id: Option<String>,
    pub(super) discovery: Option<crm_customer_privacy::DiscoveryScopeSnapshot>,
}

fn capture_scope_digest(id: &str, case_id: &str, version: u64, source: Option<&str>) -> String {
    match source {
        Some(source) => digest("finalize-scope-v1", id, &json!([case_id, version, source])),
        None => digest("capture-scope-v1", id, &json!([case_id, version])),
    }
}

fn discovery_purpose(kind: PrivacyCaseKind) -> &'static str {
    match kind {
        PrivacyCaseKind::Access => "ACCESS",
        PrivacyCaseKind::PortabilityExport => "PORTABILITY_EXPORT",
        PrivacyCaseKind::RestrictProcessing => "RESTRICT_PROCESSING",
        PrivacyCaseKind::Erasure => "ERASURE",
    }
}

impl ScopeCaptureRow {
    fn decode(self, tenant: &str, replayed: bool) -> Result<ScopeCapture> {
        let preview = ScopeCaptureState::decode(&self.state)?;
        if preview.case.tenant_id().as_str() != tenant
            || preview.case.case_id().as_str() != self.case_id
            || preview.case.version() != self.case_version
            || preview.case.subject_binding().is_none_or(|subject| {
                subject.verified_by.as_str() != self.actor
                    || subject.canonical_party_id.as_str() != self.party_id
            })
            || self.idem_digest
                != capture_scope_digest(
                    &self.id,
                    &self.case_id,
                    self.case_version,
                    self.source_capture_id.as_deref(),
                )
        {
            return Err(worker::Error::RustError(
                "PRIVACY_SCOPE_CAPTURE_INDEX_STATE_MISMATCH".into(),
            ));
        }
        let discovery = self
            .discovery_state
            .as_deref()
            .map(|state| {
                crm_customer_privacy::decode_discovery_scope_snapshot_state(state.as_bytes())
            })
            .transpose()
            .map_err(|error| worker::Error::RustError(error.code))?;
        let invalid = || worker::Error::RustError("PRIVACY_DISCOVERY_CAPTURE_INVALID".into());
        if self.source_capture_id.is_some() != discovery.is_some() {
            return Err(invalid());
        }
        if let Some(snapshot) = &discovery {
            let expected = finalize_observed_scope(&preview)?;
            if snapshot.aggregation() != &expected
                || snapshot.lineage().purpose_code() != discovery_purpose(preview.case.kind())
                || snapshot.lineage().effective_request_at_unix_ms()
                    > preview.case.last_transition_at_unix_nanos() / 1_000_000
                || snapshot.lineage().effective_request_at_unix_ms()
                    < preview.case.created_at_unix_nanos() / 1_000_000
            {
                return Err(invalid());
            }
        }
        Ok(ScopeCapture {
            id: self.id,
            preview,
            original_request_id: self.request_id,
            replayed,
            idem_key: self.idem_key,
            source_capture_id: self.source_capture_id,
            discovery,
        })
    }
}

async fn scope_capture_replay(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
) -> Result<Option<std::result::Result<ScopeCapture, Failure>>> {
    let row = bind(
        db,
        "SELECT id,case_id,case_version,party_id,state,source_capture_id,discovery_state,idem_key,idem_digest,request_id,actor FROM crm_privacy_scope_captures WHERE tenant=? AND idem_key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<ScopeCaptureRow>(None)
    .await?;
    row.map(|row| {
        if row.idem_digest != hash {
            Ok(Err(Failure::domain(
                "IDEMPOTENCY_CONFLICT",
                ErrorCode::Aborted,
            )))
        } else {
            Ok(Ok(row.decode(tenant, true)?))
        }
    })
    .transpose()
}

// Bind purpose to the original case kind and effective request time to the
// original committed submit receipt. Never substitute verification/capture time.
async fn finalize_discovery(
    db: &D1Database,
    preview: &ScopePreview,
) -> Result<Option<crm_customer_privacy::DiscoveryScopeSnapshot>> {
    use crm_customer_privacy::{
        DiscoveryOwnerScopeContribution, DiscoveryScopeSnapshot, ScopeDiscoveryLineage,
    };
    let case = &preview.case;
    let rows = bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_privacy_case_receipts
         WHERE tenant=? AND json_extract(state,'$.case_id')=?
          AND json_extract(state,'$.status.code')='submitted' LIMIT 2",
        &[
            JsValue::from_str(case.tenant_id().as_str()),
            JsValue::from_str(case.case_id().as_str()),
        ],
    )?
    .all()
    .await?
    .results::<Receipt>()?;
    let [receipt] = rows.as_slice() else {
        return Ok(None);
    };
    let submitted = decode(&receipt.state)?;
    if receipt
        .original_request_id
        .as_ref()
        .is_none_or(String::is_empty)
        || receipt.digest != digest("submit", case.case_id().as_str(), &json!([1u64]))
        || submitted.status() != PrivacyCaseStatus::Submitted
        || submitted.version() != 2
        || submitted.case_id() != case.case_id()
        || submitted.tenant_id() != case.tenant_id()
        || submitted.kind() != case.kind()
        || submitted.policy_version() != case.policy_version()
        || submitted.created_at_unix_nanos() != case.created_at_unix_nanos()
        || submitted.last_transition_at_unix_nanos() > case.last_transition_at_unix_nanos()
    {
        return Ok(None);
    }
    let aggregate = finalize_observed_scope(preview)?;
    let as_error = |error: crm_customer_privacy::PrivacyScopeError| {
        worker::Error::RustError(error.code().into())
    };
    let lineage = ScopeDiscoveryLineage::new(
        aggregate.privacy_case_id().clone(),
        aggregate.tenant_id().clone(),
        aggregate.canonical_party_id().clone(),
        aggregate.identity_resolution_generation(),
        aggregate.registry().registry_version().clone(),
        *aggregate.registry().digest(),
        discovery_purpose(case.kind()),
        submitted.last_transition_at_unix_nanos() / 1_000_000,
    )
    .map_err(as_error)?;
    let contributions = aggregate
        .contributions()
        .iter()
        .cloned()
        .map(|contribution| DiscoveryOwnerScopeContribution::new(lineage.clone(), contribution))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(as_error)?;
    let snapshot = DiscoveryScopeSnapshot::finalize(
        lineage,
        aggregate.registry().clone(),
        aggregate.captured_at_unix_nanos(),
        contributions,
    )
    .map_err(as_error)?;
    Ok(Some(snapshot))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn capture_own_scope(
    db: &D1Database,
    actor: &access::Actor,
    capture_id: &str,
    case_id: &str,
    expected_case_version: u64,
    source_capture_id: Option<&str>,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<ScopeCapture, Failure>> {
    let tenant = actor.tenant.as_str();
    if !(8..=120).contains(&key.len()) {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let hash = capture_scope_digest(
        capture_id,
        case_id,
        expected_case_version,
        source_capture_id,
    );
    // Replays also require current ownership, not a possession-based receipt.
    if let Some(saved) = scope_capture_replay(db, tenant, key, &hash).await? {
        if let Err(failure) = verify_own_scope_subject(db, actor, case_id).await? {
            return Ok(Err(failure));
        }
        return Ok(saved);
    }
    let (preview, discovery) = if let Some(source_id) = source_capture_id {
        let source = match get_own_scope_capture(db, actor, Some(source_id), None).await? {
            Ok(Some(source)) => source,
            Ok(None) => return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound))),
            Err(failure) => return Ok(Err(failure)),
        };
        if source.id == capture_id
            || source.discovery.is_some()
            || source.preview.case.case_id().as_str() != case_id
            || source.preview.case.version() != expected_case_version
        {
            return Ok(Err(Failure::domain(
                "PRIVACY_DISCOVERY_SOURCE_INVALID",
                ErrorCode::FailedPrecondition,
            )));
        }
        let comparison = match compare_scope_capture(db, actor, &source).await? {
            Ok(comparison) => comparison,
            Err(failure) => return Ok(Err(failure)),
        };
        if comparison.snapshot.is_none() {
            return Ok(Err(Failure::domain(
                "PRIVACY_DISCOVERY_SCOPE_INCOMPLETE_OR_CHANGED",
                ErrorCode::FailedPrecondition,
            )));
        }
        let Some(discovery) = finalize_discovery(db, &source.preview).await? else {
            return Ok(Err(Failure::domain(
                "PRIVACY_DISCOVERY_SUBMISSION_EVIDENCE_REQUIRED",
                ErrorCode::FailedPrecondition,
            )));
        };
        (source.preview, Some(discovery))
    } else {
        let preview = match preview_own_scope(db, actor, case_id).await? {
            Ok(preview) => preview,
            Err(failure) => return Ok(Err(failure)),
        };
        (preview, None)
    };
    if preview.case.version() != expected_case_version {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_VERSION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let subject = preview
        .case
        .subject_binding()
        .ok_or_else(|| worker::Error::RustError("PRIVACY_SUBJECT_UNVERIFIED".into()))?;
    let party_id = subject.canonical_party_id.as_str();
    let state = ScopeCaptureState::encode(&preview)?;
    // The existing discovery state bound is used for the immutable observation;
    // do not silently truncate the owner receipts.
    if state.len() as u64 > crm_customer_privacy::DISCOVERY_SCOPE_SNAPSHOT_STATE_MAXIMUM_BYTES {
        return Ok(Err(Failure::domain(
            "PRIVACY_SCOPE_CAPTURE_STATE_TOO_LARGE",
            ErrorCode::FailedPrecondition,
        )));
    }
    let discovery_state = discovery
        .as_ref()
        .map(|snapshot| {
            let bytes = crm_customer_privacy::encode_discovery_scope_snapshot_state(snapshot)
                .map_err(|error| worker::Error::RustError(error.code))?;
            String::from_utf8(bytes)
                .map_err(|_| worker::Error::RustError("PRIVACY_DISCOVERY_STATE_INVALID".into()))
        })
        .transpose()?;
    let result = bind(
        db,
        "INSERT INTO crm_privacy_scope_captures(tenant,id,case_id,case_version,party_id,state,source_capture_id,discovery_state,idem_key,idem_digest,request_id,actor)
         SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM crm_privacy_case_records c
          WHERE c.tenant=? AND c.id=? AND c.version=? AND c.created_by=?)
         AND EXISTS(SELECT 1 FROM crm_contact_point_records p WHERE p.tenant=? AND p.id=? AND p.party_id=? AND p.version=?)
         AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=? AND m.status='active' AND (m.source_party=? OR m.survivor_party=?))
         ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(capture_id),
            JsValue::from_str(case_id),
            JsValue::from_str(&expected_case_version.to_string()),
            JsValue::from_str(party_id),
            JsValue::from_str(&state),
            source_capture_id
                .map(JsValue::from_str)
                .unwrap_or(JsValue::NULL),
            discovery_state
                .as_deref()
                .map(JsValue::from_str)
                .unwrap_or(JsValue::NULL),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(&expected_case_version.to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(&preview.ownership_contact_id),
            JsValue::from_str(party_id),
            JsValue::from_str(&preview.ownership_contact_version.to_string()),
            JsValue::from_str(tenant),
            JsValue::from_str(party_id),
            JsValue::from_str(party_id),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        scope_capture_replay(db, tenant, key, &hash),
        "PRIVACY_SCOPE_CAPTURE_CONFLICT",
        "PRIVACY_SCOPE_CAPTURE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(ScopeCapture {
        id: capture_id.to_owned(),
        preview,
        original_request_id: trace.to_owned(),
        replayed: false,
        idem_key: key.to_owned(),
        source_capture_id: source_capture_id.map(str::to_owned),
        discovery,
    }))
}

pub(super) async fn get_own_scope_capture(
    db: &D1Database,
    actor: &access::Actor,
    capture_id: Option<&str>,
    case_id: Option<&str>,
) -> Result<std::result::Result<Option<ScopeCapture>, Failure>> {
    let tenant = actor.tenant.as_str();
    let (sql, target) = match (capture_id, case_id) {
        (Some(id), None) => (
            "SELECT id,case_id,case_version,party_id,state,source_capture_id,discovery_state,idem_key,idem_digest,request_id,actor FROM crm_privacy_scope_captures WHERE tenant=? AND id=?",
            id,
        ),
        (None, Some(id)) => (
            "SELECT id,case_id,case_version,party_id,state,source_capture_id,discovery_state,idem_key,idem_digest,request_id,actor FROM crm_privacy_scope_captures WHERE tenant=? AND case_id=? ORDER BY rowid DESC LIMIT 1",
            id,
        ),
        _ => {
            return Ok(Err(Failure::domain(
                "PRIVACY_SCOPE_CAPTURE_TARGET_INVALID",
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let row = bind(
        db,
        sql,
        &[JsValue::from_str(tenant), JsValue::from_str(target)],
    )?
    .first::<ScopeCaptureRow>(None)
    .await?;
    let Some(row) = row else {
        if let Some(case_id) = case_id {
            if let Err(failure) = verify_own_scope_subject(db, actor, case_id).await? {
                return Ok(Err(failure));
            }
            return Ok(Ok(None));
        }
        return Ok(Err(Failure::domain(
            "PRIVACY_SCOPE_CAPTURE_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    let current = match verify_own_scope_subject(db, actor, &row.case_id).await? {
        Ok(subject) => subject,
        Err(failure) => return Ok(Err(failure)),
    };
    let saved = row.decode(tenant, false)?;
    if current.case.subject_binding() != saved.preview.case.subject_binding() {
        return Ok(Err(Failure::domain(
            "PRIVACY_SCOPE_CAPTURE_SUBJECT_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    Ok(Ok(Some(saved)))
}

// A saved observation is evidence, never authority to execute. Compare
// complete resource identities and classifications, owner proofs and holds
// independently of the changing evaluation clock.
pub(super) struct ScopeComparison {
    pub(super) added: u32,
    pub(super) removed: u32,
    pub(super) changed: u32,
    pub(super) changed_owners: Vec<String>,
    pub(super) holds_changed: bool,
    pub(super) subject_proof_changed: bool,
    pub(super) case_changed: bool,
    pub(super) registry_changed: bool,
    pub(super) partial_owners: Vec<String>,
    pub(super) missing_owners: Vec<String>,
    pub(super) evaluated_at: i64,
    pub(super) snapshot: Option<crm_customer_privacy::ScopeSnapshot>,
}

impl ScopeComparison {
    pub(super) fn unchanged(&self) -> bool {
        self.added == 0
            && self.removed == 0
            && self.changed == 0
            && self.changed_owners.is_empty()
            && !self.holds_changed
            && !self.subject_proof_changed
            && !self.case_changed
            && !self.registry_changed
    }

    fn can_finalize(&self) -> bool {
        self.unchanged() && self.partial_owners.is_empty() && self.missing_owners.is_empty()
    }
}

// Finalize the canonical aggregation from the immutable saved observation,
// not from an unverified caller-provided list. The comparison is read-only;
// neither the aggregate nor its digest authorizes an owner mutation.
fn finalize_observed_scope(preview: &ScopePreview) -> Result<crm_customer_privacy::ScopeSnapshot> {
    let invalid = || worker::Error::RustError("PRIVACY_SCOPE_FINALIZATION_INVALID".into());
    let subject = preview.case.subject_binding().ok_or_else(invalid)?;
    let registry = OwnerScopeRegistry::canonical_v2().map_err(|_| invalid())?;
    if preview.registry_digest != *registry.digest() {
        return Err(invalid());
    }
    let snapshot = crm_customer_privacy::ScopeSnapshot::finalize(
        preview.case.case_id().clone(),
        preview.case.tenant_id().clone(),
        subject.canonical_party_id.clone(),
        subject.identity_resolution_generation,
        registry,
        preview.hold_evaluated_at,
        preview.contributions.clone(),
    )
    .map_err(|error| worker::Error::RustError(error.code().into()))?;
    // Exercise the canonical persisted-state boundary before returning a
    // candidate. An oversized aggregate cannot silently be truncated.
    crm_customer_privacy::encode_scope_snapshot_state(&snapshot)
        .map_err(|error| worker::Error::RustError(error.code))?;
    Ok(snapshot)
}

fn scope_resource_index(
    preview: &ScopePreview,
) -> std::collections::BTreeMap<(String, String, String), &ScopeResource> {
    preview
        .contributions
        .iter()
        .flat_map(|owner| {
            owner.resources().iter().map(move |resource| {
                (
                    (
                        owner.contract().owner_module_id().as_str().to_owned(),
                        resource.resource_type().to_owned(),
                        resource.resource_id().as_str().to_owned(),
                    ),
                    resource,
                )
            })
        })
        .collect()
}

fn scope_owner_index(preview: &ScopePreview) -> std::collections::BTreeMap<String, [u8; 32]> {
    preview
        .contributions
        .iter()
        .map(|owner| {
            (
                owner.contract().owner_module_id().as_str().to_owned(),
                *owner.digest(),
            )
        })
        .collect()
}

pub(super) async fn compare_scope_capture(
    db: &D1Database,
    actor: &access::Actor,
    saved: &ScopeCapture,
) -> Result<std::result::Result<ScopeComparison, Failure>> {
    let current = match preview_own_scope(db, actor, saved.preview.case.case_id().as_str()).await? {
        Ok(preview) => preview,
        Err(failure) => return Ok(Err(failure)),
    };
    Ok(Ok(compare_scope_previews(
        &saved.preview,
        &current,
        &saved.preview.case,
    )?))
}

fn compare_scope_previews(
    previous: &ScopePreview,
    current: &ScopePreview,
    expected_case: &PrivacyCase,
) -> Result<ScopeComparison> {
    let before = scope_resource_index(previous);
    let after = scope_resource_index(current);
    let old_owners = scope_owner_index(previous);
    let new_owners = scope_owner_index(current);
    let owner_keys: std::collections::BTreeSet<_> =
        old_owners.keys().chain(new_owners.keys()).collect();
    let count = |value: usize| {
        u32::try_from(value)
            .map_err(|_| worker::Error::RustError("PRIVACY_SCOPE_COUNT_OVERFLOW".into()))
    };
    let changed_owners = owner_keys
        .into_iter()
        .filter(|key| old_owners.get(*key) != new_owners.get(*key))
        .cloned()
        .collect();
    let old_holds = previous
        .active_holds
        .iter()
        .map(|hold| Ok((hold.hold_id().as_str(), encode_hold(hold)?)))
        .collect::<Result<std::collections::BTreeMap<_, _>>>()?;
    let new_holds = current
        .active_holds
        .iter()
        .map(|hold| Ok((hold.hold_id().as_str(), encode_hold(hold)?)))
        .collect::<Result<std::collections::BTreeMap<_, _>>>()?;
    let mut comparison = ScopeComparison {
        added: count(
            after
                .keys()
                .filter(|key| !before.contains_key(*key))
                .count(),
        )?,
        removed: count(
            before
                .keys()
                .filter(|key| !after.contains_key(*key))
                .count(),
        )?,
        changed: count(
            before
                .iter()
                .filter(|(key, value)| after.get(*key).is_some_and(|new| new != *value))
                .count(),
        )?,
        changed_owners,
        holds_changed: old_holds != new_holds,
        subject_proof_changed: previous.ownership_contact_id != current.ownership_contact_id
            || previous.ownership_contact_version != current.ownership_contact_version
            || previous.case.subject_binding() != current.case.subject_binding(),
        case_changed: expected_case != &current.case,
        registry_changed: previous.registry_digest != current.registry_digest,
        partial_owners: current
            .contributions
            .iter()
            .filter(|owner| !owner.completeness().complete())
            .map(|owner| owner.contract().owner_module_id().as_str().to_owned())
            .collect(),
        missing_owners: current.missing_owner_module_ids.clone(),
        evaluated_at: current.hold_evaluated_at,
        snapshot: None,
    };
    if comparison.can_finalize()
        && previous.missing_owner_module_ids.is_empty()
        && previous
            .contributions
            .iter()
            .all(|owner| owner.completeness().complete())
    {
        comparison.snapshot = Some(finalize_observed_scope(previous)?);
    }
    Ok(comparison)
}

pub(super) struct SubmitPlanInput<'a> {
    pub(super) case_id: &'a str,
    pub(super) capture_id: &'a str,
    pub(super) expected_version: u64,
    pub(super) jurisdiction: &'a str,
    pub(super) authority: &'a str,
    pub(super) key: &'a str,
    pub(super) trace: &'a str,
}

async fn replay_plan_submission(
    db: &D1Database,
    tenant: &str,
    input: &SubmitPlanInput<'_>,
    hash: &str,
) -> Result<Option<std::result::Result<Saved, Failure>>> {
    let Some(saved) = replay(db, tenant, input.key, hash).await? else {
        return Ok(None);
    };
    let saved = match saved {
        Ok(saved) => saved,
        Err(failure) => return Ok(Some(Err(failure))),
    };
    #[derive(Deserialize)]
    struct Evidence {
        id: String,
        capture_id: String,
        source_version: u64,
        authority_reference: String,
        plan_state: String,
        retention_state: String,
        final_state: String,
    }
    let evidence = bind(
        db,
        "SELECT id,capture_id,source_version,authority_reference,plan_state,retention_state,final_state
         FROM crm_privacy_action_plans WHERE tenant=? AND case_id=? AND idem_key=? AND idem_digest=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(input.case_id),
            JsValue::from_str(input.key),
            JsValue::from_str(hash),
        ],
    )?
    .first::<Evidence>(None)
    .await?;
    let invalid = || worker::Error::RustError("PRIVACY_PLAN_RECEIPT_EVIDENCE_INVALID".into());
    let evidence = evidence.ok_or_else(invalid)?;
    let plan = crm_customer_privacy::decode_action_plan_state(evidence.plan_state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    let retention =
        crm_customer_privacy::decode_retention_decision_state(evidence.retention_state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))?;
    if evidence.capture_id != input.capture_id
        || evidence.source_version != input.expected_version
        || evidence.authority_reference != input.authority
        || saved.case != decode(&evidence.final_state)?
        || saved.case.action_plan_id() != Some(plan.plan_id())
        || saved.case.scope_snapshot_id() != Some(plan.lineage().scope_snapshot_id())
        || plan.plan_id().as_str() != evidence.id
        || plan.lineage().privacy_case_id() != saved.case.case_id()
        || plan.lineage().tenant_id() != saved.case.tenant_id()
        || plan.lineage().jurisdiction_code() != input.jurisdiction
        || !plan.lineage().approval_required()
        || plan.lineage().crypto_shred_supported()
        || retention.action_plan_id() != plan.plan_id()
        || retention.action_plan_digest() != plan.digest()
    {
        return Err(invalid());
    }
    Ok(Some(Ok(saved)))
}

pub(super) async fn submit_own_plan_for_approval(
    db: &D1Database,
    actor: &access::Actor,
    input: SubmitPlanInput<'_>,
) -> Result<std::result::Result<Saved, Failure>> {
    use crm_customer_privacy::{
        ActionPlanningPolicy, PrivacyActionPlan, PrivacyRetentionDecisionSet,
    };
    let tenant = actor.tenant.as_str();
    if actor.role != "admin" || contact_points::signed_human_email(&actor.identity).is_none() {
        return Ok(Err(Failure::domain(
            "PRIVACY_SIGNED_ADMIN_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    if !(8..=120).contains(&input.key.len()) {
        return Ok(Err(Failure::domain(
            "IDEMPOTENCY_KEY_REQUIRED",
            ErrorCode::InvalidArgument,
        )));
    }
    let verified = match verify_own_scope_subject_at_stage(db, actor, input.case_id, true).await? {
        Ok(verified) => verified,
        Err(failure) => return Ok(Err(failure)),
    };
    let hash = digest(
        "submit-own-plan-for-approval-v1",
        input.case_id,
        &json!([
            input.expected_version,
            input.capture_id,
            input.jurisdiction,
            input.authority
        ]),
    );
    if let Some(saved) = replay_plan_submission(db, tenant, &input, &hash).await? {
        return Ok(saved);
    }
    if verified.case.version() != input.expected_version {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_VERSION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    if verified.case.status() != PrivacyCaseStatus::SubjectVerified {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_NOT_READY_FOR_PLAN",
            ErrorCode::FailedPrecondition,
        )));
    }
    let saved = match get_own_scope_capture(db, actor, Some(input.capture_id), None).await? {
        Ok(Some(saved)) => saved,
        Ok(None) => return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound))),
        Err(failure) => return Ok(Err(failure)),
    };
    let Some(snapshot) = saved.discovery.as_ref() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_DISCOVERY_SNAPSHOT_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if saved.preview.case != verified.case {
        return Ok(Err(Failure::domain(
            "PRIVACY_DISCOVERY_CASE_MISMATCH",
            ErrorCode::FailedPrecondition,
        )));
    }
    let comparison = match compare_scope_capture(db, actor, &saved).await? {
        Ok(comparison) => comparison,
        Err(failure) => return Ok(Err(failure)),
    };
    if comparison.snapshot.as_ref() != Some(snapshot.aggregation()) {
        return Ok(Err(Failure::domain(
            "PRIVACY_DISCOVERY_SCOPE_INCOMPLETE_OR_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    // A signed administrator explicitly asserts jurisdiction and authority.
    // The existing case owns the policy version; approval is always required
    // and no crypto-shred capability is enrolled in this Worker.
    let policy = match ActionPlanningPolicy::new(
        verified.case.policy_version().clone(),
        input.jurisdiction,
        true,
        false,
    ) {
        Ok(policy) => policy,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code(),
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let mut case = verified.case;
    let at = now_nanos();
    let domain_error = |error: PrivacyDomainError| worker::Error::RustError(error.code().into());
    case.begin_scoping(input.expected_version, at)
        .map_err(domain_error)?;
    let scoping_state = encode(&case)?;
    case.record_scope(case.version(), snapshot.snapshot_id().clone(), at)
        .map_err(domain_error)?;
    let scoped_state = encode(&case)?;
    let plan = match PrivacyActionPlan::build(snapshot, case.version(), case.kind(), policy, at) {
        Ok(plan) => plan,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code(),
                ErrorCode::FailedPrecondition,
            )));
        }
    };
    // Persist the retention evaluation as evidence only, not as approved
    // execution authority; approval/execution must re-evaluate live holds.
    let holds =
        active_holds_for_preview(db, tenant, snapshot.lineage().canonical_party_id().as_str())
            .await?;
    if holds != saved.preview.active_holds {
        return Ok(Err(Failure::domain(
            "PRIVACY_DISCOVERY_HOLDS_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let retention = PrivacyRetentionDecisionSet::build(&plan, &holds, now_nanos())
        .map_err(|error| worker::Error::RustError(error.code().into()))?;
    case.record_plan(case.version(), plan.plan_id().clone(), true, at)
        .map_err(domain_error)?;
    let final_state = encode(&case)?;
    let plan_state = String::from_utf8(
        crm_customer_privacy::encode_action_plan_state(&plan)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| worker::Error::RustError("PRIVACY_PLAN_ENCODING_INVALID".into()))?;
    let retention_state = String::from_utf8(
        crm_customer_privacy::encode_retention_decision_state(&retention)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| worker::Error::RustError("PRIVACY_RETENTION_ENCODING_INVALID".into()))?;
    let result = bind(
        db,
        "INSERT INTO crm_privacy_action_plans
         (tenant,id,case_id,capture_id,source_version,authority_reference,plan_state,retention_state,
          scoping_state,scoped_state,final_state,idem_key,idem_digest,request_id,actor)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(plan.plan_id().as_str()),
            JsValue::from_str(input.case_id),
            JsValue::from_str(input.capture_id),
            JsValue::from_str(&input.expected_version.to_string()),
            JsValue::from_str(input.authority),
            JsValue::from_str(&plan_state),
            JsValue::from_str(&retention_state),
            JsValue::from_str(&scoping_state),
            JsValue::from_str(&scoped_state),
            JsValue::from_str(&final_state),
            JsValue::from_str(input.key),
            JsValue::from_str(&hash),
            JsValue::from_str(input.trace),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        replay_plan_submission(db, tenant, &input, &hash),
        "PRIVACY_CASE_PLAN_CONFLICT",
        "PRIVACY_CASE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    // A successful insert alone is not sufficient: confirm the original
    // case receipt and exact canonical plan/retention evidence.
    let Some(Ok(mut confirmed)) = replay_plan_submission(db, tenant, &input, &hash).await? else {
        return Err(worker::Error::RustError(
            "PRIVACY_PLAN_RECEIPT_MISSING".into(),
        ));
    };
    #[derive(Deserialize)]
    struct PlanEvidence {
        plan_state: String,
        retention_state: String,
    }
    let evidence = bind(
        db,
        "SELECT plan_state,retention_state FROM crm_privacy_action_plans WHERE tenant=? AND id=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(plan.plan_id().as_str()),
        ],
    )?
    .first::<PlanEvidence>(None)
    .await?;
    if confirmed.case != case
        || evidence.is_none_or(|evidence| {
            evidence.plan_state != plan_state || evidence.retention_state != retention_state
        })
    {
        return Err(worker::Error::RustError(
            "PRIVACY_PLAN_READBACK_MISMATCH".into(),
        ));
    }
    confirmed.replayed = false;
    Ok(Ok(confirmed))
}

pub(super) struct ReviewedPlan {
    pub(super) case: PrivacyCase,
    pub(super) plan: crm_customer_privacy::PrivacyActionPlan,
    pub(super) retention: crm_customer_privacy::PrivacyRetentionDecisionSet,
    pub(super) approved_retention: Option<crm_customer_privacy::PrivacyRetentionDecisionSet>,
    pub(super) authority: String,
    capture: ScopeCapture,
}

pub(super) struct ContactErasureTarget {
    pub(super) contact_id: String,
    pub(super) source_version: u64,
    pub(super) evidence: Option<ContactErasureEvidence>,
    pub(super) recovery_match: bool,
}

impl ReviewedPlan {
    pub(super) async fn contact_erasure_targets(
        &self,
        db: &D1Database,
        recovery_key: Option<&str>,
    ) -> Result<Vec<ContactErasureTarget>> {
        use crm_customer_privacy::PlannedPrivacyAction;
        let Some(retention) = self.approved_retention.as_ref() else {
            return Ok(Vec::new());
        };
        if self.case.kind() != PrivacyCaseKind::Erasure {
            return Ok(Vec::new());
        }
        #[derive(Deserialize)]
        struct CompletedRow {
            contact_id: String,
            idem_key: String,
            actor: String,
            request_id: String,
        }
        let tenant = self.case.tenant_id().as_str();
        let case_id = self.case.case_id().as_str();
        let mut completed = bind(
            db,
            "SELECT contact_id,idem_key,actor,request_id
             FROM crm_privacy_contact_redactions WHERE tenant=? AND case_id=? AND case_version=?",
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(case_id),
                JsValue::from_str(&self.case.version().to_string()),
            ],
        )?
        .all()
        .await?
        .results::<CompletedRow>()?
        .into_iter()
        .map(|row| (row.contact_id.clone(), row))
        .collect::<std::collections::BTreeMap<_, _>>();
        let mut targets = Vec::new();
        let invalid = || worker::Error::RustError("PRIVACY_CONTACT_ERASURE_RECEIPT_INVALID".into());
        for item in retention.items().iter().filter(|item| {
            item.owner_module_id().as_str() == crm_contact_points::MODULE_ID
                && item.resource_type() == "crm.contact-points.contact-point"
                && item.resource_id().as_str() != self.capture.preview.ownership_contact_id
                && matches!(
                    item.final_action(),
                    PlannedPrivacyAction::Delete | PlannedPrivacyAction::Anonymize
                )
                && item.legal_hold().is_none()
        }) {
            let contact_id = item.resource_id().as_str();
            let mut recovery_match = false;
            let evidence = if let Some(row) = completed.remove(contact_id) {
                recovery_match = recovery_key == Some(row.idem_key.as_str());
                let input = ContactErasureInput {
                    case_id,
                    contact_id,
                    plan_digest: self.plan.digest().as_slice(),
                    expected_version: self.case.version(),
                    key: &row.idem_key,
                    trace: &row.request_id,
                };
                let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                    retention.tenant_id().clone(),
                    self.case.case_id().clone(),
                    self.plan.plan_id().clone(),
                    *self.plan.digest(),
                    retention.decision_id().clone(),
                    *retention.digest(),
                    item,
                    1,
                    retention.evaluated_at_unix_nanos(),
                )
                .map_err(|error| worker::Error::RustError(error.code))?;
                let hash = digest(
                    "contact-erasure-v1",
                    contact_id,
                    &json!([
                        case_id,
                        input.expected_version,
                        input.plan_digest,
                        row.actor
                    ]),
                );
                match contact_erasure_receipt(db, tenant, &input, &hash, &attempt).await? {
                    Some(Ok(evidence)) => Some(evidence),
                    _ => return Err(invalid()),
                }
            } else {
                None
            };
            targets.push(ContactErasureTarget {
                contact_id: contact_id.to_owned(),
                source_version: item.resource_version(),
                evidence,
                recovery_match,
            });
        }
        if !completed.is_empty() {
            return Err(invalid());
        }
        Ok(targets)
    }
}

pub(super) struct ExportErasureTarget {
    pub(super) file_id: String,
    pub(super) evidence: Option<super::customer_data_operations_jobs::PrivacyExportErasureEvidence>,
    pub(super) recovery_match: bool,
}

impl ReviewedPlan {
    fn export_erasure_item(item: &crm_customer_privacy::PrivacyRetentionDecisionItem) -> bool {
        use super::customer_data_operations_jobs::PRIVACY_DISCLOSURE_ARTIFACT;
        item.owner_module_id().as_str() == "crm.customer-data-operations"
            && item.resource_type() == PRIVACY_DISCLOSURE_ARTIFACT
            && item.resource_version() == 1
            && item.final_action() == crm_customer_privacy::PlannedPrivacyAction::Delete
            && item.legal_hold().is_none()
    }

    fn export_erasure_attempt(
        &self,
        item: &crm_customer_privacy::PrivacyRetentionDecisionItem,
        retention: &crm_customer_privacy::PrivacyRetentionDecisionSet,
    ) -> Result<crm_customer_privacy::PrivacyOwnerActionAttempt> {
        crm_customer_privacy::PrivacyOwnerActionAttempt::build(
            retention.tenant_id().clone(),
            self.case.case_id().clone(),
            self.plan.plan_id().clone(),
            *self.plan.digest(),
            retention.decision_id().clone(),
            *retention.digest(),
            item,
            1,
            retention.evaluated_at_unix_nanos(),
        )
        .map_err(|error| worker::Error::RustError(error.code))
    }

    pub(super) async fn export_erasure_targets(
        &self,
        db: &D1Database,
        recovery_key: Option<&str>,
    ) -> Result<Vec<ExportErasureTarget>> {
        let Some(retention) = self.approved_retention.as_ref() else {
            return Ok(Vec::new());
        };
        if self.case.kind() != PrivacyCaseKind::Erasure {
            return Ok(Vec::new());
        }
        let mut completed = super::customer_data_operations_jobs::privacy_export_erasure_rows(
            db,
            self.case.tenant_id().as_str(),
            self.case.case_id().as_str(),
            self.case.version(),
        )
        .await?
        .into_iter()
        .map(|row| (row.file_id.clone(), row))
        .collect::<std::collections::BTreeMap<_, _>>();
        let mut targets = Vec::new();
        for item in retention
            .items()
            .iter()
            .filter(|item| Self::export_erasure_item(item))
        {
            let file_id = item.resource_id().as_str();
            let row = completed.remove(file_id);
            let recovery_match = row
                .as_ref()
                .is_some_and(|row| recovery_key == Some(row.erase_key.as_str()));
            let evidence = row
                .map(|row| {
                    let attempt = self.export_erasure_attempt(item, retention)?;
                    row.evidence(
                        &attempt,
                        self.case.version(),
                        retention.canonical_party_id().as_str(),
                    )
                })
                .transpose()?;
            targets.push(ExportErasureTarget {
                file_id: file_id.to_owned(),
                evidence,
                recovery_match,
            });
        }
        if !completed.is_empty() {
            return Err(worker::Error::RustError(
                "PRIVACY_EXPORT_ERASURE_RECEIPT_INVALID".into(),
            ));
        }
        Ok(targets)
    }
}

pub(super) struct ExportErasureInput<'a> {
    pub(super) case_id: &'a str,
    pub(super) file_id: &'a str,
    pub(super) plan_digest: &'a [u8],
    pub(super) expected_version: u64,
    pub(super) key: &'a str,
    pub(super) trace: &'a str,
}

pub(super) async fn erase_approved_privacy_export(
    db: &D1Database,
    actor: &access::Actor,
    input: ExportErasureInput<'_>,
) -> Result<
    std::result::Result<
        super::customer_data_operations_jobs::PrivacyExportErasureEvidence,
        Failure,
    >,
> {
    if !(8..=120).contains(&input.key.len()) || input.plan_digest.len() != 32 {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_ERASURE_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let review = match reviewed_plan(db, actor, input.case_id).await? {
        Ok(review) => review,
        Err(failure) => return Ok(Err(failure)),
    };
    if review.case.version() != input.expected_version
        || review.plan.digest().as_slice() != input.plan_digest
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_ERASURE_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(retention) = review.approved_retention.as_ref() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_ERASURE_APPROVAL_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if review.case.kind() != PrivacyCaseKind::Erasure {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_ERASURE_KIND_INVALID",
            ErrorCode::FailedPrecondition,
        )));
    }
    let Some(item) = retention.items().iter().find(|item| {
        ReviewedPlan::export_erasure_item(item) && item.resource_id().as_str() == input.file_id
    }) else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_ERASURE_NOT_AUTHORIZED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let target = retention.canonical_party_id().as_str();
    let holds = active_holds_for_preview(db, &actor.tenant, target).await?;
    if holds != review.capture.preview.active_holds {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_ERASURE_HOLDS_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let live =
        crm_customer_privacy::PrivacyRetentionDecisionSet::build(&review.plan, &holds, now_nanos())
            .map_err(|error| worker::Error::RustError(error.code().into()))?;
    if live.items() != retention.items() {
        return Ok(Err(Failure::domain(
            "PRIVACY_RETENTION_DECISION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let attempt = review.export_erasure_attempt(item, retention)?;
    super::customer_data_operations_jobs::erase_privacy_export(
        db,
        actor,
        super::customer_data_operations_jobs::PrivacyExportErasureInput {
            attempt: &attempt,
            case_version: input.expected_version,
            party_id: target,
            key: input.key,
            trace: input.trace,
        },
    )
    .await
}

#[derive(Deserialize)]
struct ReviewedPlanRow {
    id: String,
    capture_id: String,
    authority_reference: String,
    plan_state: String,
    retention_state: String,
    final_state: String,
    actor: String,
}

async fn load_reviewed_plan(db: &D1Database, case: PrivacyCase) -> Result<Option<ReviewedPlan>> {
    use crm_customer_privacy::{
        ActionPlanningPolicy, PrivacyActionPlan, PrivacyRetentionDecisionSet,
    };
    let tenant = case.tenant_id().as_str();
    let row = bind(
        db,
        "SELECT id,capture_id,authority_reference,plan_state,retention_state,final_state,actor
         FROM crm_privacy_action_plans WHERE tenant=? AND case_id=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(case.case_id().as_str()),
        ],
    )?
    .first::<ReviewedPlanRow>(None)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let invalid = || worker::Error::RustError("PRIVACY_PLAN_LINEAGE_INVALID".into());
    let capture = bind(
        db,
        "SELECT id,case_id,case_version,party_id,state,source_capture_id,discovery_state,idem_key,idem_digest,request_id,actor
         FROM crm_privacy_scope_captures WHERE tenant=? AND id=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(&row.capture_id),
        ],
    )?
    .first::<ScopeCaptureRow>(None)
    .await?
    .ok_or_else(invalid)?
    .decode(tenant, false)?;
    let snapshot = capture.discovery.as_ref().ok_or_else(invalid)?;
    let plan = crm_customer_privacy::decode_action_plan_state(row.plan_state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    let retention =
        crm_customer_privacy::decode_retention_decision_state(row.retention_state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))?;
    let submitted = decode(&row.final_state)?;
    let lineage = plan.lineage();
    let subject = case.subject_binding().ok_or_else(invalid)?;
    if capture.preview.case.subject_binding() != Some(subject)
        || submitted.subject_binding() != Some(subject)
        || submitted.case_id() != case.case_id()
        || submitted.tenant_id() != case.tenant_id()
        || submitted.kind() != case.kind()
        || submitted.policy_version() != case.policy_version()
        || submitted.status() != PrivacyCaseStatus::AwaitingApproval
        || lineage.source_case_version().checked_add(1) != Some(submitted.version())
        || capture.preview.case.version().checked_add(2) != Some(lineage.source_case_version())
        || row.actor != subject.verified_by.as_str()
        || case.action_plan_id() != Some(plan.plan_id())
        || submitted.action_plan_id() != Some(plan.plan_id())
        || case.scope_snapshot_id() != Some(snapshot.snapshot_id())
        || submitted.scope_snapshot_id() != Some(snapshot.snapshot_id())
        || row.id != plan.plan_id().as_str()
        || lineage.privacy_case_id() != case.case_id()
        || lineage.tenant_id() != case.tenant_id()
        || lineage.canonical_party_id() != &subject.canonical_party_id
        || lineage.scope_snapshot_binding_digest() != snapshot.binding_digest()
        || lineage.policy_version() != case.policy_version()
        || !lineage.approval_required()
        || lineage.crypto_shred_supported()
        || row.authority_reference.is_empty()
    {
        return Err(invalid());
    }
    let policy = ActionPlanningPolicy::new(
        lineage.policy_version().clone(),
        lineage.jurisdiction_code(),
        true,
        false,
    )
    .map_err(|_| invalid())?;
    let rebuilt = PrivacyActionPlan::build(
        snapshot,
        lineage.source_case_version(),
        case.kind(),
        policy,
        plan.planned_at_unix_nanos(),
    )
    .map_err(|_| invalid())?;
    let rebuilt_retention = PrivacyRetentionDecisionSet::build(
        &plan,
        &capture.preview.active_holds,
        retention.evaluated_at_unix_nanos(),
    )
    .map_err(|_| invalid())?;
    if rebuilt != plan || rebuilt_retention != retention {
        return Err(invalid());
    }
    // A Planned case requires independent immutable approval and original receipt.
    #[derive(Deserialize)]
    struct ApprovalEvidenceRow {
        prior_state: String,
        case_state: String,
        retention_state: String,
        idem_key: String,
        idem_digest: String,
        actor: String,
        request_id: String,
    }
    let approved = bind(
        db,
        "SELECT prior_state,case_state,retention_state,idem_key,idem_digest,actor,request_id
         FROM crm_privacy_plan_approvals WHERE tenant=? AND case_id=? AND plan_id=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(case.case_id().as_str()),
            JsValue::from_str(plan.plan_id().as_str()),
        ],
    )?
    .first::<ApprovalEvidenceRow>(None)
    .await?;
    let approved_retention = match (case.status(), approved) {
        (PrivacyCaseStatus::AwaitingApproval, None) if submitted == case => None,
        (PrivacyCaseStatus::Planned, Some(approval_row)) => {
            let approved_case = decode(&approval_row.case_state)?;
            let evidence = case.approval().ok_or_else(invalid)?;
            let decision = crm_customer_privacy::decode_retention_decision_state(
                approval_row.retention_state.as_bytes(),
            )
            .map_err(|error| worker::Error::RustError(error.code))?;
            let committed = receipt(db, tenant, &approval_row.idem_key)
                .await?
                .ok_or_else(invalid)?;
            let expected_hash = digest(
                "approve-plan-v1",
                case.case_id().as_str(),
                &json!([
                    submitted.version(),
                    plan.plan_id().as_str(),
                    plan.digest().as_slice(),
                    approval_row.actor
                ]),
            );
            if decode(&approval_row.prior_state)? != submitted
                || approved_case != case
                || submitted.version().checked_add(1) != Some(case.version())
                || evidence.approved_by.as_str() != approval_row.actor
                || evidence.approved_at_unix_nanos != decision.evaluated_at_unix_nanos()
                || approval_row.idem_digest != expected_hash
                || committed.digest != expected_hash
                || committed.state != approval_row.case_state
                || committed.original_request_id.as_deref()
                    != Some(approval_row.request_id.as_str())
                || decision.items() != retention.items()
                || PrivacyRetentionDecisionSet::build(
                    &plan,
                    &capture.preview.active_holds,
                    decision.evaluated_at_unix_nanos(),
                )
                .map_err(|_| invalid())?
                    != decision
            {
                return Err(invalid());
            }
            Some(decision)
        }
        _ => return Err(invalid()),
    };
    Ok(Some(ReviewedPlan {
        case,
        plan,
        retention,
        approved_retention,
        authority: row.authority_reference,
        capture,
    }))
}

// A staff review is an explicitly authorized admin read, with reference-only
// evidence. Revalidate the original verified human, not the reviewer's email.
pub(super) async fn reviewed_plan(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
) -> Result<std::result::Result<ReviewedPlan, Failure>> {
    if actor.role != "admin" || contact_points::signed_human_email(&actor.identity).is_none() {
        return Ok(Err(Failure::domain(
            "PRIVACY_SIGNED_ADMIN_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    let Some(case) = stored(db, &actor.tenant, case_id).await? else {
        return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound)));
    };
    let Some(subject) = case.subject_binding() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_SUBJECT_UNVERIFIED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let verified = match verify_scope_subject_at_stage(
        db,
        &actor.tenant,
        subject.verified_by.as_str(),
        case_id,
        true,
    )
    .await?
    {
        Ok(verified) => verified,
        Err(failure) => return Ok(Err(failure)),
    };
    if verified.case != case {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_VERSION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(review) = load_reviewed_plan(db, case).await? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_PLAN_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    Ok(Ok(review))
}

// One original Party disclosure item, never the full access manifest.
pub(super) async fn approved_party_export_target(
    db: &D1Database,
    actor: &access::Actor,
    case_id: &str,
    expected_version: u64,
    expected_plan_digest: Option<&[u8]>,
) -> Result<std::result::Result<RecordId, Failure>> {
    let review = match reviewed_plan(db, actor, case_id).await? {
        Ok(review) => review,
        Err(failure) => return Ok(Err(failure)),
    };
    if review.case.version() != expected_version
        || expected_plan_digest.is_some_and(|digest| review.plan.digest().as_slice() != digest)
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(approved) = review.approved_retention.as_ref() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if !matches!(
        review.case.kind(),
        PrivacyCaseKind::Access | PrivacyCaseKind::PortabilityExport
    ) {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_CASE_KIND_INVALID",
            ErrorCode::FailedPrecondition,
        )));
    }
    let manifest = crm_customer_privacy::PrivacyAccessExportManifest::build(&review.plan)
        .map_err(|error| worker::Error::RustError(error.code))?;
    let target = manifest.canonical_party_id();
    let mut items = manifest.items().iter().filter(|item| {
        item.owner_module_id().as_str() == crm_parties::MODULE_ID
            && item.resource_type() == "crm.parties.party"
            && item.resource_id() == target
    });
    let Some(item) = items.next() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_PARTY_ITEM_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if items.next().is_some() {
        return Err(worker::Error::RustError(
            "PRIVACY_EXPORT_PARTY_ITEM_AMBIGUOUS".into(),
        ));
    }
    let Some(party) = parties::stored(db, &actor.tenant, target.as_str()).await? else {
        return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound)));
    };
    if party.kind() != PartyKind::Person
        || u64::try_from(party.version()).ok() != Some(item.resource_version())
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_PARTY_VERSION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let holds = active_holds_for_preview(db, &actor.tenant, target.as_str()).await?;
    if holds != review.capture.preview.active_holds {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_HOLDS_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let decision =
        crm_customer_privacy::PrivacyRetentionDecisionSet::build(&review.plan, &holds, now_nanos())
            .map_err(|error| worker::Error::RustError(error.code().into()))?;
    if decision.items() != approved.items() {
        return Ok(Err(Failure::domain(
            "PRIVACY_RETENTION_DECISION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    Ok(Ok(target.clone()))
}

pub(super) struct ContactDisclosureEvidence {
    pub(super) point: crm_contact_points::ContactPoint,
    pub(super) manifest_id: String,
    pub(super) manifest_digest: [u8; 32],
    pub(super) plan_item_digest: [u8; 32],
}

impl ReviewedPlan {
    pub(super) fn contact_disclosure_manifest(
        &self,
    ) -> Result<Option<crm_customer_privacy::PrivacyAccessExportManifest>> {
        if self.approved_retention.is_none()
            || !matches!(
                self.case.kind(),
                PrivacyCaseKind::Access | PrivacyCaseKind::PortabilityExport
            )
        {
            return Ok(None);
        }
        crm_customer_privacy::PrivacyAccessExportManifest::build(&self.plan)
            .map(Some)
            .map_err(|error| worker::Error::RustError(error.code))
    }

    pub(super) fn contact_disclosure_item(
        &self,
        item: &crm_customer_privacy::PrivacyAccessExportManifestItem,
    ) -> bool {
        self.disclosure_item(
            item,
            crm_contact_points::MODULE_ID,
            "crm.contact-points.contact-point",
        )
    }

    pub(super) fn consent_disclosure_item(
        &self,
        item: &crm_customer_privacy::PrivacyAccessExportManifestItem,
    ) -> bool {
        self.disclosure_item(item, crm_consents::MODULE_ID, "crm.consents.authorization")
    }

    fn disclosure_item(
        &self,
        item: &crm_customer_privacy::PrivacyAccessExportManifestItem,
        owner: &str,
        resource_type: &str,
    ) -> bool {
        item.owner_module_id().as_str() == owner
            && item.resource_type() == resource_type
            && self.approved_retention.as_ref().is_some_and(|approved| {
                approved.items().iter().any(|decision| {
                    decision.owner_module_id() == item.owner_module_id()
                        && decision.resource_type() == item.resource_type()
                        && decision.resource_id() == item.resource_id()
                        && decision.resource_version() == item.resource_version()
                        && decision.final_action()
                            == crm_customer_privacy::PlannedPrivacyAction::Retain
                })
            })
    }
}

pub(super) async fn approved_contact_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    review: &ReviewedPlan,
    contact_id: &str,
    expected_version: u64,
    expected_digest: &[u8],
) -> Result<std::result::Result<ContactDisclosureEvidence, Failure>> {
    if expected_digest.len() != 32 || expected_version == 0 {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_DISCLOSURE_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    if review.case.version() != expected_version
        || review.plan.digest().as_slice() != expected_digest
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(manifest) = review.contact_disclosure_manifest()? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let Some(item) = manifest.items().iter().find(|item| {
        item.resource_id().as_str() == contact_id && review.contact_disclosure_item(item)
    }) else {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_DISCLOSURE_NOT_AUTHORIZED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let case_id = review.case.case_id().as_str();
    // Reuse the same live signed-subject, Party, hold and retention checks
    // as the original approved Party CSV path; do not authorize a new plan.
    let party = match approved_party_export_target(
        db,
        actor,
        case_id,
        expected_version,
        Some(expected_digest),
    )
    .await?
    {
        Ok(party) => party,
        Err(failure) => return Ok(Err(failure)),
    };
    let Some(point) = contact_points::load_for_approved_disclosure(
        db,
        actor,
        case_id,
        expected_version,
        contact_id,
        item.resource_version(),
    )
    .await?
    else {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_DISCLOSURE_VERSION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if point.contact_point_id().as_str() != contact_id
        || point.party_ref().as_str() != party.as_str()
        || u64::try_from(point.version()).ok() != Some(item.resource_version())
    {
        return Err(worker::Error::RustError(
            "PRIVACY_CONTACT_DISCLOSURE_STATE_INVALID".into(),
        ));
    }
    Ok(Ok(ContactDisclosureEvidence {
        point,
        manifest_id: manifest.manifest_id().as_str().to_owned(),
        manifest_digest: *manifest.digest(),
        plan_item_digest: *item.plan_item_digest(),
    }))
}

pub(super) struct ConsentDisclosureEvidence {
    pub(super) authorization: crm_consents::ConsentAuthorization,
    pub(super) manifest_id: String,
    pub(super) manifest_digest: [u8; 32],
    pub(super) plan_item_digest: [u8; 32],
}

pub(super) async fn approved_consent_disclosure(
    db: &D1Database,
    actor: &access::Actor,
    review: &ReviewedPlan,
    authorization_id: &str,
    expected_version: u64,
    expected_digest: &[u8],
) -> Result<std::result::Result<ConsentDisclosureEvidence, Failure>> {
    if expected_digest.len() != 32 || expected_version == 0 {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONSENT_DISCLOSURE_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    if review.case.version() != expected_version
        || review.plan.digest().as_slice() != expected_digest
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(manifest) = review.contact_disclosure_manifest()? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let Some(item) = manifest.items().iter().find(|item| {
        item.resource_id().as_str() == authorization_id && review.consent_disclosure_item(item)
    }) else {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONSENT_DISCLOSURE_NOT_AUTHORIZED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let case_id = review.case.case_id().as_str();
    let party = match approved_party_export_target(
        db,
        actor,
        case_id,
        expected_version,
        Some(expected_digest),
    )
    .await?
    {
        Ok(party) => party,
        Err(failure) => return Ok(Err(failure)),
    };
    let Some(authorization) = consents::load_for_approved_disclosure(
        db,
        actor,
        case_id,
        expected_version,
        authorization_id,
        item.resource_version(),
    )
    .await?
    else {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONSENT_DISCLOSURE_VERSION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if authorization.authorization_id().as_str() != authorization_id
        || authorization.party_ref().as_str() != party.as_str()
        || u64::try_from(authorization.version()).ok() != Some(item.resource_version())
    {
        return Err(worker::Error::RustError(
            "PRIVACY_CONSENT_DISCLOSURE_STATE_INVALID".into(),
        ));
    }
    Ok(Ok(ConsentDisclosureEvidence {
        authorization,
        manifest_id: manifest.manifest_id().as_str().to_owned(),
        manifest_digest: *manifest.digest(),
        plan_item_digest: *item.plan_item_digest(),
    }))
}

pub(super) struct ApprovedDisclosureBundle {
    pub(super) manifest: crm_customer_privacy::PrivacyAccessExportManifest,
    pub(super) party: crm_parties::Party,
    pub(super) contacts: Vec<crm_contact_points::ContactPoint>,
    pub(super) authorizations: Vec<crm_consents::ConsentAuthorization>,
    pub(super) accounts: Vec<accounts::ApprovedAccountDisclosure>,
    pub(super) relationships: Vec<crm_party_relationships::PartyRelationship>,
    pub(super) identity_merges: Vec<crm_identity_resolution::MergeOperation>,
    pub(super) quality: Vec<super::data_quality::PrivacyQualityDisclosure>,
    pub(super) enrichment_requests: Vec<(crm_customer_enrichment::EnrichmentRequest, i64)>,
    pub(super) enrichment_request_history:
        Vec<(String, crm_customer_enrichment::EnrichmentRequest, i64)>,
    pub(super) enrichment_evidence: super::customer_enrichment::PrivacyEnrichmentDisclosure,
    pub(super) import_rows: Vec<super::customer_data_operations_jobs::PrivacyImportDisclosure>,
    pub(super) unresolved: Vec<crm_customer_privacy::PrivacyAccessExportManifestItem>,
}

pub(super) async fn approved_disclosure_bundle(
    db: &D1Database,
    actor: &access::Actor,
    review: &ReviewedPlan,
    expected_version: u64,
    expected_digest: &[u8],
) -> Result<std::result::Result<ApprovedDisclosureBundle, Failure>> {
    if expected_version == 0 || expected_digest.len() != 32 {
        return Ok(Err(Failure::domain(
            "PRIVACY_DISCLOSURE_BUNDLE_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let case_id = review.case.case_id().as_str();
    let target = match approved_party_export_target(
        db,
        actor,
        case_id,
        expected_version,
        Some(expected_digest),
    )
    .await?
    {
        Ok(target) => target,
        Err(failure) => return Ok(Err(failure)),
    };
    if review.case.version() != expected_version
        || review.plan.digest().as_slice() != expected_digest
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(manifest) = review.contact_disclosure_manifest()? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_EXPORT_APPROVED_PLAN_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let mut contact_targets = Vec::new();
    let mut consent_targets = Vec::new();
    let mut account_targets = Vec::new();
    let mut relationship_targets = Vec::new();
    let mut identity_targets = Vec::new();
    let mut quality_targets = Vec::new();
    let mut enrichment_targets = Vec::new();
    let mut enrichment_history_targets = Vec::new();
    let mut enrichment_evidence_targets = Vec::new();
    let mut import_targets = Vec::new();
    let mut unresolved = Vec::new();
    let mut party_version = None;
    for item in manifest.items() {
        let selection = (
            item.resource_id().as_str().to_owned(),
            item.resource_version(),
        );
        if review.contact_disclosure_item(item) {
            contact_targets.push(selection);
        } else if review.consent_disclosure_item(item) {
            consent_targets.push(selection);
        } else if review.disclosure_item(
            item,
            crm_customer_accounts::MODULE_ID,
            "crm.customer-accounts.account",
        ) {
            account_targets.push(selection);
        } else if review.disclosure_item(
            item,
            crm_party_relationships::MODULE_ID,
            "crm.party-relationships.party-relationship",
        ) {
            relationship_targets.push(selection);
        } else if review.disclosure_item(
            item,
            crm_identity_resolution::MODULE_ID,
            "crm.identity-resolution.merge-operation",
        ) {
            identity_targets.push(selection);
        } else if matches!(
            item.resource_type(),
            "crm.data-quality.evaluation-job"
                | "crm.data-quality.evaluation-input"
                | "crm.data-quality.rule-outcome"
                | "crm.data-quality.completeness-result"
                | "crm.data-quality.finding"
                | "crm.data-quality.finding-observation"
        ) && review.disclosure_item(
            item,
            crm_data_quality::MODULE_ID,
            item.resource_type(),
        ) {
            quality_targets.push((item.resource_type().to_owned(), selection.0, selection.1));
        } else if review.disclosure_item(
            item,
            crm_customer_enrichment::MODULE_ID,
            crm_customer_enrichment::ENRICHMENT_REQUEST_RECORD_TYPE,
        ) {
            enrichment_targets.push(selection);
        } else if review.disclosure_item(
            item,
            crm_customer_enrichment::MODULE_ID,
            "customer_enrichment.request-receipt",
        ) {
            enrichment_history_targets.push(selection);
        } else if matches!(
            item.resource_type(),
            crm_customer_enrichment::PROVIDER_RESPONSE_RECEIPT_RECORD_TYPE
                | crm_customer_enrichment::SUGGESTION_RECORD_TYPE
                | crm_customer_enrichment::REVIEW_DECISION_RECORD_TYPE
                | crm_customer_enrichment::APPLICATION_ATTEMPT_RECORD_TYPE
        ) && review.disclosure_item(
            item,
            crm_customer_enrichment::MODULE_ID,
            item.resource_type(),
        ) {
            enrichment_evidence_targets.push((
                item.resource_type().to_owned(),
                selection.0,
                selection.1,
            ));
        } else if review.disclosure_item(
            item,
            crm_customer_data_operations::MODULE_ID,
            "crm.customer-data-operations.import-row",
        ) {
            import_targets.push(selection);
        } else if review.disclosure_item(item, crm_parties::MODULE_ID, "crm.parties.party")
            && item.resource_id() == &target
        {
            party_version = Some(item.resource_version());
        } else {
            unresolved.push(item.clone());
        }
    }
    // Owner adapters supply the reads. D1 executes the statements in
    // one read-only batch, with the same live case/hold and membership guard.
    // No N+1 owner requests or separately timed payload snapshots.
    let mut statements = vec![
        parties::prepare_approved_disclosure(db, actor, case_id, expected_version)?,
        contact_points::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &contact_targets,
        )?,
        consents::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &consent_targets,
        )?,
        accounts::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &account_targets,
        )?,
        party_relationships::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &relationship_targets,
        )?,
        super::identity_resolution::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &identity_targets,
        )?,
        super::data_quality::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &quality_targets,
        )?,
        super::customer_enrichment::prepare_approved_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &enrichment_targets,
        )?,
        super::customer_enrichment::prepare_approved_history_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            !enrichment_history_targets.is_empty(),
        )?,
        super::customer_data_operations_jobs::prepare_approved_import_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &import_targets,
        )?,
    ];
    statements.extend(
        super::customer_enrichment::prepare_approved_evidence_disclosure(
            db,
            actor,
            case_id,
            expected_version,
            &enrichment_evidence_targets,
        )?,
    );
    let results = db.batch(statements).await?;
    if results.len() != 13 || results.iter().any(|result| !result.success()) {
        return Err(worker::Error::RustError(
            "PRIVACY_DISCLOSURE_BUNDLE_READ_UNCONFIRMED".into(),
        ));
    }
    let changed = || {
        Failure::domain(
            "PRIVACY_DISCLOSURE_BUNDLE_VERSION_CHANGED",
            ErrorCode::FailedPrecondition,
        )
    };
    let mut parties = parties::decode_approved_disclosure(&results[0])?;
    if parties.len() != 1 {
        return Ok(Err(changed()));
    }
    let party = parties.pop().expect("one validated Party");
    if party.party_id().as_str() != target.as_str()
        || party.kind() != PartyKind::Person
        || u64::try_from(party.version()).ok() != party_version
        || party_version.is_none()
    {
        return Ok(Err(changed()));
    }
    let contacts = contact_points::decode_approved_disclosure(&results[1])?;
    let authorizations = consents::decode_approved_disclosure(&results[2])?;
    let mut contact_versions = contact_targets
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for point in &contacts {
        if point.party_ref().as_str() != target.as_str()
            || contact_versions.remove(point.contact_point_id().as_str())
                != u64::try_from(point.version()).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let mut consent_versions = consent_targets
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for authorization in &authorizations {
        if authorization.party_ref().as_str() != target.as_str()
            || consent_versions.remove(authorization.authorization_id().as_str())
                != u64::try_from(authorization.version()).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let accounts = accounts::decode_approved_disclosure(&results[3])?;
    let relationships = party_relationships::decode_approved_disclosure(&results[4])?;
    let mut account_versions = account_targets
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for disclosure in &accounts {
        let account = &disclosure.account;
        if account
            .party_associations()
            .iter()
            .filter(|association| association.party().as_str() == target.as_str())
            .count()
            != 1
            || account_versions.remove(account.account_id().as_str())
                != u64::try_from(account.version()).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let mut relationship_versions = relationship_targets
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for relationship in &relationships {
        let from = relationship.from_party_ref().as_str() == target.as_str();
        let to = relationship.to_party_ref().as_str() == target.as_str();
        if from == to
            || relationship_versions.remove(relationship.party_relationship_id().as_str())
                != u64::try_from(relationship.version()).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let identity_merges = super::identity_resolution::decode_approved_disclosure(&results[5])?;
    let mut identity_versions = identity_targets
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for operation in &identity_merges {
        let source = operation.source_party_ref().as_str() == target.as_str();
        let survivor = operation.survivor_party_ref().as_str() == target.as_str();
        if source == survivor
            || operation.status() == MergeOperationStatus::Active
            || identity_versions.remove(operation.operation_id().as_str())
                != u64::try_from(operation.version()).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let quality = super::data_quality::decode_approved_disclosure(&results[6])?;
    let mut quality_versions = quality_targets
        .into_iter()
        .map(|(kind, id, version)| ((kind, id), version))
        .collect::<std::collections::BTreeMap<_, _>>();
    for item in &quality {
        let (kind, id, party_id, version) = item.coordinate();
        if party_id != target.as_str()
            || quality_versions.remove(&(kind.to_owned(), id.to_owned()))
                != u64::try_from(version).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let enrichment_requests = super::customer_enrichment::decode_approved_disclosure(&results[7])?;
    let mut enrichment_versions = enrichment_targets
        .into_iter()
        .collect::<std::collections::BTreeMap<_, _>>();
    for (request, version) in &enrichment_requests {
        if request.target().resource_id != target.as_str()
            || request.tenant_id().as_str() != actor.tenant
            || enrichment_versions.remove(request.request_id().as_str())
                != u64::try_from(*version).ok()
        {
            return Ok(Err(changed()));
        }
    }
    let enrichment_request_history =
        super::customer_enrichment::decode_approved_history_disclosure(
            &results[8],
            &actor.tenant,
            target.as_str(),
            &enrichment_history_targets,
        )?;
    let import_rows = super::customer_data_operations_jobs::decode_approved_import_disclosure(
        &results[9],
        target.as_str(),
        &import_targets,
    )?;
    let enrichment_evidence = super::customer_enrichment::decode_approved_evidence_disclosure(
        &results[10..],
        &actor.tenant,
        target.as_str(),
        &enrichment_evidence_targets,
    )?;
    if !contact_versions.is_empty()
        || !consent_versions.is_empty()
        || !account_versions.is_empty()
        || !relationship_versions.is_empty()
        || !identity_versions.is_empty()
        || !quality_versions.is_empty()
        || !enrichment_versions.is_empty()
        || 1 + contacts.len()
            + authorizations.len()
            + accounts.len()
            + relationships.len()
            + identity_merges.len()
            + quality.len()
            + enrichment_requests.len()
            + enrichment_request_history.len()
            + enrichment_evidence.len()
            + import_rows.len()
            + unresolved.len()
            != manifest.items().len()
    {
        return Ok(Err(changed()));
    }
    Ok(Ok(ApprovedDisclosureBundle {
        manifest,
        party,
        contacts,
        authorizations,
        accounts,
        relationships,
        identity_merges,
        quality,
        enrichment_requests,
        enrichment_request_history,
        enrichment_evidence,
        import_rows,
        unresolved,
    }))
}

pub(super) struct ContactErasureInput<'a> {
    pub(super) case_id: &'a str,
    pub(super) contact_id: &'a str,
    pub(super) plan_digest: &'a [u8],
    pub(super) expected_version: u64,
    pub(super) key: &'a str,
    pub(super) trace: &'a str,
}

pub(super) struct ContactErasureEvidence {
    pub(super) attempt: crm_customer_privacy::PrivacyOwnerActionAttempt,
    pub(super) outcome: crm_customer_privacy::PrivacyOwnerActionOutcome,
    pub(super) resource_version: i64,
    pub(super) original_request_id: String,
    pub(super) replayed: bool,
}

#[derive(Deserialize)]
struct ContactErasureRow {
    case_id: String,
    contact_id: String,
    attempt_state: String,
    outcome_state: String,
    result_version: i64,
    idem_digest: String,
    request_id: String,
}

async fn contact_erasure_receipt(
    db: &D1Database,
    tenant: &str,
    input: &ContactErasureInput<'_>,
    hash: &str,
    expected_attempt: &crm_customer_privacy::PrivacyOwnerActionAttempt,
) -> Result<Option<std::result::Result<ContactErasureEvidence, Failure>>> {
    use crm_customer_privacy::{
        PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus, decode_owner_action_attempt_state,
        decode_owner_action_outcome_state,
    };
    let row = bind(
        db,
        "SELECT case_id,contact_id,attempt_state,outcome_state,result_version,idem_digest,request_id
         FROM crm_privacy_contact_redactions WHERE tenant=? AND idem_key=?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(input.key),
        ],
    )?
    .first::<ContactErasureRow>(None)
    .await?;
    let Some(row) = row else { return Ok(None) };
    if row.idem_digest != hash || row.case_id != input.case_id || row.contact_id != input.contact_id
    {
        return Ok(Some(Err(Failure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        ))));
    }
    let invalid = || worker::Error::RustError("PRIVACY_CONTACT_ERASURE_RECEIPT_INVALID".into());
    let attempt = decode_owner_action_attempt_state(row.attempt_state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    let outcome = decode_owner_action_outcome_state(row.outcome_state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))?;
    if &attempt != expected_attempt
        || outcome
            != PrivacyOwnerActionOutcome::record(
                &attempt,
                PrivacyOwnerOutcomeStatus::Succeeded,
                None,
                outcome.recorded_at_unix_nanos(),
            )
            .map_err(|_| invalid())?
        || attempt.resource_version().checked_add(1) != u64::try_from(row.result_version).ok()
        || row.request_id.is_empty()
    {
        return Err(invalid());
    }
    // A successful outcome must have the original owner receipt and current
    // redacted state, not just a coordinator row.
    let owner_receipt = bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_contact_point_receipts
         WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(input.key)],
    )?
    .first::<Receipt>(None)
    .await?
    .ok_or_else(invalid)?;
    let owner_point = contact_points::decode(&owner_receipt.state)?;
    let current = contact_points::load(db, tenant, input.contact_id)
        .await?
        .ok_or_else(invalid)?;
    if owner_receipt.digest != hash
        || owner_receipt.original_request_id.as_deref() != Some(row.request_id.as_str())
        || owner_point.contact_point_id().as_str() != input.contact_id
        || !owner_point.is_redacted()
        || owner_point.version() != row.result_version
        || !current.is_redacted()
        || current.version() != row.result_version
        || current.snapshot() != owner_point.snapshot()
    {
        return Err(invalid());
    }
    #[derive(Deserialize)]
    struct Remaining {
        count: i64,
    }
    let remaining = bind(
        db,
        "SELECT COUNT(*) AS count FROM crm_contact_point_receipts WHERE tenant=?
         AND json_extract(state,'$.contact_point_id')=? AND key<>?
         AND (json_extract(state,'$.receipt_kind') IS NOT 'privacy_minimized_v1'
          OR json_type(state,'$.contact_point_id') IS NOT 'text'
          OR json_type(state,'$.version') IS NOT 'integer'
          OR json_extract(state,'$.version')<=0
          OR (SELECT COUNT(*) FROM json_each(state))<>3)",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(input.contact_id),
            JsValue::from_str(input.key),
        ],
    )?
    .first::<Remaining>(None)
    .await?
    .ok_or_else(invalid)?;
    if remaining.count != 0 {
        return Err(invalid());
    }
    Ok(Some(Ok(ContactErasureEvidence {
        attempt,
        outcome,
        resource_version: row.result_version,
        original_request_id: row.request_id,
        replayed: true,
    })))
}

pub(super) async fn erase_approved_contact(
    db: &D1Database,
    actor: &access::Actor,
    input: ContactErasureInput<'_>,
) -> Result<std::result::Result<ContactErasureEvidence, Failure>> {
    if !(8..=120).contains(&input.key.len()) || input.plan_digest.len() != 32 {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let review = match reviewed_plan(db, actor, input.case_id).await? {
        Ok(review) => review,
        Err(failure) => return Ok(Err(failure)),
    };
    erase_approved_contact_with_review(db, actor, &review, input).await
}

async fn erase_approved_contact_with_review(
    db: &D1Database,
    actor: &access::Actor,
    review: &ReviewedPlan,
    input: ContactErasureInput<'_>,
) -> Result<std::result::Result<ContactErasureEvidence, Failure>> {
    use crm_customer_privacy::{
        PlannedPrivacyAction, PrivacyOwnerActionAttempt, PrivacyOwnerActionOutcome,
        PrivacyOwnerOutcomeStatus, PrivacyRetentionDecisionSet, encode_owner_action_attempt_state,
        encode_owner_action_outcome_state,
    };
    if review.case.version() != input.expected_version
        || review.plan.digest().as_slice() != input.plan_digest
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(retention) = review.approved_retention.as_ref() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_APPROVAL_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    if review.case.kind() != PrivacyCaseKind::Erasure
        || input.contact_id == review.capture.preview.ownership_contact_id
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_PROOF_OR_KIND",
            ErrorCode::FailedPrecondition,
        )));
    }
    let Some(item) = retention.items().iter().find(|item| {
        item.owner_module_id().as_str() == crm_contact_points::MODULE_ID
            && item.resource_type() == "crm.contact-points.contact-point"
            && item.resource_id().as_str() == input.contact_id
            && matches!(
                item.final_action(),
                PlannedPrivacyAction::Delete | PlannedPrivacyAction::Anonymize
            )
            && item.legal_hold().is_none()
    }) else {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_NOT_AUTHORIZED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let attempt = PrivacyOwnerActionAttempt::build(
        retention.tenant_id().clone(),
        review.case.case_id().clone(),
        review.plan.plan_id().clone(),
        *review.plan.digest(),
        retention.decision_id().clone(),
        *retention.digest(),
        item,
        1,
        retention.evaluated_at_unix_nanos(),
    )
    .map_err(|error| worker::Error::RustError(error.code))?;
    let hash = digest(
        "contact-erasure-v1",
        input.contact_id,
        &json!([
            input.case_id,
            input.expected_version,
            input.plan_digest,
            actor.identity
        ]),
    );
    if let Some(saved) = contact_erasure_receipt(db, &actor.tenant, &input, &hash, &attempt).await?
    {
        return Ok(saved);
    }
    let target = retention.canonical_party_id().as_str();
    let holds = active_holds_for_preview(db, &actor.tenant, target).await?;
    if holds != review.capture.preview.active_holds {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_HOLDS_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let at = now_nanos();
    let live = PrivacyRetentionDecisionSet::build(&review.plan, &holds, at)
        .map_err(|error| worker::Error::RustError(error.code().into()))?;
    if live.items() != retention.items() {
        return Ok(Err(Failure::domain(
            "PRIVACY_RETENTION_DECISION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let Some(mut point) = contact_points::load(db, &actor.tenant, input.contact_id).await? else {
        return Ok(Err(Failure::domain("NOT_FOUND", ErrorCode::NotFound)));
    };
    let source_version = point.version();
    if point.party_ref().as_str() != target
        || u64::try_from(source_version).ok() != Some(item.resource_version())
        || point.is_redacted()
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_CONTACT_ERASURE_VERSION_CHANGED",
            ErrorCode::Aborted,
        )));
    }
    let redacted = contact_points::redact_state(&mut point, source_version, at)?;
    let outcome =
        PrivacyOwnerActionOutcome::record(&attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|error| worker::Error::RustError(error.code))?;
    let attempt_bytes = encode_owner_action_attempt_state(&attempt)
        .map_err(|error| worker::Error::RustError(error.code))?;
    let outcome_bytes = encode_owner_action_outcome_state(&outcome)
        .map_err(|error| worker::Error::RustError(error.code))?;
    let invalid_encoding =
        || worker::Error::RustError("PRIVACY_CONTACT_ERASURE_ENCODING_INVALID".into());
    let attempt_state = String::from_utf8(attempt_bytes).map_err(|_| invalid_encoding())?;
    let outcome_state = String::from_utf8(outcome_bytes).map_err(|_| invalid_encoding())?;
    // The trigger commits the original owner transition, all historical receipt
    // minimization and the canonical outcome in a single transaction.
    let write = bind(
        db,
        "INSERT INTO crm_privacy_contact_redactions
         (tenant,case_id,case_version,contact_id,source_version,result_version,attempt_state,
          outcome_state,redacted_state,idem_key,idem_digest,request_id,actor)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.case_id),
            JsValue::from_str(&input.expected_version.to_string()),
            JsValue::from_str(input.contact_id),
            JsValue::from_str(&source_version.to_string()),
            JsValue::from_str(&point.version().to_string()),
            JsValue::from_str(&attempt_state),
            JsValue::from_str(&outcome_state),
            JsValue::from_str(&redacted),
            JsValue::from_str(input.key),
            JsValue::from_str(&hash),
            JsValue::from_str(input.trace),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .run()
    .await;
    let lookup = || contact_erasure_receipt(db, &actor.tenant, &input, &hash, &attempt);
    match super::d1_write::confirm(
        write,
        lookup(),
        "PRIVACY_CONTACT_ERASURE_CONFLICT",
        "PRIVACY_CONTACT_ERASURE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    let mut saved = match super::d1_write::require_receipt(
        lookup(),
        "PRIVACY_CONTACT_ERASURE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(Ok(saved)) => saved,
        Ok(Err(failure)) | Err(failure) => return Ok(Err(failure)),
    };
    saved.replayed = false;
    Ok(Ok(saved))
}

#[derive(Debug, Clone, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UnresolvedPrivacyAction {
    pub(super) sequence: u32,
    pub(super) owner_module_id: String,
    pub(super) resource_type: String,
    pub(super) resource_id: String,
    pub(super) action: String,
    pub(super) reason: String,
}

#[derive(Debug, Clone, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PrivacyCompletionReport {
    pub(super) total_count: u32,
    pub(super) settled_count: u32,
    pub(super) unresolved: Vec<UnresolvedPrivacyAction>,
    pub(super) proof_erased: bool,
    pub(super) party_minimized: bool,
    pub(super) effect_id: Option<String>,
}

pub(super) struct FinishPrivacyInput<'a> {
    pub(super) case_id: &'a str,
    pub(super) plan_digest: &'a [u8],
    pub(super) expected_version: u64,
    pub(super) accept_partial: bool,
    pub(super) key: &'a str,
    pub(super) trace: &'a str,
}

#[derive(Deserialize)]
struct CompletionRow {
    source_version: u64,
    final_state: String,
    report_state: String,
    idem_key: String,
    idem_digest: String,
    request_id: String,
}

async fn completion_row(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
) -> Result<Option<CompletionRow>> {
    bind(
        db,
        "SELECT source_version,final_state,report_state,idem_key,idem_digest,request_id
         FROM crm_privacy_case_completions WHERE tenant=? AND case_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(case_id)],
    )?
    .first::<CompletionRow>(None)
    .await
}

impl CompletionRow {
    async fn validate(
        &self,
        db: &D1Database,
        case: &PrivacyCase,
    ) -> Result<PrivacyCompletionReport> {
        let invalid = || worker::Error::RustError("PRIVACY_COMPLETION_EVIDENCE_INVALID".into());
        let report: PrivacyCompletionReport =
            serde_json::from_str(&self.report_state).map_err(|_| invalid())?;
        let original = receipt(db, case.tenant_id().as_str(), &self.idem_key)
            .await?
            .ok_or_else(invalid)?;
        if decode(&self.final_state)? != *case
            || self.source_version.checked_add(3) != Some(case.version())
            || original.digest != self.idem_digest
            || original.state != self.final_state
            || original.original_request_id.as_deref() != Some(self.request_id.as_str())
            || report.settled_count as usize + report.unresolved.len()
                != report.total_count as usize
            || case.status()
                != if report.unresolved.is_empty() {
                    PrivacyCaseStatus::Completed
                } else {
                    PrivacyCaseStatus::PartiallyCompleted
                }
        {
            return Err(invalid());
        }
        Ok(report)
    }
}

pub(super) async fn completion_report(
    db: &D1Database,
    case: &PrivacyCase,
) -> Result<Option<PrivacyCompletionReport>> {
    let Some(row) = completion_row(db, case.tenant_id().as_str(), case.case_id().as_str()).await?
    else {
        return Ok(None);
    };
    row.validate(db, case).await.map(Some)
}

pub(super) struct FinishedPrivacyCase {
    pub(super) saved: Saved,
    pub(super) report: PrivacyCompletionReport,
}

async fn finish_replay(
    db: &D1Database,
    tenant: &str,
    input: &FinishPrivacyInput<'_>,
    hash: &str,
) -> Result<Option<std::result::Result<FinishedPrivacyCase, Failure>>> {
    let Some(row) = completion_row(db, tenant, input.case_id).await? else {
        return Ok(None);
    };
    if row.idem_key != input.key || row.idem_digest != hash {
        return Ok(Some(Err(Failure::domain(
            "PRIVACY_CASE_COMPLETION_CONFLICT",
            ErrorCode::Aborted,
        ))));
    }
    let case = stored(db, tenant, input.case_id)
        .await?
        .ok_or_else(|| worker::Error::RustError("PRIVACY_COMPLETION_CASE_MISSING".into()))?;
    let report = row.validate(db, &case).await?;
    Ok(Some(Ok(FinishedPrivacyCase {
        saved: Saved {
            case,
            replayed: row.request_id != input.trace,
            original_request_id: Some(row.request_id),
        },
        report,
    })))
}

fn unresolved_action(
    item: &crm_customer_privacy::PrivacyRetentionDecisionItem,
    reason: &str,
) -> UnresolvedPrivacyAction {
    UnresolvedPrivacyAction {
        sequence: item.sequence(),
        owner_module_id: item.owner_module_id().as_str().to_owned(),
        resource_type: item.resource_type().to_owned(),
        resource_id: item.resource_id().as_str().to_owned(),
        action: item.approved_action().label().to_owned(),
        reason: reason.to_owned(),
    }
}

async fn other_open_subject_case(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    target: &str,
) -> Result<bool> {
    #[derive(Deserialize)]
    struct ActiveCase {
        present: i64,
    }
    let other = bind(
        db,
        "SELECT 1 AS present FROM crm_privacy_case_records
         WHERE tenant=? AND id<>? AND json_extract(state,'$.subject_binding.canonical_party_id')=?
         AND json_extract(state,'$.status.code') NOT IN
          ('completed','partially_completed','denied','cancelled','failed_terminal') LIMIT 1",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(case_id),
            JsValue::from_str(target),
        ],
    )?
    .first::<ActiveCase>(None)
    .await?;
    Ok(other.is_some_and(|row| row.present == 1))
}

async fn final_proof_redaction(
    db: &D1Database,
    actor: &access::Actor,
    review: &ReviewedPlan,
    retention: &crm_customer_privacy::PrivacyRetentionDecisionSet,
    item: &crm_customer_privacy::PrivacyRetentionDecisionItem,
    input: &FinishPrivacyInput<'_>,
) -> Result<Option<Value>> {
    use crm_customer_privacy::{
        PrivacyOwnerActionAttempt, PrivacyOwnerActionOutcome, PrivacyOwnerOutcomeStatus,
        encode_owner_action_attempt_state, encode_owner_action_outcome_state,
    };
    let tenant = &actor.tenant;
    let target = retention.canonical_party_id().as_str();
    if other_open_subject_case(db, tenant, input.case_id, target).await? {
        return Ok(None);
    }
    let contact_id = item.resource_id().as_str();
    let invalid = || worker::Error::RustError("PRIVACY_FINAL_PROOF_INVALID".into());
    let mut point = contact_points::load(db, tenant, contact_id)
        .await?
        .ok_or_else(invalid)?;
    let source_version = point.version();
    if point.party_ref().as_str() != target
        || source_version != review.capture.preview.ownership_contact_version
        || u64::try_from(source_version).ok() != Some(item.resource_version())
        || point.is_redacted()
    {
        return Err(invalid());
    }
    let at = now_nanos();
    let redacted = contact_points::redact_state(&mut point, source_version, at)?;
    let attempt = PrivacyOwnerActionAttempt::build(
        retention.tenant_id().clone(),
        review.case.case_id().clone(),
        review.plan.plan_id().clone(),
        *review.plan.digest(),
        retention.decision_id().clone(),
        *retention.digest(),
        item,
        1,
        retention.evaluated_at_unix_nanos(),
    )
    .map_err(|error| worker::Error::RustError(error.code))?;
    let outcome =
        PrivacyOwnerActionOutcome::record(&attempt, PrivacyOwnerOutcomeStatus::Succeeded, None, at)
            .map_err(|error| worker::Error::RustError(error.code))?;
    let attempt_state = String::from_utf8(
        encode_owner_action_attempt_state(&attempt)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    let outcome_state = String::from_utf8(
        encode_owner_action_outcome_state(&outcome)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| invalid())?;
    let hash = digest(
        "contact-erasure-v1",
        contact_id,
        &json!([
            input.case_id,
            input.expected_version,
            input.plan_digest,
            actor.identity
        ]),
    );
    let key = format!(
        "privacy-final-proof-{}",
        digest("proof", input.case_id, &json!(input.key))
    );
    Ok(Some(json!({
        "contact_id":contact_id,
        "source_version":source_version,
        "result_version":point.version(),
        "attempt_state":attempt_state,
        "outcome_state":outcome_state,
        "redacted_state":redacted,
        "idem_key":key,
        "idem_digest":hash
    })))
}

pub(super) async fn finish_privacy_case(
    db: &D1Database,
    actor: &access::Actor,
    input: FinishPrivacyInput<'_>,
) -> Result<std::result::Result<FinishedPrivacyCase, Failure>> {
    use crm_customer_privacy::{CompletionOutcome, PlannedPrivacyAction};
    if actor.role != "admin" || contact_points::signed_human_email(&actor.identity).is_none() {
        return Ok(Err(Failure::domain(
            "PRIVACY_SIGNED_ADMIN_REQUIRED",
            ErrorCode::PermissionDenied,
        )));
    }
    if !(8..=120).contains(&input.key.len()) || input.plan_digest.len() != 32 {
        return Ok(Err(Failure::domain(
            "PRIVACY_COMPLETION_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let tenant = &actor.tenant;
    let hash = digest(
        "finish-privacy-case-v1",
        input.case_id,
        &json!([
            input.expected_version,
            input.plan_digest,
            input.accept_partial,
            actor.identity
        ]),
    );
    // Terminal readback intentionally does not re-require the proof that this
    // very transaction may have removed. Signed admin + exact key/digest only.
    if let Some(saved) = finish_replay(db, tenant, &input, &hash).await? {
        return Ok(saved);
    }
    let review = match reviewed_plan(db, actor, input.case_id).await? {
        Ok(review) => review,
        Err(failure) => return Ok(Err(failure)),
    };
    if review.case.version() != input.expected_version
        || review.plan.digest().as_slice() != input.plan_digest
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_COMPLETION_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let Some(retention) = review.approved_retention.as_ref() else {
        return Ok(Err(Failure::domain(
            "PRIVACY_COMPLETION_APPROVAL_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    };
    let target = retention.canonical_party_id().as_str();
    let holds = active_holds_for_preview(db, tenant, target).await?;
    let live =
        crm_customer_privacy::PrivacyRetentionDecisionSet::build(&review.plan, &holds, now_nanos())
            .map_err(|error| worker::Error::RustError(error.code().into()))?;
    if holds != review.capture.preview.active_holds || live.items() != retention.items() {
        return Ok(Err(Failure::domain(
            "PRIVACY_RETENTION_DECISION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let invalid = || worker::Error::RustError("PRIVACY_COMPLETION_EVIDENCE_INVALID".into());
    let mut report = PrivacyCompletionReport {
        total_count: u32::try_from(retention.items().len()).map_err(|_| invalid())?,
        settled_count: 0,
        unresolved: Vec::new(),
        proof_erased: false,
        party_minimized: false,
        effect_id: None,
    };
    let mut proof = None;
    let mut party_state = None;
    let mut quality_inputs_state = Vec::new();
    let mut quality_findings_state = Vec::new();
    let mut import_rows_state = Vec::new();
    let mut export_rows_state = Vec::new();
    let mut source_rows_state = Vec::new();
    let mut enrichment_suggestions_state = Vec::new();
    let mut accounts_state = Vec::new();
    let mut relationships_state = Vec::new();
    match review.case.kind() {
        PrivacyCaseKind::Access | PrivacyCaseKind::PortabilityExport => {
            use crm_connect_contracts::proto::crm::customer_privacy::v2::PrivacyDisclosureBundle;
            let manifest = review.contact_disclosure_manifest()?.ok_or_else(invalid)?;
            let reference = crm_customer_privacy::PrivacyAccessExportReference::prepare(
                manifest,
                retention.evaluated_at_unix_nanos(),
            )
            .map_err(|error| worker::Error::RustError(error.code))?;
            let Some(file) = super::customer_data_operations_jobs::saved_privacy_export(
                db,
                actor,
                input.expected_version,
                &reference,
            )
            .await?
            else {
                return Ok(Err(Failure::domain(
                    "PRIVACY_COMPLETION_SAVED_EXPORT_REQUIRED",
                    ErrorCode::FailedPrecondition,
                )));
            };
            let bundle: PrivacyDisclosureBundle =
                serde_json::from_str(&file.payload).map_err(|_| invalid())?;
            if bundle.case_id != input.case_id
                || u64::try_from(bundle.case_version).ok() != Some(input.expected_version)
                || bundle.plan_digest != input.plan_digest
                || bundle.approval_retention_digest != retention.digest().as_slice()
                || bundle.manifest_digest != reference.manifest().digest().as_slice()
                || bundle.manifest_item_count != report.total_count
                || bundle.disclosed_item_count as usize + bundle.unresolved_items.len()
                    != report.total_count as usize
            {
                return Err(invalid());
            }
            let mut unresolved = std::collections::BTreeSet::new();
            for entry in &bundle.unresolved_items {
                let item = retention
                    .items()
                    .iter()
                    .find(|item| item.sequence() == entry.sequence)
                    .ok_or_else(invalid)?;
                if !unresolved.insert(entry.sequence)
                    || item.owner_module_id().as_str() != entry.owner_module_id
                    || item.resource_type() != entry.resource_type
                    || item.resource_id().as_str() != entry.resource_id
                    || i64::try_from(item.resource_version()).ok() != Some(entry.resource_version)
                {
                    return Err(invalid());
                }
                report
                    .unresolved
                    .push(unresolved_action(item, "owner_payload_not_disclosed"));
            }
            report.effect_id = Some(
                file.reference
                    .artifact()
                    .ok_or_else(invalid)?
                    .file_id()
                    .as_str()
                    .to_owned(),
            );
        }
        PrivacyCaseKind::RestrictProcessing => {
            let row = bind(
                db,
                "SELECT id,party_id,version,status,state FROM crm_privacy_communication_restrictions
                 WHERE tenant=? AND privacy_case_id=? AND privacy_case_version=? AND approved_plan_id=?
                  AND status='active' ORDER BY id LIMIT 1",
                &[
                    JsValue::from_str(tenant),
                    JsValue::from_str(input.case_id),
                    JsValue::from_str(&input.expected_version.to_string()),
                    JsValue::from_str(review.plan.plan_id().as_str()),
                ],
            )?
            .first::<RestrictionRow>(None)
            .await?;
            let Some(row) = row else {
                return Ok(Err(Failure::domain(
                    "PRIVACY_COMPLETION_ACTIVE_RESTRICTION_REQUIRED",
                    ErrorCode::FailedPrecondition,
                )));
            };
            let restriction = row.decode(tenant)?;
            if !restriction.is_active_at(now_nanos()) {
                return Err(invalid());
            }
            report.effect_id = Some(row.id);
            // The currently connected processing consumers do not prove an
            // exhaustive item-level restriction across all ten owners.
            for item in retention.items() {
                if item.final_action() != PlannedPrivacyAction::NoOpAlreadyCompliant {
                    report
                        .unresolved
                        .push(unresolved_action(item, "partial_processing_boundary"));
                }
            }
        }
        PrivacyCaseKind::Erasure => {
            let contacts = review.contact_erasure_targets(db, None).await?;
            let exports = review.export_erasure_targets(db, None).await?;
            if contacts.iter().any(|target| target.evidence.is_none())
                || exports.iter().any(|target| target.evidence.is_none())
            {
                return Ok(Err(Failure::domain(
                    "PRIVACY_COMPLETION_SUPPORTED_ACTIONS_PENDING",
                    ErrorCode::FailedPrecondition,
                )));
            }
            let mut disposed_sequences = std::collections::BTreeSet::new();
            if !other_open_subject_case(db, tenant, input.case_id, target).await? {
                (export_rows_state, disposed_sequences) =
                    super::customer_data_operations_jobs::prepare_privacy_export_row_dispositions(
                        db,
                        tenant,
                        target,
                        retention,
                        now_nanos(),
                    )
                    .await?;
                let (sources, sequences) =
                    super::customer_data_operations_jobs::prepare_privacy_source_dispositions(
                        db,
                        tenant,
                        target,
                        retention,
                        now_nanos(),
                    )
                    .await?;
                source_rows_state = sources;
                disposed_sequences.extend(sequences);
            }
            for item in retention.items() {
                if item.legal_hold().is_some()
                    && matches!(
                        item.approved_action(),
                        PlannedPrivacyAction::Delete
                            | PlannedPrivacyAction::Anonymize
                            | PlannedPrivacyAction::CryptoShred
                    )
                {
                    report
                        .unresolved
                        .push(unresolved_action(item, "active_legal_hold"));
                } else if matches!(
                    item.final_action(),
                    PlannedPrivacyAction::Retain | PlannedPrivacyAction::NoOpAlreadyCompliant
                ) || contacts.iter().any(|target| {
                    target
                        .evidence
                        .as_ref()
                        .is_some_and(|evidence| evidence.attempt.item_sequence() == item.sequence())
                }) || disposed_sequences.contains(&item.sequence())
                    || exports.iter().any(|target| {
                        target.evidence.as_ref().is_some_and(|evidence| {
                            evidence.attempt.item_sequence() == item.sequence()
                        })
                    })
                {
                    // Retention and validated owner receipts are distinct
                    // settled dispositions, never invented deletion effects.
                } else if item.owner_module_id().as_str() == crm_customer_enrichment::MODULE_ID
                    && item.resource_type() == crm_customer_enrichment::SUGGESTION_RECORD_TYPE
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                        retention.tenant_id().clone(),
                        review.case.case_id().clone(),
                        review.plan.plan_id().clone(),
                        *review.plan.digest(),
                        retention.decision_id().clone(),
                        *retention.digest(),
                        item,
                        1,
                        retention.evaluated_at_unix_nanos(),
                    )
                    .map_err(|error| worker::Error::RustError(error.code))?;
                    enrichment_suggestions_state.push(
                        super::customer_enrichment::prepare_privacy_suggestion_minimization(
                            db,
                            tenant,
                            target,
                            &attempt,
                            now_nanos(),
                        )
                        .await?,
                    );
                } else if item.owner_module_id().as_str() == crm_customer_data_operations::MODULE_ID
                    && item.resource_type() == "crm.customer-data-operations.import-row"
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    if other_open_subject_case(db, tenant, input.case_id, target).await? {
                        report
                            .unresolved
                            .push(unresolved_action(item, "import_row_required_by_open_case"));
                    } else {
                        let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                            retention.tenant_id().clone(),
                            review.case.case_id().clone(),
                            review.plan.plan_id().clone(),
                            *review.plan.digest(),
                            retention.decision_id().clone(),
                            *retention.digest(),
                            item,
                            1,
                            retention.evaluated_at_unix_nanos(),
                        )
                        .map_err(|error| worker::Error::RustError(error.code))?;
                        if let Some(state) =
                            super::customer_data_operations_jobs::prepare_privacy_import_minimization(
                                db,
                                tenant,
                                target,
                                &attempt,
                                now_nanos(),
                            )
                            .await?
                        {
                            import_rows_state.push(state);
                        } else {
                            report
                                .unresolved
                                .push(unresolved_action(item, "import_row_execution_pending"));
                        }
                    }
                } else if item.owner_module_id().as_str() == crm_data_quality::MODULE_ID
                    && item.resource_type() == "crm.data-quality.evaluation-input"
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                        retention.tenant_id().clone(),
                        review.case.case_id().clone(),
                        review.plan.plan_id().clone(),
                        *review.plan.digest(),
                        retention.decision_id().clone(),
                        *retention.digest(),
                        item,
                        1,
                        retention.evaluated_at_unix_nanos(),
                    )
                    .map_err(|error| worker::Error::RustError(error.code))?;
                    quality_inputs_state.push(
                        super::data_quality::prepare_privacy_input_minimization(
                            db,
                            tenant,
                            target,
                            &attempt,
                            now_nanos(),
                        )
                        .await?,
                    );
                } else if item.owner_module_id().as_str() == crm_data_quality::MODULE_ID
                    && item.resource_type() == "crm.data-quality.finding"
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    if other_open_subject_case(db, tenant, input.case_id, target).await? {
                        report
                            .unresolved
                            .push(unresolved_action(item, "quality_required_by_open_case"));
                    } else {
                        let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                            retention.tenant_id().clone(),
                            review.case.case_id().clone(),
                            review.plan.plan_id().clone(),
                            *review.plan.digest(),
                            retention.decision_id().clone(),
                            *retention.digest(),
                            item,
                            1,
                            retention.evaluated_at_unix_nanos(),
                        )
                        .map_err(|error| worker::Error::RustError(error.code))?;
                        quality_findings_state.push(
                            super::data_quality::prepare_privacy_finding_minimization(
                                db,
                                tenant,
                                target,
                                &attempt,
                                now_nanos(),
                            )
                            .await?,
                        );
                    }
                } else if item.owner_module_id().as_str() == crm_party_relationships::MODULE_ID
                    && item.resource_type() == "crm.party-relationships.party-relationship"
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    if other_open_subject_case(db, tenant, input.case_id, target).await? {
                        report.unresolved.push(unresolved_action(
                            item,
                            "relationship_required_by_open_case",
                        ));
                    } else {
                        let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                            retention.tenant_id().clone(),
                            review.case.case_id().clone(),
                            review.plan.plan_id().clone(),
                            *review.plan.digest(),
                            retention.decision_id().clone(),
                            *retention.digest(),
                            item,
                            1,
                            retention.evaluated_at_unix_nanos(),
                        )
                        .map_err(|error| worker::Error::RustError(error.code))?;
                        let key = format!(
                            "privacy-relationship-{}",
                            digest(
                                "relationship",
                                input.case_id,
                                &json!(item.resource_id().as_str())
                            )
                        );
                        if let Some(state) = party_relationships::prepare_privacy_minimization(
                            db,
                            tenant,
                            target,
                            &attempt,
                            &key,
                            now_nanos(),
                        )
                        .await?
                        {
                            relationships_state.push(state);
                        } else {
                            report
                                .unresolved
                                .push(unresolved_action(item, "relationship_counterparty_hold"));
                        }
                    }
                } else if item.owner_module_id().as_str() == crm_customer_accounts::MODULE_ID
                    && item.resource_type() == "crm.customer-accounts.account"
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    if other_open_subject_case(db, tenant, input.case_id, target).await? {
                        report
                            .unresolved
                            .push(unresolved_action(item, "account_required_by_open_case"));
                    } else {
                        let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                            retention.tenant_id().clone(),
                            review.case.case_id().clone(),
                            review.plan.plan_id().clone(),
                            *review.plan.digest(),
                            retention.decision_id().clone(),
                            *retention.digest(),
                            item,
                            1,
                            retention.evaluated_at_unix_nanos(),
                        )
                        .map_err(|error| worker::Error::RustError(error.code))?;
                        let key = format!(
                            "privacy-account-{}",
                            digest(
                                "account",
                                input.case_id,
                                &json!(item.resource_id().as_str())
                            )
                        );
                        if let Some(state) = accounts::prepare_privacy_minimization(
                            db,
                            tenant,
                            target,
                            &attempt,
                            &key,
                            now_nanos(),
                        )
                        .await?
                        {
                            accounts_state.push(state);
                        } else {
                            report
                                .unresolved
                                .push(unresolved_action(item, "account_shared_business_record"));
                        }
                    }
                } else if item.owner_module_id().as_str() == crm_parties::MODULE_ID
                    && item.resource_type() == "crm.parties.party"
                    && item.resource_id().as_str() == target
                    && item.final_action() == PlannedPrivacyAction::Anonymize
                {
                    if other_open_subject_case(db, tenant, input.case_id, target).await? {
                        report
                            .unresolved
                            .push(unresolved_action(item, "party_required_by_open_case"));
                    } else {
                        let party = parties::stored(db, tenant, target)
                            .await?
                            .ok_or_else(invalid)?;
                        if u64::try_from(party.version()).ok() != Some(item.resource_version())
                            || parties::privacy_minimized(db, tenant, target).await?
                        {
                            return Ok(Err(Failure::domain(
                                "PRIVACY_PARTY_VERSION_CHANGED",
                                ErrorCode::Aborted,
                            )));
                        }
                        let attempt = crm_customer_privacy::PrivacyOwnerActionAttempt::build(
                            retention.tenant_id().clone(),
                            review.case.case_id().clone(),
                            review.plan.plan_id().clone(),
                            *review.plan.digest(),
                            retention.decision_id().clone(),
                            *retention.digest(),
                            item,
                            1,
                            retention.evaluated_at_unix_nanos(),
                        )
                        .map_err(|error| worker::Error::RustError(error.code))?;
                        let key = format!(
                            "privacy-final-party-{}",
                            digest("party", input.case_id, &json!(input.key))
                        );
                        party_state = Some(parties::prepare_privacy_minimization(
                            party,
                            &attempt,
                            &key,
                            now_nanos(),
                        )?);
                    }
                } else if item.owner_module_id().as_str() == crm_contact_points::MODULE_ID
                    && item.resource_type() == "crm.contact-points.contact-point"
                    && item.resource_id().as_str() == review.capture.preview.ownership_contact_id
                    && matches!(
                        item.final_action(),
                        PlannedPrivacyAction::Delete | PlannedPrivacyAction::Anonymize
                    )
                {
                    proof =
                        final_proof_redaction(db, actor, &review, retention, item, &input).await?;
                    if proof.is_none() {
                        report
                            .unresolved
                            .push(unresolved_action(item, "proof_required_by_open_case"));
                    }
                } else {
                    report
                        .unresolved
                        .push(unresolved_action(item, "owner_action_not_connected"));
                }
            }
            // Never remove the only live verification path while an
            // approved destructive action still needs a follow-up case.
            // A fresh case must discover and approve the current versions;
            // it cannot inherit authority from this terminal report.
            if proof.is_some() && !report.unresolved.is_empty() {
                let item = retention
                    .items()
                    .iter()
                    .find(|item| {
                        item.owner_module_id().as_str() == crm_contact_points::MODULE_ID
                            && item.resource_type() == "crm.contact-points.contact-point"
                            && item.resource_id().as_str()
                                == review.capture.preview.ownership_contact_id
                    })
                    .ok_or_else(invalid)?;
                report
                    .unresolved
                    .push(unresolved_action(item, "proof_required_for_followup"));
                proof = None;
            }
            report.proof_erased = proof.is_some();
            report.party_minimized = party_state.is_some();
        }
    }
    report.settled_count = report
        .total_count
        .checked_sub(u32::try_from(report.unresolved.len()).map_err(|_| invalid())?)
        .ok_or_else(invalid)?;
    if !input.accept_partial && !report.unresolved.is_empty() {
        return Ok(Err(Failure::domain(
            "PRIVACY_COMPLETION_PARTIAL_CONFIRMATION_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let prior_state = encode(&review.case)?;
    let mut case = review.case;
    let at = now_nanos();
    let domain_error = |error: PrivacyDomainError| worker::Error::RustError(error.code().into());
    case.begin_execution(case.version(), at)
        .map_err(domain_error)?;
    case.begin_convergence(case.version(), at)
        .map_err(domain_error)?;
    let outcome = if report.unresolved.is_empty() {
        CompletionOutcome::Completed
    } else {
        CompletionOutcome::PartiallyCompleted
    };
    case.complete(case.version(), outcome, at)
        .map_err(domain_error)?;
    let final_state = encode(&case)?;
    let report_state = serde_json::to_string(&report).map_err(|_| invalid())?;
    let quality_inputs_state =
        serde_json::to_string(&quality_inputs_state).map_err(|_| invalid())?;
    let quality_findings_state =
        serde_json::to_string(&quality_findings_state).map_err(|_| invalid())?;
    let import_rows_state = serde_json::to_string(&import_rows_state).map_err(|_| invalid())?;
    let export_rows_state = serde_json::to_string(&export_rows_state).map_err(|_| invalid())?;
    let source_rows_state = serde_json::to_string(&source_rows_state).map_err(|_| invalid())?;
    let enrichment_suggestions_state =
        serde_json::to_string(&enrichment_suggestions_state).map_err(|_| invalid())?;
    let accounts_state = serde_json::to_string(&accounts_state).map_err(|_| invalid())?;
    let relationships_state = serde_json::to_string(&relationships_state).map_err(|_| invalid())?;
    let proof_state = proof
        .as_ref()
        .map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string()));
    let party_state = party_state
        .as_ref()
        .map_or(JsValue::NULL, |value| JsValue::from_str(&value.to_string()));
    let write = bind(
        db,
        "INSERT INTO crm_privacy_case_completions(tenant,case_id,source_version,prior_state,
         final_state,report_state,quality_inputs_state,quality_findings_state,import_rows_state,enrichment_suggestions_state,accounts_state,relationships_state,party_state,proof_state,idem_key,idem_digest,request_id,actor,export_rows_state,source_rows_state)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(input.case_id),
            JsValue::from_str(&input.expected_version.to_string()),
            JsValue::from_str(&prior_state),
            JsValue::from_str(&final_state),
            JsValue::from_str(&report_state),
            JsValue::from_str(&quality_inputs_state),
            JsValue::from_str(&quality_findings_state),
            JsValue::from_str(&import_rows_state),
            JsValue::from_str(&enrichment_suggestions_state),
            JsValue::from_str(&accounts_state),
            JsValue::from_str(&relationships_state),
            party_state,
            proof_state,
            JsValue::from_str(input.key),
            JsValue::from_str(&hash),
            JsValue::from_str(input.trace),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&export_rows_state),
            JsValue::from_str(&source_rows_state),
        ],
    )?
    .run()
    .await;
    if let Err(error) = &write {
        super::diagnostics::privacy_completion_write_failure(input.trace, error);
    }
    let lookup = || finish_replay(db, tenant, &input, &hash);
    match super::d1_write::confirm(
        write,
        lookup(),
        "PRIVACY_COMPLETION_CONFLICT",
        "PRIVACY_COMPLETION_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    match super::d1_write::require_receipt(lookup(), "PRIVACY_COMPLETION_UNCONFIRMED").await {
        Ok(saved) => Ok(saved),
        Err(failure) => Ok(Err(failure)),
    }
}

pub(super) struct ApprovePlanInput<'a> {
    pub(super) case_id: &'a str,
    pub(super) plan_id: &'a str,
    pub(super) plan_digest: &'a [u8],
    pub(super) expected_version: u64,
    pub(super) key: &'a str,
    pub(super) trace: &'a str,
}

async fn replay_plan_approval(
    db: &D1Database,
    actor: &access::Actor,
    input: &ApprovePlanInput<'_>,
    hash: &str,
    plan: &crm_customer_privacy::PrivacyActionPlan,
) -> Result<Option<std::result::Result<Saved, Failure>>> {
    let Some(saved) = replay(db, &actor.tenant, input.key, hash).await? else {
        return Ok(None);
    };
    let saved = match saved {
        Ok(saved) => saved,
        Err(failure) => return Ok(Some(Err(failure))),
    };
    #[derive(Deserialize)]
    struct ApprovalRow {
        retention_state: String,
        case_state: String,
        actor: String,
        request_id: String,
    }
    let row = bind(
        db,
        "SELECT retention_state,case_state,actor,request_id FROM crm_privacy_plan_approvals
         WHERE tenant=? AND case_id=? AND plan_id=? AND idem_key=? AND idem_digest=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.case_id),
            JsValue::from_str(input.plan_id),
            JsValue::from_str(input.key),
            JsValue::from_str(hash),
        ],
    )?
    .first::<ApprovalRow>(None)
    .await?;
    let invalid = || worker::Error::RustError("PRIVACY_APPROVAL_RECEIPT_INVALID".into());
    let row = row.ok_or_else(invalid)?;
    let decision =
        crm_customer_privacy::decode_retention_decision_state(row.retention_state.as_bytes())
            .map_err(|error| worker::Error::RustError(error.code))?;
    if saved.case != decode(&row.case_state)?
        || saved.case.case_id().as_str() != input.case_id
        || saved.case.action_plan_id() != Some(plan.plan_id())
        || input.expected_version.checked_add(1) != Some(saved.case.version())
        || saved.case.status() != PrivacyCaseStatus::Planned
        || saved.case.approval().is_none_or(|approval| {
            approval.approved_by.as_str() != actor.identity
                || approval.approved_at_unix_nanos != decision.evaluated_at_unix_nanos()
        })
        || row.actor != actor.identity
        || saved.original_request_id.as_deref() != Some(row.request_id.as_str())
        || decision.action_plan_id() != plan.plan_id()
        || decision.action_plan_digest() != plan.digest()
    {
        return Err(invalid());
    }
    Ok(Some(Ok(saved)))
}

pub(super) async fn approve_plan(
    db: &D1Database,
    actor: &access::Actor,
    input: ApprovePlanInput<'_>,
) -> Result<std::result::Result<Saved, Failure>> {
    if !(8..=120).contains(&input.key.len()) || input.plan_digest.len() != 32 {
        return Ok(Err(Failure::domain(
            "PRIVACY_APPROVAL_INPUT_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let review = match reviewed_plan(db, actor, input.case_id).await? {
        Ok(review) => review,
        Err(failure) => return Ok(Err(failure)),
    };
    let plan = &review.plan;
    if plan.plan_id().as_str() != input.plan_id || plan.digest().as_slice() != input.plan_digest {
        return Ok(Err(Failure::domain(
            "PRIVACY_APPROVAL_PLAN_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let hash = digest(
        "approve-plan-v1",
        input.case_id,
        &json!([
            input.expected_version,
            input.plan_id,
            input.plan_digest,
            actor.identity
        ]),
    );
    if let Some(saved) = replay_plan_approval(db, actor, &input, &hash, plan).await? {
        return Ok(saved);
    }
    if review.case.version() != input.expected_version {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_VERSION_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    if review.case.status() != PrivacyCaseStatus::AwaitingApproval {
        return Ok(Err(Failure::domain(
            "PRIVACY_CASE_NOT_AWAITING_APPROVAL",
            ErrorCode::FailedPrecondition,
        )));
    }
    let subject = review
        .case
        .subject_binding()
        .ok_or_else(|| worker::Error::RustError("PRIVACY_SUBJECT_UNVERIFIED".into()))?;
    let current = match preview_scope_at_stage(
        db,
        &actor.tenant,
        subject.verified_by.as_str(),
        input.case_id,
        true,
    )
    .await?
    {
        Ok(current) => current,
        Err(failure) => return Ok(Err(failure)),
    };
    let comparison = compare_scope_previews(&review.capture.preview, &current, &review.case)?;
    let snapshot =
        review.capture.discovery.as_ref().ok_or_else(|| {
            worker::Error::RustError("PRIVACY_DISCOVERY_SNAPSHOT_REQUIRED".into())
        })?;
    if comparison.snapshot.as_ref() != Some(snapshot.aggregation()) {
        return Ok(Err(Failure::domain(
            "PRIVACY_DISCOVERY_SCOPE_INCOMPLETE_OR_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let at = now_nanos();
    let retention =
        crm_customer_privacy::PrivacyRetentionDecisionSet::build(plan, &current.active_holds, at)
            .map_err(|error| worker::Error::RustError(error.code().into()))?;
    if retention.items() != review.retention.items() {
        return Ok(Err(Failure::domain(
            "PRIVACY_RETENTION_DECISION_CHANGED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let actor_id = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("PRIVACY_ACTOR_INVALID".into()))?;
    let prior_state = encode(&review.case)?;
    let mut case = review.case;
    case.approve(input.expected_version, actor_id, at)
        .map_err(|error| worker::Error::RustError(error.code().into()))?;
    let case_state = encode(&case)?;
    let retention_state = String::from_utf8(
        crm_customer_privacy::encode_retention_decision_state(&retention)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| worker::Error::RustError("PRIVACY_RETENTION_ENCODING_INVALID".into()))?;
    let result = bind(
        db,
        "INSERT INTO crm_privacy_plan_approvals
         (tenant,case_id,plan_id,source_version,prior_state,case_state,retention_state,idem_key,idem_digest,request_id,actor)
         VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.case_id),
            JsValue::from_str(input.plan_id),
            JsValue::from_str(&input.expected_version.to_string()),
            JsValue::from_str(&prior_state),
            JsValue::from_str(&case_state),
            JsValue::from_str(&retention_state),
            JsValue::from_str(input.key),
            JsValue::from_str(&hash),
            JsValue::from_str(input.trace),
            JsValue::from_str(&actor.identity),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        replay_plan_approval(db, actor, &input, &hash, plan),
        "PRIVACY_CASE_APPROVAL_CONFLICT",
        "PRIVACY_CASE_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    let Some(Ok(mut confirmed)) = replay_plan_approval(db, actor, &input, &hash, plan).await?
    else {
        return Err(worker::Error::RustError(
            "PRIVACY_APPROVAL_RECEIPT_INVALID".into(),
        ));
    };
    if confirmed.case != case {
        return Err(worker::Error::RustError(
            "PRIVACY_APPROVAL_RECEIPT_INVALID".into(),
        ));
    }
    confirmed.replayed = false;
    Ok(Ok(confirmed))
}

pub(super) async fn list_page_typed(
    db: &D1Database,
    tenant: &str,
    after: &str,
    size: usize,
    verified_party: Option<&str>,
) -> Result<(Vec<PrivacyCase>, Option<String>)> {
    let mut query =
        "SELECT id,state FROM crm_privacy_case_records WHERE tenant=? AND id>?".to_owned();
    let mut params = vec![JsValue::from_str(tenant), JsValue::from_str(after)];
    if let Some(party) = verified_party {
        query.push_str(" AND json_extract(state,'$.subject_binding.submitted_party_id')=?");
        params.push(JsValue::from_str(party));
    }
    query.push_str(" ORDER BY id LIMIT ?");
    params.push(JsValue::from_f64((size + 1) as f64));
    let mut rows = bind(db, &query, &params)?
        .all()
        .await?
        .results::<PageRow>()?;
    let next = if rows.len() > size {
        rows.truncate(size);
        rows.last().map(|r| r.id.clone())
    } else {
        None
    };
    let mut cases = Vec::with_capacity(rows.len());
    for row in rows {
        let case = decode(&row.state)?;
        if case.case_id().as_str() != row.id
            || verified_party.is_some_and(|party| {
                case.subject_binding()
                    .is_none_or(|subject| subject.submitted_party_id.as_str() != party)
            })
        {
            return Err(worker::Error::RustError(
                "PRIVACY_CASE_LIST_BINDING_INVALID".into(),
            ));
        }
        cases.push(case);
    }
    Ok((cases, next))
}

// Indefinite original-owner hold based on an explicit staff authority
// reference, not verification of an external order.
use crm_customer_privacy::{
    CustomerDataLegalHold, LegalHoldScope, LegalHoldStatus, decode_legal_hold_state,
    encode_legal_hold_state,
};

pub(super) struct HoldSaved {
    pub(super) hold: CustomerDataLegalHold,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}

fn encode_hold(hold: &CustomerDataLegalHold) -> Result<String> {
    String::from_utf8(
        encode_legal_hold_state(hold).map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| worker::Error::RustError("PRIVACY_HOLD_ENCODING_INVALID".into()))
}

fn decode_hold(state: &str) -> Result<CustomerDataLegalHold> {
    decode_legal_hold_state(state.as_bytes()).map_err(|error| worker::Error::RustError(error.code))
}

pub(super) async fn hold_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_privacy_hold_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}

async fn replay_hold(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
) -> Result<Option<std::result::Result<HoldSaved, Failure>>> {
    hold_receipt(db, tenant, key)
        .await?
        .map(|row| {
            if row.digest != hash {
                return Ok(Err(Failure::domain(
                    "IDEMPOTENCY_CONFLICT",
                    ErrorCode::Aborted,
                )));
            }
            Ok(Ok(HoldSaved {
                hold: decode_hold(&row.state)?,
                replayed: true,
                original_request_id: row.original_request_id,
            }))
        })
        .transpose()
}

#[derive(Deserialize)]
struct HoldRow {
    id: String,
    party_id: String,
    version: u64,
    status: String,
    state: String,
}

impl HoldRow {
    fn decode(&self, tenant: &str) -> Result<CustomerDataLegalHold> {
        let hold = decode_hold(&self.state)?;
        if hold.tenant_id().as_str() != tenant
            || hold.hold_id().as_str() != self.id
            || hold.canonical_party_id().as_str() != self.party_id
            || hold.version() != self.version
            || hold.status().label() != self.status
        {
            return Err(worker::Error::RustError(
                "PRIVACY_HOLD_INDEX_STATE_MISMATCH".into(),
            ));
        }
        Ok(hold)
    }
}

pub(super) async fn stored_hold(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<CustomerDataLegalHold>> {
    let row = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_legal_holds WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<HoldRow>(None)
    .await?;
    row.map(|row| row.decode(tenant)).transpose()
}

pub(super) async fn has_active_legal_hold(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<bool> {
    let row = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_legal_holds WHERE tenant=? AND party_id=? AND status='active' ORDER BY id LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id)],
    )?
    .first::<HoldRow>(None)
    .await?;
    Ok(row.map(|row| row.decode(tenant)).transpose()?.is_some())
}

// One ordered query observes the complete active set, rather than a
// series of independently changing pages. Use the existing retention
// domain bound and fail closed rather than returning truncated evidence.
async fn active_holds_for_preview(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<Vec<CustomerDataLegalHold>> {
    let bound = crm_customer_privacy::RETENTION_DECISION_MAXIMUM_HOLDS;
    let rows = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_legal_holds WHERE tenant=? AND party_id=? AND status='active' ORDER BY id LIMIT ?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(party_id),
            JsValue::from_f64((bound + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<HoldRow>()?;
    if rows.len() > bound {
        return Err(worker::Error::RustError(
            "PRIVACY_HOLD_EVIDENCE_OVER_BOUND".into(),
        ));
    }
    rows.iter().map(|row| row.decode(tenant)).collect()
}

pub(super) fn hold_class_code(class: DataClass) -> &'static str {
    match class {
        DataClass::Public => "public",
        DataClass::Internal => "internal",
        DataClass::Confidential => "confidential",
        DataClass::Restricted => "restricted",
        DataClass::Personal => "personal",
        DataClass::SensitivePersonal => "sensitive_personal",
        DataClass::Biometric => "biometric",
        DataClass::Financial => "financial",
        DataClass::Credential => "credential",
    }
}

pub(super) struct PlaceHoldInput {
    pub(super) id: RecordId,
    pub(super) party_id: RecordId,
    pub(super) authority: RecordId,
    pub(super) reason: String,
    pub(super) scope: LegalHoldScope,
}

pub(super) async fn place_hold(
    db: &D1Database,
    actor: &access::Actor,
    input: PlaceHoldInput,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<HoldSaved, Failure>> {
    let tenant = actor.tenant.as_str();
    // Preserve historical whole-subject receipt digests. Scoped requests
    // use a separate coordinate with the exact selected scope.
    let mut payload = json!([
        input.party_id.as_str(),
        input.authority.as_str(),
        input.reason
    ]);
    let coordinate = match &input.scope {
        LegalHoldScope::AllCustomerData => "place-hold-v1",
        scope => {
            let scope = match scope {
                LegalHoldScope::DataClass(class) => json!(["data_class", hold_class_code(*class)]),
                LegalHoldScope::Owner(owner) => json!(["owner", owner.as_str()]),
                LegalHoldScope::AllCustomerData => unreachable!(),
            };
            payload = json!([payload, scope]);
            "place-hold-scoped-v1"
        }
    };
    let hash = digest(coordinate, input.id.as_str(), &payload);
    if let Some(saved) = replay_hold(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    if !matches!(
        input.reason.as_str(),
        "LEGAL_OBLIGATION" | "DISPUTE_PRESERVATION" | "REGULATORY_REQUEST"
    ) {
        return Ok(Err(Failure::domain(
            "PRIVACY_HOLD_REASON_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    if parties::stored(db, tenant, input.party_id.as_str())
        .await?
        .is_none()
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_HOLD_PARTY_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    }
    if super::identity_resolution::has_active_lineage(db, tenant, input.party_id.as_str()).await? {
        return Ok(Err(Failure::domain(
            "PRIVACY_HOLD_CANONICAL_GENERATION_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let tenant_id = TenantId::try_new(tenant)
        .map_err(|_| worker::Error::RustError("PRIVACY_TENANT_INVALID".into()))?;
    let placed_by = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("PRIVACY_ACTOR_INVALID".into()))?;
    let policy = SchemaVersion::try_new("1.0.0")
        .map_err(|_| worker::Error::RustError("PRIVACY_POLICY_INVALID".into()))?;
    let hold = match CustomerDataLegalHold::place(
        input.id,
        tenant_id,
        input.party_id,
        input.scope,
        input.authority,
        input.reason,
        policy,
        placed_by,
        now_nanos(),
        None,
    ) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code(),
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let state = encode_hold(&hold)?;
    let result = bind(
        db,
        "INSERT INTO crm_privacy_legal_holds(tenant,id,party_id,state,version,status,idem_key,idem_digest,request_id,actor)
         SELECT ?,?,?,?,1,'active',?,?,?,? WHERE NOT EXISTS(
          SELECT 1 FROM crm_identity_merge_records WHERE tenant=? AND status='active' AND (source_party=? OR survivor_party=?))
         ON CONFLICT(tenant,id) DO NOTHING",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(hold.hold_id().as_str()),
            JsValue::from_str(hold.canonical_party_id().as_str()),
            JsValue::from_str(&state),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(tenant),
            JsValue::from_str(hold.canonical_party_id().as_str()),
            JsValue::from_str(hold.canonical_party_id().as_str()),
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        replay_hold(db, tenant, key, &hash),
        "PRIVACY_HOLD_CONFLICT",
        "PRIVACY_HOLD_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(HoldSaved {
        hold,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}

pub(super) async fn release_hold(
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
    expected: u64,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<HoldSaved, Failure>> {
    let tenant = actor.tenant.as_str();
    let hash = digest("release-hold-v1", id, &json!([expected]));
    if let Some(saved) = replay_hold(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    let Some(mut hold) = stored_hold(db, tenant, id).await? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_HOLD_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if hold.version() != expected || hold.status() != LegalHoldStatus::Active {
        return Ok(Err(Failure::domain(
            "PRIVACY_HOLD_VERSION_OR_STATUS_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let released_by = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("PRIVACY_ACTOR_INVALID".into()))?;
    if let Err(error) = hold.release(expected, released_by, now_nanos()) {
        return Ok(Err(Failure::domain(error.code(), ErrorCode::Aborted)));
    }
    let state = encode_hold(&hold)?;
    let result = bind(
        db,
        "UPDATE crm_privacy_legal_holds SET state=?,version=version+1,status='released',
         idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? AND status='active'",
        &[
            JsValue::from_str(&state),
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
        replay_hold(db, tenant, key, &hash),
        "PRIVACY_HOLD_VERSION_OR_STATUS_CONFLICT",
        "PRIVACY_HOLD_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(HoldSaved {
        hold,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}

pub(super) async fn list_holds(
    db: &D1Database,
    tenant: &str,
    party: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<CustomerDataLegalHold>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_legal_holds WHERE tenant=? AND party_id=? AND id>? ORDER BY id LIMIT ?",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(party),
            JsValue::from_str(after),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<HoldRow>()?;
    let next = if rows.len() > size {
        rows.truncate(size);
        rows.last().map(|row| row.id.clone())
    } else {
        None
    };
    let values = rows
        .into_iter()
        .map(|row| row.decode(tenant))
        .collect::<Result<Vec<_>>>()?;
    Ok((values, next))
}

// Only the Communication scope has a connected, existing policy consumer.
// Do not advertise general processing restriction or automatic expiry yet.
use crm_customer_privacy::{
    ProcessingRestriction, RestrictionScope, RestrictionStatus,
    decode_processing_restriction_state, encode_processing_restriction_state,
};

pub(super) struct RestrictionSaved {
    pub(super) restriction: ProcessingRestriction,
    pub(super) replayed: bool,
    pub(super) original_request_id: Option<String>,
}

fn encode_restriction(restriction: &ProcessingRestriction) -> Result<String> {
    String::from_utf8(
        encode_processing_restriction_state(restriction)
            .map_err(|error| worker::Error::RustError(error.code))?,
    )
    .map_err(|_| worker::Error::RustError("PRIVACY_RESTRICTION_ENCODING_INVALID".into()))
}

fn decode_restriction(state: &str) -> Result<ProcessingRestriction> {
    decode_processing_restriction_state(state.as_bytes())
        .map_err(|error| worker::Error::RustError(error.code))
}

pub(super) async fn restriction_receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<Receipt>> {
    bind(
        db,
        "SELECT digest,state,original_request_id FROM crm_privacy_restriction_receipts WHERE tenant=? AND key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Receipt>(None)
    .await
}

async fn replay_restriction(
    db: &D1Database,
    tenant: &str,
    key: &str,
    hash: &str,
) -> Result<Option<std::result::Result<RestrictionSaved, Failure>>> {
    restriction_receipt(db, tenant, key)
        .await?
        .map(|row| {
            if row.digest != hash {
                return Ok(Err(Failure::domain(
                    "IDEMPOTENCY_CONFLICT",
                    ErrorCode::Aborted,
                )));
            }
            Ok(Ok(RestrictionSaved {
                restriction: decode_restriction(&row.state)?,
                replayed: true,
                original_request_id: row.original_request_id,
            }))
        })
        .transpose()
}

#[derive(Deserialize)]
struct RestrictionRow {
    id: String,
    party_id: String,
    version: u64,
    status: String,
    state: String,
}

impl RestrictionRow {
    fn decode(&self, tenant: &str) -> Result<ProcessingRestriction> {
        let restriction = decode_restriction(&self.state)?;
        if restriction.tenant_id().as_str() != tenant
            || restriction.restriction_id().as_str() != self.id
            || restriction.canonical_party_id().as_str() != self.party_id
            || restriction.version() != self.version
            || restriction.status().label() != self.status
            || !matches!(
                restriction.scope(),
                RestrictionScope::Communication | RestrictionScope::ProcessingAndCommunication
            )
            || restriction.expires_at_unix_nanos().is_some()
        {
            return Err(worker::Error::RustError(
                "PRIVACY_RESTRICTION_INDEX_STATE_MISMATCH".into(),
            ));
        }
        Ok(restriction)
    }
}

pub(super) async fn stored_restriction(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<ProcessingRestriction>> {
    let row = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_communication_restrictions WHERE tenant=? AND id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id)],
    )?
    .first::<RestrictionRow>(None)
    .await?;
    row.map(|row| row.decode(tenant)).transpose()
}

pub(super) async fn active_communication_restriction(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<Option<String>> {
    let row = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_communication_restrictions WHERE tenant=? AND party_id=? AND status='active' ORDER BY id LIMIT 1",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id)],
    )?
    .first::<RestrictionRow>(None)
    .await?;
    row.map(|row| {
        let restriction = row.decode(tenant)?;
        if !restriction.is_active_at(now_nanos()) {
            return Err(worker::Error::RustError(
                "PRIVACY_RESTRICTION_ACTIVE_STATE_INVALID".into(),
            ));
        }
        Ok(restriction.restriction_id().as_str().to_owned())
    })
    .transpose()
}

/// The same original directive is checked by processing owners. Do not
/// treat a communication-only preference as a processing prohibition.
pub(super) async fn active_processing_restriction(
    db: &D1Database,
    tenant: &str,
    party_id: &str,
) -> Result<bool> {
    let rows = bind(
        db,
        "SELECT id,party_id,version,status,state FROM crm_privacy_communication_restrictions
         WHERE tenant=? AND party_id=? AND status='active' ORDER BY id",
        &[JsValue::from_str(tenant), JsValue::from_str(party_id)],
    )?
    .all()
    .await?
    .results::<RestrictionRow>()?;
    let mut blocked = false;
    for row in rows {
        let restriction = row.decode(tenant)?;
        if !restriction.is_active_at(now_nanos()) {
            return Err(worker::Error::RustError(
                "PRIVACY_RESTRICTION_ACTIVE_STATE_INVALID".into(),
            ));
        }
        blocked |= restriction.scope() == RestrictionScope::ProcessingAndCommunication;
    }
    Ok(blocked)
}

pub(super) enum RestrictionTarget {
    Party(RecordId),
    VerifiedCase {
        case_id: RecordId,
        expected_version: u64,
    },
    ApprovedPlan {
        case_id: RecordId,
        expected_version: u64,
        plan_id: RecordId,
        plan_digest: [u8; 32],
    },
}

pub(super) struct PlaceRestrictionInput {
    pub(super) id: RecordId,
    pub(super) target: RestrictionTarget,
    pub(super) scope: RestrictionScope,
}

pub(super) async fn place_restriction(
    db: &D1Database,
    actor: &access::Actor,
    input: PlaceRestrictionInput,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<RestrictionSaved, Failure>> {
    let tenant = actor.tenant.as_str();
    let combined = input.scope == RestrictionScope::ProcessingAndCommunication;
    if input.scope == RestrictionScope::Processing
        || (combined && !matches!(&input.target, RestrictionTarget::ApprovedPlan { .. }))
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_PROCESSING_RESTRICTION_APPROVED_PLAN_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let hash = match &input.target {
        RestrictionTarget::Party(party_id) => digest(
            "place-restriction-v1",
            input.id.as_str(),
            &json!([party_id.as_str(), "communication"]),
        ),
        RestrictionTarget::VerifiedCase {
            case_id,
            expected_version,
        } => digest(
            "place-restriction-for-case-v1",
            input.id.as_str(),
            &json!([case_id.as_str(), expected_version, "communication"]),
        ),
        RestrictionTarget::ApprovedPlan {
            case_id,
            expected_version,
            plan_id,
            plan_digest,
        } => digest(
            if combined {
                "place-combined-restriction-for-approved-plan-v1"
            } else {
                "place-restriction-for-approved-plan-v1"
            },
            input.id.as_str(),
            &json!([
                case_id.as_str(),
                expected_version,
                plan_id.as_str(),
                plan_digest,
                actor.identity
            ]),
        ),
    };
    // An approved-plan effect has its own live authorization and cannot
    // be recovered by possessing the idempotency key alone.
    let approved_review = if let RestrictionTarget::ApprovedPlan {
        case_id,
        expected_version,
        plan_id,
        plan_digest,
    } = &input.target
    {
        let review = match reviewed_plan(db, actor, case_id.as_str()).await? {
            Ok(review) => review,
            Err(failure) => return Ok(Err(failure)),
        };
        if review.case.version() != *expected_version
            || review.plan.plan_id() != plan_id
            || review.plan.digest() != plan_digest
        {
            return Ok(Err(Failure::domain(
                "PRIVACY_APPROVED_RESTRICTION_CONFLICT",
                ErrorCode::Aborted,
            )));
        }
        let Some(retention) = review.approved_retention.as_ref() else {
            return Ok(Err(Failure::domain(
                "PRIVACY_APPROVED_RESTRICTION_REQUIRED",
                ErrorCode::FailedPrecondition,
            )));
        };
        // Subject-level deny protects future communications even when no
        // provider conversation exists. Require the exact original Party
        // in the approved restriction plan; never claim an item-level effect.
        if review.case.kind() != PrivacyCaseKind::RestrictProcessing
            || !retention.items().iter().any(|item| {
                item.owner_module_id().as_str() == crm_parties::MODULE_ID
                    && item.resource_type() == "crm.parties.party"
                    && item.resource_id() == retention.canonical_party_id()
                    && item.final_action()
                        == crm_customer_privacy::PlannedPrivacyAction::RestrictOnly
            })
        {
            return Ok(Err(Failure::domain(
                "PRIVACY_APPROVED_RESTRICTION_NOT_APPLICABLE",
                ErrorCode::FailedPrecondition,
            )));
        }
        Some(review)
    } else {
        None
    };
    if let Some(saved) = replay_restriction(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    let (party_id, case_id, case_version, plan_id) = match input.target {
        RestrictionTarget::Party(party_id) => (party_id, None, None, None),
        RestrictionTarget::VerifiedCase {
            case_id,
            expected_version,
        } => {
            let Some(case) = stored(db, tenant, case_id.as_str()).await? else {
                return Ok(Err(Failure::domain(
                    "PRIVACY_CASE_NOT_FOUND",
                    ErrorCode::NotFound,
                )));
            };
            let party_id = match case.communication_restriction_subject(expected_version) {
                Ok(party) => party.clone(),
                Err(error) => {
                    let code = match error {
                        PrivacyDomainError::VersionConflict { .. } => ErrorCode::Aborted,
                        _ => ErrorCode::FailedPrecondition,
                    };
                    return Ok(Err(Failure::domain(error.code(), code)));
                }
            };
            (party_id, Some(case_id), Some(expected_version), None)
        }
        RestrictionTarget::ApprovedPlan {
            case_id,
            expected_version,
            plan_id,
            ..
        } => {
            let review = approved_review.ok_or_else(|| {
                worker::Error::RustError("PRIVACY_APPROVED_RESTRICTION_REQUIRED".into())
            })?;
            let subject = review
                .case
                .subject_binding()
                .ok_or_else(|| worker::Error::RustError("PRIVACY_SUBJECT_UNVERIFIED".into()))?;
            let current = match preview_scope_at_stage(
                db,
                tenant,
                subject.verified_by.as_str(),
                case_id.as_str(),
                true,
            )
            .await?
            {
                Ok(current) => current,
                Err(failure) => return Ok(Err(failure)),
            };
            let comparison =
                compare_scope_previews(&review.capture.preview, &current, &review.case)?;
            if comparison.snapshot.as_ref()
                != review
                    .capture
                    .discovery
                    .as_ref()
                    .map(|snapshot| snapshot.aggregation())
            {
                return Ok(Err(Failure::domain(
                    "PRIVACY_DISCOVERY_SCOPE_INCOMPLETE_OR_CHANGED",
                    ErrorCode::FailedPrecondition,
                )));
            }
            let retention = crm_customer_privacy::PrivacyRetentionDecisionSet::build(
                &review.plan,
                &current.active_holds,
                now_nanos(),
            )
            .map_err(|error| worker::Error::RustError(error.code().into()))?;
            if review
                .approved_retention
                .as_ref()
                .is_none_or(|approved| approved.items() != retention.items())
            {
                return Ok(Err(Failure::domain(
                    "PRIVACY_RETENTION_DECISION_CHANGED",
                    ErrorCode::FailedPrecondition,
                )));
            }
            (
                subject.canonical_party_id.clone(),
                Some(case_id),
                Some(expected_version),
                Some(plan_id),
            )
        }
    };
    if parties::stored(db, tenant, party_id.as_str())
        .await?
        .is_none()
    {
        return Ok(Err(Failure::domain(
            "PRIVACY_RESTRICTION_PARTY_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    }
    if super::identity_resolution::has_active_lineage(db, tenant, party_id.as_str()).await? {
        return Ok(Err(Failure::domain(
            "PRIVACY_RESTRICTION_CANONICAL_GENERATION_REQUIRED",
            ErrorCode::FailedPrecondition,
        )));
    }
    let tenant_id = TenantId::try_new(tenant)
        .map_err(|_| worker::Error::RustError("PRIVACY_TENANT_INVALID".into()))?;
    let placed_by = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("PRIVACY_ACTOR_INVALID".into()))?;
    let policy = SchemaVersion::try_new("1.0.0")
        .map_err(|_| worker::Error::RustError("PRIVACY_POLICY_INVALID".into()))?;
    let now = now_nanos();
    let restriction = match ProcessingRestriction::place(
        input.id,
        tenant_id,
        party_id,
        input.scope,
        policy,
        placed_by,
        now,
        now,
        None,
    ) {
        Ok(value) => value,
        Err(error) => {
            return Ok(Err(Failure::domain(
                error.code(),
                ErrorCode::InvalidArgument,
            )));
        }
    };
    let state = encode_restriction(&restriction)?;
    let case_value = case_id
        .as_ref()
        .map_or(JsValue::NULL, |id| JsValue::from_str(id.as_str()));
    let version_value = case_version.map_or(JsValue::NULL, |version| {
        JsValue::from_str(&version.to_string())
    });
    let plan_value = plan_id
        .as_ref()
        .map_or(JsValue::NULL, |id| JsValue::from_str(id.as_str()));
    let result = bind(
        db,
        "INSERT INTO crm_privacy_communication_restrictions(tenant,id,party_id,state,version,status,idem_key,idem_digest,request_id,actor,privacy_case_id,privacy_case_version,approved_plan_id)
         SELECT ?,?,?,?,1,'active',?,?,?,?,?,?,? WHERE NOT EXISTS(
          SELECT 1 FROM crm_identity_merge_records WHERE tenant=? AND status='active' AND (source_party=? OR survivor_party=?))
         AND (? IS NULL OR (EXISTS(SELECT 1 FROM crm_privacy_case_records WHERE tenant=? AND id=? AND version=?)
          AND NOT EXISTS(SELECT 1 FROM crm_privacy_communication_restrictions WHERE tenant=? AND privacy_case_id=? AND status='active')))
         ON CONFLICT(tenant,id) DO NOTHING",
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(restriction.restriction_id().as_str()),
            JsValue::from_str(restriction.canonical_party_id().as_str()),
            JsValue::from_str(&state),
            JsValue::from_str(key),
            JsValue::from_str(&hash),
            JsValue::from_str(trace),
            JsValue::from_str(&actor.identity),
            case_value.clone(),
            version_value.clone(),
            plan_value,
            JsValue::from_str(tenant),
            JsValue::from_str(restriction.canonical_party_id().as_str()),
            JsValue::from_str(restriction.canonical_party_id().as_str()),
            case_value.clone(),
            JsValue::from_str(tenant),
            case_value.clone(),
            version_value,
            JsValue::from_str(tenant),
            case_value,
        ],
    )?
    .run()
    .await;
    match super::d1_write::confirm(
        result,
        replay_restriction(db, tenant, key, &hash),
        "PRIVACY_RESTRICTION_CONFLICT",
        "PRIVACY_RESTRICTION_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(RestrictionSaved {
        restriction,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}

pub(super) async fn release_restriction(
    db: &D1Database,
    actor: &access::Actor,
    id: &str,
    expected: u64,
    key: &str,
    trace: &str,
) -> Result<std::result::Result<RestrictionSaved, Failure>> {
    let tenant = actor.tenant.as_str();
    let hash = digest("release-restriction-v1", id, &json!([expected]));
    if let Some(saved) = replay_restriction(db, tenant, key, &hash).await? {
        return Ok(saved);
    }
    let Some(mut restriction) = stored_restriction(db, tenant, id).await? else {
        return Ok(Err(Failure::domain(
            "PRIVACY_RESTRICTION_NOT_FOUND",
            ErrorCode::NotFound,
        )));
    };
    if restriction.version() != expected || restriction.status() != RestrictionStatus::Active {
        return Ok(Err(Failure::domain(
            "PRIVACY_RESTRICTION_VERSION_OR_STATUS_CONFLICT",
            ErrorCode::Aborted,
        )));
    }
    let released_by = ActorId::try_new(actor.identity.clone())
        .map_err(|_| worker::Error::RustError("PRIVACY_ACTOR_INVALID".into()))?;
    if let Err(error) = restriction.release(expected, released_by, now_nanos()) {
        return Ok(Err(Failure::domain(error.code(), ErrorCode::Aborted)));
    }
    let state = encode_restriction(&restriction)?;
    let result = bind(
        db,
        "UPDATE crm_privacy_communication_restrictions SET state=?,version=version+1,status='released',
         idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=? AND status='active'",
        &[
            JsValue::from_str(&state),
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
        replay_restriction(db, tenant, key, &hash),
        "PRIVACY_RESTRICTION_VERSION_OR_STATUS_CONFLICT",
        "PRIVACY_RESTRICTION_WRITE_UNCONFIRMED",
    )
    .await
    {
        Ok(super::d1_write::Confirmation::Applied) => {}
        Ok(super::d1_write::Confirmation::Replayed(saved)) => return Ok(saved),
        Err(failure) => return Ok(Err(Failure::Write(failure))),
    }
    Ok(Ok(RestrictionSaved {
        restriction,
        replayed: false,
        original_request_id: Some(trace.to_owned()),
    }))
}

pub(super) async fn list_restrictions(
    db: &D1Database,
    tenant: &str,
    target: &str,
    by_case: bool,
    after: &str,
    size: usize,
) -> Result<(Vec<ProcessingRestriction>, Option<String>)> {
    let sql = if by_case {
        "SELECT id,party_id,version,status,state FROM crm_privacy_communication_restrictions WHERE tenant=? AND privacy_case_id=? AND id>? ORDER BY id LIMIT ?"
    } else {
        "SELECT id,party_id,version,status,state FROM crm_privacy_communication_restrictions WHERE tenant=? AND party_id=? AND id>? ORDER BY id LIMIT ?"
    };
    let mut rows = bind(
        db,
        sql,
        &[
            JsValue::from_str(tenant),
            JsValue::from_str(target),
            JsValue::from_str(after),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<RestrictionRow>()?;
    let next = if rows.len() > size {
        rows.truncate(size);
        rows.last().map(|row| row.id.clone())
    } else {
        None
    };
    let values = rows
        .into_iter()
        .map(|row| row.decode(tenant))
        .collect::<Result<Vec<_>>>()?;
    Ok((values, next))
}
