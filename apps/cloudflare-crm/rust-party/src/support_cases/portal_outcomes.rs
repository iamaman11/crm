//! Direct, signed customer outcomes under the existing Support authority.
use super::*;
use crm_support::feedback::{Outcome, Summary};

#[derive(Deserialize)]
pub(crate) struct Feedback {
    pub survey_id: String,
    pub survey_version: i64,
    pub case_version: i64,
    pub kind: String,
    pub outcome: String,
    pub score: Option<i32>,
    pub comment: String,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
    idem_digest: String,
}

#[derive(Deserialize)]
pub(crate) struct KnowledgeOutcome {
    pub article_id: String,
    pub revision_id: String,
    pub locale: String,
    pub revision_version: i64,
    pub article_title: String,
    pub outcome: String,
    pub opened_case_id: Option<String>,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
    idem_digest: String,
}

const FEEDBACK: &str = "survey_id,survey_version,case_version,kind,outcome,score,comment,actor,occurred_at,request_id,idem_digest";
const KNOWLEDGE: &str = "article_id,revision_id,locale,revision_version,article_title,outcome,opened_case_id,actor,occurred_at,request_id,idem_digest";

#[derive(Serialize)]
pub(crate) struct FeedbackInput<'a> {
    pub case_version: i64,
    pub survey_id: &'a str,
    pub survey_version: i64,
    pub outcome: &'a str,
    pub score: Option<i32>,
    pub comment: &'a str,
}

async fn prior_feedback(ctx: &Context<'_>) -> Result<Option<Feedback>> {
    bind(
        ctx.db,
        &format!(
            "SELECT {FEEDBACK} FROM crm_support_portal_feedback WHERE tenant=? AND idem_key=?"
        ),
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}
fn replay_feedback(
    ctx: &Context<'_>,
    row: Feedback,
    fingerprint: &str,
) -> WriteResult<Saved<Feedback>> {
    if row.idem_digest != fingerprint {
        return Err(conflict("SUPPORT_PORTAL_FEEDBACK_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        original_request_id: row.request_id.clone(),
        replayed: row.request_id != ctx.request_id,
        record: row,
    })
}
pub(crate) async fn save_feedback(
    ctx: &Context<'_>,
    grant: &str,
    case_id: &str,
    input: FeedbackInput<'_>,
) -> Result<WriteResult<Saved<Feedback>>> {
    if !portal::authorized(ctx.db, ctx.tenant, grant, case_id, ctx.actor).await? {
        return Ok(Err(not_found("SUPPORT_PORTAL_NOT_FOUND")));
    }
    let fingerprint = digest(ctx, ("portal_feedback", grant, case_id, &input))?;
    match prior_feedback(ctx).await {
        Ok(Some(row)) => return Ok(replay_feedback(ctx, row, &fingerprint)),
        Ok(None) => (),
        Err(_) => return Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
    }
    let Some(case) = get_case(ctx.db, ctx.tenant, case_id).await? else {
        return Ok(Err(not_found("SUPPORT_PORTAL_NOT_FOUND")));
    };
    if case.version != input.case_version {
        return Ok(Err(conflict("SUPPORT_CASE_VERSION_CONFLICT")));
    }
    if case.status != CaseStatus::Resolved || input.comment.len() > 4000 {
        return Ok(Err(invalid("SUPPORT_PORTAL_FEEDBACK_INVALID")));
    }
    let Some(survey) =
        crate::support_depth::current_survey(ctx.db, ctx.tenant, input.survey_id).await?
    else {
        return Ok(Err(not_found("SUPPORT_SURVEY_NOT_FOUND")));
    };
    if survey.version != input.survey_version || survey.active != 1 {
        return Ok(Err(conflict("SUPPORT_SURVEY_NOT_CURRENT")));
    }
    let Some(kind) = crate::support_feedback::kind(&survey.kind) else {
        return Ok(Err(invalid("SUPPORT_FEEDBACK_KIND_INVALID")));
    };
    match (input.outcome, input.score) {
        ("answer", Some(score)) => {
            if let Err(e) = crm_support::depth::validate_score(kind, score) {
                return Ok(Err(domain(e)));
            }
        }
        ("no_response", None) => (),
        _ => return Ok(Err(invalid("SUPPORT_PORTAL_FEEDBACK_INVALID"))),
    }
    let at = now_nanos() / 1_000_000_000;
    let write=bind(ctx.db,"INSERT INTO crm_support_portal_feedback(tenant,case_id,grant_id,survey_id,survey_version,case_version,kind,outcome,score,comment,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM crm_support_portal_feedback WHERE tenant=? AND (idem_key=? OR (case_id=? AND survey_id=? AND actor=?)))",
        &[text(ctx.tenant),text(case_id),text(grant),text(input.survey_id),number(input.survey_version),number(input.case_version),text(&survey.kind),text(input.outcome),input.score.map(|v|number(i64::from(v))).unwrap_or(JsValue::NULL),text(input.comment),text(ctx.actor),number(at),text(ctx.key),text(&fingerprint),text(ctx.request_id),text(ctx.tenant),text(ctx.key),text(case_id),text(input.survey_id),text(ctx.actor)])?.run().await;
    Ok(
        match d1_write::confirm(
            write,
            prior_feedback(ctx),
            "SUPPORT_PORTAL_FEEDBACK_CONFLICT",
            UNCONFIRMED,
        )
        .await
        {
            Ok(Confirmation::Applied) => match prior_feedback(ctx).await {
                Ok(Some(row)) => replay_feedback(ctx, row, &fingerprint),
                Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
                Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
            },
            Ok(Confirmation::Replayed(row)) => replay_feedback(ctx, row, &fingerprint),
            Err(error) => Err(error),
        },
    )
}

#[derive(Deserialize)]
pub(crate) struct Survey {
    pub survey_id: String,
    pub version: i64,
    pub question: String,
    pub kind: String,
}
pub(crate) async fn surveys(
    ctx: &Context<'_>,
    cursor: &str,
    size: usize,
) -> Result<(Vec<Survey>, Option<String>)> {
    let mut rows=bind(ctx.db,"SELECT survey_id,version,question,kind FROM crm_support_survey_current WHERE tenant=? AND active=1 AND survey_id>? ORDER BY survey_id LIMIT ?",
        &[text(ctx.tenant),text(cursor),number((size+1) as i64)])?.all().await?.results::<Survey>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.survey_id.clone())
    } else {
        None
    };
    Ok((rows, next))
}
pub(crate) async fn own_feedback(
    ctx: &Context<'_>,
    case_id: &str,
    survey_id: &str,
) -> Result<Option<Feedback>> {
    bind(ctx.db,&format!("SELECT {FEEDBACK} FROM crm_support_portal_feedback WHERE tenant=? AND case_id=? AND survey_id=? AND actor=?"),
        &[text(ctx.tenant),text(case_id),text(survey_id),text(ctx.actor)])?.first(None).await
}

#[derive(Serialize)]
pub(crate) struct KnowledgeInput<'a> {
    pub article_id: &'a str,
    pub revision_id: &'a str,
    pub locale: &'a str,
    pub revision_version: i64,
    pub outcome: &'a str,
    pub opened_case_id: Option<&'a str>,
}
async fn prior_knowledge(ctx: &Context<'_>) -> Result<Option<KnowledgeOutcome>> {
    bind(ctx.db,&format!("SELECT {KNOWLEDGE} FROM crm_support_portal_knowledge_outcomes WHERE tenant=? AND idem_key=?"),
        &[text(ctx.tenant),text(ctx.key)])?.first(None).await
}
fn replay_knowledge(
    ctx: &Context<'_>,
    row: KnowledgeOutcome,
    fingerprint: &str,
) -> WriteResult<Saved<KnowledgeOutcome>> {
    if row.idem_digest != fingerprint {
        return Err(conflict("SUPPORT_PORTAL_KNOWLEDGE_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        original_request_id: row.request_id.clone(),
        replayed: row.request_id != ctx.request_id,
        record: row,
    })
}
pub(crate) async fn replay_knowledge_command(
    ctx: &Context<'_>,
    grant: &str,
    case_id: &str,
    input: &KnowledgeInput<'_>,
) -> Result<WriteResult<Option<Saved<KnowledgeOutcome>>>> {
    let fingerprint = digest(ctx, ("portal_knowledge_outcome", grant, case_id, input))?;
    Ok(match prior_knowledge(ctx).await {
        Ok(Some(row)) => replay_knowledge(ctx, row, &fingerprint).map(Some),
        Ok(None) => Ok(None),
        Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
    })
}
pub(crate) async fn save_knowledge(
    ctx: &Context<'_>,
    grant: &str,
    case_id: &str,
    input: KnowledgeInput<'_>,
    title: &str,
) -> Result<WriteResult<Saved<KnowledgeOutcome>>> {
    if !portal::authorized(ctx.db, ctx.tenant, grant, case_id, ctx.actor).await? {
        return Ok(Err(not_found("SUPPORT_PORTAL_NOT_FOUND")));
    }
    let fingerprint = digest(ctx, ("portal_knowledge_outcome", grant, case_id, &input))?;
    match prior_knowledge(ctx).await {
        Ok(Some(row)) => return Ok(replay_knowledge(ctx, row, &fingerprint)),
        Ok(None) => (),
        Err(_) => return Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
    }
    if !matches!(
        (input.outcome, input.opened_case_id),
        ("solved_without_new_case", None) | ("new_case_opened", Some(_))
    ) || input.opened_case_id == Some(case_id)
    {
        return Ok(Err(invalid("SUPPORT_PORTAL_KNOWLEDGE_OUTCOME_INVALID")));
    }
    if let Some(opened) = input.opened_case_id {
        #[derive(Deserialize)]
        struct Found {
            id: String,
        }
        let row=bind(ctx.db,"SELECT c.id FROM crm_support_cases c JOIN crm_support_case_events e ON e.tenant=c.tenant AND e.case_id=c.id AND e.version=1 WHERE c.tenant=? AND c.id=? AND c.portal_intake_grant_id=? AND e.actor=?",
            &[text(ctx.tenant),text(opened),text(grant),text(ctx.actor)])?.first::<Found>(None).await?;
        if !row.is_some_and(|r| r.id == opened) {
            return Ok(Err(not_found("SUPPORT_PORTAL_OPENED_CASE_NOT_FOUND")));
        }
    }
    let write=bind(ctx.db,"INSERT INTO crm_support_portal_knowledge_outcomes(tenant,case_id,grant_id,article_id,revision_id,locale,revision_version,article_title,outcome,opened_case_id,actor,occurred_at,idem_key,idem_digest,request_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM crm_support_portal_knowledge_outcomes WHERE tenant=? AND (idem_key=? OR (case_id=? AND revision_id=? AND actor=?) OR opened_case_id=?))",
        &[text(ctx.tenant),text(case_id),text(grant),text(input.article_id),text(input.revision_id),text(input.locale),number(input.revision_version),text(title),text(input.outcome),optional(input.opened_case_id),text(ctx.actor),number(now_nanos()/1_000_000_000),text(ctx.key),text(&fingerprint),text(ctx.request_id),text(ctx.tenant),text(ctx.key),text(case_id),text(input.revision_id),text(ctx.actor),optional(input.opened_case_id)])?.run().await;
    Ok(
        match d1_write::confirm(
            write,
            prior_knowledge(ctx),
            "SUPPORT_PORTAL_KNOWLEDGE_CONFLICT",
            UNCONFIRMED,
        )
        .await
        {
            Ok(Confirmation::Applied) => match prior_knowledge(ctx).await {
                Ok(Some(row)) => replay_knowledge(ctx, row, &fingerprint),
                Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
                Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
            },
            Ok(Confirmation::Replayed(row)) => replay_knowledge(ctx, row, &fingerprint),
            Err(error) => Err(error),
        },
    )
}
pub(crate) async fn evidence(
    ctx: &Context<'_>,
    grant: &str,
    case_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    #[derive(Deserialize)]
    struct Evidence {
        request_id: String,
    }
    let row=bind(ctx.db,"SELECT request_id FROM crm_support_portal_feedback WHERE tenant=? AND case_id=? AND grant_id=? AND actor=? AND idem_key=? UNION ALL SELECT request_id FROM crm_support_portal_knowledge_outcomes WHERE tenant=? AND case_id=? AND grant_id=? AND actor=? AND idem_key=?",
        &[text(ctx.tenant),text(case_id),text(grant),text(ctx.actor),text(key),text(ctx.tenant),text(case_id),text(grant),text(ctx.actor),text(key)])?.first::<Evidence>(None).await?;
    Ok(row.map(|row| (1, row.request_id)))
}
pub(crate) async fn list_feedback(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<Feedback>, Option<String>, Summary)> {
    let mut rows=bind(db,&format!("SELECT {FEEDBACK} FROM crm_support_portal_feedback WHERE tenant=? AND case_id=? ORDER BY survey_id,actor LIMIT ? OFFSET ?"),
        &[text(tenant),text(case_id),number((size+1) as i64),number(cursor)])?.all().await?.results::<Feedback>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((cursor + size as i64).to_string())
    } else {
        None
    };
    let mut summary = Summary::default();
    for row in &rows {
        let kind = crate::support_feedback::kind(&row.kind).ok_or_else(|| {
            worker::Error::RustError("SUPPORT_PORTAL_FEEDBACK_KIND_INVALID".into())
        })?;
        let outcome = match (row.outcome.as_str(), row.score) {
            ("answer", Some(score)) => Outcome::Answer(score),
            ("no_response", None) => Outcome::NoResponse,
            _ => {
                return Err(worker::Error::RustError(
                    "SUPPORT_PORTAL_FEEDBACK_INVALID".into(),
                ));
            }
        };
        summary
            .record(kind, outcome)
            .map_err(|_| worker::Error::RustError("SUPPORT_PORTAL_FEEDBACK_INVALID".into()))?;
    }
    Ok((rows, next, summary))
}
pub(crate) async fn own_knowledge(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    actor: &str,
    revision_id: &str,
) -> Result<Option<KnowledgeOutcome>> {
    bind(db, &format!("SELECT {KNOWLEDGE} FROM crm_support_portal_knowledge_outcomes WHERE tenant=? AND case_id=? AND actor=? AND revision_id=?"), &[text(tenant),text(case_id),text(actor),text(revision_id)])?.first(None).await
}
pub(crate) async fn list_knowledge(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<KnowledgeOutcome>, Option<String>)> {
    let mut rows=bind(db,&format!("SELECT {KNOWLEDGE} FROM crm_support_portal_knowledge_outcomes WHERE tenant=? AND case_id=? ORDER BY revision_id,actor LIMIT ? OFFSET ?"),
        &[text(tenant),text(case_id),number((size+1) as i64),number(cursor)])?.all().await?.results::<KnowledgeOutcome>()?;
    let next = if rows.len() > size {
        rows.pop();
        Some((cursor + size as i64).to_string())
    } else {
        None
    };
    Ok((rows, next))
}
