//! Bounded Service reporting using one tenant-scoped statement and the Support owner.
use super::{bind, now_nanos, support_cases, support_sla::StoredSnapshot};
use crm_support::{
    CaseStatus, Priority,
    reporting::{self, CaseFacts, ClockObservation, Interval, Summary},
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Error, Result};

#[derive(Deserialize)]
struct Row {
    id: String,
    subject: String,
    queue_id: String,
    assignee: Option<String>,
    status: CaseStatus,
    priority: Priority,
    version: i64,
    created_at: i64,
    response_kind: Option<String>,
    response_case_version: Option<i64>,
    response_event_at: Option<i64>,
    response_snapshot: Option<String>,
    public_reply_version: Option<i64>,
    public_reply_at: Option<i64>,
    public_sla_version: Option<i64>,
    public_sla_clock: Option<String>,
    resolution_event_at: Option<i64>,
    resolution_case_version: Option<i64>,
    resolution_snapshot: Option<String>,
    current_snapshot: Option<String>,
    reopened: i64,
}

pub(super) struct ReportRow {
    pub id: String,
    pub subject: String,
    pub version: i64,
    pub facts: CaseFacts,
    pub response_case_version: Option<i64>,
    pub response_sla_version: Option<i64>,
    pub public_reply_version: Option<i64>,
    pub public_sla_version: Option<i64>,
    pub resolution_case_version: Option<i64>,
    pub resolution_sla_version: Option<i64>,
    pub current_sla_version: Option<i64>,
}

pub(super) struct Report {
    pub rows: Vec<ReportRow>,
    pub summary: Summary,
    pub next: Option<String>,
    pub captured: i64,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn optional(value: Option<&str>) -> JsValue {
    value.map(text).unwrap_or(JsValue::NULL)
}
fn number(value: i64) -> JsValue {
    JsValue::from_f64(value as f64)
}
fn parse(raw: Option<&str>) -> Result<Option<StoredSnapshot>> {
    raw.map(|value| {
        serde_json::from_str(value)
            .map_err(|_| Error::RustError("SUPPORT_REPORT_SNAPSHOT_INVALID".into()))
    })
    .transpose()
}

pub(super) async fn report(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
    filters: support_cases::Filters,
    interval: Interval,
) -> Result<Report> {
    // Limit case membership before looking up immutable history. The primary
    // keys scope every lookup to (tenant, case_id); no other owner is queried.
    // First SLA completion must match the original case lifecycle event.
    // A later attach which marks a case in progress as responded is not proof
    // of the actual first response transition.
    let queue_predicate = filters.queue_predicate();
    let party_predicate = if filters.party.is_some() {
        "party_id=?7"
    } else {
        "(?7 IS NULL OR party_id=?7)"
    };
    let account_predicate = if filters.account.is_some() {
        "account_id=?8"
    } else {
        "(?8 IS NULL OR account_id=?8)"
    };
    let mut records = bind(
        db,
        &format!(
            r#"WITH selected AS (
          SELECT tenant,id,subject,queue_id,assignee,status,priority,version,created_at
          FROM crm_support_cases
          WHERE tenant=?1 AND id>?2
            AND {queue_predicate}
            AND (?4 IS NULL OR status=?4)
            AND (?5 IS NULL OR priority=?5)
            AND (?6 IS NULL OR assignee=?6)
            AND {party_predicate}
            AND {account_predicate}
          ORDER BY id LIMIT ?11
        )
        SELECT c.id,c.subject,c.queue_id,c.assignee,c.status,c.priority,c.version,c.created_at,
          r.kind AS response_kind,re.version AS response_case_version,
          re.occurred_at AS response_event_at,r.snapshot AS response_snapshot,
          pr.version AS public_reply_version,pr.occurred_at AS public_reply_at,
          pr.public_sla_version,pr.public_sla_clock,
          e.occurred_at AS resolution_event_at,e.version AS resolution_case_version,
          rs.snapshot AS resolution_snapshot,
          (SELECT s.snapshot FROM crm_support_case_sla_events s
           WHERE s.tenant=c.tenant AND s.case_id=c.id ORDER BY s.version DESC LIMIT 1) AS current_snapshot,
          EXISTS(SELECT 1 FROM crm_support_case_events o WHERE o.tenant=c.tenant
                 AND o.case_id=c.id AND o.kind='reopen'
                 AND o.occurred_at>=?9 AND o.occurred_at<?10) AS reopened
        FROM selected c
        LEFT JOIN crm_support_public_replies pr ON pr.tenant=c.tenant AND pr.case_id=c.id
          AND pr.version=(SELECT p.version FROM crm_support_public_replies p
                          WHERE p.tenant=c.tenant AND p.case_id=c.id AND p.customer_grant_id IS NULL
                          ORDER BY p.version LIMIT 1)
        LEFT JOIN crm_support_case_sla_events r ON r.tenant=c.tenant AND r.case_id=c.id
          AND r.version=(SELECT s.version FROM crm_support_case_sla_events s
                         WHERE s.tenant=c.tenant AND s.case_id=c.id
                           AND json_extract(s.snapshot,'$.snapshot.first_response.completed_at') IS NOT NULL
                         ORDER BY s.version LIMIT 1)
        LEFT JOIN crm_support_case_events re ON re.tenant=c.tenant AND re.case_id=c.id
          AND re.version=r.case_version AND re.kind=r.kind AND re.request_id=r.request_id
          AND re.occurred_at=r.occurred_at AND re.kind IN ('start','resolve')
        LEFT JOIN crm_support_case_events e ON e.tenant=c.tenant AND e.case_id=c.id
          AND e.version=(SELECT x.version FROM crm_support_case_events x
                         WHERE x.tenant=c.tenant AND x.case_id=c.id AND x.kind='resolve'
                         ORDER BY x.version LIMIT 1)
        LEFT JOIN crm_support_case_sla_events rs ON rs.tenant=c.tenant AND rs.case_id=c.id
          AND rs.version=(SELECT x.version FROM crm_support_case_sla_events x
                          WHERE x.tenant=c.tenant AND x.case_id=c.id AND x.kind='resolve'
                            AND x.case_version=e.version AND x.request_id=e.request_id
                            AND x.occurred_at=e.occurred_at ORDER BY x.version LIMIT 1)
        ORDER BY c.id"#
        ),
        &[
            text(tenant),
            text(cursor),
            optional(filters.queue.as_deref()),
            optional(filters.status.map(support_cases::status)),
            optional(filters.priority.map(support_cases::priority)),
            optional(filters.assignee.as_deref()),
            optional(filters.party.as_deref()),
            optional(filters.account.as_deref()),
            number(interval.from),
            number(interval.to),
            number((size + 1) as i64),
        ],
    )?
    .all()
    .await?
    .results::<Row>()?;
    let captured = now_nanos() / 1_000_000_000;
    let next = if records.len() > size {
        records.pop();
        records.last().map(|row| row.id.clone())
    } else {
        None
    };
    let mut rows = Vec::with_capacity(records.len());
    let mut summary = Summary::default();
    for row in records {
        let response = parse(row.response_snapshot.as_deref())?;
        let resolution = parse(row.resolution_snapshot.as_deref())?;
        let current = parse(row.current_snapshot.as_deref())?;
        let response_sla = response.as_ref().and_then(|s| {
            let at = row.response_event_at?;
            if !matches!(row.response_kind.as_deref(), Some("start" | "resolve")) {
                return None;
            }
            reporting::completed_sla(&s.snapshot, &s.snapshot.first_response, at)
        });
        let response_at = response_sla.and(row.response_event_at);
        let public_sla = row
            .public_sla_clock
            .as_deref()
            .map(serde_json::from_str::<crm_support::sla::SlaClock>)
            .transpose()
            .map_err(|_| Error::RustError("SUPPORT_PUBLIC_SLA_SNAPSHOT_INVALID".into()))?
            .and_then(|clock| {
                if clock.completed_at != row.public_reply_at || clock.consumed_seconds < 0 {
                    return None;
                }
                let remaining = clock.target_seconds.checked_sub(clock.consumed_seconds)?;
                Some(reporting::CompletedSla {
                    business_seconds: clock.consumed_seconds,
                    breached: clock.breached_deadline(remaining).is_some(),
                })
            });
        let resolution_sla = resolution.as_ref().and_then(|s| {
            reporting::completed_sla(
                &s.snapshot,
                &s.snapshot.resolution,
                row.resolution_event_at?,
            )
        });
        let (response_clock, resolution_clock) = current.as_ref().map_or(
            (ClockObservation::UNKNOWN, ClockObservation::UNKNOWN),
            |s| {
                if captured < s.evaluated_at {
                    return (ClockObservation::UNKNOWN, ClockObservation::UNKNOWN);
                }
                (
                    reporting::observe_clock(&s.snapshot, &s.snapshot.first_response, captured),
                    reporting::observe_clock(&s.snapshot, &s.snapshot.resolution, captured),
                )
            },
        );
        let facts = CaseFacts {
            queue_id: row.queue_id,
            assignee: row.assignee,
            status: row.status,
            priority: row.priority,
            age_seconds: reporting::backlog_age(row.status, row.created_at, captured),
            first_response: reporting::milestone(
                interval,
                row.created_at,
                response_at,
                response_sla,
            ),
            first_public_response: reporting::milestone(
                interval,
                row.created_at,
                row.public_reply_at,
                public_sla,
            ),
            first_resolution: reporting::milestone(
                interval,
                row.created_at,
                row.resolution_event_at,
                resolution_sla,
            ),
            reopened_in_interval: row.reopened == 1,
            response_clock,
            resolution_clock,
        };
        summary
            .record(&facts)
            .map_err(|_| Error::RustError("SUPPORT_REPORT_TOTAL_OVERFLOW".into()))?;
        rows.push(ReportRow {
            id: row.id,
            subject: row.subject,
            version: row.version,
            facts,
            response_case_version: row.response_case_version,
            response_sla_version: response.as_ref().map(|s| s.version),
            public_reply_version: row.public_reply_version,
            public_sla_version: row.public_sla_version,
            resolution_case_version: row.resolution_case_version,
            resolution_sla_version: resolution.as_ref().map(|s| s.version),
            current_sla_version: current.as_ref().map(|s| s.version),
        });
    }
    Ok(Report {
        rows,
        summary,
        next,
        captured,
    })
}
