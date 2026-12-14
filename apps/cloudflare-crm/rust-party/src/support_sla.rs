//! SLA persistence adapter for the existing Support case owner.
use super::{
    access_members, access_teams, bind,
    d1_write::{self, Confirmation, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    now_nanos,
    support_cases::{self, Case, Context, Saved},
};
use crm_module_sdk::ErrorCategory;
use crm_support::{
    CaseStatus, Priority,
    sla::{BusinessCalendar, CALCULATION_VERSION, SlaClock, SlaError, SlaPolicy, SlaSnapshot},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1Result, Result, d1::D1PreparedStatement};

const UNCONFIRMED: &str = "SUPPORT_SLA_COMMIT_UNCONFIRMED";
const CALENDAR_JSON: &str = "json_object('id',id,'version',version,'active',json(CASE WHEN active=1 THEN 'true' ELSE 'false' END),'timezone',timezone,'calculation_version',calculation_version,'weekly',json(weekly),'exceptions',json(exceptions))";
const POLICY_JSON: &str = "json_patch(json_object('id',id,'version',version,'active',json(CASE WHEN active=1 THEN 'true' ELSE 'false' END),'queue_id',queue_id,'priority',priority,'calendar_id',calendar_id,'calendar_version',calendar_version,'first_response_seconds',first_response_seconds,'resolution_seconds',resolution_seconds),CASE WHEN contractual_only=1 THEN '{\"contractual_only\":true}' ELSE '{}' END)";

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct CalendarRevision {
    #[serde(flatten)]
    pub calendar: BusinessCalendar,
    pub calculation_version: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct PolicyRevision {
    pub id: String,
    pub version: i64,
    pub active: bool,
    pub queue_id: String,
    pub priority: Priority,
    pub calendar_id: String,
    pub calendar_version: i64,
    pub first_response_seconds: i64,
    pub resolution_seconds: i64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub contractual_only: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct StoredSnapshot {
    pub case_id: String,
    pub version: i64,
    pub case_version: i64,
    pub evaluated_at: i64,
    pub snapshot: SlaSnapshot,
}

#[derive(Deserialize)]
pub(super) struct Event {
    pub kind: String,
    pub reason: String,
    pub actor: String,
    pub request_id: String,
    pub occurred_at: i64,
    pub snapshot: String,
}

#[derive(Deserialize)]
struct JsonRow {
    state: String,
}

#[derive(Deserialize)]
struct Receipt {
    digest: String,
    resource_kind: String,
    resource_id: String,
    version: i64,
    state: String,
    original_request_id: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    text(&value.to_string())
}
fn optional(value: Option<&str>) -> JsValue {
    value.map(text).unwrap_or(JsValue::NULL)
}
fn optional_number(value: Option<i64>) -> JsValue {
    value.map(number).unwrap_or(JsValue::NULL)
}
fn json<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| worker::Error::RustError(e.to_string()))
}
fn decode<T: DeserializeOwned>(raw: &str) -> Result<T> {
    serde_json::from_str(raw).map_err(|e| worker::Error::RustError(e.to_string()))
}
fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}
fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}
fn missing(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::NotFound)
}
pub(super) fn domain(e: SlaError) -> MutationFailure {
    match e {
        SlaError::InvalidTransition => conflict("SUPPORT_SLA_TRANSITION_INVALID"),
        SlaError::InvalidCalendar => invalid("SUPPORT_CALENDAR_INVALID"),
        SlaError::InvalidTimezone => invalid("SUPPORT_TIMEZONE_INVALID"),
        SlaError::InvalidPolicy => invalid("SUPPORT_SLA_POLICY_INVALID"),
        SlaError::InvalidTime => invalid("SUPPORT_SLA_TIME_INVALID"),
        SlaError::HorizonExceeded => invalid("SUPPORT_SLA_HORIZON_EXCEEDED"),
    }
}
fn uncertain(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}
fn digest(ctx: &Context<'_>, command: impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(&(ctx.actor, command))
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn now() -> i64 {
    now_nanos() / 1_000_000_000
}
fn next(expected: i64) -> WriteResult<i64> {
    if expected < 0 {
        return Err(invalid("SUPPORT_SLA_VERSION_INVALID"));
    }
    expected
        .checked_add(1)
        .ok_or_else(|| conflict("SUPPORT_SLA_VERSION_EXHAUSTED"))
}
async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_support_sla_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)])?.first(None).await
}
async fn case_prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_support_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)])?.first(None).await
}
fn saved<T: DeserializeOwned>(
    receipt: Receipt,
    fingerprint: &str,
    ctx: &Context<'_>,
) -> WriteResult<Saved<T>> {
    if receipt.digest != fingerprint {
        return Err(conflict("SUPPORT_IDEMPOTENCY_CONFLICT"));
    }
    let record = serde_json::from_str(&receipt.state)
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok(Saved {
        record,
        replayed: receipt.original_request_id != ctx.request_id,
        original_request_id: receipt.original_request_id,
    })
}
async fn replay<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
) -> WriteResult<Option<Saved<T>>> {
    match prior(ctx).await {
        Ok(Some(receipt)) => return saved(receipt, fingerprint, ctx).map(Some),
        Ok(None) => (),
        Err(_) => return Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
    match case_prior(ctx).await {
        Ok(Some(_)) => match prior(ctx).await {
            Ok(Some(receipt)) => saved(receipt, fingerprint, ctx).map(Some),
            Ok(None) => Err(conflict("SUPPORT_IDEMPOTENCY_CONFLICT")),
            Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
        },
        Ok(None) => Ok(None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}
async fn finish<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
    write: Result<D1Result>,
) -> WriteResult<Saved<T>> {
    match d1_write::confirm(write, prior(ctx), "SUPPORT_SLA_WRITE_CONFLICT", UNCONFIRMED).await? {
        Confirmation::Applied => prior(ctx)
            .await
            .map_err(|_| uncertain(ReceiptUncertainty::ReadFailed))?
            .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound))
            .and_then(|row| saved(row, fingerprint, ctx)),
        Confirmation::Replayed(row) => saved(row, fingerprint, ctx),
    }
}
pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    key: &str,
    kind: &str,
    id: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_support_sla_receipts WHERE tenant=? AND key=?",
        &[text(tenant), text(key)])?.first::<Receipt>(None).await?;
    Ok(row
        .filter(|r| r.resource_kind == kind && r.resource_id == id)
        .map(|r| (r.version, r.original_request_id)))
}

async fn one<T: DeserializeOwned>(
    db: &D1Database,
    query: &str,
    values: &[JsValue],
) -> Result<Option<T>> {
    bind(db, query, values)?
        .first::<JsonRow>(None)
        .await?
        .map(|r| decode(&r.state))
        .transpose()
}
async fn many<T: DeserializeOwned>(
    db: &D1Database,
    query: &str,
    values: &[JsValue],
) -> Result<Vec<T>> {
    bind(db, query, values)?
        .all()
        .await?
        .results::<JsonRow>()?
        .into_iter()
        .map(|r| decode(&r.state))
        .collect()
}

pub(super) async fn get_calendar(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: Option<i64>,
) -> Result<Option<CalendarRevision>> {
    one(db, &format!("SELECT {CALENDAR_JSON} AS state FROM crm_support_calendar_versions WHERE tenant=?1 AND id=?2 AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1"),
        &[text(tenant), text(id), optional_number(version)]).await
}
pub(super) async fn get_policy(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: Option<i64>,
) -> Result<Option<PolicyRevision>> {
    one(db, &format!("SELECT {POLICY_JSON} AS state FROM crm_support_sla_policy_versions WHERE tenant=?1 AND id=?2 AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1"),
        &[text(tenant), text(id), optional_number(version)]).await
}
pub(super) async fn list_calendars(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<CalendarRevision>, Option<String>)> {
    let mut rows: Vec<CalendarRevision> = many(db, &format!("SELECT {CALENDAR_JSON} AS state FROM crm_support_calendars_current WHERE tenant=? AND id>? ORDER BY id LIMIT ?"),
        &[text(tenant), text(cursor), number((size + 1) as i64)]).await?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.calendar.id.clone())
    } else {
        None
    };
    Ok((rows, next))
}
pub(super) async fn list_policies(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<PolicyRevision>, Option<String>)> {
    let mut rows: Vec<PolicyRevision> = many(db, &format!("SELECT {POLICY_JSON} AS state FROM crm_support_sla_policies_current WHERE tenant=? AND id>? ORDER BY id LIMIT ?"),
        &[text(tenant), text(cursor), number((size + 1) as i64)]).await?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.id.clone())
    } else {
        None
    };
    Ok((rows, next))
}

pub(super) async fn save_calendar(
    ctx: &Context<'_>,
    mut calendar: BusinessCalendar,
    expected: i64,
) -> Result<WriteResult<Saved<CalendarRevision>>> {
    let fingerprint = digest(ctx, ("save_calendar", expected, &calendar))?;
    match replay(ctx, &fingerprint).await {
        Ok(Some(value)) => return Ok(Ok(value)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    calendar.version = match next(expected) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e)),
    };
    if let Err(e) = calendar.validate() {
        return Ok(Err(domain(e)));
    }
    let current = get_calendar(ctx.db, ctx.tenant, &calendar.id, None).await?;
    if current.map_or(0, |c| c.calendar.version) != expected {
        return Ok(Err(conflict("SUPPORT_CALENDAR_VERSION_CONFLICT")));
    }
    let write = bind(ctx.db,
        "INSERT INTO crm_support_calendar_versions(tenant,id,version,active,timezone,calculation_version,weekly,exceptions,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13 WHERE COALESCE((SELECT MAX(version) FROM crm_support_calendar_versions WHERE tenant=?1 AND id=?2),0)=CAST(?14 AS INTEGER)",
        &[text(ctx.tenant), text(&calendar.id), number(calendar.version), number(i64::from(calendar.active)), text(&calendar.timezone), text(CALCULATION_VERSION), text(&json(&calendar.weekly)?), text(&json(&calendar.exceptions)?), text(ctx.actor), number(now()), text(ctx.key), text(&fingerprint), text(ctx.request_id), number(expected)])?.run().await;
    Ok(finish(ctx, &fingerprint, write).await)
}

pub(super) fn domain_policy(
    revision: &PolicyRevision,
    calendar: CalendarRevision,
) -> WriteResult<SlaPolicy> {
    if !revision.active
        || !calendar.calendar.active
        || calendar.calculation_version != CALCULATION_VERSION
    {
        return Err(invalid("SUPPORT_SLA_CALENDAR_INACTIVE_OR_UNSUPPORTED"));
    }
    let policy = SlaPolicy {
        id: revision.id.clone(),
        version: revision.version,
        queue_id: revision.queue_id.clone(),
        priority: revision.priority,
        calendar: calendar.calendar,
        first_response_seconds: revision.first_response_seconds,
        resolution_seconds: revision.resolution_seconds,
        contractual_only: revision.contractual_only,
    };
    policy.validate().map_err(domain)?;
    Ok(policy)
}

/// Validate exact immutable policy and calendar revisions by their original
/// Support owner. Do not query another owner's table directly or rebind latest.
pub(super) async fn validate_service_terms(
    db: &D1Database,
    tenant: &str,
    terms: &crm_catalog::service_terms::ServiceTerms,
) -> WriteResult<()> {
    use crm_catalog::service_terms::TermOverride;

    terms
        .validate()
        .map_err(|error| MutationFailure::Rejected(Box::new(error)))?;
    if let TermOverride::Defined(sla) = &terms.sla {
        for (reference, priority) in [
            (&sla.low, Priority::Low),
            (&sla.normal, Priority::Normal),
            (&sla.high, Priority::High),
            (&sla.urgent, Priority::Urgent),
        ] {
            let policy = get_policy(db, tenant, &reference.policy_id, Some(reference.version))
                .await
                .map_err(|_| MutationFailure::CommitUnconfirmed {
                    code: "SUPPORT_SLA_REFERENCE_READ_FAILED",
                    reason: ReceiptUncertainty::ReadFailed,
                })?
                .ok_or_else(|| missing("CONTRACTS_SERVICE_POLICY_NOT_FOUND"))?;
            if policy.priority != priority {
                return Err(invalid("CONTRACTS_SERVICE_POLICY_PRIORITY_MISMATCH"));
            }
            if !policy.contractual_only {
                return Err(invalid("CONTRACTS_SERVICE_POLICY_SCOPE_MISMATCH"));
            }
            let calendar = get_calendar(
                db,
                tenant,
                &policy.calendar_id,
                Some(policy.calendar_version),
            )
            .await
            .map_err(|_| MutationFailure::CommitUnconfirmed {
                code: "SUPPORT_SLA_REFERENCE_READ_FAILED",
                reason: ReceiptUncertainty::ReadFailed,
            })?
            .ok_or_else(|| missing("CONTRACTS_SERVICE_CALENDAR_NOT_FOUND"))?;
            domain_policy(&policy, calendar)?;
        }
    }
    Ok(())
}

pub(super) async fn save_policy(
    ctx: &Context<'_>,
    mut revision: PolicyRevision,
    expected: i64,
) -> Result<WriteResult<Saved<PolicyRevision>>> {
    let fingerprint = digest(ctx, ("save_policy", expected, &revision))?;
    match replay(ctx, &fingerprint).await {
        Ok(Some(value)) => return Ok(Ok(value)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    revision.version = match next(expected) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e)),
    };
    if revision.first_response_seconds <= 0
        || revision.resolution_seconds < revision.first_response_seconds
    {
        return Ok(Err(invalid("SUPPORT_SLA_POLICY_INVALID")));
    }
    let current = get_policy(ctx.db, ctx.tenant, &revision.id, None).await?;
    if current.as_ref().map_or(0, |p| p.version) != expected {
        return Ok(Err(conflict("SUPPORT_SLA_POLICY_VERSION_CONFLICT")));
    }
    if current.as_ref().is_some_and(|p| {
        p.queue_id != revision.queue_id
            || p.priority != revision.priority
            || p.contractual_only != revision.contractual_only
    }) {
        return Ok(Err(invalid("SUPPORT_SLA_POLICY_SCOPE_IMMUTABLE")));
    }
    let Some(queue) = support_cases::get_queue(ctx.db, ctx.tenant, &revision.queue_id).await?
    else {
        return Ok(Err(missing("SUPPORT_QUEUE_NOT_FOUND")));
    };
    let Some(calendar) = get_calendar(
        ctx.db,
        ctx.tenant,
        &revision.calendar_id,
        Some(revision.calendar_version),
    )
    .await?
    else {
        return Ok(Err(missing("SUPPORT_CALENDAR_NOT_FOUND")));
    };
    if revision.active {
        if queue.active != 1
            || get_calendar(ctx.db, ctx.tenant, &revision.calendar_id, None)
                .await?
                .is_none_or(|c| {
                    c.calendar.version != revision.calendar_version || !c.calendar.active
                })
        {
            return Ok(Err(invalid("SUPPORT_SLA_CALENDAR_OR_QUEUE_INACTIVE")));
        }
        if let Err(e) = domain_policy(&revision, calendar) {
            return Ok(Err(e));
        }
    }
    if !revision.contractual_only {
        let scope: Option<JsonRow> = bind(ctx.db, "SELECT id AS state FROM crm_support_sla_policies_current WHERE tenant=? AND queue_id=? AND priority=? AND id<>? AND contractual_only=0 LIMIT 1",
            &[text(ctx.tenant), text(&revision.queue_id), text(support_cases::priority(revision.priority)), text(&revision.id)])?.first(None).await?;
        if scope.is_some() {
            return Ok(Err(conflict("SUPPORT_SLA_POLICY_SCOPE_EXISTS")));
        }
    }
    let write = bind(ctx.db,
        "INSERT INTO crm_support_sla_policy_versions(tenant,id,version,active,queue_id,priority,calendar_id,calendar_version,first_response_seconds,resolution_seconds,actor,occurred_at,idem_key,idem_digest,request_id,contractual_only) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16 WHERE COALESCE((SELECT MAX(version) FROM crm_support_sla_policy_versions WHERE tenant=?1 AND id=?2),0)=CAST(?17 AS INTEGER)",
        &[text(ctx.tenant), text(&revision.id), number(revision.version), number(i64::from(revision.active)), text(&revision.queue_id), text(support_cases::priority(revision.priority)), text(&revision.calendar_id), number(revision.calendar_version), number(revision.first_response_seconds), number(revision.resolution_seconds), text(ctx.actor), number(now()), text(ctx.key), text(&fingerprint), text(ctx.request_id), number(i64::from(revision.contractual_only)), number(expected)])?.run().await;
    Ok(finish(ctx, &fingerprint, write).await)
}

async fn active_policy(ctx: &Context<'_>, case: &Case) -> Result<WriteResult<Option<SlaPolicy>>> {
    let policy: Option<PolicyRevision> = one(ctx.db, &format!("SELECT {POLICY_JSON} AS state FROM crm_support_sla_policies_current WHERE tenant=? AND queue_id=? AND priority=? AND active=1 AND contractual_only=0"),
        &[text(ctx.tenant), text(&case.queue_id), text(support_cases::priority(case.priority))]).await?;
    let Some(policy) = policy else {
        return Ok(Ok(None));
    };
    let Some(calendar) = get_calendar(ctx.db, ctx.tenant, &policy.calendar_id, None).await? else {
        return Ok(Err(missing("SUPPORT_CALENDAR_NOT_FOUND")));
    };
    if calendar.calendar.version != policy.calendar_version {
        return Ok(Err(conflict("SUPPORT_SLA_CALENDAR_VERSION_STALE")));
    }
    Ok(domain_policy(&policy, calendar).map(Some))
}

/// Use only the immutable, owner-resolved policy reference for this Case.
async fn case_policy(ctx: &Context<'_>, case: &Case) -> Result<WriteResult<Option<SlaPolicy>>> {
    let Some(sla) = case
        .commercial_scope
        .as_ref()
        .and_then(|scope| scope.sla.as_ref())
    else {
        return active_policy(ctx, case).await;
    };
    let reference = match case.priority {
        Priority::Low => &sla.low,
        Priority::Normal => &sla.normal,
        Priority::High => &sla.high,
        Priority::Urgent => &sla.urgent,
    };
    let Some(policy) = get_policy(
        ctx.db,
        ctx.tenant,
        &reference.policy_id,
        Some(reference.version),
    )
    .await?
    else {
        return Ok(Err(missing("SUPPORT_CONTRACTUAL_POLICY_NOT_FOUND")));
    };
    if !policy.contractual_only || policy.priority != case.priority {
        return Ok(Err(conflict("SUPPORT_CONTRACTUAL_POLICY_SCOPE_MISMATCH")));
    }
    let Some(calendar) = get_calendar(
        ctx.db,
        ctx.tenant,
        &policy.calendar_id,
        Some(policy.calendar_version),
    )
    .await?
    else {
        return Ok(Err(missing("SUPPORT_CALENDAR_NOT_FOUND")));
    };
    Ok(domain_policy(&policy, calendar).map(Some))
}

pub(super) async fn get_case_sla(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<StoredSnapshot>> {
    one(
        db,
        "SELECT snapshot AS state FROM crm_support_case_sla_current WHERE tenant=? AND case_id=?",
        &[text(tenant), text(id)],
    )
    .await
}
pub(super) async fn list_events(
    db: &D1Database,
    tenant: &str,
    id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<Event>, Option<String>)> {
    let mut rows = bind(db, "SELECT kind,reason,actor,request_id,occurred_at,snapshot FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND version>CAST(? AS INTEGER) ORDER BY version LIMIT ?",
        &[text(tenant), text(id), number(cursor), number((size + 1) as i64)])?.all().await?.results::<Event>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last()
            .map(|r| decode::<StoredSnapshot>(&r.snapshot).map(|s| s.version.to_string()))
            .transpose()?
    } else {
        None
    };
    Ok((rows, next))
}
/// Reconstruct the customer-facing clock from immutable policy and pause
/// history, without treating an internal Start/Resolve as a public reply.
/// Late attachment starts the clock at the actual attachment event.
/// The synthetic resolution clock only enables reuse of atomic transitions;
/// it is never returned as resolution evidence.
pub(super) async fn public_response_projection(
    db: &D1Database,
    tenant: &str,
    current: &StoredSnapshot,
    at: i64,
    completed: bool,
) -> Result<Option<SlaSnapshot>> {
    if at < current.evaluated_at {
        return Ok(None);
    }
    let mut projection: Option<SlaSnapshot> = None;
    let mut cursor = 0;
    while cursor < current.version {
        let (events, _) = list_events(db, tenant, &current.case_id, cursor, 100).await?;
        if events.is_empty() {
            return Ok(None);
        }
        for event in events {
            let source: StoredSnapshot = decode(&event.snapshot)?;
            if source.version != cursor + 1
                || source.snapshot.calculation_version != CALCULATION_VERSION
                || event.occurred_at != source.evaluated_at
                || source.evaluated_at > at
            {
                return Ok(None);
            }
            let time = source.evaluated_at;
            if let Some(clock) = projection.as_mut() {
                if clock.policy != source.snapshot.policy
                    && clock.rebase(source.snapshot.policy, time).is_err()
                {
                    return Ok(None);
                }
                let transition = match event.kind.as_str() {
                    "pause" => clock.pause(time),
                    "resume" => clock.resume(time),
                    "reopen" if clock.first_response.paused_at.is_some() => clock.resume(time),
                    _ => Ok(()),
                };
                if transition.is_err() || clock.capture_breaches(time).is_err() {
                    return Ok(None);
                }
            } else {
                projection = SlaSnapshot::start(source.snapshot.policy, time).ok();
                if projection.is_none() {
                    return Ok(None);
                }
            }
            cursor = source.version;
            if cursor == current.version {
                break;
            }
        }
    }
    if completed
        && let Some(clock) = projection.as_mut()
        && clock.respond(at).is_err()
    {
        return Ok(None);
    }
    Ok(projection)
}

#[derive(Deserialize)]
struct PublicResponseEvidence {
    occurred_at: i64,
    public_sla_version: Option<i64>,
    public_sla_clock: Option<String>,
}

/// The first staff reply pins the SLA version and completed clock atomically.
pub(super) async fn read_public_response_clock(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    current: Option<&StoredSnapshot>,
    at: i64,
) -> Result<Option<SlaSnapshot>> {
    let reply: Option<PublicResponseEvidence> = bind(
        db,
        "SELECT occurred_at,public_sla_version,public_sla_clock FROM crm_support_public_replies WHERE tenant=? AND case_id=? AND customer_grant_id IS NULL ORDER BY version LIMIT 1",
        &[text(tenant), text(case_id)],
    )?
    .first(None)
    .await?;
    if let Some(reply) = reply {
        let (Some(version), Some(clock)) = (reply.public_sla_version, reply.public_sla_clock)
        else {
            return Ok(None);
        };
        let historical: Option<StoredSnapshot> = one(
            db,
            "SELECT snapshot AS state FROM crm_support_case_sla_events WHERE tenant=? AND case_id=? AND version=CAST(? AS INTEGER)",
            &[text(tenant), text(case_id), number(version)],
        )
        .await?;
        let Some(mut record) = historical else {
            return Ok(None);
        };
        let clock: SlaClock = decode(&clock)?;
        if clock.completed_at != Some(reply.occurred_at) {
            return Ok(None);
        }
        record.snapshot.first_response = clock;
        return Ok(Some(record.snapshot));
    }
    if let Some(current) = current {
        public_response_projection(db, tenant, current, at, false).await
    } else {
        Ok(None)
    }
}

pub(super) fn remaining(clock: &SlaClock, snapshot: &SlaSnapshot, at: i64) -> WriteResult<i64> {
    if snapshot.calculation_version != CALCULATION_VERSION {
        return Err(conflict("SUPPORT_SLA_CALCULATION_VERSION_UNSUPPORTED"));
    }
    clock
        .remaining(&snapshot.policy.calendar, at)
        .map_err(domain)
}
fn clock_state(clock: &SlaClock, remaining: i64) -> &'static str {
    if clock.completed_at.is_some() {
        "completed"
    } else if clock.paused_at.is_some() {
        "paused"
    } else if remaining < 0 {
        "breached"
    } else {
        "running"
    }
}
fn event_statement(
    ctx: &Context<'_>,
    record: &StoredSnapshot,
    kind: &str,
    reason: &str,
    fingerprint: Option<&str>,
) -> Result<WriteResult<D1PreparedStatement>> {
    let mut record = record.clone();
    if let Err(error) = record.snapshot.capture_breaches(record.evaluated_at) {
        return Ok(Err(domain(error)));
    }
    let s = &record.snapshot;
    let first = match remaining(&s.first_response, s, record.evaluated_at) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e)),
    };
    let resolution = match remaining(&s.resolution, s, record.evaluated_at) {
        Ok(v) => v,
        Err(e) => return Ok(Err(e)),
    };
    Ok(Ok(bind(
        ctx.db,
        "INSERT INTO crm_support_case_sla_events(tenant,case_id,version,case_version,policy_id,policy_version,calendar_id,calendar_version,calculation_version,kind,reason,actor,occurred_at,snapshot,first_response_due,resolution_due,first_response_remaining,resolution_remaining,first_response_state,resolution_state,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        &[
            text(ctx.tenant),
            text(&record.case_id),
            number(record.version),
            number(record.case_version),
            text(&s.policy.id),
            number(s.policy.version),
            text(&s.policy.calendar.id),
            number(s.policy.calendar.version),
            text(&s.calculation_version),
            text(kind),
            text(reason),
            text(ctx.actor),
            number(record.evaluated_at),
            text(&json(&record)?),
            number(s.first_response.deadline),
            number(s.resolution.deadline),
            number(first),
            number(resolution),
            text(clock_state(&s.first_response, first)),
            text(clock_state(&s.resolution, resolution)),
            optional(fingerprint.map(|_| ctx.key)),
            optional(fingerprint),
            text(ctx.request_id),
        ],
    )?))
}

/// Coordinator calls this before constructing the existing case write batch.
/// Append the returned statement AFTER the original case statement; D1 rolls
/// back both statements if either CAS/receipt/tenant check fails.
pub(super) async fn prepare_case_lifecycle(
    ctx: &Context<'_>,
    previous: Option<&Case>,
    case: &Case,
    kind: &str,
    reason: &str,
) -> Result<WriteResult<Option<D1PreparedStatement>>> {
    if kind == "note" {
        return Ok(Ok(None));
    }
    let stored = get_case_sla(ctx.db, ctx.tenant, &case.id).await?;
    let record = match prepare_snapshot(ctx, previous, case, kind, stored).await? {
        Ok(Some(record)) => record,
        Ok(None) => return Ok(Ok(None)),
        Err(e) => return Ok(Err(e)),
    };
    Ok(event_statement(ctx, &record, kind, reason, None)?.map(Some))
}

/// A correction preserves the existing accrued and completed clock state.
/// If no SLA previously existed, use the existing prospective attach
/// semantics instead of claiming historical measurement that never existed.
pub(super) async fn prepare_scope_correction(
    ctx: &Context<'_>,
    case: &Case,
    reason: &str,
    fingerprint: &str,
) -> Result<WriteResult<(Option<D1PreparedStatement>, i64)>> {
    let current = get_case_sla(ctx.db, ctx.tenant, &case.id).await?;
    let prior_version = current.as_ref().map_or(0, |s| s.version);
    let at = case.updated_at;
    let selected = match case_policy(ctx, case).await? {
        Ok(policy) => policy,
        Err(e) => return Ok(Err(e)),
    };
    let record = match (current, selected) {
        (None, None) => return Ok(Ok((None, 0))),
        (Some(_), None) => {
            return Ok(Err(conflict(
                "SUPPORT_COMMERCIAL_CORRECTION_REPLACEMENT_SLA_REQUIRED",
            )));
        }
        (Some(mut record), Some(policy)) => {
            if record.snapshot.calculation_version != CALCULATION_VERSION
                || at < record.evaluated_at
            {
                return Ok(Err(conflict("SUPPORT_SLA_CALCULATION_OR_TIME_CONFLICT")));
            }
            if policy != record.snapshot.policy
                && let Err(e) = record.snapshot.rebase(policy, at)
            {
                return Ok(Err(domain(e)));
            }
            record.version = match next(record.version) {
                Ok(version) => version,
                Err(e) => return Ok(Err(e)),
            };
            record.case_version = case.version;
            record.evaluated_at = at;
            record
        }
        (None, Some(policy)) => {
            let mut snapshot = match SlaSnapshot::start(policy, at) {
                Ok(snapshot) => snapshot,
                Err(e) => return Ok(Err(domain(e))),
            };
            if case.status == CaseStatus::InProgress
                && let Err(e) = snapshot.respond(at)
            {
                return Ok(Err(domain(e)));
            }
            StoredSnapshot {
                case_id: case.id.clone(),
                version: 1,
                case_version: case.version,
                evaluated_at: at,
                snapshot,
            }
        }
    };
    Ok(
        event_statement(ctx, &record, "attach", reason, Some(fingerprint))?
            .map(|statement| (Some(statement), prior_version)),
    )
}

async fn prepare_snapshot(
    ctx: &Context<'_>,
    previous: Option<&Case>,
    case: &Case,
    kind: &str,
    stored: Option<StoredSnapshot>,
) -> Result<WriteResult<Option<StoredSnapshot>>> {
    let at = case.updated_at;
    let mut record = if let Some(mut stored) = stored {
        if stored.snapshot.calculation_version != CALCULATION_VERSION || at < stored.evaluated_at {
            return Ok(Err(conflict("SUPPORT_SLA_CALCULATION_OR_TIME_CONFLICT")));
        }
        if previous.is_some_and(|p| p.queue_id != case.queue_id || p.priority != case.priority) {
            let policy = match case_policy(ctx, case).await? {
                Ok(Some(p)) => p,
                Ok(None) => return Ok(Err(missing("SUPPORT_SLA_POLICY_NOT_FOUND"))),
                Err(e) => return Ok(Err(e)),
            };
            if policy != stored.snapshot.policy
                && let Err(e) = stored.snapshot.rebase(policy, at)
            {
                return Ok(Err(domain(e)));
            }
        }
        let transition = match kind {
            "start" if stored.snapshot.first_response.completed_at.is_some() => Ok(()),
            "start" => stored.snapshot.respond(at),
            "resolve" => stored.snapshot.resolve(at),
            "reopen" => stored.snapshot.reopen(at),
            "assign" | "priority" | "escalate" => Ok(()),
            _ => Err(SlaError::InvalidTransition),
        };
        if let Err(e) = transition {
            return Ok(Err(domain(e)));
        }
        stored.version = match next(stored.version) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        stored
    } else {
        if !matches!(kind, "create" | "reopen" | "assign" | "priority" | "attach")
            || case.status == CaseStatus::Resolved
        {
            return Ok(Ok(None));
        }
        let policy = match case_policy(ctx, case).await? {
            Ok(Some(p)) => p,
            Ok(None) => return Ok(Ok(None)),
            Err(e) => return Ok(Err(e)),
        };
        let mut snapshot = match SlaSnapshot::start(policy, at) {
            Ok(s) => s,
            Err(e) => return Ok(Err(domain(e))),
        };
        if case.status == CaseStatus::InProgress
            && let Err(e) = snapshot.respond(at)
        {
            return Ok(Err(domain(e)));
        }
        StoredSnapshot {
            case_id: case.id.clone(),
            version: 1,
            case_version: case.version,
            evaluated_at: at,
            snapshot,
        }
    };
    record.case_version = case.version;
    record.evaluated_at = at;
    Ok(Ok(Some(record)))
}

#[derive(Clone, Copy, Serialize)]
pub(super) enum SlaCommand {
    Attach,
    Pause,
    Resume,
}

pub(super) async fn mutate_case_sla(
    ctx: &Context<'_>,
    id: &str,
    expected_case: i64,
    expected_sla: i64,
    command: SlaCommand,
    reason: &str,
) -> Result<WriteResult<Saved<StoredSnapshot>>> {
    let fingerprint = digest(
        ctx,
        ("case_sla", id, expected_case, expected_sla, command, reason),
    )?;
    match replay(ctx, &fingerprint).await {
        Ok(Some(value)) => return Ok(Ok(value)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    let reason = match crm_support::required_text(reason, 4000) {
        Ok(v) => v,
        Err(e) => return Ok(Err(MutationFailure::Rejected(Box::new(e)))),
    };
    let Some(mut case) = support_cases::get_case(ctx.db, ctx.tenant, id).await? else {
        return Ok(Err(missing("SUPPORT_CASE_NOT_FOUND")));
    };
    if expected_case != case.version || case.status == CaseStatus::Resolved {
        return Ok(Err(conflict("SUPPORT_CASE_VERSION_OR_STATUS_CONFLICT")));
    }
    let current = get_case_sla(ctx.db, ctx.tenant, id).await?;
    if current.as_ref().map_or(0, |s| s.version) != expected_sla {
        return Ok(Err(conflict("SUPPORT_SLA_VERSION_CONFLICT")));
    }
    case.updated_at = case
        .updated_at
        .max(now())
        .max(current.as_ref().map_or(0, |s| s.evaluated_at));
    let (record, kind) = match (command, current) {
        (SlaCommand::Attach, None) => {
            match prepare_snapshot(ctx, None, &case, "attach", None).await? {
                Ok(Some(record)) => (record, "attach"),
                Ok(None) => return Ok(Err(missing("SUPPORT_SLA_POLICY_NOT_FOUND"))),
                Err(e) => return Ok(Err(e)),
            }
        }
        (SlaCommand::Pause | SlaCommand::Resume, Some(mut record)) => {
            if record.snapshot.calculation_version != CALCULATION_VERSION {
                return Ok(Err(conflict("SUPPORT_SLA_CALCULATION_VERSION_UNSUPPORTED")));
            }
            let (result, kind) = match command {
                SlaCommand::Pause => (record.snapshot.pause(case.updated_at), "pause"),
                SlaCommand::Resume => (record.snapshot.resume(case.updated_at), "resume"),
                SlaCommand::Attach => unreachable!(),
            };
            if let Err(e) = result {
                return Ok(Err(domain(e)));
            }
            record.version = match next(record.version) {
                Ok(v) => v,
                Err(e) => return Ok(Err(e)),
            };
            record.case_version = case.version;
            record.evaluated_at = case.updated_at;
            (record, kind)
        }
        _ => return Ok(Err(conflict("SUPPORT_SLA_TRANSITION_INVALID"))),
    };
    let stmt = match event_statement(ctx, &record, kind, &reason, Some(&fingerprint))? {
        Ok(stmt) => stmt,
        Err(e) => return Ok(Err(e)),
    };
    Ok(finish(ctx, &fingerprint, stmt.run().await).await)
}

#[derive(Serialize)]
pub(super) enum Escalation {
    Priority(Priority),
    Queue(String),
    Assignee(String),
}
fn rank(priority: Priority) -> u8 {
    match priority {
        Priority::Low => 1,
        Priority::Normal => 2,
        Priority::High => 3,
        Priority::Urgent => 4,
    }
}
async fn assign(
    ctx: &Context<'_>,
    case: &mut Case,
    queue: String,
    assignee: Option<String>,
) -> Result<WriteResult<()>> {
    let Some(q) = support_cases::get_queue(ctx.db, ctx.tenant, &queue).await? else {
        return Ok(Err(missing("SUPPORT_QUEUE_NOT_FOUND")));
    };
    let Some(team) = access_teams::get(ctx.db, ctx.tenant, &q.team_id).await? else {
        return Ok(Err(missing("SUPPORT_TEAM_NOT_FOUND")));
    };
    if q.active != 1 || !team.active {
        return Ok(Err(invalid("SUPPORT_QUEUE_INACTIVE")));
    }
    if let Some(email) = assignee.as_deref()
        && (email.starts_with("service:")
            || access_members::email(email).ok().as_deref() != Some(email)
            || !team.member_emails.iter().any(|m| m == email)
            || !access_members::get(ctx.db, ctx.tenant, email)
                .await?
                .is_some_and(|m| m.active == 1 && m.role == "admin"))
    {
        return Ok(Err(invalid("SUPPORT_ASSIGNEE_INELIGIBLE")));
    }
    case.queue_id = queue;
    case.team_id = q.team_id;
    case.assignee = assignee;
    Ok(Ok(()))
}
async fn escalation_case_receipt(
    ctx: &Context<'_>,
    fingerprint: &str,
    saved: Saved<StoredSnapshot>,
) -> WriteResult<(Case, Saved<StoredSnapshot>)> {
    let receipt = case_prior(ctx)
        .await
        .map_err(|_| uncertain(ReceiptUncertainty::ReadFailed))?
        .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound))?;
    if receipt.digest != fingerprint
        || receipt.resource_kind != "case"
        || receipt.resource_id != saved.record.case_id
        || receipt.version != saved.record.case_version
        || receipt.original_request_id != saved.original_request_id
    {
        return Err(uncertain(ReceiptUncertainty::DecodeFailed));
    }
    let record = serde_json::from_str(&receipt.state)
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok((record, saved))
}
/// Publication validates the exact owner revision, without deciding whether
/// its original business clock is due. Execution checks it again.
pub(super) async fn validate_automation_target(
    db: &D1Database,
    tenant: &str,
    action: &crm_activities::automation::EscalateSlaAction,
) -> std::result::Result<(), connectrpc::ConnectError> {
    let invalid =
        || connectrpc::ConnectError::invalid_argument("SUPPORT_SLA_AUTOMATION_TARGET_INVALID");
    action.validate().map_err(|_| invalid())?;
    let case = support_cases::get_case(db, tenant, &action.case_id)
        .await
        .map_err(|_| connectrpc::ConnectError::unavailable("SUPPORT_SLA_STORAGE_UNAVAILABLE"))?
        .ok_or_else(invalid)?;
    let snapshot = get_case_sla(db, tenant, &action.case_id)
        .await
        .map_err(|_| connectrpc::ConnectError::unavailable("SUPPORT_SLA_STORAGE_UNAVAILABLE"))?
        .ok_or_else(invalid)?;
    if !matches_automation_revision(action, &case, &snapshot) {
        return Err(invalid());
    }
    Ok(())
}

pub(super) async fn validate_automation_policy(
    db: &D1Database,
    tenant: &str,
    rule: &crm_activities::automation::SlaPolicyEscalation,
) -> std::result::Result<(), connectrpc::ConnectError> {
    let invalid =
        || connectrpc::ConnectError::invalid_argument("SUPPORT_SLA_AUTOMATION_TARGET_INVALID");
    rule.validate().map_err(|_| invalid())?;
    let policy = get_policy(db, tenant, &rule.policy_id, Some(rule.policy_version))
        .await
        .map_err(|_| connectrpc::ConnectError::unavailable("SUPPORT_SLA_STORAGE_UNAVAILABLE"))?
        .ok_or_else(invalid)?;
    if policy.calendar_id != rule.calendar_id || policy.calendar_version != rule.calendar_version {
        return Err(invalid());
    }
    Ok(())
}

pub(super) async fn select_automation_case(
    db: &D1Database,
    tenant: &str,
    rule: &crm_activities::automation::SlaPolicyEscalation,
) -> std::result::Result<
    Option<crm_activities::automation::EscalateSlaAction>,
    connectrpc::ConnectError,
> {
    use crm_activities::automation::{
        SlaEscalationClock as C, SlaEscalationPriority as P, SlaEscalationTarget as T,
    };
    let unavailable = || connectrpc::ConnectError::unavailable("SUPPORT_SLA_STORAGE_UNAVAILABLE");
    let (due, state, clock) = match rule.clock {
        C::FirstResponse => (
            "s.first_response_due",
            "s.first_response_state",
            "first_response",
        ),
        C::Resolution => ("s.resolution_due", "s.resolution_state", "resolution"),
    };
    let (kind, value) = match &rule.target {
        T::Priority(priority) => (
            "priority",
            match priority {
                P::Low => "1",
                P::Normal => "2",
                P::High => "3",
                P::Urgent => "4",
            },
        ),
        T::Queue(queue) => ("queue", queue.as_str()),
        T::Assignee(email) => ("assignee", email.as_str()),
    };
    let target = json(&rule.target).map_err(|_| unavailable())?;
    let at = now();
    #[derive(Deserialize)]
    struct Candidate {
        case_id: String,
        case_version: i64,
        snapshot: String,
        due: i64,
    }
    let sql = format!(
        "SELECT c.id AS case_id,c.version AS case_version,s.snapshot,{due} AS due
         FROM crm_support_cases c JOIN crm_support_case_sla_current s
         ON s.tenant=c.tenant AND s.case_id=c.id
         WHERE c.tenant=?1 AND c.account_id=?2 AND c.status<>'resolved'
         AND s.policy_id=?3 AND s.policy_version=CAST(?4 AS INTEGER)
         AND s.calendar_id=?5 AND s.calendar_version=CAST(?6 AS INTEGER)
         AND {state} IN ('running','breached') AND {due}>0 AND {due}<CAST(?7 AS INTEGER)
         AND (CASE ?8 WHEN 'priority' THEN
           (CASE c.priority WHEN 'low' THEN 1 WHEN 'normal' THEN 2 WHEN 'high' THEN 3 WHEN 'urgent' THEN 4 ELSE 99 END)<CAST(?9 AS INTEGER)
          WHEN 'queue' THEN c.queue_id<>?9 WHEN 'assignee' THEN c.assignee IS NOT ?9 ELSE 0 END)
         AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
          JOIN crm_activity_automation_owner_receipts r ON r.tenant=i.tenant AND r.key=i.effect_key
          WHERE i.tenant=c.tenant AND i.action_kind='escalate_sla' AND r.resource_id=c.id
          AND json_extract(i.intent_json,'$.escalate_sla.policy_id')=?3
          AND json_extract(i.intent_json,'$.escalate_sla.policy_version')=CAST(?4 AS INTEGER)
          AND json_extract(i.intent_json,'$.escalate_sla.clock')=?10
          AND json_extract(i.intent_json,'$.escalate_sla.target')=json(?11))
         AND NOT EXISTS(SELECT 1 FROM crm_activity_automation_action_intents i
          JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq
          JOIN crm_activity_automation_action_execution e ON e.tenant=i.tenant AND e.run_seq=i.run_seq AND e.action_number=i.action_number
          JOIN crm_activity_automation_rule_authority v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version
          WHERE i.tenant=c.tenant AND i.action_kind='escalate_sla' AND a.status='pending'
          AND a.cancel_request_id IS NULL AND a.source_stale=0 AND e.failure_kind<>'rejected'
          AND json_extract(i.intent_json,'$.resource_id')=c.id
          AND json_extract(i.intent_json,'$.expected_resource_version')=c.version
          AND json_extract(i.intent_json,'$.escalate_sla.clock')=?10
          AND json_extract(i.intent_json,'$.escalate_sla.target')=json(?11))
         AND ({due}>CAST(?12 AS INTEGER) OR ({due}=CAST(?12 AS INTEGER) AND c.id>?13))
         ORDER BY {due},c.id LIMIT 32"
    );
    let (mut after_due, mut after_id) = (0, String::new());
    loop {
        let rows = bind(
            db,
            &sql,
            &[
                text(tenant),
                text(&rule.account_id),
                text(&rule.policy_id),
                number(rule.policy_version),
                text(&rule.calendar_id),
                number(rule.calendar_version),
                number(at),
                text(kind),
                text(value),
                text(clock),
                text(&target),
                number(after_due),
                text(&after_id),
            ],
        )
        .map_err(|_| unavailable())?
        .all()
        .await
        .map_err(|_| unavailable())?
        .results::<Candidate>()
        .map_err(|_| unavailable())?;
        if rows.is_empty() {
            return Ok(None);
        }
        for row in rows {
            let snapshot: StoredSnapshot = decode(&row.snapshot).map_err(|_| unavailable())?;
            after_due = row.due;
            after_id = row.case_id.clone();
            let action = rule.pin(row.case_id, row.case_version, snapshot.version);
            if automation_clock_due(&action, &snapshot, at.max(snapshot.evaluated_at))
                .map_err(|_| unavailable())?
            {
                return Ok(Some(action));
            }
        }
    }
}

fn matches_automation_revision(
    action: &crm_activities::automation::EscalateSlaAction,
    case: &Case,
    snapshot: &StoredSnapshot,
) -> bool {
    case.id == action.case_id
        && case.account_id.as_deref() == Some(action.account_id.as_str())
        && case.status != CaseStatus::Resolved
        && case.version == action.case_version
        && snapshot.case_id == case.id
        && snapshot.version == action.sla_version
        && snapshot.snapshot.policy.id == action.policy_id
        && snapshot.snapshot.policy.version == action.policy_version
        && snapshot.snapshot.policy.calendar.id == action.calendar_id
        && snapshot.snapshot.policy.calendar.version == action.calendar_version
}

fn automation_clock_due(
    action: &crm_activities::automation::EscalateSlaAction,
    snapshot: &StoredSnapshot,
    at: i64,
) -> WriteResult<bool> {
    use crm_activities::automation::SlaEscalationClock;
    let clock = match action.clock {
        SlaEscalationClock::FirstResponse => &snapshot.snapshot.first_response,
        SlaEscalationClock::Resolution => &snapshot.snapshot.resolution,
    };
    Ok(clock.running_since.is_some()
        && clock.completed_at.is_none()
        && clock.paused_at.is_none()
        && remaining(clock, &snapshot.snapshot, at)? < 0)
}

/// The service may only execute an immutable admitted action from the same
/// graph. No synthetic human Actor; the original Support write transaction
/// also enforces live publication, lease and exact case/SLA revisions.
pub(super) async fn escalate_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
) -> Result<WriteResult<(Case, Saved<StoredSnapshot>)>> {
    use crm_activities::automation::{
        EscalateSlaAction, SlaEscalationPriority as P, SlaEscalationTarget as T,
    };
    #[derive(Deserialize)]
    struct PinnedRow {
        intent_json: String,
    }
    #[derive(Deserialize)]
    struct PinnedIntent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        escalate_sla: EscalateSlaAction,
    }
    let pinned = bind(
        db,
        concat!(
            "SELECT i.intent_json FROM crm_activity_automation_action_intents i",
            " JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq",
            " WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='escalate_sla'",
            " AND i.capability_version=2 AND a.manual_initiator_version=0",
            " AND a.source_schedule_millis>0"
        ),
        &[text(tenant), text(key)],
    )?
    .first::<PinnedRow>(None)
    .await?;
    let Some(pinned) = pinned else {
        return Ok(Err(rejected(
            "SUPPORT_SLA_AUTOMATION_EFFECT_FENCE",
            ErrorCategory::Authorization,
        )));
    };
    let pinned: PinnedIntent = decode(&pinned.intent_json)?;
    let action = pinned.escalate_sla;
    if pinned.resource_id != action.case_id
        || pinned.expected_resource_version != action.case_version
        || pinned.account_id != action.account_id
    {
        return Ok(Err(rejected(
            "SUPPORT_SLA_AUTOMATION_EFFECT_FENCE",
            ErrorCategory::Authorization,
        )));
    }
    if let Err(error) = action.validate() {
        return Ok(Err(MutationFailure::Rejected(Box::new(error))));
    }
    let target = match &action.target {
        T::Priority(priority) => Escalation::Priority(match priority {
            P::Low => Priority::Low,
            P::Normal => Priority::Normal,
            P::High => Priority::High,
            P::Urgent => Priority::Urgent,
        }),
        T::Queue(queue) => Escalation::Queue(queue.clone()),
        T::Assignee(email) => Escalation::Assignee(email.clone()),
    };
    let ctx = Context {
        db,
        tenant,
        actor: super::activity_automation::AUTOMATION_ACTOR,
        request_id: trace,
        key,
    };
    escalate_inner(
        &ctx,
        &action.case_id,
        action.case_version,
        action.sla_version,
        target,
        &action.reason,
        Some(&action),
    )
    .await
}

pub(super) async fn escalate(
    ctx: &Context<'_>,
    id: &str,
    expected_case: i64,
    expected_sla: i64,
    target: Escalation,
    reason: &str,
) -> Result<WriteResult<(Case, Saved<StoredSnapshot>)>> {
    escalate_inner(ctx, id, expected_case, expected_sla, target, reason, None).await
}

async fn escalate_inner(
    ctx: &Context<'_>,
    id: &str,
    expected_case: i64,
    expected_sla: i64,
    target: Escalation,
    reason: &str,
    automation: Option<&crm_activities::automation::EscalateSlaAction>,
) -> Result<WriteResult<(Case, Saved<StoredSnapshot>)>> {
    let fingerprint = digest(
        ctx,
        (
            "escalate_case",
            id,
            expected_case,
            expected_sla,
            &target,
            reason,
        ),
    )?;
    match replay(ctx, &fingerprint).await {
        Ok(Some(saved)) => return Ok(escalation_case_receipt(ctx, &fingerprint, saved).await),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    let reason = match crm_support::required_text(reason, 4000) {
        Ok(v) => v,
        Err(e) => return Ok(Err(MutationFailure::Rejected(Box::new(e)))),
    };
    let Some(previous) = support_cases::get_case(ctx.db, ctx.tenant, id).await? else {
        return Ok(Err(missing("SUPPORT_CASE_NOT_FOUND")));
    };
    if previous.status == CaseStatus::Resolved || previous.version != expected_case {
        return Ok(Err(conflict("SUPPORT_CASE_VERSION_OR_STATUS_CONFLICT")));
    }
    let Some(current) = get_case_sla(ctx.db, ctx.tenant, id).await? else {
        return Ok(Err(missing("SUPPORT_CASE_SLA_NOT_FOUND")));
    };
    if current.version != expected_sla {
        return Ok(Err(conflict("SUPPORT_SLA_VERSION_CONFLICT")));
    }
    if let Some(action) = automation {
        if !matches_automation_revision(action, &previous, &current) {
            return Ok(Err(conflict("SUPPORT_SLA_AUTOMATION_REVISION_CONFLICT")));
        }
        match automation_clock_due(action, &current, now().max(current.evaluated_at)) {
            Ok(true) => (),
            Ok(false) => return Ok(Err(conflict("SUPPORT_SLA_AUTOMATION_CLOCK_NOT_DUE"))),
            Err(error) => return Ok(Err(error)),
        }
        let admitted = bind(
            ctx.db,
            "SELECT 1 AS admitted FROM crm_activity_automation_live_owner_admission WHERE tenant=? AND effect_key=? AND request_id=? AND action_kind='escalate_sla'",
            &[text(ctx.tenant), text(ctx.key), text(ctx.request_id)],
        )?.first::<serde_json::Value>(None).await?.is_some();
        if !admitted {
            return Ok(Err(rejected(
                "SUPPORT_SLA_AUTOMATION_EFFECT_FENCE",
                ErrorCategory::Authorization,
            )));
        }
    }
    let mut case = previous.clone();
    let kind = match target {
        Escalation::Priority(priority) if rank(priority) > rank(case.priority) => {
            case.priority = priority;
            "priority"
        }
        Escalation::Queue(queue) if queue != case.queue_id => {
            if let Err(e) = assign(ctx, &mut case, queue, None).await? {
                return Ok(Err(e));
            }
            "assign"
        }
        Escalation::Assignee(assignee) if case.assignee.as_deref() != Some(assignee.as_str()) => {
            let queue = case.queue_id.clone();
            if let Err(e) = assign(ctx, &mut case, queue, Some(assignee)).await? {
                return Ok(Err(e));
            }
            "assign"
        }
        _ => return Ok(Err(invalid("SUPPORT_ESCALATION_TARGET_INVALID"))),
    };
    case.version = match crm_support::next_version(case.version, expected_case) {
        Ok(v) => v,
        Err(e) => return Ok(Err(MutationFailure::Rejected(Box::new(e)))),
    };
    case.updated_at = case.updated_at.max(now()).max(current.evaluated_at);
    let record =
        match prepare_snapshot(ctx, Some(&previous), &case, "escalate", Some(current)).await? {
            Ok(Some(record)) => record,
            Ok(None) => return Ok(Err(missing("SUPPORT_CASE_SLA_NOT_FOUND"))),
            Err(e) => return Ok(Err(e)),
        };
    // The original Case table guard validates assignment/priority, and its
    // trigger writes the original Case receipt/event/audit. The SLA event is
    // inserted in the same atomic batch and checks that exact case mutation.
    let case_stmt = bind(
        ctx.db,
        "UPDATE crm_support_cases SET priority=?,queue_id=?,team_id=?,assignee=?,version=?,updated_at=?,event_kind=?,reason='',note_text='',idem_key=?,idem_digest=?,request_id=?,actor=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER)",
        &[
            text(support_cases::priority(case.priority)),
            text(&case.queue_id),
            text(&case.team_id),
            optional(case.assignee.as_deref()),
            number(case.version),
            number(case.updated_at),
            text(kind),
            text(ctx.key),
            text(&fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
            text(ctx.tenant),
            text(id),
            number(expected_case),
        ],
    )?;
    let event = match event_statement(ctx, &record, "escalate", &reason, Some(&fingerprint))? {
        Ok(stmt) => stmt,
        Err(e) => return Ok(Err(e)),
    };
    let write = ctx
        .db
        .batch(vec![case_stmt, event])
        .await
        .and_then(|mut results| {
            results
                .pop()
                .ok_or_else(|| worker::Error::RustError("missing SLA batch result".into()))
        });
    let saved = match finish(ctx, &fingerprint, write).await {
        Ok(saved) => saved,
        Err(e) => return Ok(Err(e)),
    };
    Ok(escalation_case_receipt(ctx, &fingerprint, saved).await)
}
