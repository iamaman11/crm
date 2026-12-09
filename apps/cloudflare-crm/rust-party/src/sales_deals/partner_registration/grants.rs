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
        external_recipient: bool,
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

#[derive(Deserialize)]
struct GrantAuthorityRow {
    state: String,
    deal_version: Option<String>,
    deal_status: Option<String>,
    account_version: Option<String>,
    account_status: Option<String>,
    member_version: Option<String>,
    program_state: Option<String>,
}

const CURRENT_GRANT: &str = "SELECT g.state,CAST(d.version AS TEXT) deal_version,json_extract(d.state,'$.status') deal_status,CAST(a.version AS TEXT) account_version,json_extract(a.state,'$.status') account_status,CAST(m.version AS TEXT) member_version,p.state program_state FROM crm_sales_partner_grant_events g LEFT JOIN crm_sales_deal_records d ON d.tenant=g.tenant AND d.id=g.deal_id LEFT JOIN crm_account_records a ON a.tenant=g.tenant AND a.id=json_extract(g.state,'$.scope.partner_account_id') LEFT JOIN crm_users m ON m.tenant_id=g.tenant AND m.email=json_extract(g.state,'$.scope.subject') AND m.active=1 LEFT JOIN crm_sales_partner_program_events p ON p.tenant=g.tenant AND p.account_id=a.id AND p.version=(SELECT MAX(x.version) FROM crm_sales_partner_program_events x WHERE x.tenant=p.tenant AND x.account_id=p.account_id) WHERE g.tenant=? AND g.version=(SELECT MAX(x.version) FROM crm_sales_partner_grant_events x WHERE x.tenant=g.tenant AND x.grant_id=g.grant_id)";

impl GrantAuthorityRow {
    fn project(self, tenant: &str, now: i64) -> Result<(PartnerGrant, bool)> {
        let corrupt = || worker::Error::RustError("SALES_PARTNER_GRANT_CORRUPT".into());
        let grant: PartnerGrant = serde_json::from_str(&self.state).map_err(|_| corrupt())?;
        let (Some(deal_version), Some(account_version), Some(program)) =
            (self.deal_version, self.account_version, self.program_state)
        else {
            return Ok((grant, false));
        };
        let member_version = if grant.scope.external_recipient {
            if self.member_version.is_some() {
                return Ok((grant, false));
            }
            0
        } else {
            let Some(member_version) = self.member_version else {
                return Ok((grant, false));
            };
            member_version.parse().map_err(|_| corrupt())?
        };
        let program: crm_sales::partner_registration::PartnerProgram =
            serde_json::from_str(&program).map_err(|_| corrupt())?;
        let scope = PartnerGrantScope {
            deal_version: deal_version.parse().map_err(|_| corrupt())?,
            partner_account_version: account_version.parse().map_err(|_| corrupt())?,
            member_version,
            ..grant.scope.clone()
        };
        let reference = GrantReference {
            grant_id: grant.grant_id.clone(),
            version: grant.version,
        };
        let effective = self.deal_status.as_deref() == Some("open")
            && self.account_status.as_deref() == Some("active")
            && program.permits(scope.contribution, now)
            && Some(program.version) == grant.program_version
            && grant.permits(&reference, &scope, tenant, now);
        Ok((grant, effective))
    }
}

pub(crate) async fn current(
    db: &D1Database,
    tenant: &str,
    grant_id: &str,
    now: i64,
) -> Result<Option<(PartnerGrant, bool)>> {
    let sql = format!("{CURRENT_GRANT} AND g.grant_id=?");
    bind(db, &sql, &[text(tenant), text(grant_id)])?
        .first::<GrantAuthorityRow>(None)
        .await?
        .map(|row| row.project(tenant, now))
        .transpose()
}

pub(crate) async fn list(
    ctx: &Context<'_>,
    deal_id: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<(PartnerGrant, bool)>, Option<String>)> {
    let sql = format!(
        "{CURRENT_GRANT} AND g.deal_id=? AND g.grant_id>? AND (?='admin' OR json_extract(g.state,'$.scope.subject')=?) ORDER BY g.grant_id LIMIT ?"
    );
    let rows = bind(
        ctx.db,
        &sql,
        &[
            text(ctx.tenant),
            text(deal_id),
            text(cursor),
            text(if ctx.admin { "admin" } else { "self" }),
            text(ctx.actor),
            number((size + 1) as i64),
        ],
    )?
    .all()
    .await?
    .results::<GrantAuthorityRow>()?;
    let now = crate::now_nanos();
    let mut grants = rows
        .into_iter()
        .map(|row| row.project(ctx.tenant, now))
        .collect::<Result<Vec<_>>>()?;
    let next = if grants.len() > size {
        grants.truncate(size);
        grants.last().map(|(grant, _)| grant.grant_id.clone())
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
    Ok(
        current(ctx.db, ctx.tenant, &reference.grant_id, crate::now_nanos())
            .await?
            .is_some_and(|(grant, effective)| {
                effective
                    && grant.version == reference.version
                    && grant.scope.deal_id == deal_id
                    && grant.scope.deal_version == deal_version
                    && grant.scope.partner_account_id == input.partner_account_id
                    && grant.scope.contribution == input.contribution
                    && grant.scope.subject == ctx.actor
            }),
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
            external_recipient,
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
            let member_version = if external_recipient {
                if access_members::member_version(ctx.db, ctx.tenant, &subject)
                    .await
                    .map_err(read_failed)?
                    .is_some()
                {
                    return Err(rejected(DENIED, ErrorCategory::Authorization));
                }
                0
            } else {
                access_members::member_version(ctx.db, ctx.tenant, &subject)
                    .await
                    .map_err(read_failed)?
                    .ok_or_else(|| rejected(DENIED, ErrorCategory::Authorization))?
            };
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
                external_recipient,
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
    // D1's number() helper binds decimal strings. Cast recipient flags before comparing
    // them to integer literals, or SQLite treats both recipient branches as false.
    let write=bind(ctx.db,
        "INSERT INTO crm_sales_partner_grant_events(tenant,grant_id,deal_id,version,action,state,actor,request_id,idempotency_key,digest) SELECT ?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_partner_grant_events WHERE tenant=? AND grant_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_partner_grant_events WHERE tenant=? AND idempotency_key=?) AND (?='revoke' OR (EXISTS(SELECT 1 FROM crm_sales_deal_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.status')='open') AND EXISTS(SELECT 1 FROM crm_account_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.status')='active') AND ((CAST(? AS INTEGER)=1 AND CAST(? AS INTEGER)=0 AND NOT EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1)) OR (CAST(? AS INTEGER)=0 AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=? AND email=? AND active=1 AND version=CAST(? AS INTEGER))))))",
        &[text(ctx.tenant),text(grant_id),text(deal_id),number(grant.version),text(action),text(&state),text(ctx.actor),text(ctx.request_id),text(ctx.key),text(&digest),
          text(ctx.tenant),text(grant_id),number(expected),text(ctx.tenant),text(ctx.key),text(action),
          text(ctx.tenant),text(deal_id),number(scope.deal_version),text(ctx.tenant),text(&scope.partner_account_id),number(scope.partner_account_version),
          number(if scope.external_recipient {1} else {0}),number(scope.member_version),text(ctx.tenant),text(&scope.subject),
          number(if scope.external_recipient {1} else {0}),text(ctx.tenant),text(&scope.subject),number(scope.member_version)]) .map_err(read_failed)?.run().await;
    match d1_write::confirm(write, prior(ctx), GRANT_CONFLICT, GRANT_UNCONFIRMED).await? {
        Confirmation::Applied => Ok(SavedGrant {
            grant,
            replayed: false,
            original_request_id: None,
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest),
    }
}
