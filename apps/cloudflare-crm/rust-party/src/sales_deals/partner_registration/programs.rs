//! Partner program membership in the original Sales owner.
use super::*;
use crm_sales::partner_registration::{PartnerContribution, PartnerProgram, PartnerProgramTerms};

const PROGRAM_CONFLICT: &str = "SALES_PARTNER_PROGRAM_VERSION_CONFLICT";
const PROGRAM_UNCONFIRMED: &str = "SALES_PARTNER_PROGRAM_COMMIT_UNCONFIRMED";

pub(crate) struct SavedProgram {
    pub value: PartnerProgram,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

fn decode_program(row: Row) -> Result<PartnerProgram> {
    serde_json::from_str(&row.state)
        .map_err(|_| worker::Error::RustError("SALES_PARTNER_PROGRAM_CORRUPT".into()))
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
) -> Result<Option<PartnerProgram>> {
    bind(db, "SELECT state FROM crm_sales_partner_program_events WHERE tenant=? AND account_id=? ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(account_id)])?.first::<Row>(None).await?.map(decode_program).transpose()
}

pub(crate) async fn eligible(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    contribution: PartnerContribution,
    now: i64,
) -> Result<Option<PartnerProgram>> {
    Ok(get(db, tenant, account_id)
        .await?
        .filter(|value| value.permits(contribution, now)))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(db,"SELECT version,request_id FROM crm_sales_partner_program_events WHERE tenant=? AND account_id=? AND idempotency_key=?",
        &[text(tenant),text(account_id),text(key)])?.first::<Evidence>(None).await.map(|row|row.map(|value|(value.version,value.request_id)))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(ctx.db,"SELECT digest,state,request_id AS original_request_id FROM crm_sales_partner_program_events WHERE tenant=? AND idempotency_key=?",
        &[text(ctx.tenant),text(ctx.key)])?.first(None).await
}

fn replay(receipt: Receipt, digest: &str) -> WriteResult<SavedProgram> {
    if receipt.digest != digest {
        return Err(rejected(
            "SALES_PARTNER_PROGRAM_IDEMPOTENCY_CONFLICT",
            ErrorCategory::Conflict,
        ));
    }
    Ok(SavedProgram {
        value: serde_json::from_str(&receipt.state)
            .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

pub(crate) async fn record(
    ctx: &Context<'_>,
    account_id: &str,
    expected: i64,
    terms: PartnerProgramTerms,
) -> WriteResult<SavedProgram> {
    if !ctx.admin {
        return Err(rejected(
            "SALES_PARTNER_PROGRAM_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    let bytes = serde_json::to_vec(&(ctx.actor, account_id, expected, &terms))
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let account = accounts::identity(ctx.db, ctx.tenant, account_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("SALES_PARTNER_ACCOUNT_NOT_FOUND", ErrorCategory::NotFound))?;
    if terms.active && account.status != crm_customer_accounts::AccountStatus::Active {
        return Err(rejected(
            "SALES_PARTNER_ACCOUNT_INACTIVE",
            ErrorCategory::Conflict,
        ));
    }
    let value = PartnerProgram::record(
        account_id.to_owned(),
        account.version,
        expected,
        terms,
        ctx.actor.to_owned(),
        crate::now_nanos(),
    )
    .map_err(|error| MutationFailure::Rejected(Box::new(error)))?;
    let state =
        serde_json::to_string(&value).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let write = bind(ctx.db,
        "INSERT INTO crm_sales_partner_program_events(tenant,account_id,version,state,actor,request_id,idempotency_key,digest) SELECT ?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_partner_program_events WHERE tenant=? AND account_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_partner_program_events WHERE tenant=? AND idempotency_key=?) AND EXISTS(SELECT 1 FROM crm_account_records WHERE tenant=? AND id=? AND version=CAST(? AS INTEGER))",
        &[text(ctx.tenant),text(account_id),number(value.version),text(&state),text(ctx.actor),text(ctx.request_id),text(ctx.key),text(&digest),text(ctx.tenant),text(account_id),number(expected),text(ctx.tenant),text(ctx.key),text(ctx.tenant),text(account_id),number(account.version)]).map_err(read_failed)?.run().await;
    match d1_write::confirm(write, prior(ctx), PROGRAM_CONFLICT, PROGRAM_UNCONFIRMED).await? {
        Confirmation::Applied => Ok(SavedProgram {
            value,
            replayed: false,
            original_request_id: None,
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest),
    }
}

#[derive(Deserialize)]
pub(crate) struct ReferralCredit {
    pub deal_id: String,
    pub won_deal_version: String,
    pub won_request_id: String,
    pub registration_id: String,
    pub registration_version: String,
    pub partner_account_id: String,
    pub program_version: String,
    pub points: u32,
    pub request_id: String,
    pub awarded_by: String,
    pub idem_key: String,
    digest: String,
}
const REFERRAL_FIELDS: &str = "deal_id,CAST(won_deal_version AS TEXT) won_deal_version,won_request_id,registration_id,CAST(registration_version AS TEXT) registration_version,partner_account_id,CAST(program_version AS TEXT) program_version,points,request_id,awarded_by,idem_key,digest";
pub(crate) async fn referral_credit(
    db: &D1Database,
    tenant: &str,
    deal_id: &str,
) -> Result<Option<ReferralCredit>> {
    bind(
        db,
        &format!(
            "SELECT {REFERRAL_FIELDS} FROM crm_sales_referral_credits WHERE tenant=? AND deal_id=?"
        ),
        &[text(tenant), text(deal_id)],
    )?
    .first(None)
    .await
}
pub(crate) async fn eligible_points(
    db: &D1Database,
    tenant: &str,
    deal_id: &str,
) -> Result<Option<u32>> {
    bind(
        db,
        "SELECT points FROM crm_sales_referral_eligible WHERE tenant=? AND deal_id=?",
        &[text(tenant), text(deal_id)],
    )?
    .first(Some("points"))
    .await
}
async fn referral_receipt(ctx: &Context<'_>) -> Result<Option<ReferralCredit>> {
    bind(
        ctx.db,
        &format!(
            "SELECT {REFERRAL_FIELDS} FROM crm_sales_referral_credits WHERE tenant=? AND idem_key=?"
        ),
        &[text(ctx.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}
pub(crate) async fn award_referral(
    ctx: &Context<'_>,
    deal_id: &str,
    expected_deal_version: i64,
) -> WriteResult<ReferralCredit> {
    if !ctx.admin || ctx.actor.starts_with("service:") {
        return Err(rejected(
            "SALES_REFERRAL_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if expected_deal_version <= 0 {
        return Err(rejected(
            "SALES_REFERRAL_INVALID",
            ErrorCategory::InvalidArgument,
        ));
    }
    let bytes = serde_json::to_vec(&(ctx.actor, deal_id, expected_deal_version))
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    let check = |saved: ReferralCredit| {
        if saved.digest == digest {
            Ok(saved)
        } else {
            Err(rejected("SALES_REFERRAL_CONFLICT", ErrorCategory::Conflict))
        }
    };
    if let Some(saved) = referral_receipt(ctx).await.map_err(read_failed)? {
        return check(saved);
    }
    let write=bind(ctx.db,"INSERT INTO crm_sales_referral_credits(tenant,deal_id,won_deal_version,won_request_id,registration_id,registration_version,partner_account_id,program_version,points,request_id,awarded_by,idem_key,digest) SELECT tenant,deal_id,won_deal_version,won_request_id,registration_id,registration_version,partner_account_id,program_version,points,?,?,?,? FROM crm_sales_referral_eligible WHERE tenant=? AND deal_id=? AND current_deal_version=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_referral_credits c WHERE c.tenant=? AND (c.deal_id=? OR c.idem_key=?))",
        &[text(ctx.request_id),text(ctx.actor),text(ctx.key),text(&digest),text(ctx.tenant),text(deal_id),number(expected_deal_version),text(ctx.tenant),text(deal_id),text(ctx.key)]).map_err(read_failed)?.run().await;
    if let Some(saved) = referral_receipt(ctx).await.map_err(read_failed)? {
        return check(saved);
    }
    if write.is_ok() {
        Err(rejected("SALES_REFERRAL_CONFLICT", ErrorCategory::Conflict))
    } else {
        Err(uncertain(ReceiptUncertainty::ReadFailed))
    }
}
