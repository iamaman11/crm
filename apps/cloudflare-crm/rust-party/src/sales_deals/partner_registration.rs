//! Sales-owned partner registration events; original Deal and Account reads.
use crate::{
    accounts, bind,
    d1_write::{self, Confirmation, Receipt, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
};
use crm_module_sdk::ErrorCategory;
use crm_sales::partner_registration::{
    Decision, PartnerContribution, PartnerDecision, PartnerGrant, PartnerRegistration,
    RegistrationInput,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

pub(crate) mod grants;
pub(crate) mod programs;

const CONFLICT: &str = "SALES_PARTNER_REGISTRATION_CONFLICT";
const UNCONFIRMED: &str = "SALES_PARTNER_REGISTRATION_COMMIT_UNCONFIRMED";

pub(crate) struct Context<'a> {
    pub db: &'a D1Database,
    pub tenant: &'a str,
    pub actor: &'a str,
    pub admin: bool,
    pub key: &'a str,
    pub request_id: &'a str,
}

#[derive(Serialize)]
pub(crate) enum Command {
    Register(RegistrationInput),
    Decide {
        outcome: PartnerDecision,
        reason: String,
    },
}

pub(crate) struct Saved {
    pub registration: PartnerRegistration,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

#[derive(Deserialize)]
struct Row {
    state: String,
}

#[derive(Deserialize)]
struct Evidence {
    version: i64,
    request_id: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}

fn number(value: i64) -> JsValue {
    text(&value.to_string())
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

fn decode(row: Row) -> Result<PartnerRegistration> {
    serde_json::from_str(&row.state)
        .map_err(|_| worker::Error::RustError("SALES_PARTNER_REGISTRATION_CORRUPT".into()))
}

pub(crate) struct Portal {
    pub grant: PartnerGrant,
    pub deal_name: String,
    pub stage_id: String,
    pub partner_account_name: String,
    pub registration: Option<PartnerRegistration>,
    pub can_register: bool,
}

pub(crate) async fn portal(
    db: &D1Database,
    actor: &crate::access::Actor,
    grant_id: &str,
    expected_version: i64,
) -> Result<Option<Portal>> {
    if actor.role != "partner"
        || actor.scope_grant_id.as_deref() != Some(grant_id)
        || expected_version < 1
    {
        return Ok(None);
    }
    let Some((grant, effective)) =
        grants::current(db, &actor.tenant, grant_id, crate::now_nanos()).await?
    else {
        return Ok(None);
    };
    if !effective
        || !grant.scope.external_recipient
        || grant.scope.subject != actor.identity
        || grant.version != expected_version
    {
        return Ok(None);
    }
    let Some(deal) = super::load(db, &actor.tenant, &grant.scope.deal_id).await? else {
        return Ok(None);
    };
    let Some(account) = accounts::load(db, &actor.tenant, &grant.scope.partner_account_id).await?
    else {
        return Ok(None);
    };
    let contribution = match grant.scope.contribution {
        PartnerContribution::Source => "source",
        PartnerContribution::Influence => "influence",
    };
    let registration = bind(
        db,
        "SELECT state FROM crm_sales_partner_registration_events e WHERE e.tenant=? AND e.deal_id=? AND e.partner_account_id=? AND json_extract(e.state,'$.input.grant.grant_id')=? AND json_extract(e.state,'$.input.grant.version')=CAST(? AS INTEGER) AND json_extract(e.state,'$.input.contribution')=? AND e.version=(SELECT MAX(n.version) FROM crm_sales_partner_registration_events n WHERE n.tenant=e.tenant AND n.registration_id=e.registration_id) ORDER BY e.registration_id LIMIT 1",
        &[text(&actor.tenant), text(&grant.scope.deal_id), text(&grant.scope.partner_account_id), text(grant_id), number(grant.version), text(contribution)],
    )?
    .first::<Row>(None)
    .await?
    .map(decode)
    .transpose()?;
    Ok(Some(Portal {
        grant,
        deal_name: deal.name().to_owned(),
        stage_id: deal.stage().stage_id().as_str().to_owned(),
        partner_account_name: account.name().to_owned(),
        can_register: registration.is_none(),
        registration,
    }))
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    id: &str,
) -> Result<Option<PartnerRegistration>> {
    bind(db, "SELECT state FROM crm_sales_partner_registration_events WHERE tenant=? AND registration_id=? ORDER BY version DESC LIMIT 1",
        &[text(tenant), text(id)])?.first::<Row>(None).await?.map(decode).transpose()
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    deal_id: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<PartnerRegistration>, Option<String>)> {
    let rows = bind(db, "SELECT e.state FROM crm_sales_partner_registration_events e WHERE e.tenant=? AND e.deal_id=? AND e.registration_id>? AND e.version=(SELECT MAX(version) FROM crm_sales_partner_registration_events WHERE tenant=e.tenant AND registration_id=e.registration_id) ORDER BY e.registration_id LIMIT ?",
        &[text(tenant), text(deal_id), text(cursor), number((size+1) as i64)])?.all().await?.results::<Row>()?;
    let mut items = rows.into_iter().map(decode).collect::<Result<Vec<_>>>()?;
    let next = if items.len() > size {
        items.truncate(size);
        items.last().map(|item| item.registration_id.clone())
    } else {
        None
    };
    Ok((items, next))
}

/// Immutable registration and decision facts relevant to the selected window.
/// Select the original registration and at most one terminal decision strictly
/// before the cutoff. The report owner must reject results beyond the limit.
pub(crate) async fn performance_sources(
    db: &D1Database,
    tenant: &str,
    partner: &str,
    start: i64,
    end: i64,
    limit: usize,
) -> Result<Vec<PartnerRegistration>> {
    let rows = bind(
        db,
        "SELECT COALESCE(d.state,e.state) state
         FROM crm_sales_partner_registration_events e
         LEFT JOIN crm_sales_partner_registration_events d
           ON d.tenant=e.tenant AND d.registration_id=e.registration_id
           AND d.version=2 AND d.action IN ('accept','reject')
           AND json_extract(d.state,'$.decision.at_unix_nanos')<CAST(?4 AS INTEGER)
         WHERE e.tenant=?1 AND e.partner_account_id=?2
           AND e.version=1 AND e.action='register'
           AND json_extract(e.state,'$.registered_at')<CAST(?4 AS INTEGER)
           AND (json_extract(e.state,'$.registered_at')>=CAST(?3 AS INTEGER)
             OR json_extract(d.state,'$.decision.at_unix_nanos')>=CAST(?3 AS INTEGER))
         ORDER BY e.registration_id LIMIT ?5",
        &[
            text(tenant),
            text(partner),
            number(start),
            number(end),
            number(limit as i64),
        ],
    )?
    .all()
    .await?
    .results::<Row>()?;
    rows.into_iter().map(decode).collect()
}

pub(crate) async fn evidence_for_grant(
    db: &D1Database,
    tenant: &str,
    actor: &str,
    grant_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(
        db,
        "SELECT e.version,e.request_id FROM crm_sales_partner_registration_events e JOIN crm_sales_partner_grant_events g ON g.tenant=e.tenant AND g.grant_id=json_extract(e.state,'$.input.grant.grant_id') AND g.version=CAST(json_extract(e.state,'$.input.grant.version') AS INTEGER) AND g.action='issue' WHERE e.tenant=? AND e.actor=? AND e.idempotency_key=? AND e.action='register' AND json_extract(e.state,'$.input.grant.grant_id')=? AND json_extract(g.state,'$.scope.external_recipient')=1 AND json_extract(g.state,'$.scope.subject')=e.actor AND g.deal_id=e.deal_id LIMIT 1",
        &[text(tenant), text(actor), text(key), text(grant_id)],
    )?
    .first::<Evidence>(None)
    .await
    .map(|row| row.map(|value| (value.version, value.request_id)))
}

/// Resolve an exact mutation receipt for a registration without projecting
/// or mutating the registration. The tenant, resource and idempotency key
/// must all match the same append-only event.
pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    registration_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(
        db,
        "SELECT version,request_id FROM crm_sales_partner_registration_events WHERE tenant=? AND registration_id=? AND idempotency_key=? LIMIT 1",
        &[text(tenant), text(registration_id), text(key)],
    )?
    .first::<Evidence>(None)
    .await
    .map(|row| row.map(|value| (value.version, value.request_id)))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db, "SELECT digest,state,request_id AS original_request_id FROM crm_sales_partner_registration_events WHERE tenant=? AND idempotency_key=?",
        &[text(ctx.tenant),text(ctx.key)])?.first(None).await
}

fn replay(receipt: Receipt, digest: &str) -> WriteResult<Saved> {
    if receipt.digest != digest {
        return Err(rejected(
            "SALES_PARTNER_IDEMPOTENCY_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    Ok(Saved {
        registration: serde_json::from_str(&receipt.state)
            .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

pub(crate) async fn mutate(
    ctx: &Context<'_>,
    deal_id: &str,
    registration_id: &str,
    expected: i64,
    deal_version: i64,
    command: Command,
) -> WriteResult<Saved> {
    let grant = match &command {
        Command::Register(input) => input.grant.as_ref().map(|reference| (input, reference)),
        Command::Decide { .. } => None,
    };
    if !ctx.admin && grant.is_none() {
        return Err(rejected(
            "SALES_PARTNER_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if let Some((input, reference)) = grant
        && !grants::permits(ctx, deal_id, deal_version, input, reference)
            .await
            .map_err(read_failed)?
    {
        return Err(rejected(
            "SALES_PARTNER_GRANT_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    let bytes = serde_json::to_vec(&(
        ctx.actor,
        deal_id,
        registration_id,
        expected,
        deal_version,
        &command,
    ))
    .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let conflict = || rejected(CONFLICT, ErrorCategory::Conflict);
    let deal = super::load(ctx.db, ctx.tenant, deal_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("SALES_DEAL_NOT_FOUND", ErrorCategory::NotFound))?;
    if deal.version() != deal_version {
        return Err(conflict());
    }
    let current = get(ctx.db, ctx.tenant, registration_id)
        .await
        .map_err(read_failed)?;
    let partner = match &command {
        Command::Register(input) => {
            if current.is_some() || expected != 0 {
                return Err(conflict());
            }
            input.partner_account_id.as_str()
        }
        Command::Decide { .. } => current
            .as_ref()
            .filter(|v| v.deal_id == deal_id)
            .ok_or_else(|| {
                rejected(
                    "SALES_PARTNER_REGISTRATION_NOT_FOUND",
                    ErrorCategory::NotFound,
                )
            })?
            .input
            .partner_account_id
            .as_str(),
    };
    if deal.account().is_some_and(|a| a.resource_id == partner) {
        return Err(rejected(
            "SALES_PARTNER_REGISTRATION_INVALID",
            ErrorCategory::InvalidArgument,
        ));
    }
    let account = accounts::identity(ctx.db, ctx.tenant, partner)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("SALES_PARTNER_ACCOUNT_NOT_FOUND", ErrorCategory::NotFound))?;
    if account.status != crm_customer_accounts::AccountStatus::Active {
        return Err(rejected(
            "SALES_PARTNER_ACCOUNT_INACTIVE",
            ErrorCategory::Conflict,
        ));
    }
    let now = crate::now_nanos();
    let contribution = match &command {
        Command::Register(input) => Some(input.contribution),
        Command::Decide {
            outcome: PartnerDecision::Accept,
            ..
        } => current.as_ref().map(|value| value.input.contribution),
        Command::Decide {
            outcome: PartnerDecision::Reject,
            ..
        } => None,
    };
    let program = if let Some(contribution) = contribution {
        Some(
            programs::eligible(ctx.db, ctx.tenant, partner, contribution, now)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| {
                    rejected("SALES_PARTNER_PROGRAM_INELIGIBLE", ErrorCategory::Conflict)
                })?,
        )
    } else {
        None
    };
    let (mut registration, action) = match command {
        Command::Register(input) => (
            PartnerRegistration::register(
                registration_id,
                &deal,
                input,
                account.version,
                ctx.actor,
                now,
            )
            .map_err(|e| MutationFailure::Rejected(Box::new(e)))?,
            "register",
        ),
        Command::Decide { outcome, reason } => (
            current
                .ok_or_else(conflict)?
                .decide(
                    expected,
                    &deal,
                    Decision {
                        outcome,
                        reason,
                        actor: ctx.actor.to_owned(),
                        at_unix_nanos: now,
                        deal_version,
                        partner_account_version: account.version,
                    },
                )
                .map_err(|e| MutationFailure::Rejected(Box::new(e)))?,
            match outcome {
                PartnerDecision::Accept => "accept",
                PartnerDecision::Reject => "reject",
            },
        ),
    };
    if action == "register" {
        registration.program_version = program.as_ref().map(|value| value.version);
    } else {
        registration.decision_program_version = program.as_ref().map(|value| value.version);
    }
    let state = serde_json::to_string(&registration)
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    // The conflict rule is checked atomically with the decision. There may be
    // many influencing partners, but only one accepted source per deal.
    let write = bind(ctx.db,
        "INSERT INTO crm_sales_partner_registration_events(tenant,registration_id,deal_id,partner_account_id,version,action,state,actor,request_id,idempotency_key,digest) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_partner_registration_events WHERE tenant=? AND registration_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_partner_registration_events WHERE tenant=? AND idempotency_key=?) AND EXISTS(SELECT 1 FROM crm_sales_deal_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.status')='open') AND EXISTS(SELECT 1 FROM crm_account_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER) AND json_extract(state,'$.status')='active') AND (?<>'accept' OR json_extract(?,'$.input.contribution')<>'source' OR NOT EXISTS(SELECT 1 FROM crm_sales_partner_registration_events WHERE tenant=? AND deal_id=? AND action='accept' AND json_extract(state,'$.input.contribution')='source')) AND (?<>'register' OR NOT EXISTS(SELECT 1 FROM crm_sales_partner_registration_events WHERE tenant=? AND deal_id=? AND partner_account_id=? AND action='register' AND json_extract(state,'$.input.contribution')=json_extract(?,'$.input.contribution'))) AND (?<>'register' OR json_type(?,'$.input.grant') IS NULL OR EXISTS(SELECT 1 FROM crm_sales_partner_grant_events g WHERE g.tenant=? AND g.grant_id=json_extract(?,'$.input.grant.grant_id') AND g.version=json_extract(?,'$.input.grant.version') AND g.action='issue' AND g.version=(SELECT MAX(version) FROM crm_sales_partner_grant_events WHERE tenant=g.tenant AND grant_id=g.grant_id) AND g.deal_id=? AND json_extract(g.state,'$.scope.deal_version')=CAST(? AS INTEGER) AND json_extract(g.state,'$.scope.partner_account_id')=? AND json_extract(g.state,'$.scope.partner_account_version')=CAST(? AS INTEGER) AND json_extract(g.state,'$.scope.contribution')=json_extract(?,'$.input.contribution') AND json_extract(g.state,'$.scope.subject')=? AND json_extract(g.state,'$.scope.expires_at')>CAST(strftime('%s','now') AS INTEGER)*1000000000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)*1000000 AND ((COALESCE(json_extract(g.state,'$.scope.external_recipient'),0)=1 AND json_extract(g.state,'$.scope.member_version')=0 AND NOT EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=? AND m.active=1)) OR (COALESCE(json_extract(g.state,'$.scope.external_recipient'),0)=0 AND EXISTS(SELECT 1 FROM crm_users m WHERE m.tenant_id=g.tenant AND m.email=? AND m.active=1 AND m.version=json_extract(g.state,'$.scope.member_version'))))))",
        &[text(ctx.tenant),text(registration_id),text(deal_id),text(&registration.input.partner_account_id),number(registration.version),text(action),text(&state),text(ctx.actor),text(ctx.request_id),text(ctx.key),text(&digest),
          text(ctx.tenant),text(registration_id),number(expected),text(ctx.tenant),text(ctx.key),
          text(ctx.tenant),text(deal_id),number(deal_version),text(ctx.tenant),text(&registration.input.partner_account_id),number(account.version),
          text(action),text(&state),text(ctx.tenant),text(deal_id),
          text(action),text(ctx.tenant),text(deal_id),text(&registration.input.partner_account_id),text(&state),
          text(action),text(&state),text(ctx.tenant),text(&state),text(&state),text(deal_id),number(deal_version),text(&registration.input.partner_account_id),number(account.version),text(&state),text(ctx.actor),text(ctx.actor),text(ctx.actor)]) .map_err(read_failed)?.run().await;
    match d1_write::confirm(write, prior(ctx), CONFLICT, UNCONFIRMED).await? {
        Confirmation::Applied => Ok(Saved {
            registration,
            replayed: false,
            original_request_id: None,
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest),
    }
}
