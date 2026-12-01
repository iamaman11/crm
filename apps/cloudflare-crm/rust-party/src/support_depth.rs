//! Tenant-scoped persistence for the existing Support owner.
use super::{
    bind,
    d1_write::{self, Confirmation, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    now_nanos,
    support_cases::{Context, Saved},
};
use crm_module_sdk::ErrorCategory;
use serde::{Deserialize, de::DeserializeOwned};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "SUPPORT_DEPTH_COMMIT_UNCONFIRMED";

#[derive(Deserialize)]
struct Receipt {
    digest: String,
    state: String,
    original_request_id: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}

fn number(value: i64) -> JsValue {
    text(&value.to_string())
}

fn conflict() -> MutationFailure {
    rejected("SUPPORT_DEPTH_CONFLICT", ErrorCategory::Conflict)
}

fn uncertain(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,
        "SELECT digest,state,original_request_id FROM crm_support_depth_receipts WHERE tenant=? AND key=?",
        &[text(ctx.tenant), text(ctx.key)])?.first(None).await
}

fn saved<T: DeserializeOwned>(
    ctx: &Context<'_>,
    row: Receipt,
    fingerprint: &str,
) -> WriteResult<Saved<T>> {
    if row.digest != fingerprint {
        return Err(conflict());
    }
    let record = serde_json::from_str(&row.state)
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok(Saved {
        record,
        replayed: row.original_request_id != ctx.request_id,
        original_request_id: row.original_request_id,
    })
}

pub(super) async fn replay<T: DeserializeOwned>(
    ctx: &Context<'_>,
    fingerprint: &str,
) -> WriteResult<Option<Saved<T>>> {
    match prior(ctx).await {
        Ok(Some(row)) => saved(ctx, row, fingerprint).map(Some),
        Ok(None) => Ok(None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    }
}

pub(super) trait DepthRecord: DeserializeOwned {
    const INSERT: &'static str;
    const LIST: &'static str;
    fn values(&self) -> Vec<JsValue>;
    fn version(&self) -> i64;
}

pub(super) async fn write<T: DepthRecord>(
    ctx: &Context<'_>,
    fingerprint: &str,
    record: &T,
) -> Result<WriteResult<Saved<T>>> {
    match replay(ctx, fingerprint).await {
        Ok(Some(value)) => return Ok(Ok(value)),
        Ok(None) => (),
        Err(error) => return Ok(Err(error)),
    }
    let mut values = vec![text(ctx.tenant)];
    values.extend(record.values());
    values.extend([
        text(ctx.actor),
        number(now_nanos() / 1_000_000_000),
        text(ctx.key),
        text(fingerprint),
        text(ctx.request_id),
    ]);
    let result = bind(ctx.db, T::INSERT, &values)?.run().await;
    let confirmed =
        d1_write::confirm(result, prior(ctx), "SUPPORT_DEPTH_CONFLICT", UNCONFIRMED).await;
    Ok(match confirmed {
        Ok(Confirmation::Applied) => match prior(ctx).await {
            Ok(Some(row)) => saved(ctx, row, fingerprint),
            Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
            Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
        },
        Ok(Confirmation::Replayed(row)) => saved(ctx, row, fingerprint),
        Err(error) => Err(error),
    })
}

pub(super) async fn list<T: DepthRecord>(
    db: &D1Database,
    tenant: &str,
    scope: &str,
    offset: i64,
    size: usize,
) -> Result<(Vec<T>, Option<String>)> {
    let mut rows = bind(
        db,
        T::LIST,
        &[
            text(tenant),
            text(scope),
            number((size + 1) as i64),
            number(offset),
        ],
    )?
    .all()
    .await?
    .results::<T>()?;
    let next = if rows.len() > size {
        rows.truncate(size);
        Some((offset + size as i64).to_string())
    } else {
        None
    };
    Ok((rows, next))
}

pub(super) fn version_after(expected: Option<i64>) -> Option<i64> {
    expected.unwrap_or(0).checked_add(1)
}

#[derive(Deserialize)]
pub(super) struct CaseRelationship {
    pub case_id: String,
    pub related_case_id: String,
    pub kind: String,
    pub version: i64,
    pub case_version: i64,
    pub related_case_version: i64,
    pub active: i64,
    pub reason: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
}

impl DepthRecord for CaseRelationship {
    const INSERT: &'static str = "INSERT INTO crm_support_case_relationship_events(tenant,case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14 WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?10 AND active=1 AND role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?12) AND NOT EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?12) AND NOT EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?12) AND COALESCE((SELECT version FROM crm_support_case_relationship_current WHERE tenant=?1 AND case_id=?2 AND related_case_id=?3 AND kind=?4),0)=CAST(?5 AS INTEGER)-1 AND COALESCE((SELECT active FROM crm_support_case_relationship_current WHERE tenant=?1 AND case_id=?2 AND related_case_id=?3 AND kind=?4),0)<>CAST(?8 AS INTEGER) AND EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=?1 AND id=?2 AND version=CAST(?6 AS INTEGER)) AND EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=?1 AND id=?3 AND version=CAST(?7 AS INTEGER)) AND (CAST(?8 AS INTEGER)=0 OR (NOT EXISTS (SELECT 1 FROM crm_support_case_relationship_current WHERE tenant=?1 AND case_id=?2 AND kind=?4 AND active=1) AND NOT EXISTS (WITH RECURSIVE reachable(id) AS (SELECT ?3 UNION SELECT r.related_case_id FROM crm_support_case_relationship_current r JOIN reachable p ON p.id=r.case_id WHERE r.tenant=?1 AND r.active=1) SELECT 1 FROM reachable WHERE id=?2)))";
    const LIST: &'static str = "SELECT case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,request_id FROM crm_support_case_relationship_events WHERE tenant=?1 AND (case_id=?2 OR related_case_id=?2) ORDER BY case_id,related_case_id,kind,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            text(&self.related_case_id),
            text(&self.kind),
            number(self.version),
            number(self.case_version),
            number(self.related_case_version),
            number(self.active),
            text(&self.reason),
        ]
    }

    fn version(&self) -> i64 {
        self.version
    }
}

#[derive(Deserialize)]
pub(super) struct CaseSwarmEvent {
    pub case_id: String,
    pub version: i64,
    pub case_version: i64,
    pub kind: String,
    pub participant_identity: String,
    pub team_id: String,
    pub role: String,
    pub reason: String,
    pub next_action: String,
    pub task_id: Option<String>,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
}

impl DepthRecord for CaseSwarmEvent {
    const INSERT: &'static str = "INSERT INTO crm_support_swarm_events(tenant,case_id,version,case_version,kind,participant_identity,team_id,role,reason,next_action,task_id,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16 WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?12 AND active=1 AND role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?14) AND NOT EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?14) AND NOT EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?14) AND COALESCE((SELECT MAX(version) FROM crm_support_swarm_events WHERE tenant=?1 AND case_id=?2),0)=CAST(?3 AS INTEGER)-1 AND EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=?1 AND id=?2 AND version=CAST(?4 AS INTEGER)) AND EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?6 AND email NOT LIKE 'service:%' AND (active=1 OR ?5='leave')) AND ((?5='join' AND EXISTS (SELECT 1 FROM crm_access_teams t,json_each(t.state,'$.member_emails') m WHERE t.tenant=?1 AND t.id=?7 AND json_extract(t.state,'$.active')=1 AND m.value=?6) AND NOT EXISTS (SELECT 1 FROM crm_support_swarm_current WHERE tenant=?1 AND case_id=?2 AND participant_identity=?6 AND kind='join')) OR (?5<>'join' AND EXISTS (SELECT 1 FROM crm_support_swarm_current WHERE tenant=?1 AND case_id=?2 AND participant_identity=?6 AND team_id=?7 AND role=?8 AND kind='join'))) AND (?11 IS NULL OR EXISTS (SELECT 1 FROM crm_activity_task_records t JOIN crm_support_cases c ON c.tenant=t.tenant AND c.account_id=t.account_id WHERE t.tenant=?1 AND t.id=?11 AND c.id=?2))";
    const LIST: &'static str = "SELECT case_id,version,case_version,kind,participant_identity,team_id,role,reason,next_action,task_id,actor,occurred_at,request_id FROM crm_support_swarm_events WHERE tenant=?1 AND case_id=?2 ORDER BY version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            number(self.version),
            number(self.case_version),
            text(&self.kind),
            text(&self.participant_identity),
            text(&self.team_id),
            text(&self.role),
            text(&self.reason),
            text(&self.next_action),
            self.task_id.as_deref().map(text).unwrap_or(JsValue::NULL),
        ]
    }

    fn version(&self) -> i64 {
        self.version
    }
}

#[derive(Deserialize)]
pub(super) struct KnowledgeSuggestionEvent {
    pub case_id: String,
    pub suggestion_id: String,
    pub version: i64,
    pub case_version: i64,
    pub article_id: String,
    pub revision_id: String,
    pub locale: String,
    pub title: String,
    pub outcome: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
}

impl DepthRecord for KnowledgeSuggestionEvent {
    const INSERT: &'static str = "INSERT INTO crm_support_suggestion_events(tenant,case_id,suggestion_id,version,case_version,article_id,revision_id,locale,title,outcome,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15 WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?11 AND active=1 AND role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?13) AND NOT EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?13) AND NOT EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?13) AND EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=?1 AND id=?2 AND version=CAST(?5 AS INTEGER)) AND ((CAST(?4 AS INTEGER)=1 AND ?10='suggested' AND NOT EXISTS (SELECT 1 FROM crm_support_suggestion_events WHERE tenant=?1 AND case_id=?2 AND (suggestion_id=?3 OR (article_id=?6 AND revision_id=?7 AND locale=?8)))) OR (CAST(?4 AS INTEGER)>1 AND EXISTS (SELECT 1 FROM crm_support_suggestion_current WHERE tenant=?1 AND case_id=?2 AND suggestion_id=?3 AND version=CAST(?4 AS INTEGER)-1 AND article_id=?6 AND revision_id=?7 AND locale=?8 AND title=?9 AND outcome NOT IN ('solved','case_needed') AND outcome<>?10 AND ?10<>'suggested' AND (?10<>'opened' OR outcome='suggested') AND (?10<>'helpful' OR outcome IN ('suggested','opened')))))";
    const LIST: &'static str = "SELECT case_id,suggestion_id,version,case_version,article_id,revision_id,locale,title,outcome,actor,occurred_at,request_id FROM crm_support_suggestion_events WHERE tenant=?1 AND case_id=?2 ORDER BY suggestion_id,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            text(&self.suggestion_id),
            number(self.version),
            number(self.case_version),
            text(&self.article_id),
            text(&self.revision_id),
            text(&self.locale),
            text(&self.title),
            text(&self.outcome),
        ]
    }

    fn version(&self) -> i64 {
        self.version
    }
}

#[derive(Deserialize)]
pub(super) struct FeedbackSurvey {
    pub survey_id: String,
    pub version: i64,
    pub kind: String,
    pub question: String,
    pub active: i64,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
}

impl DepthRecord for FeedbackSurvey {
    const INSERT: &'static str = "INSERT INTO crm_support_survey_versions(tenant,survey_id,version,kind,question,active,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11 WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?7 AND active=1 AND role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?9) AND NOT EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?9) AND NOT EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?9) AND COALESCE((SELECT MAX(version) FROM crm_support_survey_versions WHERE tenant=?1 AND survey_id=?2),0)=CAST(?3 AS INTEGER)-1 AND NOT EXISTS (SELECT 1 FROM crm_support_survey_current WHERE tenant=?1 AND survey_id=?2 AND kind<>?4)";
    const LIST: &'static str = "SELECT survey_id,version,kind,question,active,actor,occurred_at,request_id FROM crm_support_survey_versions WHERE tenant=?1 AND (?2='' OR survey_id=?2) ORDER BY survey_id,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.survey_id),
            number(self.version),
            text(&self.kind),
            text(&self.question),
            number(self.active),
        ]
    }

    fn version(&self) -> i64 {
        self.version
    }
}

#[derive(Deserialize)]
pub(super) struct CaseFeedback {
    pub survey_id: String,
    pub survey_version: i64,
    pub case_id: String,
    pub case_version: i64,
    pub respondent_key: String,
    pub score: i32,
    pub comment: String,
    pub consent_evidence: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
}

impl DepthRecord for CaseFeedback {
    const INSERT: &'static str = "INSERT INTO crm_support_feedback_responses(tenant,survey_id,survey_version,case_id,case_version,respondent_key,score,comment,consent_evidence,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14 WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?10 AND active=1 AND role='admin') AND NOT EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?12) AND NOT EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?12) AND NOT EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?12) AND EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=?1 AND id=?4 AND version=CAST(?5 AS INTEGER)) AND NOT EXISTS (SELECT 1 FROM crm_support_feedback_responses WHERE tenant=?1 AND survey_id=?2 AND case_id=?4 AND respondent_key=?6) AND EXISTS (SELECT 1 FROM crm_support_survey_current WHERE tenant=?1 AND survey_id=?2 AND version=CAST(?3 AS INTEGER) AND active=1 AND ((kind='csat' AND CAST(?7 AS INTEGER) BETWEEN 1 AND 5) OR (kind='nps' AND CAST(?7 AS INTEGER) BETWEEN 0 AND 10) OR (kind='ces' AND CAST(?7 AS INTEGER) BETWEEN 1 AND 7)))";
    const LIST: &'static str = "SELECT survey_id,survey_version,case_id,case_version,respondent_key,score,comment,consent_evidence,actor,occurred_at,request_id FROM crm_support_feedback_responses WHERE tenant=?1 AND case_id=?2 ORDER BY survey_id,respondent_key LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.survey_id),
            number(self.survey_version),
            text(&self.case_id),
            number(self.case_version),
            text(&self.respondent_key),
            number(i64::from(self.score)),
            text(&self.comment),
            text(&self.consent_evidence),
        ]
    }

    fn version(&self) -> i64 {
        1
    }
}

pub(super) async fn current_suggestion(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    suggestion_id: &str,
) -> Result<Option<KnowledgeSuggestionEvent>> {
    bind(db, "SELECT case_id,suggestion_id,version,case_version,article_id,revision_id,locale,title,outcome,actor,occurred_at,request_id FROM crm_support_suggestion_current WHERE tenant=? AND case_id=? AND suggestion_id=?",
        &[text(tenant), text(case_id), text(suggestion_id)])?.first(None).await
}

pub(super) async fn current_survey(
    db: &D1Database,
    tenant: &str,
    survey_id: &str,
) -> Result<Option<FeedbackSurvey>> {
    bind(db, "SELECT survey_id,version,kind,question,active,actor,occurred_at,request_id FROM crm_support_survey_current WHERE tenant=? AND survey_id=?",
        &[text(tenant), text(survey_id)])?.first(None).await
}

#[derive(Deserialize, Default)]
pub(super) struct Deflection {
    pub suggested: i64,
    pub solved: i64,
    pub case_needed: i64,
}

pub(super) async fn deflection(db: &D1Database, tenant: &str) -> Result<Deflection> {
    Ok(bind(
        db,
        "SELECT suggested,solved,case_needed FROM crm_support_deflection WHERE tenant=?",
        &[text(tenant)],
    )?
    .first::<Deflection>(None)
    .await?
    .unwrap_or_default())
}

#[derive(Deserialize)]
pub(super) struct Evidence {
    pub version: i64,
    pub original_request_id: String,
}

pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> Result<Option<Evidence>> {
    bind(db, "SELECT version,original_request_id FROM crm_support_depth_receipts WHERE tenant=? AND resource_id=? AND key=?",
        &[text(tenant), text(id), text(key)])?.first(None).await
}
