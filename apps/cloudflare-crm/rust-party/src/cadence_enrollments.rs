//! Sales participation state and original purpose-contact reconciliation.
use super::{
    access::Actor, access_members, activity_tasks, bind, now_nanos, purpose_contact,
    sales_cadences, sales_deals,
};
use connectrpc::ConnectError;
use crm_sales::{
    DealStatus, SalesOwnerScope,
    cadence::{
        CadenceAction, CadenceDecision, CadenceEligibility, CadenceEnrollment,
        CadenceEnrollmentInput, CadenceFacts, CadenceLifecycleCommand, CadenceState,
    },
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::D1Database;

type Result<T> = std::result::Result<T, ConnectError>;
const SYSTEM: &str = super::activity_automation::AUTOMATION_ACTOR;
const INTERVAL: i64 = 300_000_000_000;

fn storage() -> ConnectError {
    ConnectError::unavailable("SALES_CADENCE_ENROLLMENT_STORAGE_UNAVAILABLE")
}
fn conflict() -> ConnectError {
    ConnectError::aborted("SALES_CADENCE_ENROLLMENT_CONFLICT")
}
fn invalid() -> ConnectError {
    ConnectError::invalid_argument("SALES_CADENCE_ENROLLMENT_INVALID")
}
fn forbidden() -> ConnectError {
    ConnectError::permission_denied("SALES_CADENCE_ENROLLMENT_NOT_AUTHORIZED")
}
fn missing() -> ConnectError {
    ConnectError::not_found("SALES_CADENCE_ENROLLMENT_NOT_FOUND")
}
fn j(v: &str) -> JsValue {
    JsValue::from_str(v)
}
fn n(v: i64) -> JsValue {
    j(&v.to_string())
}
fn opt(v: Option<&str>) -> JsValue {
    v.map_or(JsValue::NULL, j)
}
fn digest<T: Serialize>(v: &T) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(v).map_err(|_| invalid())?)
    ))
}
fn id(v: &str) -> Result<()> {
    crm_module_sdk::RecordId::try_new(v).map_err(|_| invalid())?;
    if v.contains(['/', '\\', '%']) || v != v.trim() {
        return Err(invalid());
    }
    Ok(())
}
fn status(state: &CadenceState) -> &'static str {
    match state {
        CadenceState::Active => "active",
        CadenceState::Paused => "paused",
        CadenceState::Claimed { .. } => "claimed",
        CadenceState::Unknown { .. } => "unknown",
        CadenceState::Completed => "completed",
        CadenceState::Stopped { .. } => "stopped",
    }
}
fn operation(state: &CadenceState) -> Option<&str> {
    match state {
        CadenceState::Claimed { operation_key } | CadenceState::Unknown { operation_key } => {
            Some(operation_key)
        }
        _ => None,
    }
}
fn check_time(v: &CadenceEnrollment, now: i64) -> Result<i64> {
    if matches!(v.state, CadenceState::Active | CadenceState::Paused) {
        Ok(v.due_at()
            .map_err(|_| invalid())?
            .min(now.saturating_add(INTERVAL)))
    } else {
        Ok(now)
    }
}
#[derive(Deserialize)]
pub(super) struct Saved {
    pub enrollment_id: String,
    pub version: String,
    pub request_id: String,
    command_digest: String,
}
impl Saved {
    pub fn resource_version(&self) -> Result<i64> {
        self.version.parse().map_err(|_| storage())
    }
    fn check(self, d: &str) -> Result<Self> {
        if self.command_digest == d {
            Ok(self)
        } else {
            Err(conflict())
        }
    }
}
pub(super) async fn receipt(db: &D1Database, tenant: &str, key: &str) -> Result<Option<Saved>> {
    bind(db,"SELECT enrollment_id,CAST(version AS TEXT) version,request_id,command_digest FROM crm_sales_cadence_enrollment_events WHERE tenant=? AND idem_key=?",&[j(tenant),j(key)])
        .map_err(|_|storage())?.first::<Saved>(None).await.map_err(|_|storage())
}
async fn confirm(db: &D1Database, tenant: &str, key: &str, d: &str, known: bool) -> Result<Saved> {
    if let Some(saved) = receipt(db, tenant, key).await? {
        return saved.check(d);
    }
    if known {
        Err(conflict())
    } else {
        Err(ConnectError::unavailable(
            "SALES_CADENCE_ENROLLMENT_WRITE_UNCONFIRMED",
        ))
    }
}
#[derive(Deserialize)]
pub(super) struct Row {
    pub tenant: String,
    pub id: String,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub campaign_id: Option<String>,
    pub campaign_version: Option<String>,
    pub segment_id: Option<String>,
    pub segment_version: Option<String>,
    pub timezone: String,
    pub started_at: String,
    pub state: String,
    pub assignee_identity: String,
    assignee_version: String,
    publisher_identity: String,
    publisher_version: String,
    pub last_task_id: Option<String>,
    pub last_task_request_id: Option<String>,
    pub outcome_code: String,
    pub followup_evidence: Option<String>,
}
impl Row {
    pub fn value(&self) -> Result<CadenceEnrollment> {
        let value: CadenceEnrollment = serde_json::from_str(&self.state).map_err(|_| storage())?;
        if value.enrollment_id != self.id
            || value.owner != SalesOwnerScope::Actor(self.assignee_identity.clone())
        {
            return Err(storage());
        }
        value.definition.validate().map_err(|_| storage())?;
        Ok(value)
    }
    pub fn started(&self) -> Result<i64> {
        self.started_at.parse().map_err(|_| storage())
    }
    fn assignee_version(&self) -> Result<i64> {
        self.assignee_version.parse().map_err(|_| storage())
    }
    fn publisher_version(&self) -> Result<i64> {
        self.publisher_version.parse().map_err(|_| storage())
    }
}
const ROW: &str = "e.tenant,e.id,e.account_id,e.deal_id,e.campaign_id,CAST(e.campaign_version AS TEXT) campaign_version,e.segment_id,CAST(e.segment_version AS TEXT) segment_version,e.followup_evidence,e.timezone,CAST(e.started_at AS TEXT) started_at,e.state,e.assignee_identity,CAST(e.assignee_version AS TEXT) assignee_version,e.publisher_identity,CAST(e.publisher_version AS TEXT) publisher_version,e.last_task_id,e.last_task_request_id,e.outcome_code";
const HISTORY: &str = "e.tenant,e.id,e.account_id,e.deal_id,e.campaign_id,CAST(e.campaign_version AS TEXT) campaign_version,e.segment_id,CAST(e.segment_version AS TEXT) segment_version,e.followup_evidence,e.timezone,CAST(e.started_at AS TEXT) started_at,h.state,h.assignee_identity,CAST(h.assignee_version AS TEXT) assignee_version,e.publisher_identity,CAST(e.publisher_version AS TEXT) publisher_version,h.last_task_id,h.last_task_request_id,h.outcome_code";
pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    enrollment_id: &str,
    version: Option<i64>,
) -> Result<Row> {
    id(enrollment_id)?;
    let (sql, values) = if let Some(v) = version {
        if v <= 0 {
            return Err(invalid());
        }
        (
            format!(
                "SELECT {HISTORY} FROM crm_sales_cadence_enrollment_events h JOIN crm_sales_cadence_enrollments e ON e.tenant=h.tenant AND e.id=h.enrollment_id WHERE e.tenant=? AND e.id=? AND h.version=CAST(? AS INTEGER)"
            ),
            vec![j(tenant), j(enrollment_id), n(v)],
        )
    } else {
        (
            format!(
                "SELECT {ROW} FROM crm_sales_cadence_enrollments e WHERE e.tenant=? AND e.id=?"
            ),
            vec![j(tenant), j(enrollment_id)],
        )
    };
    bind(db, &sql, &values)
        .map_err(|_| storage())?
        .first::<Row>(None)
        .await
        .map_err(|_| storage())?
        .ok_or_else(missing)
}
pub(super) struct ListFilter<'a> {
    pub cadence: Option<&'a str>,
    pub enrollment: Option<&'a str>,
    pub campaign: Option<&'a str>,
    pub status: Option<&'a str>,
    pub assignee: Option<&'a str>,
    pub team: Option<&'a str>,
    pub deal: Option<&'a str>,
    pub order_by_due: bool,
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    filter: ListFilter<'_>,
    cursor: &str,
    size: u32,
) -> Result<(Vec<Row>, String)> {
    let ListFilter {
        cadence,
        enrollment,
        campaign,
        status,
        assignee,
        team,
        deal,
        order_by_due,
    } = filter;
    let assignee = assignee
        .map(access_members::email)
        .transpose()
        .map_err(|_| invalid())?;
    let assignee = assignee.as_deref();
    if let Some(team) = team {
        id(team)?;
    }
    if !(1..=100).contains(&size)
        || cursor.len() > 256
        || enrollment.is_some()
            && (cadence.is_some()
                || campaign.is_some()
                || status.is_some()
                || assignee.is_some()
                || team.is_some()
                || deal.is_some()
                || order_by_due)
    {
        return Err(invalid());
    }
    let scope = digest(&(
        tenant,
        cadence,
        enrollment,
        campaign,
        status,
        assignee,
        team,
        deal,
        order_by_due,
    ))?;
    let cursor = if cursor.is_empty() {
        ""
    } else {
        let (prefix, after) = cursor.split_once(':').ok_or_else(invalid)?;
        if prefix != scope || after.is_empty() {
            return Err(invalid());
        }
        after
    };
    let (sql, values) = if let Some(enrollment) = enrollment {
        id(enrollment)?;
        let after = if cursor.is_empty() {
            0
        } else {
            cursor.parse::<i64>().map_err(|_| invalid())?
        };
        if after < 0 {
            return Err(invalid());
        }
        (
            format!(
                "SELECT {HISTORY} FROM crm_sales_cadence_enrollment_events h JOIN crm_sales_cadence_enrollments e ON e.tenant=h.tenant AND e.id=h.enrollment_id WHERE e.tenant=? AND e.id=? AND h.version>CAST(? AS INTEGER) ORDER BY h.version LIMIT ?"
            ),
            vec![
                j(tenant),
                j(enrollment),
                n(after),
                JsValue::from_f64(f64::from(size + 1)),
            ],
        )
    } else {
        if let Some(cadence) = cadence {
            id(cadence)?;
        }
        if let Some(campaign) = campaign {
            id(campaign)?;
        }
        if let Some(deal) = deal {
            id(deal)?;
        }
        if order_by_due {
            let (after_due, after_id) = if cursor.is_empty() {
                (0, "")
            } else {
                let (due, after_id) = cursor.split_once(':').ok_or_else(invalid)?;
                id(after_id)?;
                (due.parse::<i64>().map_err(|_| invalid())?, after_id)
            };
            if after_due < 0 {
                return Err(invalid());
            }
            (
                format!(
                    "WITH ranked AS (SELECT e.*,CASE WHEN e.status IN ('completed','stopped') THEN 9223372036854775807 ELSE json_extract(e.state,'$.entered_at')+1000000000*json_extract(e.state,'$.definition.steps['||json_extract(e.state,'$.step')||'].delay_seconds') END queue_due FROM crm_sales_cadence_enrollments e WHERE e.tenant=?1 AND (?2 IS NULL OR e.cadence_id=?2) AND (?3 IS NULL OR e.campaign_id=?3) AND (?4 IS NULL OR e.status=?4) AND (?5 IS NULL OR e.assignee_identity=?5) AND (?6 IS NULL OR EXISTS(SELECT 1 FROM crm_access_teams tm JOIN json_each(tm.state,'$.member_emails') m JOIN crm_users u ON u.tenant_id=tm.tenant AND u.email=m.value AND u.active=1 WHERE tm.tenant=e.tenant AND tm.id=?6 AND json_extract(tm.state,'$.active')=1 AND u.email=e.assignee_identity AND u.email NOT LIKE 'service:%')) AND (?7 IS NULL OR e.deal_id=?7)) SELECT {ROW} FROM ranked e WHERE (e.queue_due>CAST(?8 AS INTEGER) OR (e.queue_due=CAST(?8 AS INTEGER) AND e.id>?9)) ORDER BY e.queue_due,e.id LIMIT ?10"
                ),
                vec![
                    j(tenant),
                    opt(cadence),
                    opt(campaign),
                    opt(status),
                    opt(assignee),
                    opt(team),
                    opt(deal),
                    n(after_due),
                    j(after_id),
                    JsValue::from_f64(f64::from(size + 1)),
                ],
            )
        } else {
            (
                format!(
                    "SELECT {ROW} FROM crm_sales_cadence_enrollments e WHERE e.tenant=?1 AND e.id>?2 AND (?3 IS NULL OR e.cadence_id=?3) AND (?4 IS NULL OR e.campaign_id=?4) AND (?5 IS NULL OR e.status=?5) AND (?6 IS NULL OR e.assignee_identity=?6) AND (?7 IS NULL OR EXISTS(SELECT 1 FROM crm_access_teams tm JOIN json_each(tm.state,'$.member_emails') m JOIN crm_users u ON u.tenant_id=tm.tenant AND u.email=m.value AND u.active=1 WHERE tm.tenant=e.tenant AND tm.id=?7 AND json_extract(tm.state,'$.active')=1 AND u.email=e.assignee_identity AND u.email NOT LIKE 'service:%')) AND (?8 IS NULL OR e.deal_id=?8) ORDER BY e.id LIMIT ?9"
                ),
                vec![
                    j(tenant),
                    j(cursor),
                    opt(cadence),
                    opt(campaign),
                    opt(status),
                    opt(assignee),
                    opt(team),
                    opt(deal),
                    JsValue::from_f64(f64::from(size + 1)),
                ],
            )
        }
    };
    let mut rows = bind(db, &sql, &values)
        .map_err(|_| storage())?
        .all()
        .await
        .map_err(|_| storage())?
        .results::<Row>()
        .map_err(|_| storage())?;
    let more = rows.len() > size as usize;
    rows.truncate(size as usize);
    let next = if more {
        let last = rows.last().ok_or_else(storage)?;
        let after = if enrollment.is_some() {
            last.value()?.version.to_string()
        } else if order_by_due {
            let value = last.value()?;
            let due = if matches!(
                value.state,
                CadenceState::Completed | CadenceState::Stopped { .. }
            ) {
                i64::MAX
            } else {
                value.due_at().map_err(|_| storage())?
            };
            format!("{due}:{}", last.id)
        } else {
            last.id.clone()
        };
        format!("{scope}:{after}")
    } else {
        String::new()
    };
    Ok((rows, next))
}
async fn member(db: &D1Database, tenant: &str, identity: &str) -> Result<access_members::Member> {
    let identity = access_members::email(identity).map_err(|_| invalid())?;
    access_members::get(db, tenant, &identity)
        .await
        .map_err(|_| storage())?
        .filter(|m| m.active == 1)
        .ok_or_else(forbidden)
}
async fn admin(db: &D1Database, actor: &Actor) -> Result<i64> {
    let m = member(db, &actor.tenant, &actor.identity).await?;
    if actor.role != "admin"
        || m.role != "admin"
        || actor.identity.starts_with("service:")
        || actor.scope_grant_id.is_some()
    {
        return Err(forbidden());
    }
    Ok(m.version)
}
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum FollowupSource {
    SupportCase {
        case_id: String,
        case_version: i64,
    },
    RiskEvaluation {
        playbook_id: String,
        playbook_version: i64,
        snapshot_id: String,
    },
}

#[derive(Deserialize, Serialize)]
pub(super) struct FollowupEvidence {
    pub source: FollowupSource,
    pub original_request_id: String,
    pub task_id: Option<String>,
    pub task_version: Option<i64>,
    pub task_request_id: Option<String>,
}

#[derive(Deserialize)]
struct SourceReceipt {
    original_request_id: String,
    task_id: Option<String>,
    task_version: Option<i64>,
    task_request_id: Option<String>,
}

async fn resolve_followup(
    db: &D1Database,
    tenant: &str,
    input: &Input,
) -> Result<Option<FollowupEvidence>> {
    let Some(source) = &input.followup_source else {
        return Ok(None);
    };
    let (kind, source_id, version, snapshot_id) = match source {
        FollowupSource::SupportCase {
            case_id,
            case_version,
        } => ("support_case", case_id, *case_version, ""),
        FollowupSource::RiskEvaluation {
            playbook_id,
            playbook_version,
            snapshot_id,
        } => {
            id(snapshot_id)?;
            (
                "risk_evaluation",
                playbook_id,
                *playbook_version,
                snapshot_id.as_str(),
            )
        }
    };
    id(source_id)?;
    if version < 1 {
        return Err(invalid());
    }
    let evidence = bind(
        db,
        "SELECT original_request_id,task_id,task_version,task_request_id
         FROM crm_sales_cadence_followup_sources WHERE tenant=? AND account_id=?
         AND (party_id IS NULL OR party_id=?) AND kind=? AND source_id=?
         AND source_version=CAST(? AS INTEGER) AND snapshot_id=?",
        &[
            j(tenant),
            j(&input.account_id),
            j(&input.party_id),
            j(kind),
            j(source_id),
            n(version),
            j(snapshot_id),
        ],
    )
    .map_err(|_| storage())?
    .first::<SourceReceipt>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(|| ConnectError::not_found("SALES_CADENCE_FOLLOWUP_SOURCE_NOT_CONFIRMED"))?;
    Ok(Some(FollowupEvidence {
        source: source.clone(),
        original_request_id: evidence.original_request_id,
        task_id: evidence.task_id,
        task_version: evidence.task_version,
        task_request_id: evidence.task_request_id,
    }))
}

#[derive(Serialize)]
pub(super) struct Input {
    pub enrollment_id: String,
    pub cadence_id: String,
    pub cadence_version: i64,
    pub party_id: String,
    pub contact_point_id: String,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub campaign_id: Option<String>,
    pub campaign_version: Option<i64>,
    pub segment_id: Option<String>,
    pub segment_version: Option<i64>,
    pub assignee_identity: String,
    pub timezone: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub followup_source: Option<FollowupSource>,
}
pub(super) struct Mutation<'a> {
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}
fn contact(
    row: &Row,
    value: &CadenceEnrollment,
    subject: String,
    due: i64,
) -> purpose_contact::Input {
    purpose_contact::Input {
        id: value.operation_key(),
        party_id: value.party_id.clone(),
        contact_point_id: value.contact_point_id.clone(),
        account_id: row.account_id.clone(),
        purpose: value.definition.purpose.clone(),
        subject,
        assignee_identity: row.assignee_identity.clone(),
        due_at: due,
    }
}
struct EnrollmentAuthority<'a> {
    tenant: &'a str,
    publisher: &'a str,
    publisher_version: i64,
    actor: &'a str,
    key: &'a str,
    request_id: &'a str,
}

pub(super) async fn enroll(db: &D1Database, op: Mutation<'_>, input: Input) -> Result<Saved> {
    let publisher_version = admin(db, op.actor).await?;
    enroll_with_authority(
        db,
        EnrollmentAuthority {
            tenant: &op.actor.tenant,
            publisher: &op.actor.identity,
            publisher_version,
            actor: &op.actor.identity,
            key: op.key,
            request_id: op.request_id,
        },
        input,
    )
    .await
}

pub(super) async fn validate_automation_target(
    db: &D1Database,
    tenant: &str,
    target: &crm_activities::automation::EnrollCadenceAction,
) -> Result<()> {
    target
        .validate()
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    if crm_communications::QuietHours::try_new(&target.timezone, 0, 1).is_err() {
        return Err(invalid());
    }
    member(db, tenant, &target.assignee_identity).await?;
    sales_cadences::get(db, tenant, &target.cadence_id, Some(target.cadence_version))
        .await?
        .ok_or_else(missing)?;
    if let Some(playbook) = &target.risk_playbook {
        super::customer_success::get_risk_playbook(
            db,
            tenant,
            &target.account_id,
            &playbook.playbook_id,
            playbook.playbook_version,
        )
        .await
        .map_err(|_| storage())?
        .ok_or_else(missing)?;
    }
    // Publication does not authorize contact: the original enrollment owner
    // evaluates current account membership and consent at actual execution.
    Ok(())
}

/// Only the existing graph may call this entry. Read the immutable command
/// and its original human publisher from D1; never construct a fake Actor.
pub(super) async fn enroll_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
) -> Result<Saved> {
    #[derive(Deserialize)]
    struct Pinned {
        intent_json: String,
        publisher: String,
        publisher_version: i64,
        source_case_id: String,
        source_health_id: String,
        source_version: i64,
    }
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        deal_id: Option<String>,
        enroll_cadence: crm_activities::automation::EnrollCadenceAction,
    }
    let pinned = bind(
        db,
        concat!(
            "SELECT i.intent_json,v.actor AS publisher,v.publisher_member_version AS publisher_version,",
            " a.source_case_id,a.source_health_id,a.source_version",
            " FROM crm_activity_automation_action_intents i",
            " JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq",
            " JOIN crm_activity_automation_rule_versions v ON v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version",
            " WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='enroll_cadence'",
            " AND i.capability_version=2 AND a.manual_initiator_version=0"
        ),
        &[j(tenant), j(key)],
    )
    .map_err(|_| storage())?
    .first::<Pinned>(None)
    .await
    .map_err(|_| storage())?
    .ok_or_else(forbidden)?;
    let intent: Intent = serde_json::from_str(&pinned.intent_json).map_err(|_| storage())?;
    if intent.resource_id != key
        || intent.expected_resource_version != 0
        || intent.account_id != intent.enroll_cadence.account_id
    {
        return Err(forbidden());
    }
    let target = intent.enroll_cadence;
    let followup_source = match (
        pinned.source_case_id.is_empty(),
        pinned.source_health_id.is_empty(),
        target.risk_playbook.as_ref(),
    ) {
        (false, true, None) => Some(FollowupSource::SupportCase {
            case_id: pinned.source_case_id,
            case_version: pinned.source_version,
        }),
        (true, false, Some(playbook)) => Some(FollowupSource::RiskEvaluation {
            playbook_id: playbook.playbook_id.clone(),
            playbook_version: playbook.playbook_version,
            snapshot_id: pinned.source_health_id,
        }),
        (true, true, None) => None,
        _ => return Err(forbidden()),
    };
    target
        .validate()
        .map_err(|e| ConnectError::invalid_argument(e.code))?;
    enroll_with_authority(
        db,
        EnrollmentAuthority {
            tenant,
            publisher: &pinned.publisher,
            publisher_version: pinned.publisher_version,
            actor: SYSTEM,
            key,
            request_id: trace,
        },
        Input {
            enrollment_id: key.to_owned(),
            cadence_id: target.cadence_id,
            cadence_version: target.cadence_version,
            party_id: target.party_id,
            contact_point_id: target.contact_point_id,
            account_id: target.account_id,
            deal_id: intent.deal_id,
            campaign_id: None,
            campaign_version: None,
            segment_id: None,
            segment_version: None,
            assignee_identity: target.assignee_identity,
            timezone: target.timezone,
            followup_source,
        },
    )
    .await
}

async fn enroll_with_authority(
    db: &D1Database,
    op: EnrollmentAuthority<'_>,
    input: Input,
) -> Result<Saved> {
    let tenant = op.tenant;
    let publisher_version = op.publisher_version;
    for v in [
        &input.enrollment_id,
        &input.cadence_id,
        &input.party_id,
        &input.contact_point_id,
        &input.account_id,
    ] {
        id(v)?;
    }
    if input.cadence_version <= 0
        || crm_communications::QuietHours::try_new(&input.timezone, 0, 1).is_err()
    {
        return Err(invalid());
    }
    let d = digest(&("enroll", op.publisher, &input))?;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    let publisher = member(db, tenant, op.publisher).await?;
    if publisher.role != "admin"
        || publisher.version != publisher_version
        || publisher.email.starts_with("service:")
    {
        return Err(forbidden());
    }
    if op.actor == SYSTEM {
        // This read is repeated by the atomic Sales BEFORE INSERT fence.
        let admitted = bind(
            db,
            concat!(
                "SELECT a.seq FROM crm_activity_automation_action_intents i",
                " JOIN crm_activity_automation_runs a ON a.tenant=i.tenant AND a.seq=i.run_seq",
                " JOIN crm_activity_automation_action_admissions d ON d.tenant=i.tenant AND d.run_seq=i.run_seq",
                " AND d.action_number=i.action_number AND d.run_attempt=a.attempt_count",
                " WHERE i.tenant=? AND i.effect_key=? AND i.action_kind='enroll_cadence'",
                " AND a.status='pending' AND a.cancel_request_id IS NULL AND a.source_stale=0",
                " AND a.lease_request_id=? AND a.lease_actor='service:crm-automation'",
                " AND a.lease_until_unix_millis>unixepoch('now')*1000",
                " AND d.request_id=a.lease_request_id AND d.actor=a.lease_actor",
                " AND EXISTS(SELECT 1 FROM crm_activity_automation_rule_authority v",
                " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)",
                " AND EXISTS(SELECT 1 FROM crm_activity_automation_execution_version v",
                " WHERE v.tenant=a.tenant AND v.rule_id=a.rule_id AND v.version=a.rule_version)"
            ),
            &[j(tenant), j(op.key), j(op.request_id)],
        )
        .map_err(|_| storage())?
        .first::<serde_json::Value>(None)
        .await
        .map_err(|_| storage())?
        .is_some();
        if !admitted {
            return Err(forbidden());
        }
    }
    let assignee = member(db, tenant, &input.assignee_identity).await?;
    let definition =
        sales_cadences::get(db, tenant, &input.cadence_id, Some(input.cadence_version))
            .await?
            .ok_or_else(missing)?;
    match (&input.segment_id, input.segment_version) {
        (None, None) => {}
        (Some(segment_id), Some(version)) if version > 0 => {
            let segment = super::marketing_segments::get(db, tenant, segment_id, Some(version))
                .await?
                .ok_or_else(missing)?;
            if !segment
                .members
                .iter()
                .any(|m| m.account_id == input.account_id && m.party_id == input.party_id)
            {
                return Err(forbidden());
            }
        }
        _ => return Err(invalid()),
    }
    match (&input.campaign_id, input.campaign_version) {
        (None, None) => {}
        (Some(campaign_id), Some(version)) if version > 0 => {
            use crm_sales::campaign::CampaignStatus;
            let campaign = super::marketing_campaigns::get(db, tenant, campaign_id, None)
                .await?
                .ok_or_else(missing)?;
            if campaign.version != version {
                return Err(conflict());
            }
            if input.segment_id.as_ref().is_some_and(|id| {
                id != &campaign.definition.segment.id
                    || input.segment_version != Some(campaign.definition.segment.version)
            }) {
                return Err(forbidden());
            }
            if campaign.definition.status != CampaignStatus::Active
                || !campaign.members.iter().any(|m| {
                    m.source.account_id == input.account_id
                        && m.source.party_id == input.party_id
                        && campaign.definition.journey_for(m.cohort).is_some_and(|j| {
                            j.id == input.cadence_id && j.version == input.cadence_version
                        })
                })
            {
                return Err(forbidden());
            }
        }
        _ => return Err(invalid()),
    }
    if let Some(deal_id) = &input.deal_id {
        id(deal_id)?;
        let deal = sales_deals::load(db, tenant, deal_id)
            .await
            .map_err(|_| storage())?
            .ok_or_else(missing)?;
        if deal.status() != DealStatus::Open
            || deal
                .account()
                .is_none_or(|a| a.resource_id != input.account_id)
        {
            return Err(invalid());
        }
    }
    let now = now_nanos();
    let value = CadenceEnrollment::enroll(
        definition,
        CadenceEnrollmentInput {
            enrollment_id: input.enrollment_id.clone(),
            party_id: input.party_id.clone(),
            contact_point_id: input.contact_point_id.clone(),
            owner: SalesOwnerScope::Actor(assignee.email.clone()),
        },
        now,
    )
    .map_err(|e| ConnectError::invalid_argument(e.code))?;
    let grant_input = purpose_contact::Input {
        id: value.operation_key(),
        party_id: input.party_id.clone(),
        contact_point_id: input.contact_point_id.clone(),
        account_id: input.account_id.clone(),
        purpose: value.definition.purpose.clone(),
        subject: value.definition.name.clone(),
        assignee_identity: assignee.email.clone(),
        due_at: now,
    };
    let grant_revision = purpose_contact::grant_revision(
        db,
        tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?;
    if !purpose_contact::grant(db, tenant, &grant_input).await? {
        return Err(forbidden());
    }
    let followup = resolve_followup(db, tenant, &input).await?;
    let followup_evidence = followup
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| storage())?;
    let state = serde_json::to_string(&value).map_err(|_| storage())?;
    let sql = format!(
        "INSERT INTO crm_sales_cadence_enrollments(tenant,id,cadence_id,cadence_version,account_id,party_id,contact_point_id,deal_id,campaign_id,campaign_version,segment_id,segment_version,publisher_identity,publisher_version,assignee_identity,assignee_version,timezone,started_at,version,state,status,next_check_at,outcome_code,actor_identity,request_id,idem_key,command_digest,followup_evidence) SELECT ?,?,?,CAST(? AS INTEGER),?,?,?,?,?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),?,CAST(? AS INTEGER),1,?,'active',CAST(? AS INTEGER),'',?,?,?,?,? WHERE {}=? ON CONFLICT DO NOTHING",
        purpose_contact::grant_revision_sql("?1", "?5", "?6", "?7"),
    );
    let write = bind(
        db,
        &sql,
        &[
            j(tenant),
            j(&input.enrollment_id),
            j(&input.cadence_id),
            n(input.cadence_version),
            j(&input.account_id),
            j(&input.party_id),
            j(&input.contact_point_id),
            opt(input.deal_id.as_deref()),
            opt(input.campaign_id.as_deref()),
            input.campaign_version.map_or(JsValue::NULL, n),
            opt(input.segment_id.as_deref()),
            input.segment_version.map_or(JsValue::NULL, n),
            j(op.publisher),
            n(publisher_version),
            j(&assignee.email),
            n(assignee.version),
            j(&input.timezone),
            n(now),
            j(&state),
            n(check_time(&value, now)?),
            j(op.actor),
            j(op.request_id),
            j(op.key),
            j(&d),
            opt(followup_evidence.as_deref()),
            j(&grant_revision),
        ],
    )
    .map_err(|_| storage())?
    .run()
    .await;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    // A changed source invalidates the original decision, not its receipt.
    if purpose_contact::grant_revision(
        db,
        tenant,
        &input.account_id,
        &input.party_id,
        &input.contact_point_id,
    )
    .await?
        != grant_revision
    {
        if !purpose_contact::grant(db, tenant, &grant_input).await? {
            return Err(forbidden());
        }
        return Err(ConnectError::unavailable("SALES_CADENCE_GRANT_CHANGED"));
    }
    confirm(db, tenant, op.key, &d, write.is_ok()).await
}
#[derive(Serialize)]
pub(super) enum Command {
    Pause,
    Resume,
    Cancel,
    Reassign(String),
    Assess { score: i32, reason: String },
}
struct Change<'a> {
    value: CadenceEnrollment,
    assignee: &'a str,
    assignee_version: i64,
    last_task_id: Option<&'a str>,
    last_task_request_id: Option<&'a str>,
    code: &'a str,
    next_check_at: i64,
    actor: &'a str,
    actor_member_version: Option<i64>,
    trace: &'a str,
    key: &'a str,
    digest: &'a str,
}
async fn save(db: &D1Database, row: &Row, change: Change<'_>) -> Result<Saved> {
    let old = row.value()?;
    let state = serde_json::to_string(&change.value).map_err(|_| storage())?;
    let write=bind(db,"UPDATE crm_sales_cadence_enrollments SET version=version+1,state=?,status=?,operation_key=?,assignee_identity=?,assignee_version=CAST(? AS INTEGER),last_task_id=?,last_task_request_id=?,outcome_code=?,next_check_at=CAST(? AS INTEGER),actor_identity=?,request_id=?,idem_key=?,command_digest=? WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND NOT (? IN ('CANCELLED','CRITICAL_SERVICE') AND status IN (\'claimed\',\'unknown\') AND EXISTS(SELECT 1 FROM crm_purpose_contact_effects e WHERE e.tenant=crm_sales_cadence_enrollments.tenant AND e.intent_id=crm_sales_cadence_enrollments.operation_key)) AND (? IS NULL OR EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=crm_sales_cadence_enrollments.tenant AND u.email=? AND u.active=1 AND u.role='admin' AND u.version=CAST(? AS INTEGER) AND u.email NOT LIKE 'service:%')) AND (?<>'CRITICAL_SERVICE' OR EXISTS(SELECT 1 FROM crm_purpose_contact_intents i WHERE i.tenant=crm_sales_cadence_enrollments.tenant AND i.id=crm_sales_cadence_enrollments.operation_key AND i.cadence_enrollment_id=crm_sales_cadence_enrollments.id AND i.state='denied' AND i.outcome_code='CRITICAL_SERVICE') OR (NOT EXISTS(SELECT 1 FROM crm_purpose_contact_intents i WHERE i.tenant=crm_sales_cadence_enrollments.tenant AND i.id=crm_sales_cadence_enrollments.operation_key) AND EXISTS(SELECT 1 FROM crm_sales_cadence_safety s WHERE s.tenant=crm_sales_cadence_enrollments.tenant AND s.id=crm_sales_cadence_enrollments.id AND s.critical_service=1)))",
        &[j(&state),j(status(&change.value.state)),opt(operation(&change.value.state)),j(change.assignee),n(change.assignee_version),opt(change.last_task_id),opt(change.last_task_request_id),j(change.code),n(change.next_check_at),j(change.actor),j(change.trace),j(change.key),j(change.digest),j(&row.tenant),j(&row.id),n(old.version),j(change.code),change.actor_member_version.map_or(JsValue::NULL,n),j(change.actor),change.actor_member_version.map_or(JsValue::NULL,n),j(change.code)]).map_err(|_|storage())?.run().await;
    confirm(db, &row.tenant, change.key, change.digest, write.is_ok()).await
}
pub(super) async fn change(
    db: &D1Database,
    op: Mutation<'_>,
    enrollment_id: &str,
    expected: i64,
    command: Command,
) -> Result<Saved> {
    let actor_member_version = admin(db, op.actor).await?;
    let tenant = &op.actor.tenant;
    let d = digest(&(
        "change",
        &op.actor.identity,
        enrollment_id,
        expected,
        &command,
    ))?;
    if let Some(saved) = receipt(db, tenant, op.key).await? {
        return saved.check(&d);
    }
    let row = get(db, tenant, enrollment_id, None).await?;
    let current = row.value()?;
    let code = match &command {
        Command::Cancel => "CANCELLED",
        Command::Assess { .. } => "ASSESSMENT_RECORDED",
        _ => "",
    };
    let (next, assignee, assignee_version) = match command {
        Command::Pause | Command::Resume | Command::Cancel => {
            let lifecycle = match command {
                Command::Pause => CadenceLifecycleCommand::Pause,
                Command::Resume => CadenceLifecycleCommand::Resume,
                Command::Cancel => CadenceLifecycleCommand::Cancel,
                _ => return Err(invalid()),
            };
            (
                current.change_lifecycle(expected, lifecycle),
                row.assignee_identity.clone(),
                row.assignee_version()?,
            )
        }
        Command::Assess { score, reason } => {
            if !(0..=100).contains(&score)
                || reason.is_empty()
                || reason.trim() != reason
                || reason.chars().count() > 240
                || reason.chars().any(char::is_control)
            {
                return Err(invalid());
            }
            (
                current.assess(expected, score, &reason),
                row.assignee_identity.clone(),
                row.assignee_version()?,
            )
        }
        Command::Reassign(identity) => {
            let m = member(db, tenant, &identity).await?;
            (
                current.reassign(expected, SalesOwnerScope::Actor(m.email.clone())),
                m.email,
                m.version,
            )
        }
    };
    let value = next.map_err(|_| conflict())?;
    let next_check_at = check_time(&value, now_nanos())?;
    save(
        db,
        &row,
        Change {
            value,
            assignee: &assignee,
            assignee_version,
            last_task_id: row.last_task_id.as_deref(),
            last_task_request_id: row.last_task_request_id.as_deref(),
            code,
            next_check_at,
            actor: &op.actor.identity,
            actor_member_version: Some(actor_member_version),
            trace: op.request_id,
            key: op.key,
            digest: &d,
        },
    )
    .await
}
fn lifecycle_command(
    command: crm_activities::automation::CadenceChangeCommand,
) -> CadenceLifecycleCommand {
    use crm_activities::automation::CadenceChangeCommand as C;
    match command {
        C::Pause => CadenceLifecycleCommand::Pause,
        C::Resume => CadenceLifecycleCommand::Resume,
        C::Cancel => CadenceLifecycleCommand::Cancel,
    }
}

pub(super) async fn validate_lifecycle_target(
    db: &D1Database,
    tenant: &str,
    target: &crm_activities::automation::ChangeCadenceAction,
) -> Result<()> {
    target
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    let row = get(db, tenant, &target.enrollment_id, None).await?;
    if row.account_id != target.account_id {
        return Err(forbidden());
    }
    row.value()?
        .change_lifecycle(target.enrollment_version, lifecycle_command(target.command))
        .map_err(|_| conflict())?;
    Ok(())
}

/// Only the existing Workflow executor may invoke an immutable intent.
pub(super) async fn change_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    trace: &str,
) -> Result<Saved> {
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        change_cadence: crm_activities::automation::ChangeCadenceAction,
    }
    #[derive(Deserialize)]
    struct Pinned {
        intent_json: String,
    }
    let pinned = bind(
        db,
        "SELECT intent_json FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=? AND action_kind='change_cadence' AND capability_version=2",
        &[j(tenant), j(key)],
    ).map_err(|_| storage())?.first::<Pinned>(None).await.map_err(|_| storage())?.ok_or_else(forbidden)?;
    let intent: Intent = serde_json::from_str(&pinned.intent_json).map_err(|_| storage())?;
    let target = intent.change_cadence;
    target
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    if intent.resource_id != target.enrollment_id
        || intent.expected_resource_version != target.enrollment_version
        || intent.account_id != target.account_id
    {
        return Err(forbidden());
    }
    let d = digest(&("workflow_change", &target))?;
    if let Some(saved) = receipt(db, tenant, key).await? {
        return saved.check(&d);
    }
    // The D1 BEFORE UPDATE fence repeats admission against the same key,
    // publisher, exact transition and original revision at commit.
    let admitted = bind(
        db,
        "SELECT effect_key FROM crm_activity_automation_live_owner_admission WHERE tenant=? AND effect_key=? AND action_kind='change_cadence' AND actor=? AND request_id=? AND source_schedule_millis>0",
        &[j(tenant), j(key), j(SYSTEM), j(trace)],
    ).map_err(|_| storage())?.first::<serde_json::Value>(None).await.map_err(|_| storage())?.is_some();
    if !admitted {
        return Err(forbidden());
    }
    let row = get(db, tenant, &target.enrollment_id, None).await?;
    if row.account_id != target.account_id {
        return Err(forbidden());
    }
    let command = lifecycle_command(target.command);
    let value = row
        .value()?
        .change_lifecycle(target.enrollment_version, command)
        .map_err(|_| conflict())?;
    let code = if command == CadenceLifecycleCommand::Cancel {
        "CANCELLED"
    } else {
        ""
    };
    let next_check_at = check_time(&value, now_nanos())?;
    save(
        db,
        &row,
        Change {
            value,
            assignee: &row.assignee_identity,
            assignee_version: row.assignee_version()?,
            last_task_id: row.last_task_id.as_deref(),
            last_task_request_id: row.last_task_request_id.as_deref(),
            code,
            next_check_at,
            actor: SYSTEM,
            actor_member_version: None,
            trace,
            key,
            digest: &d,
        },
    )
    .await
}

#[derive(Deserialize)]
struct Safety {
    replied: i64,
    converted: i64,
    disqualified: i64,
    critical_service: i64,
    stage_id: Option<String>,
    deal_probability_basis_points: Option<u32>,
    allowed: i64,
    campaign_gate: String,
}
async fn safety(db: &D1Database, row: &Row) -> Result<Safety> {
    bind(db,"SELECT replied,converted,disqualified,critical_service,stage_id,deal_probability_basis_points,allowed,campaign_gate FROM crm_sales_cadence_safety WHERE tenant=? AND id=?",&[j(&row.tenant),j(&row.id)]).map_err(|_|storage())?.first::<Safety>(None).await.map_err(|_|storage())?.ok_or_else(storage)
}
async fn system_save(
    db: &D1Database,
    row: &Row,
    value: CadenceEnrollment,
    code: &str,
    task: Option<(&str, &str)>,
    now: i64,
) -> Result<()> {
    let next_check_at = check_time(&value, now)?;
    let key = format!(
        "cadence-event-{}",
        digest(&(&row.tenant, &row.id, value.version))?
    );
    let trace = super::native_request_id().map_err(|_| storage())?;
    let d = digest(&(&key, &value, code, task))?;
    let (task_id, task_request_id) = task.map_or(
        (
            row.last_task_id.as_deref(),
            row.last_task_request_id.as_deref(),
        ),
        |(id, request)| (Some(id), Some(request)),
    );
    save(
        db,
        row,
        Change {
            value,
            assignee: &row.assignee_identity,
            assignee_version: row.assignee_version()?,
            last_task_id: task_id,
            last_task_request_id: task_request_id,
            code,
            next_check_at,
            actor: SYSTEM,
            actor_member_version: None,
            trace: &trace,
            key: &key,
            digest: &d,
        },
    )
    .await?;
    Ok(())
}
fn subject(action: &CadenceAction) -> Result<String> {
    Ok(match action {
        CadenceAction::Task { subject } => subject.clone(),
        CadenceAction::Call { subject } => format!("Call: {subject}").chars().take(240).collect(),
        CadenceAction::Meeting { subject } => {
            format!("Meeting: {subject}").chars().take(240).collect()
        }
        CadenceAction::Manual { subject } => {
            format!("Manual: {subject}").chars().take(240).collect()
        }
        CadenceAction::EmailIntent {
            template_id,
            template_version,
        } => format!("Prepare email: {template_id} v{template_version}")
            .chars()
            .take(240)
            .collect(),
        CadenceAction::Wait => return Err(storage()),
    })
}
async fn reconcile(
    db: &D1Database,
    row: &Row,
    value: &CadenceEnrollment,
    key: &str,
    now: i64,
) -> Result<()> {
    if let Some(intent) = purpose_contact::find_cadence(db, &row.tenant, &row.id, key).await? {
        match intent.state.as_str() {
            "completed" => {
                let request = intent.task_request_id.as_deref().ok_or_else(storage)?;
                let next = value
                    .confirm_effect(value.version, key, now)
                    .map_err(|_| conflict())?;
                return system_save(
                    db,
                    row,
                    next,
                    "TASK_PREPARED",
                    Some((&intent.task_id, request)),
                    now,
                )
                .await;
            }
            "denied" | "cancelled" => {
                let next = if intent.outcome_code == "CRITICAL_SERVICE" {
                    value.deny_critical_service(value.version, key)
                } else {
                    value.deny_effect(value.version, key)
                }
                .map_err(|_| conflict())?;
                return system_save(db, row, next, &intent.outcome_code, None, now).await;
            }
            "queued" | "claimed" => return defer(db, row, value, now).await,
            _ => return Err(storage()),
        }
    }
    let current = value
        .definition
        .steps
        .get(value.step as usize)
        .ok_or_else(storage)?;
    let mut input = contact(
        row,
        value,
        subject(&current.action)?,
        value.due_at().map_err(|_| invalid())?,
    );
    let s = safety(db, row).await?;
    let granted = purpose_contact::grant(db, &row.tenant, &input).await?;
    if s.campaign_gate == "paused"
        && granted
        && s.replied == 0
        && s.converted == 0
        && s.disqualified == 0
        && s.critical_service == 0
    {
        return defer(db, row, value, now).await;
    }
    if s.critical_service == 1 {
        let next = value
            .deny_critical_service(value.version, key)
            .map_err(|_| conflict())?;
        return system_save(db, row, next, "CRITICAL_SERVICE", None, now).await;
    }
    if s.allowed != 1 || !granted {
        let next = value
            .deny_effect(value.version, key)
            .map_err(|_| conflict())?;
        return system_save(db, row, next, "POLICY_DENIED", None, now).await;
    }
    if let CadenceAction::EmailIntent {
        template_id,
        template_version,
    } = &current.action
    {
        let Some(template) = super::message_composition::template_revision(
            db,
            &row.tenant,
            template_id,
            super::message_composition::Channel::Email,
            *template_version,
            false,
        )
        .await
        .map_err(|_| storage())?
        else {
            let next = value
                .deny_effect(value.version, key)
                .map_err(|_| conflict())?;
            return system_save(db, row, next, "TEMPLATE_NOT_AVAILABLE", None, now).await;
        };
        input.subject = format!(
            "Prepare email: {} ({} v{})",
            template.title, template_id, template_version
        )
        .chars()
        .take(240)
        .collect();
    }
    // A deterministic intent key; even an uncertain response is reconciled
    // through its original owner before another effect is considered.
    purpose_contact::queue_cadence(
        db,
        purpose_contact::CadenceAuthority {
            tenant: &row.tenant,
            enrollment_id: &row.id,
            publisher: &row.publisher_identity,
            publisher_version: row.publisher_version()?,
            assignee_version: row.assignee_version()?,
        },
        input,
    )
    .await?;
    Ok(())
}
async fn defer(db: &D1Database, row: &Row, value: &CadenceEnrollment, now: i64) -> Result<()> {
    bind(db, "UPDATE crm_sales_cadence_enrollments SET next_check_at=CAST(? AS INTEGER) WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND next_check_at<=CAST(? AS INTEGER)",
        &[n(now.saturating_add(INTERVAL)), j(&row.tenant), j(&row.id), n(value.version), n(now)])
        .map_err(|_| storage())?.run().await.map_err(|_| storage())?;
    Ok(())
}
async fn dispatch_one(db: &D1Database, row: Row, now: i64) -> Result<()> {
    let value = row.value()?;
    if let Some(key) = operation(&value.state) {
        return reconcile(db, &row, &value, key, now).await;
    }
    let s = safety(db, &row).await?;
    let input = contact(&row, &value, value.definition.name.clone(), now);
    let granted = purpose_contact::grant(db, &row.tenant, &input).await?;
    let completed = if let Some(id) = &row.last_task_id {
        activity_tasks::stored(db, &row.tenant, id)
            .await
            .map_err(|_| storage())?
            .map(|t| t.status() == crm_activities::TaskStatus::Completed)
    } else {
        None
    };
    let facts = CadenceFacts {
        eligibility: if !granted {
            CadenceEligibility::Denied
        } else if s.campaign_gate == "paused"
            && s.replied == 0
            && s.converted == 0
            && s.disqualified == 0
            && s.critical_service == 0
        {
            CadenceEligibility::Deferred
        } else if s.allowed == 1
            || s.replied == 1
            || s.converted == 1
            || s.disqualified == 1
            || s.critical_service == 1
        {
            CadenceEligibility::Granted
        } else {
            CadenceEligibility::Denied
        },
        replied: s.replied == 1,
        converted: s.converted == 1,
        disqualified: s.disqualified == 1,
        critical_service: s.critical_service == 1,
        activity_completed: completed,
        stage_id: s.stage_id,
        score: value.assessment.as_ref().map(|a| a.score),
        deal_probability_basis_points: s.deal_probability_basis_points,
    };
    match value.decide(now, &facts).map_err(|_| storage())? {
        CadenceDecision::Claim { operation_key, .. } => {
            let next = value
                .apply_due(value.version, now, &facts)
                .map_err(|_| conflict())?;
            system_save(db, &row, next, "CLAIMED", None, now).await?;
            let current = get(db, &row.tenant, &row.id, None).await?;
            let v = current.value()?;
            reconcile(db, &current, &v, &operation_key, now).await
        }
        CadenceDecision::Stop(reason) => {
            use crm_sales::cadence::CadenceStopReason as R;
            let code = match reason {
                R::ConsentDenied => "CONSENT_OR_AUTHORITY_DENIED",
                R::Replied => "REPLIED",
                R::Converted => "CONVERTED",
                R::Disqualified => "DISQUALIFIED",
                R::CriticalService => "CRITICAL_SERVICE",
                R::Cancelled => "CANCELLED",
            };
            let next = value
                .apply_due(value.version, now, &facts)
                .map_err(|_| conflict())?;
            system_save(db, &row, next, code, None, now).await
        }
        CadenceDecision::Advance(_) => {
            let next = value
                .apply_due(value.version, now, &facts)
                .map_err(|_| conflict())?;
            system_save(db, &row, next, "", None, now).await
        }
        _ => defer(db, &row, &value, now).await,
    }
}
pub(super) async fn dispatch(db: &D1Database, now: i64) -> Result<(u32, u32)> {
    let rows=bind(db,&format!("SELECT {ROW} FROM crm_sales_cadence_enrollments e WHERE e.status IN ('active','paused','claimed','unknown') AND e.next_check_at<=CAST(? AS INTEGER) ORDER BY e.next_check_at,e.tenant,e.id LIMIT 30"),&[n(now)]).map_err(|_|storage())?.all().await.map_err(|_|storage())?.results::<Row>().map_err(|_|storage())?;
    let mut processed = 0;
    let mut failed = 0;
    for row in rows {
        if dispatch_one(db, row, now).await.is_ok() {
            processed += 1;
        } else {
            failed += 1;
        }
    }
    Ok((processed, failed))
}
