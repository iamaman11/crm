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
        &[text(tenant), text(scope), number((size + 1) as i64), number(offset)],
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
    const INSERT: &'static str = "INSERT INTO crm_support_case_relationship_events(tenant,case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const LIST: &'static str = "SELECT case_id,related_case_id,kind,version,case_version,related_case_version,active,reason,actor,occurred_at,request_id FROM crm_support_case_relationship_events WHERE tenant=?1 AND (case_id=?2 OR related_case_id=?2) ORDER BY case_id,related_case_id,kind,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            text(&self.related_case_id),
            text(&self.kind),
            number(i64::from(self.version)),
            number(i64::from(self.case_version)),
            number(i64::from(self.related_case_version)),
            number(i64::from(self.active)),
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
    const INSERT: &'static str = "INSERT INTO crm_support_swarm_events(tenant,case_id,version,case_version,kind,participant_identity,team_id,role,reason,next_action,task_id,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const LIST: &'static str = "SELECT case_id,version,case_version,kind,participant_identity,team_id,role,reason,next_action,task_id,actor,occurred_at,request_id FROM crm_support_swarm_events WHERE tenant=?1 AND case_id=?2 ORDER BY version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            number(i64::from(self.version)),
            number(i64::from(self.case_version)),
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
    const INSERT: &'static str = "INSERT INTO crm_support_suggestion_events(tenant,case_id,suggestion_id,version,case_version,article_id,revision_id,locale,title,outcome,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const LIST: &'static str = "SELECT case_id,suggestion_id,version,case_version,article_id,revision_id,locale,title,outcome,actor,occurred_at,request_id FROM crm_support_suggestion_events WHERE tenant=?1 AND case_id=?2 ORDER BY suggestion_id,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            text(&self.suggestion_id),
            number(i64::from(self.version)),
            number(i64::from(self.case_version)),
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
    const INSERT: &'static str = "INSERT INTO crm_support_survey_versions(tenant,survey_id,version,kind,question,active,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)";
    const LIST: &'static str = "SELECT survey_id,version,kind,question,active,actor,occurred_at,request_id FROM crm_support_survey_versions WHERE tenant=?1 AND (?2='' OR survey_id=?2) ORDER BY survey_id,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.survey_id),
            number(i64::from(self.version)),
            text(&self.kind),
            text(&self.question),
            number(i64::from(self.active)),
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
    const INSERT: &'static str = "INSERT INTO crm_support_feedback_responses(tenant,survey_id,survey_version,case_id,case_version,respondent_key,score,comment,consent_evidence,actor,occurred_at,idem_key,idem_digest,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const LIST: &'static str = "SELECT survey_id,survey_version,case_id,case_version,respondent_key,score,comment,consent_evidence,actor,occurred_at,request_id FROM crm_support_feedback_responses WHERE tenant=?1 AND case_id=?2 ORDER BY survey_id,respondent_key LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.survey_id),
            number(i64::from(self.survey_version)),
            text(&self.case_id),
            number(i64::from(self.case_version)),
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
