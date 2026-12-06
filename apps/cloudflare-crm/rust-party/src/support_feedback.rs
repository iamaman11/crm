//! Additional immutable Support feedback facts, using the existing depth receipt path.
use super::{bind, support_depth::DepthRecord};
use crm_support::{
    depth::SurveyKind,
    feedback::{Outcome, Summary},
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, Error, Result};

#[derive(Deserialize)]
pub(super) struct Evidence {
    pub case_id: String,
    pub survey_id: String,
    pub reference: String,
    pub version: i64,
    pub case_version: i64,
    pub survey_version: i64,
    pub kind: String,
    pub source: String,
    pub outcome: String,
    pub score: Option<i32>,
    pub evidence: String,
    pub correction: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    text(&value.to_string())
}

const FIELDS: &str = "case_id,survey_id,reference,version,case_version,survey_version,kind,source,outcome,score,evidence,correction,actor,occurred_at,request_id";

impl DepthRecord for Evidence {
    const INSERT: &'static str = "INSERT INTO crm_support_feedback_evidence_versions(tenant,case_id,survey_id,reference,version,case_version,survey_version,kind,source,outcome,score,evidence,correction,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18 WHERE EXISTS (SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?14 AND active=1 AND role='admin') AND EXISTS (SELECT 1 FROM crm_support_cases WHERE tenant=?1 AND id=?2 AND version=CAST(?6 AS INTEGER) AND status='resolved') AND NOT EXISTS (SELECT 1 FROM crm_support_receipts WHERE tenant=?1 AND key=?16) AND NOT EXISTS (SELECT 1 FROM crm_support_sla_receipts WHERE tenant=?1 AND key=?16) AND NOT EXISTS (SELECT 1 FROM crm_support_depth_receipts WHERE tenant=?1 AND key=?16) AND NOT EXISTS (SELECT 1 FROM crm_support_feedback_responses WHERE tenant=?1 AND case_id=?2 AND survey_id=?3 AND respondent_key=?4) AND COALESCE((SELECT version FROM crm_support_feedback_evidence_current WHERE tenant=?1 AND case_id=?2 AND survey_id=?3 AND reference=?4),0)=CAST(?5 AS INTEGER)-1 AND ((CAST(?5 AS INTEGER)=1 AND EXISTS (SELECT 1 FROM crm_support_survey_current WHERE tenant=?1 AND survey_id=?3 AND version=CAST(?7 AS INTEGER) AND kind=?8 AND active=1)) OR (CAST(?5 AS INTEGER)>1 AND EXISTS (SELECT 1 FROM crm_support_feedback_evidence_current WHERE tenant=?1 AND case_id=?2 AND survey_id=?3 AND reference=?4 AND survey_version=CAST(?7 AS INTEGER) AND kind=?8 AND case_version<=CAST(?6 AS INTEGER) AND occurred_at<=CAST(?15 AS INTEGER))))";
    const LIST: &'static str = "SELECT case_id,survey_id,reference,version,case_version,survey_version,kind,source,outcome,score,evidence,correction,actor,occurred_at,request_id FROM crm_support_feedback_evidence_versions WHERE tenant=?1 AND case_id=?2 ORDER BY survey_id,reference,version LIMIT ?3 OFFSET ?4";

    fn values(&self) -> Vec<JsValue> {
        vec![
            text(&self.case_id),
            text(&self.survey_id),
            text(&self.reference),
            number(self.version),
            number(self.case_version),
            number(self.survey_version),
            text(&self.kind),
            text(&self.source),
            text(&self.outcome),
            self.score
                .map(|v| number(i64::from(v)))
                .unwrap_or(JsValue::NULL),
            text(&self.evidence),
            text(&self.correction),
        ]
    }

    fn version(&self) -> i64 {
        self.version
    }
}

pub(super) async fn current(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    survey_id: &str,
    reference: &str,
) -> Result<Option<Evidence>> {
    bind(
        db,
        &format!("SELECT {FIELDS} FROM crm_support_feedback_evidence_current WHERE tenant=? AND case_id=? AND survey_id=? AND reference=?"),
        &[text(tenant), text(case_id), text(survey_id), text(reference)],
    )?
    .first(None)
    .await
}

pub(super) fn kind(value: &str) -> Option<SurveyKind> {
    match value {
        "csat" => Some(SurveyKind::Csat),
        "nps" => Some(SurveyKind::Nps),
        "ces" => Some(SurveyKind::Ces),
        _ => None,
    }
}

pub(super) fn summarize(rows: &[Evidence]) -> Result<Summary> {
    let mut result = Summary::default();
    for row in rows {
        let kind = kind(&row.kind)
            .ok_or_else(|| Error::RustError("SUPPORT_FEEDBACK_KIND_INVALID".into()))?;
        let outcome = match (row.outcome.as_str(), row.score) {
            ("answer", Some(score)) => Outcome::Answer(score),
            ("no_response", None) => Outcome::NoResponse,
            _ => return Err(Error::RustError("SUPPORT_FEEDBACK_OUTCOME_INVALID".into())),
        };
        result
            .record(kind, outcome)
            .map_err(|_| Error::RustError("SUPPORT_FEEDBACK_SCORE_INVALID".into()))?;
    }
    Ok(result)
}

pub(super) type Cursor = (String, String, i64);

pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: &Cursor,
    size: usize,
    history: bool,
) -> Result<(Vec<Evidence>, Option<String>)> {
    let (table, predicate) = if history {
        (
            "crm_support_feedback_evidence_versions",
            "(survey_id,reference,version)>(?3,?4,CAST(?5 AS INTEGER))",
        )
    } else {
        (
            "crm_support_feedback_evidence_current",
            "(survey_id,reference)>(?3,?4) AND CAST(?5 AS INTEGER)>=0",
        )
    };
    let mut rows = bind(
        db,
        &format!("SELECT {FIELDS} FROM {table} WHERE tenant=?1 AND case_id=?2 AND {predicate} ORDER BY survey_id,reference,version LIMIT ?6"),
        &[
            text(tenant),
            text(case_id),
            text(&cursor.0),
            text(&cursor.1),
            number(cursor.2),
            number((size + 1) as i64),
        ],
    )?
    .all()
    .await?
    .results::<Evidence>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last()
            .map(|r| serde_json::to_string(&(&r.survey_id, &r.reference, r.version)))
            .transpose()
            .map_err(|_| Error::RustError("SUPPORT_FEEDBACK_CURSOR_INVALID".into()))?
    } else {
        None
    };
    Ok((rows, next))
}
