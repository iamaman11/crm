//! Internal delivery of an immutable Sales report reference, not email or
//! a copy of the report. Access membership and explicit revocation are checked
//! atomically at scheduling, release and recipient read.
use super::{bind, d1_write};
use connectrpc::ErrorCode;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

type Failure = d1_write::OwnerFailure;

// Aliases: r = original report, m = current human Access membership,
// i = delivery intent. Even an Admin cannot receive an explicitly revoked
// addressed grant through this delivery path.
const ELIGIBLE: &str = "m.active=1 AND m.role IN ('admin','viewer') AND m.version=i.member_version AND m.email NOT LIKE 'service:%' AND ((COALESCE(json_extract(r.state,'$.admin_only'),0)=1 AND m.role='admin') OR (COALESCE(json_extract(r.state,'$.admin_only'),0)=0 AND ((json_extract(r.state,'$.recipient_email') IS NULL AND COALESCE(json_array_length(r.state,'$.recipients'),0)=0) OR (m.email=json_extract(r.state,'$.recipient_email') AND m.version=json_extract(r.state,'$.recipient_member_version')) OR EXISTS(SELECT 1 FROM json_each(r.state,'$.recipients') x WHERE json_extract(x.value,'$.email')=m.email AND json_extract(x.value,'$.member_version')=m.version)))) AND NOT EXISTS(SELECT 1 FROM crm_sales_performance_recipient_revocations v WHERE v.tenant=i.tenant AND v.report_id=i.report_id AND v.recipient_email=i.recipient_email)";

const FIELDS: &str = "i.id,i.report_id,i.recipient_email,CAST(i.member_version AS TEXT) member_version,CAST(i.due_at AS TEXT) due_at,i.request_id,i.idem_digest,COALESCE(o.outcome,'pending') outcome,CAST(o.processed_at AS TEXT) processed_at,COALESCE(o.exclusion_reason,'none') exclusion_reason";

#[derive(Deserialize)]
pub(super) struct Delivery {
    pub id: String,
    pub report_id: String,
    pub recipient_email: String,
    pub member_version: String,
    pub due_at: String,
    pub request_id: String,
    pub idem_digest: String,
    pub outcome: String,
    pub processed_at: Option<String>,
    pub exclusion_reason: String,
}

pub(super) struct Intent<'a> {
    pub tenant: &'a str,
    pub actor: &'a str,
    pub request_id: &'a str,
    pub id: &'a str,
    pub report_id: &'a str,
    pub recipient: &'a crm_sales::ReportRecipient,
    pub due_at: i64,
    pub key: &'a str,
}

fn conflict() -> Failure {
    Failure::domain("SALES_REPORT_DELIVERY_CONFLICT", ErrorCode::Aborted)
}

fn digest(intent: &Intent<'_>) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(
                "sales-report-delivery-v1",
                intent.id,
                intent.report_id,
                intent.recipient,
                intent.due_at,
                intent.actor,
            ))
            .expect("typed delivery intent")
        )
    )
}

async fn replay(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Delivery>> {
    bind(
        db,
        &format!("SELECT {FIELDS} FROM crm_sales_report_delivery_intents i LEFT JOIN crm_sales_report_delivery_outcomes o ON o.tenant=i.tenant AND o.delivery_id=i.id WHERE i.tenant=? AND i.idem_key=?"),
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first(None)
    .await
}

pub(super) async fn schedule(
    db: &D1Database,
    intent: &Intent<'_>,
    now: i64,
) -> Result<std::result::Result<(Delivery, bool), Failure>> {
    let fingerprint = digest(intent);
    if let Some(row) = replay(db, intent.tenant, intent.key).await? {
        return Ok(if row.idem_digest == fingerprint {
            Ok((row, true))
        } else {
            Err(conflict())
        });
    }
    if intent.due_at <= now || intent.due_at.saturating_sub(now) > 366 * 86_400_000_000_000 {
        return Ok(Err(Failure::domain(
            "SALES_REPORT_DELIVERY_DUE_INVALID",
            ErrorCode::InvalidArgument,
        )));
    }
    let sql = format!(
        "WITH i AS (SELECT ?1 tenant,?2 id,?3 report_id,?4 recipient_email,CAST(?5 AS INTEGER) member_version,CAST(?6 AS INTEGER) due_at,?7 actor,?8 request_id,?9 idem_key,?10 idem_digest) INSERT INTO crm_sales_report_delivery_intents(tenant,id,report_id,recipient_email,member_version,due_at,actor,request_id,idem_key,idem_digest) SELECT i.* FROM i JOIN crm_sales_performance_reports r ON r.tenant=i.tenant AND r.id=i.report_id JOIN crm_users m ON m.tenant_id=i.tenant AND m.email=i.recipient_email WHERE {ELIGIBLE} AND EXISTS(SELECT 1 FROM crm_users a WHERE a.tenant_id=i.tenant AND a.email=i.actor AND a.active=1 AND a.role='admin') ON CONFLICT DO NOTHING"
    );
    let write = bind(
        db,
        &sql,
        &[
            JsValue::from_str(intent.tenant),
            JsValue::from_str(intent.id),
            JsValue::from_str(intent.report_id),
            JsValue::from_str(&intent.recipient.email),
            JsValue::from_str(&intent.recipient.member_version.to_string()),
            JsValue::from_str(&intent.due_at.to_string()),
            JsValue::from_str(intent.actor),
            JsValue::from_str(intent.request_id),
            JsValue::from_str(intent.key),
            JsValue::from_str(&fingerprint),
        ],
    )?
    .run()
    .await;
    let lookup = replay(db, intent.tenant, intent.key);
    match d1_write::confirm(
        write,
        lookup,
        "SALES_REPORT_DELIVERY_CONFLICT",
        "SALES_REPORT_DELIVERY_UNCONFIRMED",
    )
    .await
    {
        Ok(d1_write::Confirmation::Applied) => {
            match d1_write::require_receipt(
                replay(db, intent.tenant, intent.key),
                "SALES_REPORT_DELIVERY_UNCONFIRMED",
            )
            .await
            {
                Ok(row) => Ok(Ok((row, false))),
                Err(failure) => Ok(Err(failure)),
            }
        }
        Ok(d1_write::Confirmation::Replayed(row)) if row.idem_digest == fingerprint => {
            Ok(Ok((row, true)))
        }
        Ok(d1_write::Confirmation::Replayed(_)) => Ok(Err(conflict())),
        Err(error) => Ok(Err(Failure::Write(error))),
    }
}

#[cfg(feature = "native")]
const DISPATCH_BATCH_SIZE: usize = 50;

/// Preserve the existing two-batch budget, but skip a second empty/partial
/// pass. An unconfirmed first batch still gets the previous bounded retry.
#[cfg(feature = "native")]
pub(super) async fn dispatch(db: &D1Database, now: i64) -> Result<()> {
    let first = dispatch_batch(db, now).await;
    if matches!(&first, Ok(processed) if *processed < DISPATCH_BATCH_SIZE) {
        return Ok(());
    }
    let second = dispatch_batch(db, now.max(super::now_nanos())).await;
    first.and(second).map(|_| ())
}

/// Each batch remains a separate atomic release. Count direct outcomes,
/// not D1 meta.changes, which also includes audit trigger writes.
#[cfg(feature = "native")]
async fn dispatch_batch(db: &D1Database, now: i64) -> Result<usize> {
    #[derive(Deserialize)]
    struct Applied {
        #[serde(rename = "applied")]
        _applied: i32,
    }

    let sql = format!(
        "INSERT INTO crm_sales_report_delivery_outcomes(tenant,delivery_id,outcome,processed_at,exclusion_reason) SELECT i.tenant,i.id,CASE WHEN {ELIGIBLE} THEN 'released' ELSE 'excluded' END,CAST(?1 AS INTEGER),CASE WHEN {ELIGIBLE} THEN 'none' WHEN EXISTS(SELECT 1 FROM crm_sales_performance_recipient_revocations v WHERE v.tenant=i.tenant AND v.report_id=i.report_id AND v.recipient_email=i.recipient_email) THEN 'revoked' WHEN m.email IS NULL OR m.active<>1 OR m.role NOT IN ('admin','viewer') OR m.email LIKE 'service:%' THEN 'membership_inactive' WHEN m.version<>i.member_version THEN 'membership_changed' ELSE 'report_scope' END FROM crm_sales_report_delivery_intents i JOIN crm_sales_performance_reports r ON r.tenant=i.tenant AND r.id=i.report_id LEFT JOIN crm_users m ON m.tenant_id=i.tenant AND m.email=i.recipient_email WHERE i.due_at<=CAST(?1 AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_report_delivery_outcomes o WHERE o.tenant=i.tenant AND o.delivery_id=i.id) ORDER BY i.due_at,i.tenant,i.id LIMIT {DISPATCH_BATCH_SIZE} ON CONFLICT DO NOTHING RETURNING 1 AS applied"
    );
    let result = bind(db, &sql, &[JsValue::from_str(&now.to_string())])?
        .all()
        .await?;
    if !result.success() {
        return Err(worker::Error::RustError(
            "SALES_REPORT_DELIVERY_DISPATCH_UNCONFIRMED".to_owned(),
        ));
    }
    Ok(result.results::<Applied>()?.len())
}

pub(super) struct ListScope<'a> {
    pub tenant: &'a str,
    pub actor: &'a str,
    pub admin: bool,
    pub report_id: Option<&'a str>,
    pub after: &'a str,
    pub size: usize,
    pub receipt_key: Option<&'a str>,
}

pub(super) async fn list(db: &D1Database, scope: &ListScope<'_>) -> Result<Vec<Delivery>> {
    let sql = format!(
        "SELECT {FIELDS} FROM crm_sales_report_delivery_intents i JOIN crm_sales_performance_reports r ON r.tenant=i.tenant AND r.id=i.report_id LEFT JOIN crm_users m ON m.tenant_id=i.tenant AND m.email=i.recipient_email LEFT JOIN crm_sales_report_delivery_outcomes o ON o.tenant=i.tenant AND o.delivery_id=i.id WHERE i.tenant=?1 AND (?2 IS NULL OR i.report_id=?2) AND i.id>?3 AND ((?2 IS NOT NULL AND ?4=1) OR (i.recipient_email=?5 AND o.outcome='released' AND {ELIGIBLE})) AND (?6 IS NULL OR i.idem_key=?6) ORDER BY i.id LIMIT ?7"
    );
    bind(
        db,
        &sql,
        &[
            JsValue::from_str(scope.tenant),
            scope.report_id.map_or(JsValue::NULL, JsValue::from_str),
            JsValue::from_str(scope.after),
            JsValue::from_f64(if scope.admin { 1.0 } else { 0.0 }),
            JsValue::from_str(scope.actor),
            scope.receipt_key.map_or(JsValue::NULL, JsValue::from_str),
            JsValue::from_f64((scope.size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results()
}
