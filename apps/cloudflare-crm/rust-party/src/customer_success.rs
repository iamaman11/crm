//! Customer Success persistence. Every query is tenant-scoped and touches
//! only tables owned by this module; upstream facts are obtained by typed RPCs.
use crate::{
    bind,
    d1_write::{self, Confirmation, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
};
use crm_customer_success::{
    HealthSnapshot, OnboardingMilestone, RenewalCoordination, SalesDealStatus, SuccessPlan,
};
use crm_module_sdk::{ErrorCategory, RecordId};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "CUSTOMER_SUCCESS_COMMIT_UNCONFIRMED";

pub(crate) struct Context<'a> {
    pub db: &'a D1Database,
    pub tenant: &'a str,
    pub actor: &'a str,
    pub request_id: &'a str,
    pub key: &'a str,
}

pub(crate) struct Saved<T> {
    pub record: T,
    pub version: i64,
    pub replayed: bool,
    pub original_request_id: String,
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

#[derive(Deserialize)]
pub(crate) struct HistoryRow {
    pub aggregate_kind: String,
    pub aggregate_id: String,
    pub plan_id: String,
    pub version: i64,
    pub action: String,
    pub state: String,
    pub actor: String,
    pub occurred_at: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}

fn optional(value: Option<&str>) -> JsValue {
    value.map(text).unwrap_or(JsValue::NULL)
}

fn number(value: i64) -> JsValue {
    JsValue::from_str(&value.to_string())
}

fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}

fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}

fn uncertain(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}

fn valid_id(value: &str) -> bool {
    value == value.trim() && !value.contains('/') && RecordId::try_new(value).is_ok()
}

pub(crate) fn command_digest<T: Serialize>(
    ctx: &Context<'_>,
    operation: &str,
    resource_id: &str,
    command: &T,
) -> Result<String> {
    let bytes = serde_json::to_vec(&(operation, resource_id, ctx.actor, command))
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn encode<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|error| worker::Error::RustError(error.to_string()))
}

fn decode<T: DeserializeOwned>(value: &str) -> WriteResult<T> {
    serde_json::from_str(value).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(
        ctx.db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_customer_success_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

fn saved<T: DeserializeOwned>(
    row: Receipt,
    fingerprint: &str,
    kind: &str,
    resource_id: &str,
    ctx: &Context<'_>,
) -> WriteResult<Saved<T>> {
    if row.digest != fingerprint || row.resource_kind != kind || row.resource_id != resource_id {
        return Err(conflict("CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT"));
    }
    if row.version <= 0 {
        return Err(uncertain(ReceiptUncertainty::DecodeFailed));
    }
    Ok(Saved {
        record: decode(&row.state)?,
        version: row.version,
        replayed: row.original_request_id != ctx.request_id,
        original_request_id: row.original_request_id,
    })
}

/// A key is global within the Customer Success owner and tenant, even
/// when different aggregate families retain their own immutable receipts.
pub(crate) async fn ensure_key_scope(ctx: &Context<'_>, scope: &str) -> WriteResult<()> {
    let query = bind(
        ctx.db,
        "SELECT 'conflict' AS state WHERE (?3<>'legacy' AND EXISTS(SELECT 1 FROM crm_customer_success_receipts WHERE tenant=?1 AND key=?2)) OR (?3<>'review' AND EXISTS(SELECT 1 FROM crm_customer_success_review_versions WHERE tenant=?1 AND idem_key=?2)) OR (?3<>'risk' AND EXISTS(SELECT 1 FROM crm_customer_success_risk_evaluations WHERE tenant=?1 AND idem_key=?2)) OR (?3<>'risk' AND EXISTS(SELECT 1 FROM crm_customer_success_risk_requests WHERE tenant=?1 AND idem_key=?2)) OR (?3<>'renewal' AND EXISTS(SELECT 1 FROM crm_customer_success_renewal_receipts WHERE tenant=?1 AND key=?2)) OR (?3<>'renewal' AND EXISTS(SELECT 1 FROM crm_customer_success_renewal_versions WHERE tenant=?1 AND idem_key=?2))",
        &[text(ctx.tenant), text(ctx.key), text(scope)],
    )
    .map_err(|_| uncertain(ReceiptUncertainty::ReadFailed))?;
    match query.first::<StateRow>(None).await {
        Ok(None) => Ok(()),
        Ok(Some(_)) => Err(conflict("CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT")),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

async fn existing<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
    kind: &str,
    resource_id: &str,
) -> WriteResult<Option<Saved<T>>> {
    match prior(ctx).await {
        Ok(Some(row)) => saved(row, fingerprint, kind, resource_id, ctx).map(Some),
        Ok(None) => ensure_key_scope(ctx, "legacy").await.map(|()| None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

async fn finish<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
    kind: &str,
    resource_id: &str,
    write: Result<worker::D1Result>,
) -> WriteResult<Saved<T>> {
    match d1_write::confirm(
        write,
        prior(ctx),
        "CUSTOMER_SUCCESS_WRITE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Applied => existing(ctx, fingerprint, kind, resource_id)
            .await?
            .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound)),
        Confirmation::Replayed(row) => saved(row, fingerprint, kind, resource_id, ctx),
    }
}

pub(crate) async fn get_plan(
    db: &D1Database,
    tenant: &str,
    plan_id: &str,
) -> Result<Option<SuccessPlan>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_plans WHERE tenant=? AND id=?",
        &[text(tenant), text(plan_id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

#[derive(Deserialize)]
struct StateRow {
    state: String,
}

pub(crate) async fn replay_plan(
    ctx: &Context<'_>,
    fingerprint: &str,
    plan_id: &str,
) -> WriteResult<Option<Saved<SuccessPlan>>> {
    existing(ctx, fingerprint, "plan", plan_id).await
}

pub(crate) async fn save_plan(
    ctx: &Context<'_>,
    plan: &SuccessPlan,
    create: bool,
    fingerprint: &str,
) -> Result<WriteResult<Saved<SuccessPlan>>> {
    if !valid_id(&plan.plan_id) || !valid_id(&plan.account_id) {
        return Ok(Err(invalid("CUSTOMER_SUCCESS_PLAN_ID_INVALID")));
    }
    match existing(ctx, fingerprint, "plan", &plan.plan_id).await {
        Ok(Some(record)) => return Ok(Ok(record)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    let state = encode(plan)?;
    let blockers = encode(&plan.renewal_blockers)?;
    let values = [
        text(ctx.tenant),
        text(&plan.plan_id),
        text(&plan.account_id),
        number(plan.account_version),
        text(&plan.name),
        text(&plan.desired_outcome),
        text(&plan.owner_identity),
        text(match plan.status {
            crm_customer_success::PlanStatus::Draft => "draft",
            crm_customer_success::PlanStatus::Active => "active",
            crm_customer_success::PlanStatus::Completed => "completed",
            crm_customer_success::PlanStatus::Cancelled => "cancelled",
        }),
        plan.renewal_date_epoch_days
            .map(|day| number(i64::from(day)))
            .unwrap_or(JsValue::NULL),
        text(match plan.renewal_stage {
            crm_customer_success::RenewalStage::Unspecified => "unspecified",
            crm_customer_success::RenewalStage::Planning => "planning",
            crm_customer_success::RenewalStage::Review => "review",
            crm_customer_success::RenewalStage::Decision => "decision",
            crm_customer_success::RenewalStage::Renewed => "renewed",
            crm_customer_success::RenewalStage::NotRenewing => "not_renewing",
        }),
        text(match plan.renewal_risk {
            crm_customer_success::RenewalRisk::Unspecified => "unspecified",
            crm_customer_success::RenewalRisk::None => "none",
            crm_customer_success::RenewalRisk::Low => "low",
            crm_customer_success::RenewalRisk::Medium => "medium",
            crm_customer_success::RenewalRisk::High => "high",
            crm_customer_success::RenewalRisk::Critical => "critical",
        }),
        text(&blockers),
        optional(plan.renewal_next_action.as_deref()),
        number(plan.version),
        text(&state),
        number(plan.created_at_unix_nanos),
        number(plan.updated_at_unix_nanos),
        text(ctx.key),
        text(fingerprint),
        text(ctx.request_id),
        text(ctx.actor),
    ];
    let write = if create {
        bind(
            ctx.db,
            "INSERT INTO crm_customer_success_plans(tenant,id,account_id,account_version,name,desired_outcome,owner_identity,status,renewal_date_epoch_days,renewal_stage,renewal_risk,renewal_blockers,renewal_next_action,version,state,created_at,updated_at,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
            &values,
        )?
        .run()
        .await
    } else {
        let expected = plan.version - 1;
        let mut args = values.to_vec();
        args.push(number(expected));
        bind(
            ctx.db,
            "UPDATE crm_customer_success_plans SET name=?5,desired_outcome=?6,owner_identity=?7,status=?8,renewal_date_epoch_days=?9,renewal_stage=?10,renewal_risk=?11,renewal_blockers=?12,renewal_next_action=?13,version=?14,state=?15,updated_at=?17,idem_key=?18,idem_digest=?19,request_id=?20,actor=?21 WHERE tenant=?1 AND id=?2 AND version=CAST(?22 AS INTEGER)",
            &args,
        )?
        .run()
        .await
    };
    Ok(finish(ctx, fingerprint, "plan", &plan.plan_id, write).await)
}

pub(crate) async fn list_plans(
    db: &D1Database,
    tenant: &str,
    account_id: Option<&str>,
    offset: i64,
    size: usize,
) -> Result<(Vec<SuccessPlan>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT state FROM crm_customer_success_plans WHERE tenant=? AND (? IS NULL OR account_id=?) ORDER BY id LIMIT ? OFFSET ?",
        &[
            text(tenant),
            optional(account_id),
            optional(account_id),
            number((size + 1) as i64),
            number(offset),
        ],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    let plans = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((plans, next))
}

pub(crate) async fn get_milestone(
    db: &D1Database,
    tenant: &str,
    milestone_id: &str,
) -> Result<Option<OnboardingMilestone>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_milestones WHERE tenant=? AND id=?",
        &[text(tenant), text(milestone_id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

pub(crate) async fn replay_milestone(
    ctx: &Context<'_>,
    fingerprint: &str,
    milestone_id: &str,
) -> WriteResult<Option<Saved<OnboardingMilestone>>> {
    existing(ctx, fingerprint, "milestone", milestone_id).await
}

pub(crate) async fn all_milestones(
    db: &D1Database,
    tenant: &str,
    plan_id: &str,
) -> Result<Vec<OnboardingMilestone>> {
    let rows = bind(
        db,
        "SELECT state FROM crm_customer_success_milestones WHERE tenant=? AND plan_id=? ORDER BY id",
        &[text(tenant), text(plan_id)],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    rows.into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect()
}

pub(crate) async fn save_milestone(
    ctx: &Context<'_>,
    milestone: &OnboardingMilestone,
    create: bool,
    fingerprint: &str,
) -> Result<WriteResult<Saved<OnboardingMilestone>>> {
    if !valid_id(&milestone.milestone_id) || !valid_id(&milestone.plan_id) {
        return Ok(Err(invalid("CUSTOMER_SUCCESS_MILESTONE_ID_INVALID")));
    }
    match existing(ctx, fingerprint, "milestone", &milestone.milestone_id).await {
        Ok(Some(record)) => return Ok(Ok(record)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    let state = encode(milestone)?;
    let values = [
        text(ctx.tenant),
        text(&milestone.milestone_id),
        text(&milestone.plan_id),
        text(&milestone.title),
        text(&milestone.owner_identity),
        milestone
            .due_at_unix_nanos
            .map(number)
            .unwrap_or(JsValue::NULL),
        text(match milestone.status {
            crm_customer_success::MilestoneStatus::NotStarted => "not_started",
            crm_customer_success::MilestoneStatus::InProgress => "in_progress",
            crm_customer_success::MilestoneStatus::Blocked => "blocked",
            crm_customer_success::MilestoneStatus::Completed => "completed",
            crm_customer_success::MilestoneStatus::Cancelled => "cancelled",
        }),
        optional(milestone.completion_evidence.as_deref()),
        optional(milestone.last_reason.as_deref()),
        number(milestone.version),
        text(&state),
        number(milestone.created_at_unix_nanos),
        number(milestone.updated_at_unix_nanos),
        text(ctx.key),
        text(fingerprint),
        text(ctx.request_id),
        text(ctx.actor),
    ];
    let write = if create {
        bind(
            ctx.db,
            "INSERT INTO crm_customer_success_milestones(tenant,id,plan_id,title,owner_identity,due_at,status,completion_evidence,last_reason,version,state,created_at,updated_at,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
            &values,
        )?
        .run()
        .await
    } else {
        let expected = milestone.version - 1;
        let mut args = values.to_vec();
        args.push(number(expected));
        bind(
            ctx.db,
            "UPDATE crm_customer_success_milestones SET title=?4,owner_identity=?5,due_at=?6,status=?7,completion_evidence=?8,last_reason=?9,version=?10,state=?11,updated_at=?13,idem_key=?14,idem_digest=?15,request_id=?16,actor=?17 WHERE tenant=?1 AND id=?2 AND version=CAST(?18 AS INTEGER)",
            &args,
        )?
        .run()
        .await
    };
    Ok(finish(
        ctx,
        fingerprint,
        "milestone",
        &milestone.milestone_id,
        write,
    )
    .await)
}

pub(crate) async fn list_milestones(
    db: &D1Database,
    tenant: &str,
    plan_id: &str,
    offset: i64,
    size: usize,
) -> Result<(Vec<OnboardingMilestone>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT state FROM crm_customer_success_milestones WHERE tenant=? AND plan_id=? ORDER BY id LIMIT ? OFFSET ?",
        &[text(tenant), text(plan_id), number((size + 1) as i64), number(offset)],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    let milestones = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((milestones, next))
}

pub(crate) async fn replay_health_snapshot(
    ctx: &Context<'_>,
    fingerprint: &str,
    snapshot_id: &str,
) -> WriteResult<Option<Saved<HealthSnapshot>>> {
    existing(ctx, fingerprint, "health_snapshot", snapshot_id).await
}

pub(crate) async fn save_health_snapshot(
    ctx: &Context<'_>,
    snapshot: &HealthSnapshot,
    command_identity: &(String, Option<String>, String),
) -> Result<WriteResult<Saved<HealthSnapshot>>> {
    if !valid_id(&snapshot.snapshot_id) || !valid_id(&snapshot.account_id) {
        return Ok(Err(invalid("CUSTOMER_SUCCESS_HEALTH_SNAPSHOT_ID_INVALID")));
    }
    // The digest binds the explicit refresh command, not mutable upstream
    // facts. A retry therefore returns the original immutable snapshot even
    // if Account, Support or Sales changed after the first commit.
    let fingerprint = command_digest(
        ctx,
        "health.refresh",
        &snapshot.snapshot_id,
        command_identity,
    )?;
    match existing(ctx, &fingerprint, "health_snapshot", &snapshot.snapshot_id).await {
        Ok(Some(record)) => return Ok(Ok(record)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    let state = encode(snapshot)?;
    let inputs = encode(&snapshot.inputs)?;
    let values = [
        text(ctx.tenant),
        text(&snapshot.snapshot_id),
        text(&snapshot.account_id),
        optional(snapshot.plan_id.as_deref()),
        text(&snapshot.rubric_version),
        text(match snapshot.status {
            crm_customer_success::HealthSnapshotStatus::Complete => "complete",
            crm_customer_success::HealthSnapshotStatus::InsufficientData => "insufficient_data",
        }),
        snapshot
            .score
            .map(|score| number(i64::from(score)))
            .unwrap_or(JsValue::NULL),
        text(match snapshot.band {
            crm_customer_success::HealthBand::Healthy => "healthy",
            crm_customer_success::HealthBand::Watch => "watch",
            crm_customer_success::HealthBand::AtRisk => "at_risk",
            crm_customer_success::HealthBand::Unknown => "unknown",
        }),
        number(i64::from(snapshot.healthy_threshold)),
        number(i64::from(snapshot.watch_threshold)),
        text(&inputs),
        text(&state),
        number(snapshot.version),
        number(snapshot.created_at_unix_nanos),
        text(ctx.key),
        text(&fingerprint),
        text(ctx.request_id),
        text(ctx.actor),
    ];
    let write = bind(
        ctx.db,
        "INSERT INTO crm_customer_success_health_snapshots(tenant,id,account_id,plan_id,rubric_version,status,score,band,healthy_threshold,watch_threshold,inputs,state,version,created_at,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
        &values,
    )?
    .run()
    .await;
    Ok(finish(
        ctx,
        &fingerprint,
        "health_snapshot",
        &snapshot.snapshot_id,
        write,
    )
    .await)
}

pub(crate) async fn list_health_snapshots(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    plan_id: Option<&str>,
    offset: i64,
    size: usize,
) -> Result<(Vec<HealthSnapshot>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT state FROM crm_customer_success_health_snapshots WHERE tenant=? AND account_id=? AND (? IS NULL OR plan_id=?) ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?",
        &[
            text(tenant),
            text(account_id),
            optional(plan_id),
            optional(plan_id),
            number((size + 1) as i64),
            number(offset),
        ],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    let snapshots = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((snapshots, next))
}

pub(crate) async fn get_health_snapshot(
    db: &D1Database,
    tenant: &str,
    snapshot_id: &str,
) -> Result<Option<HealthSnapshot>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_health_snapshots WHERE tenant=? AND id=?",
        &[text(tenant), text(snapshot_id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

pub(crate) async fn latest_health(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    plan_id: Option<&str>,
) -> Result<Option<HealthSnapshot>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_health_snapshots WHERE tenant=? AND account_id=? AND (? IS NULL OR plan_id=? OR plan_id IS NULL) ORDER BY created_at DESC,id DESC LIMIT 1",
        &[text(tenant), text(account_id), optional(plan_id), optional(plan_id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

// Read only the newest immutable snapshot for each authorized Account ID.
pub(crate) async fn latest_health_portfolio(
    db: &D1Database,
    tenant: &str,
    account_ids: &[String],
    as_of: i64,
) -> Result<Vec<HealthSnapshot>> {
    let ids = serde_json::to_string(account_ids)
        .map_err(|error| worker::Error::RustError(error.to_string()))?;
    let rows = bind(
        db,
        "SELECT s.state FROM json_each(?) a JOIN crm_customer_success_health_snapshots s ON s.tenant=? AND s.id=(SELECT h.id FROM crm_customer_success_health_snapshots h WHERE h.tenant=? AND h.account_id=a.value AND h.created_at<=? ORDER BY h.created_at DESC,h.id DESC LIMIT 1) ORDER BY a.value",
        &[text(&ids), text(tenant), text(tenant), number(as_of)],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    rows.into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect()
}

pub(crate) async fn list_plan_history(
    db: &D1Database,
    tenant: &str,
    plan_id: &str,
    offset: i64,
    size: usize,
) -> Result<(Vec<HistoryRow>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT aggregate_kind,aggregate_id,plan_id,version,action,state,actor,CAST(occurred_at AS TEXT) AS occurred_at FROM crm_customer_success_events WHERE tenant=? AND plan_id=? ORDER BY occurred_at DESC,aggregate_kind,aggregate_id,version DESC LIMIT ? OFFSET ?",
        &[text(tenant), text(plan_id), number((size + 1) as i64), number(offset)],
    )?
    .all()
    .await?
    .results::<HistoryRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    Ok((rows, next))
}

pub(crate) async fn receipt_evidence(
    db: &D1Database,
    tenant: &str,
    key: &str,
    kind: &str,
    resource_id: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(
        db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_customer_success_receipts WHERE tenant=? AND key=?",
        &[text(tenant), text(key)],
    )?
    .first::<Receipt>(None)
    .await?;
    Ok(row
        .filter(|receipt| receipt.resource_kind == kind && receipt.resource_id == resource_id)
        .map(|receipt| (receipt.version, receipt.original_request_id)))
}

pub(crate) struct ReviewVersion<'a, T> {
    pub kind: &'static str,
    pub id: &'a str,
    pub account_id: &'a str,
    pub account_version: i64,
    pub version: i64,
    pub state: &'a T,
}

async fn review_prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(
        ctx.db,
        "SELECT idem_digest AS digest,kind AS resource_kind,id AS resource_id,version,state,request_id AS original_request_id FROM crm_customer_success_review_versions WHERE tenant=? AND idem_key=?",
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

pub(crate) async fn replay_review<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
    kind: &str,
    resource_id: &str,
) -> WriteResult<Option<Saved<T>>> {
    match review_prior(ctx).await {
        Ok(Some(row)) => saved(row, fingerprint, kind, resource_id, ctx).map(Some),
        Ok(None) => ensure_key_scope(ctx, "review").await.map(|()| None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

pub(crate) async fn save_review_version<T: Serialize + DeserializeOwned>(
    ctx: &Context<'_>,
    record: ReviewVersion<'_, T>,
    fingerprint: &str,
) -> Result<WriteResult<Saved<T>>> {
    let state = encode(record.state)?;
    let write = bind(
        ctx.db,
        "INSERT INTO crm_customer_success_review_versions(tenant,kind,id,account_id,account_version,version,state,occurred_at,idem_key,idem_digest,request_id,actor) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12 WHERE COALESCE((SELECT MAX(version) FROM crm_customer_success_review_versions WHERE tenant=?1 AND kind=?2 AND id=?3),0)=CAST(?6 AS INTEGER)-1 AND NOT EXISTS(SELECT 1 FROM crm_customer_success_review_versions WHERE tenant=?1 AND kind=?2 AND id=?3 AND (account_id<>?4 OR account_version>CAST(?5 AS INTEGER) OR occurred_at>CAST(?8 AS INTEGER) OR (?2='customer_review' AND json_extract(state,'$.kind') IS NOT json_extract(?7,'$.kind')))) ON CONFLICT DO NOTHING",
        &[
            text(ctx.tenant),
            text(record.kind),
            text(record.id),
            text(record.account_id),
            number(record.account_version),
            number(record.version),
            text(&state),
            number(crate::now_nanos()),
            text(ctx.key),
            text(fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
        ],
    )?
    .run()
    .await;
    let result = match d1_write::confirm(
        write,
        review_prior(ctx),
        "CUSTOMER_SUCCESS_REVIEW_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await
    {
        Ok(Confirmation::Applied) => replay_review(ctx, fingerprint, record.kind, record.id)
            .await
            .and_then(|value| value.ok_or_else(|| uncertain(ReceiptUncertainty::NotFound))),
        Ok(Confirmation::Replayed(row)) => saved(row, fingerprint, record.kind, record.id, ctx),
        Err(error) => match ensure_key_scope(ctx, "review").await {
            Err(conflict) => Err(conflict),
            Ok(()) => Err(error),
        },
    };
    Ok(result)
}

pub(crate) async fn list_review_versions<T: DeserializeOwned>(
    db: &D1Database,
    tenant: &str,
    kind: &str,
    account_id: &str,
    offset: i64,
    size: usize,
) -> Result<(Vec<T>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT state FROM crm_customer_success_review_versions WHERE tenant=? AND kind=? AND account_id=? ORDER BY id,version DESC LIMIT ? OFFSET ?",
        &[
            text(tenant),
            text(kind),
            text(account_id),
            number((size + 1) as i64),
            number(offset),
        ],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    let records = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((records, next))
}

pub(crate) async fn get_risk_playbook(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    playbook_id: &str,
    version: i64,
) -> Result<Option<crm_customer_success::RiskPlaybook>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_review_versions WHERE tenant=? AND account_id=? AND kind='risk_playbook' AND id=? AND version=?",
        &[text(tenant), text(account_id), text(playbook_id), number(version)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

pub(crate) async fn previous_complete_health(
    db: &D1Database,
    tenant: &str,
    snapshot: &HealthSnapshot,
) -> Result<Option<HealthSnapshot>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_health_snapshots WHERE tenant=?1 AND account_id=?2 AND status='complete' AND (created_at<CAST(?3 AS INTEGER) OR (created_at=CAST(?3 AS INTEGER) AND id<?4)) ORDER BY created_at DESC,id DESC LIMIT 1",
        &[
            text(tenant),
            text(&snapshot.account_id),
            number(snapshot.created_at_unix_nanos),
            text(&snapshot.snapshot_id),
        ],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

#[derive(Deserialize)]
pub(crate) struct RiskRow {
    pub state: String,
    pub task_version: Option<i64>,
    pub request_id: String,
    pub actor: String,
    pub idem_key: String,
    pub idem_digest: String,
}

impl RiskRow {
    pub(crate) fn evaluation(&self) -> Result<crm_customer_success::RiskEvaluation> {
        serde_json::from_str(&self.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    }
}

pub(crate) async fn risk_by_key(ctx: &Context<'_>) -> Result<Option<RiskRow>> {
    bind(
        ctx.db,
        "SELECT state,task_version,request_id,actor,idem_key,idem_digest FROM crm_customer_success_risk_evaluations WHERE tenant=?1 AND idem_key=?2 UNION ALL SELECT e.state,e.task_version,e.request_id,e.actor,r.idem_key,r.idem_digest FROM crm_customer_success_risk_requests r JOIN crm_customer_success_risk_evaluations e ON e.tenant=r.tenant AND e.playbook_id=r.playbook_id AND e.playbook_version=r.playbook_version AND e.snapshot_id=r.snapshot_id WHERE r.tenant=?1 AND r.idem_key=?2",
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

pub(crate) async fn risk_by_snapshot(
    db: &D1Database,
    tenant: &str,
    playbook_id: &str,
    version: i64,
    snapshot_id: &str,
) -> Result<Option<RiskRow>> {
    bind(
        db,
        "SELECT state,task_version,request_id,actor,idem_key,idem_digest FROM crm_customer_success_risk_evaluations WHERE tenant=? AND playbook_id=? AND playbook_version=? AND snapshot_id=?",
        &[
            text(tenant),
            text(playbook_id),
            number(version),
            text(snapshot_id),
        ],
    )?
    .first(None)
    .await
}

pub(crate) async fn reserve_risk(
    ctx: &Context<'_>,
    evaluation: &crm_customer_success::RiskEvaluation,
    fingerprint: &str,
) -> Result<WriteResult<RiskRow>> {
    let state = encode(evaluation)?;
    let decision = match evaluation.decision {
        crm_customer_success::RiskDecision::InsufficientData => "insufficient_data",
        crm_customer_success::RiskDecision::BelowThreshold => "below_threshold",
        crm_customer_success::RiskDecision::AlreadyAtRisk => "already_at_risk",
        crm_customer_success::RiskDecision::ThresholdCrossed => "threshold_crossed",
    };
    let write = bind(
        ctx.db,
        "INSERT INTO crm_customer_success_risk_evaluations(tenant,account_id,playbook_id,playbook_version,snapshot_id,previous_snapshot_id,decision,task_id,state,idem_key,idem_digest,request_id,actor,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,playbook_id,playbook_version,snapshot_id) DO NOTHING",
        &[
            text(ctx.tenant),
            text(&evaluation.account_id),
            text(&evaluation.playbook_id),
            number(evaluation.playbook_version),
            text(&evaluation.snapshot_id),
            optional(evaluation.previous_snapshot_id.as_deref()),
            text(decision),
            optional(evaluation.task_id.as_deref()),
            text(&state),
            text(ctx.key),
            text(fingerprint),
            text(ctx.request_id),
            text(ctx.actor),
            number(crate::now_nanos()),
        ],
    )?
    .run()
    .await;
    let lookup = || {
        risk_by_snapshot(
            ctx.db,
            ctx.tenant,
            &evaluation.playbook_id,
            evaluation.playbook_version,
            &evaluation.snapshot_id,
        )
    };
    let result = match d1_write::confirm(
        write,
        lookup(),
        "CUSTOMER_SUCCESS_RISK_RESERVATION_CONFLICT",
        UNCONFIRMED,
    )
    .await
    {
        Ok(Confirmation::Applied) => match lookup().await {
            Ok(Some(row)) => Ok(row),
            Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
            Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
        },
        Ok(Confirmation::Replayed(row)) => Ok(row),
        Err(error) => match ensure_key_scope(ctx, "risk").await {
            Err(conflict) => Err(conflict),
            Ok(()) => Err(error),
        },
    };
    Ok(result)
}

pub(crate) async fn confirm_risk_task(
    ctx: &Context<'_>,
    evaluation: &crm_customer_success::RiskEvaluation,
    task_version: i64,
) -> Result<Option<RiskRow>> {
    let write = bind(
        ctx.db,
        "UPDATE crm_customer_success_risk_evaluations SET task_version=?1 WHERE tenant=?2 AND playbook_id=?3 AND playbook_version=?4 AND snapshot_id=?5 AND task_id=?6 AND task_version IS NULL",
        &[
            number(task_version),
            text(ctx.tenant),
            text(&evaluation.playbook_id),
            number(evaluation.playbook_version),
            text(&evaluation.snapshot_id),
            optional(evaluation.task_id.as_deref()),
        ],
    )?
    .run()
    .await;
    let row = risk_by_snapshot(
        ctx.db,
        ctx.tenant,
        &evaluation.playbook_id,
        evaluation.playbook_version,
        &evaluation.snapshot_id,
    )
    .await?;
    if row
        .as_ref()
        .is_some_and(|row| row.task_version == Some(task_version))
    {
        return Ok(row);
    }
    write?;
    Ok(None)
}

pub(crate) async fn list_risk_evaluations(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    offset: i64,
    size: usize,
) -> Result<(Vec<RiskRow>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT state,task_version,request_id,actor,idem_key,idem_digest FROM crm_customer_success_risk_evaluations WHERE tenant=? AND account_id=? ORDER BY occurred_at DESC,playbook_id,playbook_version DESC,snapshot_id LIMIT ? OFFSET ?",
        &[
            text(tenant),
            text(account_id),
            number((size + 1) as i64),
            number(offset),
        ],
    )?
    .all()
    .await?
    .results::<RiskRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    Ok((rows, next))
}

#[derive(Deserialize)]
pub(crate) struct ReviewReceiptEvidence {
    pub version: i64,
    pub original_request_id: String,
}

pub(crate) async fn review_mutation_evidence(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    resource_id: &str,
    key: &str,
) -> Result<Option<ReviewReceiptEvidence>> {
    bind(
        db,
        "SELECT version,request_id AS original_request_id FROM crm_customer_success_review_versions WHERE tenant=?1 AND account_id=?2 AND id=?3 AND idem_key=?4 UNION ALL SELECT 1 AS version,request_id AS original_request_id FROM crm_customer_success_risk_evaluations WHERE tenant=?1 AND account_id=?2 AND snapshot_id=?3 AND idem_key=?4 AND (task_id IS NULL OR task_version IS NOT NULL) UNION ALL SELECT 1 AS version,e.request_id AS original_request_id FROM crm_customer_success_risk_requests r JOIN crm_customer_success_risk_evaluations e ON e.tenant=r.tenant AND e.playbook_id=r.playbook_id AND e.playbook_version=r.playbook_version AND e.snapshot_id=r.snapshot_id WHERE r.tenant=?1 AND e.account_id=?2 AND r.snapshot_id=?3 AND r.idem_key=?4 AND (e.task_id IS NULL OR e.task_version IS NOT NULL)",
        &[text(tenant), text(account_id), text(resource_id), text(key)],
    )?
    .first(None)
    .await
}

pub(crate) async fn bind_risk_request(
    ctx: &Context<'_>,
    evaluation: &crm_customer_success::RiskEvaluation,
    fingerprint: &str,
) -> Result<WriteResult<()>> {
    let write = bind(
        ctx.db,
        "INSERT INTO crm_customer_success_risk_requests(tenant,idem_key,idem_digest,playbook_id,playbook_version,snapshot_id,request_id,actor) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(tenant,idem_key) DO NOTHING",
        &[
            text(ctx.tenant),
            text(ctx.key),
            text(fingerprint),
            text(&evaluation.playbook_id),
            number(evaluation.playbook_version),
            text(&evaluation.snapshot_id),
            text(ctx.request_id),
            text(ctx.actor),
        ],
    )?
    .run()
    .await;
    let result = match risk_by_key(ctx).await {
        Ok(Some(row)) if row.idem_digest == fingerprint => Ok(()),
        Ok(Some(_)) => Err(conflict("CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT")),
        Ok(None) => match write {
            Ok(_) => Err(conflict("CUSTOMER_SUCCESS_IDEMPOTENCY_CONFLICT")),
            Err(_) => Err(uncertain(ReceiptUncertainty::NotFound)),
        },
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    };
    Ok(result)
}

#[derive(Deserialize)]
pub(crate) struct RenewalHistoryRow {
    pub state: String,
    pub version: i64,
    pub action: String,
    pub actor: String,
    pub request_id: String,
    pub occurred_at: String,
}

async fn renewal_prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,
        "SELECT digest,resource_kind,resource_id,version,state,original_request_id FROM crm_customer_success_renewal_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)])?.first(None).await
}

async fn renewal_existing(
    ctx: &Context<'_>,
    fingerprint: &str,
    record_id: &str,
) -> WriteResult<Option<Saved<RenewalCoordination>>> {
    match renewal_prior(ctx).await {
        Ok(Some(row)) => saved(row, fingerprint, "renewal_coordination", record_id, ctx).map(Some),
        Ok(None) => ensure_key_scope(ctx, "renewal").await.map(|()| None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

async fn renewal_finish(
    ctx: &Context<'_>,
    fingerprint: &str,
    record_id: &str,
    write: Result<worker::D1Result>,
) -> WriteResult<Saved<RenewalCoordination>> {
    match d1_write::confirm(
        write,
        renewal_prior(ctx),
        "CUSTOMER_SUCCESS_RENEWAL_WRITE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Applied => renewal_existing(ctx, fingerprint, record_id)
            .await?
            .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound)),
        Confirmation::Replayed(row) => {
            saved(row, fingerprint, "renewal_coordination", record_id, ctx)
        }
    }
}

pub(crate) async fn get_renewal(
    db: &D1Database,
    tenant: &str,
    record_id: &str,
) -> Result<Option<RenewalCoordination>> {
    let row = bind(
        db,
        "SELECT state FROM crm_customer_success_renewal_records WHERE tenant=? AND id=?",
        &[text(tenant), text(record_id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

pub(crate) async fn get_renewal_version(
    db: &D1Database,
    tenant: &str,
    record_id: &str,
    version: i64,
) -> Result<Option<RenewalCoordination>> {
    let row = bind(db, "SELECT state FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=? AND version=?",
        &[text(tenant), text(record_id), number(version)])?.first::<StateRow>(None).await?;
    row.map(|row| {
        serde_json::from_str(&row.state)
            .map_err(|error| worker::Error::RustError(error.to_string()))
    })
    .transpose()
}

#[derive(Deserialize)]
struct PresentRow {
    present: i64,
}

pub(crate) async fn has_renewal_successor(
    db: &D1Database,
    tenant: &str,
    record_id: &str,
) -> Result<bool> {
    let row = bind(db,
        "SELECT 1 AS present FROM crm_customer_success_renewal_records WHERE tenant=? AND supersedes_record_id=? LIMIT 1",
        &[text(tenant), text(record_id)])?.first::<PresentRow>(None).await?;
    Ok(row.is_some_and(|row| row.present == 1))
}

pub(crate) async fn is_active_identity(
    db: &D1Database,
    tenant: &str,
    identity: &str,
) -> Result<bool> {
    let Ok(email) = crate::access_members::email(identity) else {
        return Ok(false);
    };
    crate::access_members::valid_assignee(db, tenant, &email).await
}

pub(crate) async fn customer_review_source_account(
    db: &D1Database,
    tenant: &str,
    review_id: &str,
    version: i64,
) -> Result<Option<String>> {
    #[derive(Deserialize)]
    struct AccountRow {
        account_id: String,
    }
    let row = bind(db,
        "SELECT account_id FROM crm_customer_success_review_versions WHERE tenant=? AND kind='customer_review' AND id=? AND version=?",
        &[text(tenant), text(review_id), number(version)])?.first::<AccountRow>(None).await?;
    Ok(row.map(|row| row.account_id))
}

#[derive(Deserialize)]
struct RequestRow {
    request_id: String,
}

async fn renewal_alias_receipt(
    ctx: &Context<'_>,
    fingerprint: &str,
    record_id: &str,
    snapshot: &RenewalCoordination,
    original_request_id: &str,
) -> WriteResult<Saved<RenewalCoordination>> {
    let state = match encode(snapshot) {
        Ok(state) => state,
        Err(_) => return Err(uncertain(ReceiptUncertainty::DecodeFailed)),
    };
    let write = bind(ctx.db,
        "INSERT INTO crm_customer_success_renewal_receipts(tenant,key,digest,resource_kind,resource_id,version,state,original_request_id,created_at,actor) VALUES(?,?,?,'renewal_coordination',?,?,?,?,?,?) ON CONFLICT(tenant,key) DO NOTHING",
        &[text(ctx.tenant), text(ctx.key), text(fingerprint), text(record_id),
          number(snapshot.version), text(&state), text(original_request_id),
          number(crate::now_nanos()), text(ctx.actor)])
        .map_err(|_| uncertain(ReceiptUncertainty::ReadFailed))?.run().await;
    match renewal_prior(ctx).await {
        Ok(Some(row)) => saved(row, fingerprint, "renewal_coordination", record_id, ctx),
        Ok(None) => match write {
            Ok(_) => Err(uncertain(ReceiptUncertainty::NotFound)),
            Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
        },
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

pub(crate) async fn save_renewal(
    ctx: &Context<'_>,
    record: &RenewalCoordination,
    create: bool,
    fingerprint: &str,
) -> Result<WriteResult<Saved<RenewalCoordination>>> {
    if !valid_id(&record.record_id) || !valid_id(&record.plan_id) || !valid_id(&record.account_id) {
        return Ok(Err(invalid("CUSTOMER_SUCCESS_RENEWAL_ID_INVALID")));
    }
    match renewal_existing(ctx, fingerprint, &record.record_id).await {
        Ok(Some(saved)) => return Ok(Ok(saved)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }

    if create
        && let Some(original) =
            get_renewal_version(ctx.db, ctx.tenant, &record.record_id, 1).await?
    {
        if !original.equivalent_create_intent(record) {
            return Ok(Err(conflict("CUSTOMER_SUCCESS_RENEWAL_DEDUP_CONFLICT")));
        }
        let Some(original_request_id) = bind(ctx.db,
            "SELECT request_id FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=? AND version=1",
            &[text(ctx.tenant), text(&record.record_id)])?
            .first::<RequestRow>(None).await?
            .map(|row| row.request_id)
        else {
            return Ok(Err(uncertain(ReceiptUncertainty::NotFound)));
        };
        return Ok(renewal_alias_receipt(
            ctx,
            fingerprint,
            &record.record_id,
            &original,
            &original_request_id,
        )
        .await);
    }

    let state = encode(record)?;
    let link = record.linked_deal_snapshot.as_ref();
    let linked_status = link.map(|value| match value.status {
        SalesDealStatus::Open => "open",
        SalesDealStatus::Won => "won",
        SalesDealStatus::Lost => "lost",
    });
    let values = [
        text(ctx.tenant),
        text(&record.record_id),
        text(&record.plan_id),
        text(&record.account_id),
        number(record.account_version),
        number(record.plan_version),
        text(record.opportunity_kind.as_str()),
        text(record.source_kind.as_str()),
        text(&record.source_id),
        number(record.source_version),
        number(i64::from(record.period_start_epoch_day)),
        number(i64::from(record.period_end_epoch_day)),
        number(i64::from(record.due_date_epoch_day)),
        text(&record.owner_identity),
        text(record.decision.as_str()),
        text(&record.next_action),
        optional(record.reason.as_deref()),
        optional(record.evidence.as_deref()),
        link.map(|value| text(&value.deal_id))
            .unwrap_or(JsValue::NULL),
        link.map(|value| number(value.version))
            .unwrap_or(JsValue::NULL),
        linked_status.map(text).unwrap_or(JsValue::NULL),
        link.map(|value| number(value.updated_at_unix_nanos))
            .unwrap_or(JsValue::NULL),
        optional(record.supersedes_record_id.as_deref()),
        number(record.version),
        text(&state),
        number(record.created_at_unix_nanos),
        number(record.updated_at_unix_nanos),
        text(ctx.key),
        text(fingerprint),
        text(ctx.request_id),
        text(ctx.actor),
    ];
    let write = if create {
        bind(ctx.db,
            "INSERT INTO crm_customer_success_renewal_records(tenant,id,plan_id,account_id,account_version,plan_version,opportunity_kind,source_kind,source_id,source_version,period_start_epoch_day,period_end_epoch_day,due_date_epoch_day,owner_identity,decision,next_action,reason,evidence,linked_deal_id,linked_deal_version,linked_deal_status_snapshot,linked_deal_updated_at,supersedes_record_id,version,state,created_at,updated_at,idem_key,idem_digest,request_id,actor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant,id) DO NOTHING",
            &values)?.run().await
    } else {
        let expected = record.version - 1;
        bind(ctx.db,
            "UPDATE crm_customer_success_renewal_records SET due_date_epoch_day=?3,owner_identity=?4,decision=?5,next_action=?6,reason=?7,evidence=?8,linked_deal_id=?9,linked_deal_version=?10,linked_deal_status_snapshot=?11,linked_deal_updated_at=?12,version=?13,state=?14,updated_at=?16,idem_key=?17,idem_digest=?18,request_id=?19,actor=?20,plan_version=?22,account_version=?23 WHERE tenant=?1 AND id=?2 AND version=CAST(?21 AS INTEGER)",
            &[text(ctx.tenant), text(&record.record_id),
              number(i64::from(record.due_date_epoch_day)), text(&record.owner_identity),
              text(record.decision.as_str()), text(&record.next_action),
              optional(record.reason.as_deref()), optional(record.evidence.as_deref()),
              link.map(|value| text(&value.deal_id)).unwrap_or(JsValue::NULL),
              link.map(|value| number(value.version)).unwrap_or(JsValue::NULL),
              linked_status.map(text).unwrap_or(JsValue::NULL),
              link.map(|value| number(value.updated_at_unix_nanos)).unwrap_or(JsValue::NULL),
              number(record.version), text(&state), number(record.created_at_unix_nanos),
              number(record.updated_at_unix_nanos), text(ctx.key), text(fingerprint),
              text(ctx.request_id), text(ctx.actor), number(expected),
              number(record.plan_version), number(record.account_version)])?.run().await
    };

    match renewal_finish(ctx, fingerprint, &record.record_id, write).await {
        Ok(saved) => Ok(Ok(saved)),
        Err(error) if create => {
            match get_renewal_version(ctx.db, ctx.tenant, &record.record_id, 1).await {
                Ok(Some(original)) if original.equivalent_create_intent(record) => {
                    let Some(original_request_id) = bind(ctx.db,
                    "SELECT request_id FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=? AND version=1",
                    &[text(ctx.tenant), text(&record.record_id)])?
                    .first::<RequestRow>(None).await?
                    .map(|row| row.request_id)
                    else {
                        return Ok(Err(uncertain(ReceiptUncertainty::NotFound)));
                    };
                    Ok(renewal_alias_receipt(
                        ctx,
                        fingerprint,
                        &record.record_id,
                        &original,
                        &original_request_id,
                    )
                    .await)
                }
                Ok(Some(_)) => Ok(Err(conflict("CUSTOMER_SUCCESS_RENEWAL_DEDUP_CONFLICT"))),
                Ok(None) => Ok(Err(error)),
                Err(_) => Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
            }
        }
        Err(error) => Ok(Err(error)),
    }
}

pub(crate) struct RenewalListQuery<'a> {
    pub account_id: Option<&'a str>,
    pub plan_id: Option<&'a str>,
    pub opportunity_kind: Option<&'a str>,
    pub decision: Option<&'a str>,
    pub owner_identity: Option<&'a str>,
    pub due_from_epoch_day: Option<i32>,
    pub due_to_epoch_day: Option<i32>,
    pub link_filter: Option<bool>,
    pub subscription_id: Option<&'a str>,
    pub contract_id: Option<&'a str>,
    pub commercial_period_start: Option<i64>,
    pub commercial_period_end: Option<i64>,
    pub include_superseded: bool,
    pub sort: &'a str,
    pub offset: i64,
    pub size: usize,
}

pub(crate) async fn list_renewals(
    db: &D1Database,
    tenant: &str,
    query: RenewalListQuery<'_>,
) -> Result<(Vec<RenewalCoordination>, Option<String>)> {
    let RenewalListQuery {
        account_id,
        plan_id,
        opportunity_kind,
        decision,
        owner_identity,
        due_from_epoch_day,
        due_to_epoch_day,
        link_filter,
        subscription_id,
        contract_id,
        commercial_period_start,
        commercial_period_end,
        include_superseded,
        sort,
        offset,
        size,
    } = query;
    let order = match sort {
        "due_date_desc" => "due_date_epoch_day DESC,updated_at DESC",
        "updated_desc" => "updated_at DESC,due_date_epoch_day ASC",
        "owner_asc" => "owner_identity COLLATE NOCASE ASC,due_date_epoch_day ASC",
        _ => "due_date_epoch_day ASC,updated_at DESC",
    };
    let sql = format!(
        "SELECT state FROM crm_customer_success_renewal_records r WHERE tenant=?1 AND (?2 IS NULL OR account_id=?2) AND (?3 IS NULL OR plan_id=?3) AND (?4 IS NULL OR opportunity_kind=?4) AND (?5 IS NULL OR decision=?5) AND (?6 IS NULL OR owner_identity=?6) AND (?7 IS NULL OR due_date_epoch_day>=?7) AND (?8 IS NULL OR due_date_epoch_day<=?8) AND (?9 IS NULL OR (CAST(?9 AS INTEGER)=1 AND r.linked_deal_id IS NOT NULL) OR (CAST(?9 AS INTEGER)=0 AND r.linked_deal_id IS NULL)) AND (CAST(?10 AS INTEGER)=1 OR NOT EXISTS(SELECT 1 FROM crm_customer_success_renewal_records child WHERE child.tenant=r.tenant AND child.supersedes_record_id=r.id)) AND (?11 IS NULL OR json_extract(r.state,'$.commercial_period.subscription_id')=?11) AND (?12 IS NULL OR json_extract(r.state,'$.commercial_period.contract_id')=?12) AND (?13 IS NULL OR json_extract(r.state,'$.commercial_period.start_unix_nanos')=CAST(?13 AS INTEGER)) AND (?14 IS NULL OR json_extract(r.state,'$.commercial_period.end_unix_nanos')=CAST(?14 AS INTEGER)) ORDER BY {order},id ASC LIMIT ?15 OFFSET ?16"
    );
    let mut rows = bind(
        db,
        &sql,
        &[
            text(tenant),
            optional(account_id),
            optional(plan_id),
            optional(opportunity_kind),
            optional(decision),
            optional(owner_identity),
            due_from_epoch_day
                .map(|value| number(i64::from(value)))
                .unwrap_or(JsValue::NULL),
            due_to_epoch_day
                .map(|value| number(i64::from(value)))
                .unwrap_or(JsValue::NULL),
            link_filter
                .map(|value| number(if value { 1 } else { 0 }))
                .unwrap_or(JsValue::NULL),
            number(if include_superseded { 1 } else { 0 }),
            optional(subscription_id),
            optional(contract_id),
            commercial_period_start.map(number).unwrap_or(JsValue::NULL),
            commercial_period_end.map(number).unwrap_or(JsValue::NULL),
            number((size + 1) as i64),
            number(offset),
        ],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    let records = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.state)
                .map_err(|error| worker::Error::RustError(error.to_string()))
        })
        .collect::<Result<Vec<RenewalCoordination>>>()?;
    Ok((records, next))
}

pub(crate) async fn list_renewal_history(
    db: &D1Database,
    tenant: &str,
    record_id: &str,
    offset: i64,
    size: usize,
) -> Result<(Vec<RenewalHistoryRow>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT state,version,action,actor,request_id,CAST(occurred_at AS TEXT) AS occurred_at FROM crm_customer_success_renewal_versions WHERE tenant=? AND record_id=? ORDER BY version DESC LIMIT ? OFFSET ?",
        &[text(tenant), text(record_id), number((size + 1) as i64), number(offset)])?
        .all().await?.results::<RenewalHistoryRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    Ok((rows, next))
}

pub(crate) async fn renewal_mutation_evidence(
    db: &D1Database,
    tenant: &str,
    record_id: &str,
    key: &str,
) -> Result<Option<ReviewReceiptEvidence>> {
    bind(db,
        "SELECT version,original_request_id FROM crm_customer_success_renewal_receipts WHERE tenant=? AND key=? AND resource_kind='renewal_coordination' AND (?='' OR resource_id=?)",
        &[text(tenant), text(key), text(record_id), text(record_id)])?.first(None).await
}

pub(crate) async fn replay_renewal(
    ctx: &Context<'_>,
    fingerprint: &str,
    record_id: &str,
) -> WriteResult<Option<Saved<RenewalCoordination>>> {
    renewal_existing(ctx, fingerprint, record_id).await
}

#[derive(Deserialize)]
struct IdRow {
    id: String,
}

pub(crate) async fn renewal_successor_id(
    db: &D1Database,
    tenant: &str,
    record_id: &str,
) -> Result<Option<String>> {
    let row = bind(db,
        "SELECT id FROM crm_customer_success_renewal_records WHERE tenant=? AND supersedes_record_id=? LIMIT 1",
        &[text(tenant), text(record_id)])?.first::<IdRow>(None).await?;
    Ok(row.map(|row| row.id))
}

pub(crate) async fn renewal_by_deal(
    db: &D1Database,
    tenant: &str,
    deal_id: &str,
) -> Result<Option<String>> {
    let row = bind(db,
        "SELECT r.id FROM crm_customer_success_renewal_records r WHERE r.tenant=? AND r.linked_deal_id=? AND NOT EXISTS(SELECT 1 FROM crm_customer_success_renewal_records child WHERE child.tenant=r.tenant AND child.supersedes_record_id=r.id) LIMIT 1",
        &[text(tenant), text(deal_id)])?.first::<IdRow>(None).await?;
    Ok(row.map(|row| row.id))
}
