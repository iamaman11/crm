//! D1 append-only evidence for the original Sales Quote owner.
use super::{Context, bind, d1_write, domain, get as quote_get, id, number, text};
use crate::access::Actor;
use crate::access_members;
use crate::diagnostics::{MutationFailure, ReceiptUncertainty};
use crm_module_sdk::ErrorCategory;
use crm_sales::quote_grants::{QuoteGrant, QuoteGrantAction, QuoteGrantAuthority, QuoteGrantIssue};
use crm_sales::quotes::QuoteStatus;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "SALES_QUOTE_GRANT_COMMIT_UNCONFIRMED";
const CONFLICT: &str = "SALES_QUOTE_GRANT_VERSION_CONFLICT";

#[derive(Serialize)]
pub(crate) enum Command {
    Issue(QuoteGrantIssue),
    IssueExternal(QuoteGrantIssue),
    Revoke,
}

#[derive(Deserialize)]
struct Row {
    state: String,
    digest: String,
    request_id: String,
}

pub(crate) struct Saved {
    pub grant: QuoteGrant,
    pub original_request_id: String,
    pub replayed: bool,
}

fn uncertain(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}

fn read_failed(_: worker::Error) -> MutationFailure {
    uncertain(ReceiptUncertainty::ReadFailed)
}

fn corrupt() -> worker::Error {
    worker::Error::RustError("SALES_QUOTE_GRANT_CORRUPT".into())
}

fn decode(row: &Row) -> Result<QuoteGrant> {
    serde_json::from_str(&row.state).map_err(|_| corrupt())
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Row>> {
    bind(ctx.db,
        "SELECT state,digest,request_id FROM crm_sales_quote_grant_events WHERE tenant=? AND idempotency_key=?",
        &[text(&ctx.actor.tenant),text(ctx.key)])?.first::<Row>(None).await
}

fn replay(row: Row, digest: &str) -> d1_write::WriteResult<Saved> {
    if row.digest != digest {
        return Err(d1_write::rejected(
            "SALES_QUOTE_GRANT_IDEMPOTENCY_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    Ok(Saved {
        grant: decode(&row).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?,
        original_request_id: row.request_id,
        replayed: true,
    })
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    grant_id: &str,
) -> Result<Option<QuoteGrant>> {
    bind(db,
        "SELECT state,digest,request_id FROM crm_sales_quote_grant_events WHERE tenant=? AND grant_id=? ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(grant_id)])?.first::<Row>(None).await?
        .map(|row| decode(&row)).transpose()
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    grant_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(db,
        "SELECT state,digest,request_id FROM crm_sales_quote_grant_events WHERE tenant=? AND grant_id=? AND idempotency_key=?",
        &[text(tenant),text(grant_id),text(key)])?.first::<Row>(None).await?;
    row.map(|row| Ok((decode(&row)?.version, row.request_id)))
        .transpose()
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    quote_id: &str,
    after: &str,
    size: usize,
) -> Result<(Vec<(QuoteGrant, bool)>, Option<String>)> {
    let sql =
        format!("{CURRENT_GRANT} AND g.quote_id=? AND g.grant_id>? ORDER BY g.grant_id LIMIT ?");
    let rows = bind(
        db,
        &sql,
        &[
            text(tenant),
            text(quote_id),
            text(after),
            number((size + 1) as i64),
        ],
    )?
    .all()
    .await?;
    let now = crate::now_nanos();
    let mut grants = rows
        .results::<CheckRow>()?
        .into_iter()
        .map(|row| row.project(tenant, now))
        .collect::<Result<Vec<_>>>()?;
    let next = if grants.len() > size {
        grants.truncate(size);
        grants.last().map(|(grant, _)| grant.grant_id.clone())
    } else {
        None
    };
    Ok((grants, next))
}

pub(crate) async fn mutate(
    ctx: &Context<'_>,
    grant_id: &str,
    quote_id: &str,
    expected: Option<i64>,
    command: Command,
) -> d1_write::WriteResult<Saved> {
    if ctx.actor.role != "admin" {
        return Err(d1_write::rejected(
            "SALES_QUOTE_GRANT_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !id(grant_id) || !id(quote_id) || !(8..=120).contains(&ctx.key.len()) {
        return Err(d1_write::rejected(
            "SALES_QUOTE_GRANT_INVALID",
            ErrorCategory::InvalidArgument,
        ));
    }
    let bytes = serde_json::to_vec(&(&ctx.actor.identity, grant_id, quote_id, expected, &command))
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    if let Some(row) = prior(ctx).await.map_err(read_failed)? {
        return replay(row, &digest);
    }
    let now = crate::now_nanos();
    let conflict = || d1_write::rejected(CONFLICT, ErrorCategory::Conflict);
    let missing = || d1_write::rejected("SALES_QUOTE_GRANT_NOT_FOUND", ErrorCategory::NotFound);
    let external = matches!(&command, Command::IssueExternal(_));
    let (grant, action, previous_version) = match command {
        Command::Issue(input) | Command::IssueExternal(input) => {
            if expected.is_some()
                || get(ctx.db, &ctx.actor.tenant, grant_id)
                    .await
                    .map_err(read_failed)?
                    .is_some()
            {
                return Err(conflict());
            }
            let quote = quote_get(ctx.db, &ctx.actor.tenant, quote_id, None)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| {
                    d1_write::rejected("SALES_QUOTE_NOT_FOUND", ErrorCategory::NotFound)
                })?;
            let member_version = if external {
                0
            } else {
                access_members::member_version(ctx.db, &ctx.actor.tenant, &input.subject)
                    .await
                    .map_err(read_failed)?
                    .ok_or_else(|| {
                        d1_write::rejected(
                            "SALES_QUOTE_GRANT_SUBJECT_INACTIVE",
                            ErrorCategory::Authorization,
                        )
                    })?
            };
            let authority = QuoteGrantAuthority {
                tenant: ctx.actor.tenant.clone(),
                quote_id: quote.quote_id,
                quote_revision: quote.revision,
                quote_version: quote.version,
                quote_status: quote.status,
                quote_expires_at_unix_nanos: quote
                    .expires_at
                    .parse()
                    .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?,
                subject: input.subject.clone(),
                member_version,
            };
            (
                QuoteGrant::issue(grant_id, &input, &authority, &ctx.actor.identity, now)
                    .map_err(domain)?,
                "issue",
                0,
            )
        }
        Command::Revoke => {
            let current = get(ctx.db, &ctx.actor.tenant, grant_id)
                .await
                .map_err(read_failed)?
                .ok_or_else(missing)?;
            if current.quote_id != quote_id {
                return Err(missing());
            }
            let previous_version = expected.ok_or_else(conflict)?;
            (
                current
                    .revoke(previous_version, &ctx.actor.identity, now)
                    .map_err(domain)?,
                "revoke",
                previous_version,
            )
        }
    };
    let state =
        serde_json::to_string(&grant).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let write = bind(ctx.db,
        "INSERT INTO crm_sales_quote_grant_events(tenant,grant_id,quote_id,version,action,state,actor,request_id,occurred_at_unix_nanos,idempotency_key,digest) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_quote_grant_events WHERE tenant=? AND grant_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_quote_grant_events WHERE tenant=? AND idempotency_key=?) AND (?='revoke' OR (EXISTS(SELECT 1 FROM crm_sales_quote_events q WHERE q.tenant=? AND q.quote_id=? AND q.version=CAST(? AS INTEGER) AND q.revision=CAST(? AS INTEGER) AND q.status='approved' AND q.expires_at_unix_nanos>=CAST(? AS INTEGER) AND q.version=(SELECT MAX(version) FROM crm_sales_quote_events WHERE tenant=q.tenant AND quote_id=q.quote_id)) AND (json_extract(?,'$.member_version')=0 OR EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND version=CAST(? AS INTEGER)))))",
        &[text(&ctx.actor.tenant),text(grant_id),text(quote_id),number(grant.version),text(action),text(&state),text(&ctx.actor.identity),text(ctx.request_id),number(now),text(ctx.key),text(&digest),
          text(&ctx.actor.tenant),text(grant_id),number(previous_version),text(&ctx.actor.tenant),text(ctx.key),
          text(action),text(&ctx.actor.tenant),text(quote_id),number(grant.quote_version),number(grant.quote_revision),number(grant.expires_at_unix_nanos),
          text(&state),text(&ctx.actor.tenant),text(&grant.subject),number(grant.member_version)]) .map_err(read_failed)?.run().await;
    match d1_write::confirm(write, prior(ctx), CONFLICT, UNCONFIRMED).await? {
        d1_write::Confirmation::Applied => Ok(Saved {
            grant,
            original_request_id: ctx.request_id.to_owned(),
            replayed: false,
        }),
        d1_write::Confirmation::Replayed(row) => replay(row, &digest),
    }
}

#[derive(Deserialize)]
struct CheckRow {
    state: String,
    quote_revision: i64,
    quote_version: i64,
    quote_status: QuoteStatus,
    quote_expiry: String,
    member_version: Option<String>,
}

const CURRENT_GRANT: &str = "SELECT g.state,q.revision quote_revision,q.version quote_version,q.status quote_status,CAST(q.expires_at_unix_nanos AS TEXT) quote_expiry,CASE WHEN json_extract(g.state,'$.member_version')=0 THEN '0' ELSE CAST(m.version AS TEXT) END member_version FROM crm_sales_quote_grant_events g JOIN crm_sales_quote_heads q ON q.tenant=g.tenant AND q.quote_id=g.quote_id LEFT JOIN crm_users m ON m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.subject') AND m.active=1 WHERE g.tenant=? AND g.version=(SELECT MAX(version) FROM crm_sales_quote_grant_events WHERE tenant=g.tenant AND grant_id=g.grant_id)";

impl CheckRow {
    fn project(self, tenant: &str, now: i64) -> Result<(QuoteGrant, bool)> {
        let grant: QuoteGrant = serde_json::from_str(&self.state).map_err(|_| corrupt())?;
        let Some(member_version) = self.member_version else {
            return Ok((grant, false));
        };
        let authority = QuoteGrantAuthority {
            tenant: tenant.to_owned(),
            quote_id: grant.quote_id.clone(),
            quote_revision: self.quote_revision,
            quote_version: self.quote_version,
            quote_status: self.quote_status,
            quote_expires_at_unix_nanos: self.quote_expiry.parse().map_err(|_| corrupt())?,
            subject: grant.subject.clone(),
            member_version: member_version.parse().map_err(|_| corrupt())?,
        };
        let effective = grant.permits(grant.version, grant.action, &authority, now);
        Ok((grant, effective))
    }
}

pub(crate) async fn current(
    db: &D1Database,
    tenant: &str,
    grant_id: &str,
    now: i64,
) -> Result<Option<(QuoteGrant, bool)>> {
    let sql = format!("{CURRENT_GRANT} AND g.grant_id=?");
    bind(db, &sql, &[text(tenant), text(grant_id)])?
        .first::<CheckRow>(None)
        .await?
        .map(|row| row.project(tenant, now))
        .transpose()
}

/// The same current-authority projection serves both read status and use.
/// Its result cannot be reused as authorization for a later mutation.
pub(crate) async fn check(
    db: &D1Database,
    actor: &Actor,
    quote_id: &str,
    grant_id: &str,
    version: i64,
    action: QuoteGrantAction,
    now: i64,
) -> Result<Option<QuoteGrant>> {
    Ok(current(db, &actor.tenant, grant_id, now)
        .await?
        .filter(|(grant, effective)| {
            *effective
                && grant.quote_id == quote_id
                && grant.subject == actor.identity
                && grant.version == version
                && grant.action == action
        })
        .map(|(grant, _)| grant))
}

/// Read only the pinned approved revision, in the same D1 statement as
/// authorization. Never return staff quote data before checking the grant.
pub(crate) async fn buyer_quote(
    db: &D1Database,
    actor: &Actor,
    grant_id: &str,
    version: i64,
    now: i64,
) -> Result<Option<super::Event>> {
    if actor.role != "buyer" || !id(grant_id) || version < 1 {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {} FROM (SELECT q.* FROM crm_sales_quote_grant_events g JOIN crm_sales_quote_heads q ON q.tenant=g.tenant AND q.quote_id=g.quote_id WHERE g.tenant=? AND g.grant_id=? AND g.version=CAST(? AS INTEGER) AND g.action='issue' AND g.version=(SELECT MAX(n.version) FROM crm_sales_quote_grant_events n WHERE n.tenant=g.tenant AND n.grant_id=g.grant_id) AND json_extract(g.state,'$.subject')=? AND json_extract(g.state,'$.action') IN ('view_quote','accept_quote') AND json_extract(g.state,'$.expires_at_unix_nanos')>CAST(? AS INTEGER) AND q.expires_at_unix_nanos>CAST(? AS INTEGER) AND q.status='approved' AND q.version=json_extract(g.state,'$.quote_version') AND q.revision=json_extract(g.state,'$.quote_revision') AND (json_extract(g.state,'$.member_version')=0 OR EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.subject') AND m.active=1 AND m.version=json_extract(g.state,'$.member_version'))))",
        super::FIELDS,
    );
    bind(
        db,
        &sql,
        &[
            text(&actor.tenant),
            text(grant_id),
            number(version),
            text(&actor.identity),
            number(now),
            number(now),
        ],
    )?
    .first::<super::Event>(None)
    .await
}
