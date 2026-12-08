//! Immutable staff reply templates owned by Support, not a workflow engine.
use super::*;
use crm_support::reply_templates::Content;

#[derive(Deserialize)]
pub(crate) struct Template {
    pub template_id: String,
    pub version: i64,
    pub name: String,
    pub body: String,
    #[serde(deserialize_with = "decode_steps")]
    pub steps: Vec<String>,
    pub active: i64,
    pub occurred_at: i64,
    pub request_id: String,
    idem_digest: String,
}

fn decode_steps<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Vec<String>, D::Error> {
    serde_json::from_str(&String::deserialize(d)?).map_err(serde::de::Error::custom)
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Application {
    pub template_id: String,
    pub template_version: i64,
    pub completed_steps: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub macro_action: Option<crm_support::reply_templates::MacroAction>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub macro_reason: String,
}

const FIELDS: &str =
    "template_id,version,name,body,steps,active,occurred_at,request_id,idem_digest";

async fn prior(ctx: &Context<'_>) -> Result<Option<Template>> {
    bind(
        ctx.db,
        &format!(
            "SELECT {FIELDS} FROM crm_support_reply_template_versions WHERE tenant=? AND idem_key=?"
        ),
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

fn replay(ctx: &Context<'_>, row: Template, fingerprint: &str) -> WriteResult<Saved<Template>> {
    if row.idem_digest != fingerprint {
        return Err(conflict("SUPPORT_TEMPLATE_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        original_request_id: row.request_id.clone(),
        replayed: row.request_id != ctx.request_id,
        record: row,
    })
}

pub(crate) async fn save(
    ctx: &Context<'_>,
    template_id: &str,
    expected: i64,
    content: Content,
) -> Result<WriteResult<Saved<Template>>> {
    if !id(template_id) {
        return Ok(Err(invalid("SUPPORT_TEMPLATE_ID_INVALID")));
    }
    let content = match content.validate() {
        Ok(value) => value,
        Err(e) => return Ok(Err(domain(e))),
    };
    let fingerprint = digest(ctx, ("reply_template", template_id, expected, &content))?;
    match prior(ctx).await {
        Ok(Some(row)) => return Ok(replay(ctx, row, &fingerprint)),
        Ok(None) => (),
        Err(_) => return Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
    }
    let Some(version) = expected.checked_add(1).filter(|_| expected >= 0) else {
        return Ok(Err(conflict("SUPPORT_TEMPLATE_VERSION_CONFLICT")));
    };
    let steps = serde_json::to_string(&content.steps)
        .map_err(|e| worker::Error::RustError(e.to_string()))?;
    let write = bind(ctx.db,
        "INSERT INTO crm_support_reply_template_versions(tenant,template_id,version,name,body,steps,active,occurred_at,actor,idem_key,idem_digest,request_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_support_reply_template_versions WHERE tenant=? AND template_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_support_reply_template_versions WHERE tenant=? AND idem_key=?)",
        &[text(ctx.tenant),text(template_id),number(version),text(&content.name),text(&content.text),text(&steps),number(i64::from(content.active)),number(now_nanos()/1_000_000_000),text(ctx.actor),text(ctx.key),text(&fingerprint),text(ctx.request_id),text(ctx.tenant),text(template_id),number(expected),text(ctx.tenant),text(ctx.key)])?.run().await;
    Ok(
        match d1_write::confirm(
            write,
            prior(ctx),
            "SUPPORT_TEMPLATE_VERSION_CONFLICT",
            UNCONFIRMED,
        )
        .await
        {
            Ok(Confirmation::Applied) => match prior(ctx).await {
                Ok(Some(row)) => replay(ctx, row, &fingerprint),
                Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
                Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
            },
            Ok(Confirmation::Replayed(row)) => replay(ctx, row, &fingerprint),
            Err(error) => Err(error),
        },
    )
}

pub(crate) async fn validate_application(
    ctx: &Context<'_>,
    application: &Application,
) -> Result<WriteResult<String>> {
    if application.macro_action.is_none() && !application.macro_reason.is_empty() {
        return Ok(Err(invalid("SUPPORT_MACRO_REASON_WITHOUT_ACTION")));
    }
    let row = bind(ctx.db,&format!("SELECT {FIELDS} FROM crm_support_reply_template_heads WHERE tenant=? AND template_id=? AND version=CAST(? AS INTEGER) AND active=1"),
        &[text(ctx.tenant),text(&application.template_id),number(application.template_version)])?.first::<Template>(None).await?;
    let Some(row) = row else {
        return Ok(Err(conflict("SUPPORT_TEMPLATE_VERSION_CONFLICT")));
    };
    if let Err(e) =
        crm_support::reply_templates::confirm_steps(&row.steps, &application.completed_steps)
    {
        return Ok(Err(domain(e)));
    }
    Ok(Ok(
        serde_json::to_string(&row.steps).map_err(|e| worker::Error::RustError(e.to_string()))?
    ))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    template_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,&format!("SELECT {FIELDS} FROM crm_support_reply_template_versions WHERE tenant=? AND template_id=? AND idem_key=?"),
        &[text(tenant),text(template_id),text(key)])?.first::<Template>(None).await?;
    Ok(row.map(|row| (row.version, row.request_id)))
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    template_id: Option<&str>,
    history: bool,
    cursor: &str,
    size: usize,
) -> Result<(Vec<Template>, Option<String>)> {
    let mut rows = if history {
        let version = cursor.parse::<i64>().unwrap_or(0);
        bind(db,&format!("SELECT {FIELDS} FROM crm_support_reply_template_versions WHERE tenant=? AND template_id=? AND version<CAST(? AS INTEGER) ORDER BY version DESC LIMIT ?"),
            &[text(tenant),optional(template_id),number(if version==0 { i64::MAX } else { version }),number((size+1) as i64)])?
    } else {
        bind(db,&format!("SELECT {FIELDS} FROM crm_support_reply_template_heads WHERE tenant=? AND (? IS NULL OR template_id=?) AND template_id>? ORDER BY template_id LIMIT ?"),
            &[text(tenant),optional(template_id),optional(template_id),text(cursor),number((size+1) as i64)])?
    }.all().await?.results::<Template>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| {
            if history {
                row.version.to_string()
            } else {
                row.template_id.clone()
            }
        })
    } else {
        None
    };
    Ok((rows, next))
}
