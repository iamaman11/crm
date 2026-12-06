//! Grant lifecycle inside the original Sales partner registration owner.
use super::*;
use crate::access_members;
use crm_sales::partner_registration::{
    GrantReference, PartnerContribution, PartnerGrant, PartnerGrantScope,
};

const DENIED: &str = "SALES_PARTNER_GRANT_DENIED";
const GRANT_CONFLICT: &str = "SALES_PARTNER_GRANT_VERSION_CONFLICT";
const GRANT_UNCONFIRMED: &str = "SALES_PARTNER_GRANT_COMMIT_UNCONFIRMED";

#[derive(Serialize)]
pub(crate) enum GrantCommand {
    Issue {
        deal_version: i64,
        partner_account_id: String,
        contribution: PartnerContribution,
        subject: String,
        expires_at: i64,
    },
    Revoke,
}

pub(crate) struct SavedGrant {
    pub grant: PartnerGrant,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

fn decode_grant(row: Row) -> Result<PartnerGrant> {
    serde_json::from_str(&row.state)
        .map_err(|_| worker::Error::RustError("SALES_PARTNER_GRANT_CORRUPT".into()))
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    grant_id: &str,
) -> Result<Option<PartnerGrant>> {
    bind(db, "SELECT state FROM crm_sales_partner_grant_events WHERE tenant=? AND grant_id=? ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(grant_id)])?.first::<Row>(None).await?.map(decode_grant).transpose()
}

pub(crate) async fn list(
    ctx: &Context<'_>,
    deal_id: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<PartnerGrant>, Option<String>)> {
    let rows = bind(ctx.db, "SELECT g.state FROM crm_sales_partner_grant_events g WHERE g.tenant=? AND g.deal_id=? AND g.grant_id>? AND (?='admin' OR json_extract(g.state,'$.scope.subject')=?) AND g.version=(SELECT MAX(version) FROM crm_sales_partner_grant_events WHERE tenant=g.tenant AND grant_id=g.grant_id) ORDER BY g.grant_id LIMIT ?",
        &[text(ctx.tenant),text(deal_id),text(cursor),text(if ctx.admin {"admin"} else {"self"}),text(ctx.actor),number((size+1) as i64)])?.all().await?.results::<Row>()?;
    let mut grants = rows
        .into_iter()
        .map(decode_grant)
        .collect::<Result<Vec<_>>>()?;
    let next = if grants.len() > size {
        grants.truncate(size);
        grants.last().map(|grant| grant.grant_id.clone())
    } else {
        None
    };
    Ok((grants, next))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    grant_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(db,"SELECT version,request_id FROM crm_sales_partner_grant_events WHERE tenant=? AND grant_id=? AND idempotency_key=?",
        &[text(tenant),text(grant_id),text(key)])?.first::<Evidence>(None).await.map(|row| row.map(|v|(v.version,v.request_id)))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,"SELECT digest,state,request_id AS original_request_id FROM crm_sales_partner_grant_events WHERE tenant=? AND idempotency_key=?",
        &[text(ctx.tenant),text(ctx.key)])?.first(None).await
}

fn replay(receipt: Receipt, digest: &str) -> WriteResult<SavedGrant> {
    if receipt.digest != digest {
        return Err(rejected(
            "SALES_PARTNER_GRANT_IDEMPOTENCY_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    Ok(SavedGrant {
        grant: serde_json::from_str(&receipt.state)
            .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

pub(crate) async fn permits(
    ctx: &Context<'_>,
    deal_id: &str,
    deal_version: i64,
    input: &RegistrationInput,
    reference: &GrantReference,
) -> Result<bool> {
    let Some(grant) = get(ctx.db, ctx.tenant, &reference.grant_id).await? else {
        return Ok(false);
    };
    let Some(deal) = super::super::load(ctx.db, ctx.tenant, deal_id).await? else {
        return Ok(false);
    };
    let Some(account) = accounts::identity(ctx.db, ctx.tenant, &input.partner_account_id).await?
    else {
        return Ok(false);
    };
    let Some(member_version) =
        access_members::member_version(ctx.db, ctx.tenant, ctx.actor).await?
    else {
        return Ok(false);
    };
    let scope = PartnerGrantScope {
        deal_id: deal_id.to_owned(),
        deal_version,
        partner_account_id: input.partner_account_id.clone(),
        partner_account_version: account.version,
        contribution: input.contribution,
        subject: ctx.actor.to_owned(),
        member_version,
        expires_at: grant.scope.expires_at,
    };
    let program = programs::eligible(
        ctx.db,
        ctx.tenant,
        &input.partner_account_id,
        input.contribution,
        crate::now_nanos(),
    )
    .await?;
    Ok(
        program.is_some_and(|value| Some(value.version) == grant.program_version)
            && deal.status() == crm_sales::DealStatus::Open
            && deal.version() == deal_version
            && account.status == crm_customer_accounts::AccountStatus::Active
            && grant.permits(reference, &scope, ctx.tenant, crate::now_nanos()),
    )
}

pub(crate) async fn mutate(
    ctx: &Context<'_>,
    deal_id: &str,
    grant_id: &str,
    expected: i64,
    command: GrantCommand,
) -> WriteResult<SavedGrant> {
    if !ctx.admin {
        return Err(rejected(DENIED, ErrorCategory::Authorization));
    }
    let bytes = serde_json::to_vec(&(ctx.actor, deal_id, grant_id, expected, &command))
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let current = get(ctx.db, ctx.tenant, grant_id)
        .await
        .map_err(read_failed)?;
    let now = crate::now_nanos();
    let conflict = || rejected(GRANT_CONFLICT, ErrorCategory::Conflict);
    let (grant, action) = match command {
        GrantCommand::Issue {
            deal_version,
            partner_account_id,
            contribution,
            subject,
            expires_at,
        } => {
            if current.is_some() || expected != 0 {
                return Err(conflict());
            }
            let deal = super::super::load(ctx.db, ctx.tenant, deal_id)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| rejected("SALES_DEAL_NOT_FOUND", ErrorCategory::NotFound))?;
            let account = accounts::identity(ctx.db, ctx.tenant, &partner_account_id)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| {
                    rejected("SALES_PARTNER_ACCOUNT_NOT_FOUND", ErrorCategory::NotFound)
                })?;
            let member_version = access_members::member_version(ctx.db, ctx.tenant, &subject)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| rejected(DENIED, ErrorCategory::Authorization))?;
            if deal.version() != deal_version
                || deal.status() != crm_sales::DealStatus::Open
                || account.status != crm_customer_accounts::AccountStatus::Active
                || deal
                    .account()
                    .is_some_and(|a| a.resource_id == partner_account_id)
            {
                return Err(conflict());
            }
            let scope = PartnerGrantScope {
                deal_id: deal_id.to_owned(),
                deal_version,
                partner_account_id,
                partner_account_version: account.version,
                contribution,
                subject,
                member_version,
                expires_at,
            };
            let program = programs::eligible(
                ctx.db,
                ctx.tenant,
                &scope.partner_account_id,
                scope.contribution,
                now,
            )
            .await
            .map_err(read_failed)?
            .ok_or_else(|| rejected("SALES_PARTNER_PROGRAM_INELIGIBLE", ErrorCategory::Conflict))?;
            if scope.expires_at > program.terms.certified_until {
                return Err(rejected(
                    "SALES_PARTNER_GRANT_CERTIFICATION_EXPIRY",
                    ErrorCategory::Conflict,
                ));
            }
            let mut grant = PartnerGrant::issue(grant_id, ctx.tenant, scope, ctx.actor, now)
                .map_err(|e| MutationFailure::Rejected(Box::new(e)))?;
            grant.program_version = Some(program.version);
            (grant, "issue")
        }
        GrantCommand::Revoke => {
            let grant = current
                .filter(|g| g.scope.deal_id == deal_id)
                .ok_or_else(|| {
                    rejected("SALES_PARTNER_GRANT_NOT_FOUND", ErrorCategory::NotFound)
                })?;
            (
                grant
                    .revoke(expected, ctx.actor, now)
                    .map_err(|e| MutationFailure::Rejected(Box::new(e)))?,
                "revoke",
            )
        }
    };
    let state =
        serde_json::to_string(&grant).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let scope = &grant.scope;
    let write=bind(ctx.db,
        "INSERT INTO crm_sales_partner_grant_events(tenant,grant_id,deal_id,version,action,state,actor,request_id,idempotency_key,digest) SELECT ?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_partner_grant_events WHERE tenant=? AND grant_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_partner_grant_events WHERE tenant=? AND idempotency_key=?) AND (?='revoke' OR (EXISTS(SELECT 1 FROM crm_sales_deal_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.status')='open') AND EXISTS(SELECT 1 FROM crm_account_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.status')='active') AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND version=CAST(? AS INTEGER))))",
        &[text(ctx.tenant),text(grant_id),text(deal_id),number(grant.version),text(action),text(&state),text(ctx.actor),text(ctx.request_id),text(ctx.key),text(&digest),
          text(ctx.tenant),text(grant_id),number(expected),text(ctx.tenant),text(ctx.key),text(action),
          text(ctx.tenant),text(deal_id),number(scope.deal_version),text(ctx.tenant),text(&scope.partner_account_id),number(scope.partner_account_version),text(ctx.tenant),text(&scope.subject),number(scope.member_version)]) .map_err(read_failed)?.run().await;
    match d1_write::confirm(write, prior(ctx), GRANT_CONFLICT, GRANT_UNCONFIRMED).await? {
        Confirmation::Applied => Ok(SavedGrant {
            grant,
            replayed: false,
            original_request_id: None,
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest),
    }
}
