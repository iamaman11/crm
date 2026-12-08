//! One case, one signed human email and one versioned contact. No new access
//! membership, token, external transport or duplicate Case owner.
use super::*;
use crm_contact_points::{ContactPointKind, ContactPointStatus};

#[derive(Deserialize)]
pub(crate) struct Grant {
    pub tenant: String,
    pub grant_id: String,
    pub case_id: String,
    pub contact_point_id: String,
    pub subject: String,
    pub contact_version: i64,
    pub version: i64,
    pub expires_at: i64,
    pub allow_intake: i64,
    pub action: String,
    pub request_id: String,
    idem_digest: String,
}

const SELECT: &str = "SELECT tenant,grant_id,case_id,contact_point_id,party_id,subject,contact_version,version,expires_at,allow_intake,action,request_id,idem_digest";
const DENIED: &str = "SUPPORT_PORTAL_NOT_FOUND";

async fn prior(ctx: &Context<'_>) -> Result<Option<Grant>> {
    bind(
        ctx.db,
        &format!("{SELECT} FROM crm_support_portal_grant_events WHERE tenant=? AND idem_key=?"),
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

fn replay(ctx: &Context<'_>, row: Grant, fingerprint: &str) -> WriteResult<Saved<Grant>> {
    if row.idem_digest != fingerprint {
        return Err(conflict("SUPPORT_PORTAL_GRANT_IDEMPOTENCY_CONFLICT"));
    }
    Ok(Saved {
        original_request_id: row.request_id.clone(),
        replayed: row.request_id != ctx.request_id,
        record: row,
    })
}

pub(crate) async fn authorized(
    db: &D1Database,
    tenant: &str,
    grant: &str,
    case_id: &str,
    actor: &str,
) -> Result<bool> {
    if crate::contact_points::signed_human_email(actor).is_none() {
        return Ok(false);
    }
    let now = now_nanos();
    #[derive(Deserialize)]
    struct Found {
        version: i64,
    }
    Ok(bind(db,"SELECT g.version FROM crm_support_portal_case_authority g WHERE g.tenant=? AND g.grant_id=? AND g.case_id=? AND g.subject=? AND g.expires_at>CAST(? AS INTEGER) AND (g.valid_from IS NULL OR g.valid_from<=CAST(? AS INTEGER)) AND (g.valid_until IS NULL OR g.valid_until>CAST(? AS INTEGER)) AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=g.subject AND u.active=1)",
        &[text(tenant),text(grant),text(case_id),text(actor),number(now/1_000_000_000),number(now),number(now)])?.first::<Found>(None).await?.is_some_and(|row|row.version==1))
}

// The signed actor and globally unique grant resolve the resource tenant.
// No client-supplied tenant selector participates in authorization.
pub(crate) async fn resolve_scope(
    db: &D1Database,
    grant: &str,
    case_id: &str,
    actor: &str,
) -> Result<Option<String>> {
    if crate::contact_points::signed_human_email(actor).is_none() {
        return Ok(None);
    }
    let now = now_nanos();
    #[derive(Deserialize)]
    struct Found {
        tenant: String,
    }
    Ok(bind(db,"SELECT g.tenant FROM crm_support_portal_case_authority g WHERE g.grant_id=? AND g.case_id=? AND g.subject=? AND g.expires_at>CAST(? AS INTEGER) AND (g.valid_from IS NULL OR g.valid_from<=CAST(? AS INTEGER)) AND (g.valid_until IS NULL OR g.valid_until>CAST(? AS INTEGER)) AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=g.subject AND u.active=1)",
        &[text(grant),text(case_id),text(actor),number(now/1_000_000_000),number(now),number(now)])?.first::<Found>(None).await?.map(|row|row.tenant))
}

pub(crate) async fn current(db: &D1Database, tenant: &str, grant: &str) -> Result<Option<Grant>> {
    bind(
        db,
        &format!("{SELECT} FROM crm_support_portal_grant_heads WHERE tenant=? AND grant_id=?"),
        &[text(tenant), text(grant)],
    )?
    .first(None)
    .await
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<Grant>, Option<String>)> {
    let mut rows = bind(db,&format!("{SELECT} FROM crm_support_portal_grant_heads WHERE tenant=? AND case_id=? AND grant_id>? ORDER BY grant_id LIMIT ?"),
        &[text(tenant),text(case_id),text(after),number((size+1) as i64)])?.all().await?.results::<Grant>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.grant_id.clone())
    } else {
        None
    };
    Ok((rows, next))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,&format!("{SELECT} FROM crm_support_portal_grant_events WHERE tenant=? AND case_id=? AND idem_key=?"),
        &[text(tenant),text(case_id),text(key)])?.first::<Grant>(None).await?;
    Ok(row.map(|row| (row.version, row.request_id)))
}

#[derive(Serialize)]
pub(crate) enum Command<'a> {
    Issue {
        contact_id: &'a str,
        case_version: i64,
        expires_at: i64,
        allow_intake: bool,
    },
    Revoke,
}

pub(crate) async fn mutate(
    ctx: &Context<'_>,
    grant_id: &str,
    case_id: &str,
    expected: i64,
    command: Command<'_>,
) -> Result<WriteResult<Saved<Grant>>> {
    let fingerprint = digest(ctx, ("portal_grant", grant_id, case_id, expected, &command))?;
    match prior(ctx).await {
        Ok(Some(row)) => return Ok(replay(ctx, row, &fingerprint)),
        Ok(None) => (),
        Err(_) => return Ok(Err(uncertain(ReceiptUncertainty::ReadFailed))),
    }
    let now = now_nanos();
    let seconds = now / 1_000_000_000;
    let write = match command {
        Command::Issue {
            contact_id,
            case_version,
            expires_at,
            allow_intake,
        } => {
            if expected != 0
                || !id(contact_id)
                || case_version <= 0
                || expires_at <= seconds
                || expires_at > seconds.saturating_add(366 * 86400)
            {
                return Ok(Err(invalid("SUPPORT_PORTAL_GRANT_INVALID")));
            }
            let Some(case) = get_case(ctx.db, ctx.tenant, case_id).await? else {
                return Ok(Err(not_found("SUPPORT_CASE_NOT_FOUND")));
            };
            if case.version != case_version {
                return Ok(Err(conflict("SUPPORT_CASE_VERSION_CONFLICT")));
            }
            let Some(point) = crate::contact_points::load(ctx.db, ctx.tenant, contact_id).await?
            else {
                return Ok(Err(not_found("SUPPORT_CONTACT_NOT_FOUND")));
            };
            let party = point.party_ref().as_str();
            let subject = point.normalized_value();
            if point.kind() != ContactPointKind::Email
                || point.status() != ContactPointStatus::Active
                || !point.is_valid_at(now)
                || crate::contact_points::signed_human_email(subject).is_none()
                || case.party_id.as_deref().is_some_and(|id| id != party)
                || crate::identity_resolution::has_active_lineage(ctx.db, ctx.tenant, party).await?
            {
                return Ok(Err(invalid("SUPPORT_PORTAL_CONTACT_INVALID")));
            }
            if let Some(account_id) = &case.account_id {
                let Some(account) = accounts::load(ctx.db, ctx.tenant, account_id).await? else {
                    return Ok(Err(not_found("SUPPORT_ACCOUNT_NOT_FOUND")));
                };
                if account.status() != AccountStatus::Active
                    || !account
                        .party_associations()
                        .iter()
                        .any(|a| a.party().as_str() == party)
                {
                    return Ok(Err(invalid("SUPPORT_PORTAL_CONTACT_INVALID")));
                }
            }
            bind(ctx.db,"INSERT INTO crm_support_portal_grant_events(tenant,grant_id,case_id,contact_point_id,party_id,subject,contact_version,version,expires_at,allow_intake,action,actor,idem_key,idem_digest,request_id) SELECT ?,?,?,?,?,?,?,1,?,?,'issue',?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM crm_support_portal_grant_events WHERE (tenant=? AND idem_key=?) OR grant_id=?) AND EXISTS(SELECT 1 FROM crm_support_cases c JOIN crm_contact_point_records p ON p.tenant=c.tenant AND p.id=? AND p.party_id=? AND p.version=CAST(? AS INTEGER) WHERE c.tenant=? AND c.id=? AND c.version=CAST(? AS INTEGER) AND (c.party_id IS NULL OR c.party_id=p.party_id) AND (c.account_id IS NULL OR EXISTS(SELECT 1 FROM crm_account_records a WHERE a.tenant=c.tenant AND a.id=c.account_id AND json_extract(a.state,'$.status')='active' AND EXISTS(SELECT 1 FROM json_each(a.state,'$.party_associations') j WHERE json_extract(j.value,'$.party_id')=p.party_id))) AND NOT EXISTS(SELECT 1 FROM crm_identity_merge_records m WHERE m.tenant=c.tenant AND m.status='active' AND (m.source_party=p.party_id OR m.survivor_party=p.party_id)))",
                &[text(ctx.tenant),text(grant_id),text(case_id),text(contact_id),text(party),text(subject),number(point.version()),number(expires_at),number(i64::from(allow_intake)),text(ctx.actor),text(ctx.key),text(&fingerprint),text(ctx.request_id),text(ctx.tenant),text(ctx.key),text(grant_id),text(contact_id),text(party),number(point.version()),text(ctx.tenant),text(case_id),number(case_version)])?.run().await
        }
        Command::Revoke => {
            let Some(row) = current(ctx.db, ctx.tenant, grant_id)
                .await?
                .filter(|row| row.case_id == case_id)
            else {
                return Ok(Err(not_found(DENIED)));
            };
            if expected != 1 || row.version != expected {
                return Ok(Err(conflict("SUPPORT_PORTAL_GRANT_VERSION_CONFLICT")));
            }
            bind(ctx.db,"INSERT INTO crm_support_portal_grant_events(tenant,grant_id,case_id,contact_point_id,party_id,subject,contact_version,version,expires_at,allow_intake,action,actor,idem_key,idem_digest,request_id) SELECT tenant,grant_id,case_id,contact_point_id,party_id,subject,contact_version,2,expires_at,allow_intake,'revoke',?,?,?,? FROM crm_support_portal_grant_heads WHERE tenant=? AND grant_id=? AND case_id=? AND version=1 AND NOT EXISTS(SELECT 1 FROM crm_support_portal_grant_events WHERE tenant=? AND idem_key=?)",
                &[text(ctx.actor),text(ctx.key),text(&fingerprint),text(ctx.request_id),text(ctx.tenant),text(grant_id),text(case_id),text(ctx.tenant),text(ctx.key)])?.run().await
        }
    };
    let confirmed = d1_write::confirm(
        write,
        prior(ctx),
        "SUPPORT_PORTAL_GRANT_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await;
    Ok(match confirmed {
        Ok(Confirmation::Applied) => match prior(ctx).await {
            Ok(Some(row)) => replay(ctx, row, &fingerprint),
            Ok(None) => Err(uncertain(ReceiptUncertainty::NotFound)),
            Err(_) => Err(uncertain(ReceiptUncertainty::ReadFailed)),
        },
        Ok(Confirmation::Replayed(row)) => replay(ctx, row, &fingerprint),
        Err(error) => Err(error),
    })
}

#[derive(Deserialize)]
pub(crate) struct IntakeScope {
    pub party_id: String,
    pub account_id: Option<String>,
    pub queue_id: String,
}
pub(crate) async fn intake_scope(ctx: &Context<'_>, grant: &str) -> Result<Option<IntakeScope>> {
    let now = now_nanos();
    bind(ctx.db,"SELECT g.party_id,c.account_id,c.queue_id FROM crm_support_portal_grant_authority g JOIN crm_support_cases c ON c.tenant=g.tenant AND c.id=g.case_id WHERE g.tenant=? AND g.grant_id=? AND g.subject=? AND g.allow_intake=1 AND g.expires_at>CAST(? AS INTEGER) AND (g.valid_from IS NULL OR g.valid_from<=CAST(? AS INTEGER)) AND (g.valid_until IS NULL OR g.valid_until>CAST(? AS INTEGER)) AND EXISTS(SELECT 1 FROM crm_users u WHERE u.email=g.subject AND u.active=1)",
        &[text(ctx.tenant),text(grant),text(ctx.actor),number(now/1_000_000_000),number(now),number(now)])?.first(None).await
}

#[derive(Deserialize)]
pub(crate) struct CaseSummary {
    pub id: String,
    pub subject: String,
    pub status: CaseStatus,
    pub version: i64,
    pub created_at: i64,
    pub submitted_under_grant: i64,
}

pub(crate) async fn list_cases(
    ctx: &Context<'_>,
    grant: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<CaseSummary>, Option<String>)> {
    let now = now_nanos();
    let mut rows=bind(ctx.db,"SELECT c.id,c.subject,c.status,c.version,c.created_at,CASE WHEN c.portal_intake_grant_id=g.grant_id THEN 1 ELSE 0 END AS submitted_under_grant FROM crm_support_portal_case_authority g JOIN crm_support_cases c ON c.tenant=g.tenant AND c.id=g.case_id WHERE g.tenant=? AND g.grant_id=? AND g.subject=? AND c.id>? AND g.expires_at>CAST(? AS INTEGER) AND (g.valid_from IS NULL OR g.valid_from<=CAST(? AS INTEGER)) AND (g.valid_until IS NULL OR g.valid_until>CAST(? AS INTEGER)) ORDER BY c.id LIMIT ?",
        &[text(ctx.tenant),text(grant),text(ctx.actor),text(cursor),number(now/1_000_000_000),number(now),number(now),number((size+1) as i64)])?.all().await?.results::<CaseSummary>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|row| row.id.clone())
    } else {
        None
    };
    Ok((rows, next))
}

pub(crate) async fn intake_evidence(
    ctx: &Context<'_>,
    grant: &str,
    case_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    #[derive(Deserialize)]
    struct Evidence {
        version: i64,
        original_request_id: String,
    }
    let row=bind(ctx.db,"SELECT r.version,r.original_request_id FROM crm_support_receipts r JOIN crm_support_cases c ON c.tenant=r.tenant AND c.id=r.resource_id JOIN crm_support_case_events e ON e.tenant=c.tenant AND e.case_id=c.id AND e.version=1 WHERE r.tenant=? AND r.key=? AND r.resource_kind='case' AND r.resource_id=? AND r.version=1 AND c.portal_intake_grant_id=? AND e.actor=?",
        &[text(ctx.tenant),text(key),text(case_id),text(grant),text(ctx.actor)])?.first::<Evidence>(None).await?;
    Ok(row.map(|row| (row.version, row.original_request_id)))
}
