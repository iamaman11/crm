//! Staff decision evidence under the original Support Case owner.
use super::*;

#[derive(Deserialize)]
pub(crate) struct Exception {
    pub version: i64,
    pub case_version: i64,
    pub kind: String,
    pub reason: String,
    pub contract_id: Option<String>,
    pub contract_version: Option<i64>,
    pub actor: String,
    pub occurred_at: i64,
    pub request_id: String,
    idem_digest: String,
}

const FIELDS: &str = "version,case_version,kind,reason,contract_id,contract_version,actor,occurred_at,request_id,idem_digest";

async fn prior(ctx: &Context<'_>) -> Result<Option<Exception>> {
    bind(
        ctx.db,
        &format!(
            "SELECT {FIELDS} FROM crm_support_service_exceptions WHERE tenant=? AND idem_key=?"
        ),
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

fn replay(ctx: &Context<'_>, row: Exception, fingerprint: &str) -> WriteResult<Saved<Exception>> {
    if row.idem_digest != fingerprint {
        return Err(conflict("SUPPORT_SERVICE_EXCEPTION_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        original_request_id: row.request_id.clone(),
        replayed: row.request_id != ctx.request_id,
        record: row,
    })
}

pub(crate) async fn record(
    ctx: &Context<'_>,
    case_id: &str,
    case_version: i64,
    expected: i64,
    kind: &str,
    reason: &str,
) -> Result<WriteResult<Saved<Exception>>> {
    let reason = reason.trim();
    if reason.is_empty()
        || reason.len() > 4000
        || !matches!(
            kind,
            "continue_service" | "review_entitlement" | "review_warranty"
        )
    {
        return Ok(Err(invalid("SUPPORT_SERVICE_EXCEPTION_INVALID")));
    }
    let fingerprint = digest(
        ctx,
        (
            "service_exception",
            case_id,
            case_version,
            expected,
            kind,
            reason,
        ),
    )?;
    match prior(ctx).await {
        Ok(Some(row)) => return Ok(replay(ctx, row, &fingerprint)),
        Ok(None) => (),
        Err(_) => return Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
    }
    let Some(case) = get_case(ctx.db, ctx.tenant, case_id).await? else {
        return Ok(Err(not_found("SUPPORT_CASE_NOT_FOUND")));
    };
    if case.version != case_version {
        return Ok(Err(conflict("SUPPORT_CASE_VERSION_CONFLICT")));
    }
    let Some(version) = expected.checked_add(1).filter(|_| expected >= 0) else {
        return Ok(Err(conflict("SUPPORT_SERVICE_EXCEPTION_VERSION_CONFLICT")));
    };
    let write = bind(ctx.db,
        "INSERT INTO crm_support_service_exceptions(tenant,case_id,version,case_version,kind,reason,contract_id,contract_version,actor,occurred_at,idem_key,idem_digest,request_id) SELECT c.tenant,c.id,?,c.version,?,?,json_extract(c.commercial_scope,'$.contract_id'),json_extract(c.commercial_scope,'$.contract_version'),?,?,?,?,? FROM crm_support_cases c WHERE c.tenant=? AND c.id=? AND c.version=CAST(? AS INTEGER) AND COALESCE((SELECT MAX(version) FROM crm_support_service_exceptions WHERE tenant=c.tenant AND case_id=c.id),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_support_service_exceptions WHERE tenant=c.tenant AND idem_key=?)",
        &[number(version),text(kind),text(reason),text(ctx.actor),number(now_nanos()/1_000_000_000),text(ctx.key),text(&fingerprint),text(ctx.request_id),text(ctx.tenant),text(case_id),number(case_version),number(expected),text(ctx.key)])?.run().await;
    Ok(
        match d1_write::confirm(
            write,
            prior(ctx),
            "SUPPORT_SERVICE_EXCEPTION_VERSION_CONFLICT",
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

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,&format!("SELECT {FIELDS} FROM crm_support_service_exceptions WHERE tenant=? AND case_id=? AND idem_key=?"), &[text(tenant),text(case_id),text(key)])?.first::<Exception>(None).await?;
    Ok(row.map(|row| (row.version, row.request_id)))
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<Exception>, i64, Option<String>)> {
    #[derive(Deserialize)]
    struct Head {
        version: i64,
    }
    let head = bind(db,"SELECT COALESCE(MAX(version),0) AS version FROM crm_support_service_exceptions WHERE tenant=? AND case_id=?", &[text(tenant),text(case_id)])?.first::<Head>(None).await?.map_or(0, |row|row.version);
    let mut rows = bind(db,&format!("SELECT {FIELDS} FROM crm_support_service_exceptions WHERE tenant=? AND case_id=? AND version>CAST(? AS INTEGER) ORDER BY version LIMIT ?"), &[text(tenant),text(case_id),number(cursor),number((size+1) as i64)])?.all().await?.results::<Exception>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.version.to_string())
    } else {
        None
    };
    Ok((rows, head, next))
}
