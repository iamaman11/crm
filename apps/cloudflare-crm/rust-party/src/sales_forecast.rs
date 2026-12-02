//! Sales forecast D1 persistence. Each append is an immutable receipt.
use super::{
    access_members, bind, d1_write,
    diagnostics::{MutationFailure, ReceiptUncertainty},
    now_nanos, sales_deals, sales_performance, sales_territories,
};
use crm_module_sdk::ErrorCategory;
use crm_sales::{
    ForecastAction, ForecastAdjustment, ForecastDecision, ForecastRevision, ForecastSubmission,
    SalesQuotaScope,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "SALES_FORECAST_COMMIT_UNCONFIRMED";

pub(super) struct Context<'a> {
    pub db: &'a D1Database,
    pub tenant: &'a str,
    pub actor: &'a str,
    pub admin: bool,
    pub request_id: &'a str,
    pub key: &'a str,
}

#[derive(Serialize)]
pub(super) enum Command {
    Submit {
        report_id: String,
        quota_version: i64,
        currency_code: String,
        adjustments: Vec<ForecastAdjustment>,
    },
    Decide {
        action: ForecastAction,
        reason: String,
    },
}

#[derive(Deserialize)]
pub(super) struct Event {
    state: String,
    digest: String,
    pub original_request_id: String,
}

impl Event {
    pub(super) fn revision(&self) -> Result<ForecastRevision> {
        ForecastRevision::decode(&self.state).map_err(|e| worker::Error::RustError(e.code))
    }
}

pub(super) struct Saved {
    pub revision: ForecastRevision,
    pub original_request_id: String,
    pub replayed: bool,
}

fn txt(s: &str) -> JsValue {
    JsValue::from_str(s)
}

fn num(n: i64) -> JsValue {
    txt(&n.to_string())
}

fn uncertain(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}

fn rejected(code: &str, category: ErrorCategory) -> MutationFailure {
    d1_write::rejected(code, category)
}

fn read_failed(_: worker::Error) -> MutationFailure {
    uncertain(ReceiptUncertainty::ReadFailed)
}

pub(super) async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Event>> {
    bind(
        db,
        "SELECT state,idem_digest AS digest,request_id AS original_request_id FROM crm_sales_forecast_events WHERE tenant=? AND idem_key=?",
        &[txt(tenant), txt(key)],
    )?
    .first::<Event>(None)
    .await
}

pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    quota_id: &str,
    version: Option<i64>,
) -> Result<Option<ForecastRevision>> {
    let event = bind(
        db,
        "SELECT state,idem_digest AS digest,request_id AS original_request_id FROM crm_sales_forecast_events WHERE tenant=? AND quota_id=? AND (?3 IS NULL OR version=CAST(?3 AS INTEGER)) ORDER BY version DESC LIMIT 1",
        &[txt(tenant), txt(quota_id), version.map_or(JsValue::NULL, num)],
    )?
    .first::<Event>(None)
    .await?;
    event.map(|row| row.revision()).transpose()
}

pub(super) async fn history(
    db: &D1Database,
    tenant: &str,
    quota_id: &str,
    after: i64,
    size: usize,
) -> Result<(Vec<ForecastRevision>, i64)> {
    let rows = bind(
        db,
        "SELECT state,idem_digest AS digest,request_id AS original_request_id FROM crm_sales_forecast_events WHERE tenant=? AND quota_id=? AND version>CAST(? AS INTEGER) ORDER BY version LIMIT ?",
        &[txt(tenant), txt(quota_id), num(after), JsValue::from_f64((size+1) as f64)],
    )?
    .all()
    .await?
    .results::<Event>()?;
    let more = rows.len() > size;
    let history = rows
        .into_iter()
        .take(size)
        .map(|r| r.revision())
        .collect::<Result<Vec<_>>>()?;
    let next = if more {
        history.last().map_or(0, |r| r.version)
    } else {
        0
    };
    Ok((history, next))
}

fn replay(event: Event, digest: &str, replayed: bool) -> d1_write::WriteResult<Saved> {
    if event.digest != digest {
        return Err(rejected(
            "SALES_FORECAST_IDEMPOTENCY_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    let revision = event
        .revision()
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok(Saved {
        revision,
        original_request_id: event.original_request_id,
        replayed,
    })
}

fn status_name(status: ForecastDecision) -> &'static str {
    match status {
        ForecastDecision::Submitted => "submitted",
        ForecastDecision::InReview => "in_review",
        ForecastDecision::Approved => "approved",
        ForecastDecision::Rejected => "rejected",
        ForecastDecision::Superseded => "superseded",
    }
}

async fn prepare(
    ctx: &Context<'_>,
    quota_id: &str,
    expected: Option<i64>,
    command: Command,
) -> d1_write::WriteResult<ForecastRevision> {
    let old = get(ctx.db, ctx.tenant, quota_id, None)
        .await
        .map_err(read_failed)?;
    if old.as_ref().map(|r| r.version) != expected {
        return Err(rejected(
            "SALES_FORECAST_VERSION_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    let now = now_nanos();
    match command {
        Command::Submit {
            report_id,
            quota_version,
            currency_code,
            adjustments,
        } => {
            let source = sales_performance::get(ctx.db, ctx.tenant, &report_id)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| {
                    rejected("SALES_FORECAST_SOURCE_NOT_FOUND", ErrorCategory::NotFound)
                })?;
            if source.quota.quota_id != quota_id || source.quota.version != quota_version {
                return Err(rejected(
                    "SALES_FORECAST_SOURCE_CONFLICT",
                    ErrorCategory::Conflict,
                ));
            }
            ForecastRevision::submit(
                old.as_ref(),
                expected,
                ForecastSubmission {
                    source,
                    adjustments,
                    currency_code,
                },
                ctx.actor,
                now,
            )
            .map_err(|e| MutationFailure::Rejected(Box::new(e)))
        }
        Command::Decide { action, reason } => {
            let old =
                old.ok_or_else(|| rejected("SALES_FORECAST_NOT_FOUND", ErrorCategory::NotFound))?;
            old.transition(expected.unwrap_or_default(), action, ctx.actor, reason, now)
                .map_err(|e| MutationFailure::Rejected(Box::new(e)))
        }
    }
}

pub(super) async fn mutate(
    ctx: &Context<'_>,
    quota_id: &str,
    expected: Option<i64>,
    command: Command,
) -> d1_write::WriteResult<Saved> {
    // All writes, including replay, require a currently active human Admin.
    let member = access_members::get(ctx.db, ctx.tenant, ctx.actor)
        .await
        .map_err(read_failed)?;
    let member = member
        .filter(|m| {
            m.active == 1 && m.role == "admin" && ctx.admin && !ctx.actor.starts_with("service:")
        })
        .ok_or_else(|| {
            rejected(
                "SALES_FORECAST_ADMIN_REQUIRED",
                ErrorCategory::Authorization,
            )
        })?;
    let digest = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(ctx.actor, quota_id, expected, &command))
                .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?
        )
    );
    if let Some(prior) = receipt(ctx.db, ctx.tenant, ctx.key)
        .await
        .map_err(read_failed)?
    {
        return replay(prior, &digest, true);
    }
    let action = match &command {
        Command::Submit { .. } => "submit",
        Command::Decide { action, .. } => action.as_str(),
    };
    let next = match prepare(ctx, quota_id, expected, command).await {
        Ok(next) => next,
        Err(error) => {
            return match receipt(ctx.db, ctx.tenant, ctx.key)
                .await
                .map_err(read_failed)?
            {
                Some(event) => replay(event, &digest, true),
                None => Err(error),
            };
        }
    };
    let state =
        serde_json::to_string(&next).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let mut query = String::from(
        "INSERT INTO crm_sales_forecast_events(tenant,quota_id,version,submission_version,report_id,action,status,state,actor,idem_key,idem_digest,request_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_forecast_events WHERE tenant=? AND quota_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_forecast_events WHERE tenant=? AND idem_key=?) AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND role='admin' AND active=1 AND version=CAST(? AS INTEGER))",
    );
    let mut values = vec![
        txt(ctx.tenant),
        txt(quota_id),
        num(next.version),
        num(next.submission_version),
        txt(&next.source.report_id),
        txt(action),
        txt(status_name(next.status)),
        txt(&state),
        txt(ctx.actor),
        txt(ctx.key),
        txt(&digest),
        txt(ctx.request_id),
        txt(ctx.tenant),
        txt(quota_id),
        num(expected.unwrap_or(0)),
        txt(ctx.tenant),
        txt(ctx.key),
        txt(ctx.tenant),
        txt(ctx.actor),
        num(member.version),
    ];
    // Reject and supersede remain available to resolve stale submissions.
    if matches!(action, "submit" | "review" | "approve") {
        let q = &next.source.quota;
        let current =
            sales_territories::get(ctx.db, ctx.tenant, sales_territories::Kind::Quota, quota_id)
                .await
                .map_err(read_failed)?;
        if !matches!(current, Some(sales_territories::Record::Quota(ref quota)) if quota == q && !quota.archived && quota.published)
        {
            if let Some(prior) = receipt(ctx.db, ctx.tenant, ctx.key)
                .await
                .map_err(read_failed)?
            {
                return replay(prior, &digest, true);
            }
            return Err(rejected(
                "SALES_FORECAST_STALE_SOURCE",
                ErrorCategory::Conflict,
            ));
        }
        query.push_str(" AND EXISTS(SELECT 1 FROM crm_sales_quota_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.published')=1 AND json_extract(state,'$.archived')=0)");
        values.extend([txt(ctx.tenant), txt(quota_id), num(q.version)]);
        if let Some(pipeline) = &q.pipeline_id {
            query.push_str(" AND EXISTS(SELECT 1 FROM crm_sales_pipeline_records WHERE tenant=? AND id=? AND json_extract(state,'$.archived')=0)");
            values.extend([txt(ctx.tenant), txt(pipeline)]);
        }
        match &q.scope {
            SalesQuotaScope::Owner(owner) => {
                query.push_str(&sales_deals::owner_guard(Some(owner)));
                sales_deals::owner_parameters(&mut values, ctx.tenant, Some(owner));
            }
            SalesQuotaScope::Territory(id) => {
                query.push_str(" AND EXISTS(SELECT 1 FROM crm_sales_territory_records WHERE tenant=? AND id=? AND json_extract(state,'$.archived')=0)");
                values.extend([txt(ctx.tenant), txt(id)]);
            }
            SalesQuotaScope::Tenant => {}
        }
        if action != "submit" {
            query.push_str(" AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND role='admin')");
            values.extend([txt(ctx.tenant), txt(&next.submitted_by)]);
        }
    }
    let write = bind(ctx.db, &query, &values)
        .map_err(read_failed)?
        .run()
        .await;
    match d1_write::confirm(
        write,
        receipt(ctx.db, ctx.tenant, ctx.key),
        "SALES_FORECAST_WRITE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        d1_write::Confirmation::Replayed(event) => replay(event, &digest, true),
        d1_write::Confirmation::Applied => {
            let event = receipt(ctx.db, ctx.tenant, ctx.key)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound))?;
            replay(event, &digest, false)
        }
    }
}
