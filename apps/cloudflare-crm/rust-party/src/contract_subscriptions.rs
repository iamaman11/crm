//! D1 adapter for the original Contracts subscription aggregate.
//! The HTTP/Connect layer will call this typed adapter; it owns no new transport.
use crate::{
    bind,
    contracts::{self, Context},
    d1_write::{self, Confirmation, Receipt, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
};
use crm_contracts::subscriptions::{
    EntitlementDecision, Subscription, SubscriptionPeriod, SubscriptionPlanRevision,
    SubscriptionRenewalEvidence, SubscriptionState, SubscriptionUsage,
};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

const UNCONFIRMED: &str = "SUBSCRIPTION_COMMIT_UNCONFIRMED";

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}

fn number(value: i64) -> JsValue {
    text(&value.to_string())
}

pub(crate) struct Saved<T> {
    pub value: T,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

#[derive(Deserialize)]
struct SnapshotRow {
    snapshot: String,
}

#[derive(Deserialize)]
pub(crate) struct EventRow {
    pub version: i64,
    pub action: String,
    pub actor: String,
    pub request_id: String,
    pub occurred_at: String,
    pub snapshot: String,
    pub usage_code: Option<String>,
    pub usage_unit: Option<String>,
    pub usage_amount: Option<String>,
    pub usage_reference: Option<String>,
    pub usage_case_id: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct EvidenceRow {
    pub version: i64,
    pub original_request_id: String,
}

fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}

fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}

fn missing(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::NotFound)
}

fn domain(error: SdkError) -> MutationFailure {
    MutationFailure::Rejected(Box::new(error))
}

fn unknown(reason: ReceiptUncertainty) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason,
    }
}

fn read_failed(_: worker::Error) -> MutationFailure {
    unknown(ReceiptUncertainty::ReadFailed)
}

fn decode_failed() -> MutationFailure {
    unknown(ReceiptUncertainty::DecodeFailed)
}

fn preparation_failed(_: worker::Error) -> MutationFailure {
    MutationFailure::Rejected(Box::new(SdkError::new(
        "SUBSCRIPTION_WRITE_PREPARATION_FAILED",
        ErrorCategory::Unavailable,
        true,
        "The current write was not submitted.",
    )))
}

fn validate(ctx: &Context<'_>, resource: &str) -> WriteResult<()> {
    if ctx.actor.role != "admin" {
        return Err(rejected(
            "SUBSCRIPTION_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if resource.trim() != resource
        || resource.contains('/')
        || RecordId::try_new(resource.to_owned()).is_err()
        || !(8..=120).contains(&ctx.key.len())
    {
        return Err(invalid("SUBSCRIPTION_MUTATION_INVALID"));
    }
    Ok(())
}

fn digest<T: Serialize>(
    ctx: &Context<'_>,
    resource: &str,
    expected: i64,
    action: &str,
    input: &T,
) -> WriteResult<String> {
    let bytes = serde_json::to_vec(&(
        ctx.actor.identity.as_str(),
        resource,
        expected,
        action,
        input,
    ))
    .map_err(|_| decode_failed())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn decode<T: DeserializeOwned>(snapshot: &str) -> Result<T> {
    serde_json::from_str(snapshot).map_err(|e| worker::Error::RustError(e.to_string()))
}

#[derive(Clone, Copy)]
enum Ledger {
    Plan,
    Subscription,
}

async fn prior(ctx: &Context<'_>, ledger: Ledger) -> Result<Option<Receipt>> {
    let sql = match ledger {
        Ledger::Plan => {
            "SELECT digest,state,original_request_id FROM crm_subscription_plan_receipts WHERE tenant=? AND key=?"
        }
        Ledger::Subscription => {
            "SELECT digest,state,original_request_id FROM crm_subscription_receipts WHERE tenant=? AND key=?"
        }
    };
    bind(ctx.db, sql, &[text(&ctx.actor.tenant), text(ctx.key)])?
        .first(None)
        .await
}

fn replay<T: DeserializeOwned>(receipt: Receipt, expected_digest: &str) -> WriteResult<Saved<T>> {
    if receipt.digest != expected_digest {
        return Err(conflict("SUBSCRIPTION_IDEMPOTENCY_CONFLICT"));
    }
    let value = decode(&receipt.state).map_err(|_| decode_failed())?;
    if receipt.original_request_id.is_none() {
        return Err(decode_failed());
    }
    Ok(Saved {
        value,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

async fn confirm<T: DeserializeOwned>(
    ctx: &Context<'_>,
    ledger: Ledger,
    write: Result<worker::D1Result>,
    digest: &str,
    snapshot: &str,
    value: T,
) -> WriteResult<Saved<T>> {
    match d1_write::confirm(
        write,
        prior(ctx, ledger),
        "SUBSCRIPTION_VERSION_OR_LINEAGE_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(receipt) => replay(receipt, digest),
        Confirmation::Applied => {
            // Confirm the original immutable result, not a mutable head that
            // another operation could have advanced between write and read.
            let receipt = prior(ctx, ledger)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| unknown(ReceiptUncertainty::NotFound))?;
            if receipt.digest != digest
                || receipt.state != snapshot
                || receipt.original_request_id.as_deref() != Some(ctx.request_id)
            {
                return Err(decode_failed());
            }
            Ok(Saved {
                value,
                replayed: false,
                original_request_id: None,
            })
        }
    }
}

fn optional_text(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, text)
}

fn optional_number(value: Option<i64>) -> JsValue {
    value.map_or(JsValue::NULL, number)
}

pub(crate) async fn get_plan(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: Option<i64>,
) -> Result<Option<SubscriptionPlanRevision>> {
    let row = bind(db,
        "SELECT snapshot FROM crm_subscription_plan_revisions WHERE tenant=? AND plan_id=? AND (? IS NULL OR version=CAST(? AS INTEGER)) ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(id),optional_number(version),optional_number(version)])?
        .first::<SnapshotRow>(None).await?;
    row.map(|r| decode(&r.snapshot)).transpose()
}

pub(crate) async fn list_plans(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<SubscriptionPlanRevision>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT p.snapshot FROM crm_subscription_plan_revisions p WHERE p.tenant=? AND p.plan_id>? AND p.version=(SELECT MAX(v.version) FROM crm_subscription_plan_revisions v WHERE v.tenant=p.tenant AND v.plan_id=p.plan_id) ORDER BY p.plan_id LIMIT ?",
        &[text(tenant),text(cursor),number((size+1) as i64)])?.all().await?.results::<SnapshotRow>()?;
    let more = rows.len() > size;
    if more {
        rows.pop();
    }
    let values = rows
        .into_iter()
        .map(|r| decode::<SubscriptionPlanRevision>(&r.snapshot))
        .collect::<Result<Vec<_>>>()?;
    let next = if more {
        values.last().map(|p| p.plan_id.clone())
    } else {
        None
    };
    Ok((values, next))
}

pub(crate) async fn plan_evidence(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> Result<Option<EvidenceRow>> {
    bind(db, "SELECT version,original_request_id FROM crm_subscription_plan_receipts WHERE tenant=? AND plan_id=? AND key=?",
        &[text(tenant),text(id),text(key)])?.first(None).await
}

/// A published plan is an explicit reusable template, not an entitlement.
/// Its exact source references are verified against an accepted contracted
/// line when it is attached. Publication does not modify Catalog or Orders.
pub(crate) async fn publish_plan(
    ctx: &Context<'_>,
    plan: SubscriptionPlanRevision,
    expected: i64,
    now: i64,
) -> WriteResult<Saved<SubscriptionPlanRevision>> {
    validate(ctx, &plan.plan_id)?;
    let next = expected
        .checked_add(1)
        .ok_or_else(|| conflict("SUBSCRIPTION_PLAN_VERSION_EXHAUSTED"))?;
    if expected < 0 || plan.version != next || now <= 0 {
        return Err(invalid("SUBSCRIPTION_PLAN_VERSION_INVALID"));
    }
    let hash = digest(ctx, &plan.plan_id, expected, "publish_plan", &plan)?;
    if let Some(receipt) = prior(ctx, Ledger::Plan).await.map_err(read_failed)? {
        return replay(receipt, &hash);
    }
    let plan = plan.validate().map_err(domain)?;
    if let Some(terms) = &plan.service_terms {
        contracts::validate_service_terms(ctx, terms).await?;
    }
    let snapshot = serde_json::to_string(&plan).map_err(|_| decode_failed())?;
    let write = bind(ctx.db,
        "INSERT INTO crm_subscription_plan_revisions(tenant,plan_id,version,catalog_item_id,catalog_item_version_id,price_book_version_id,snapshot,actor,request_id,occurred_at,idempotency_key,idempotency_digest) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_subscription_plan_revisions WHERE tenant=? AND plan_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_subscription_plan_receipts WHERE tenant=? AND key=?)",
        &[text(&ctx.actor.tenant),text(&plan.plan_id),number(plan.version),text(&plan.catalog_item_id),text(&plan.catalog_item_version_id),text(&plan.price_book_version_id),
          text(&snapshot),text(&ctx.actor.identity),text(ctx.request_id),number(now),text(ctx.key),text(&hash),text(&ctx.actor.tenant),text(&plan.plan_id),number(expected),text(&ctx.actor.tenant),text(ctx.key)])
        .map_err(preparation_failed)?.run().await;
    confirm(ctx, Ledger::Plan, write, &hash, &snapshot, plan).await
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    id: &str,
    as_of: Option<i64>,
) -> Result<Option<Subscription>> {
    let row = bind(db,
        "SELECT snapshot FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND (? IS NULL OR occurred_at<=CAST(? AS INTEGER)) ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(id),optional_number(as_of),optional_number(as_of)])?
        .first::<SnapshotRow>(None).await?;
    row.map(|r| decode(&r.snapshot)).transpose()
}

/// Read an immutable subscription version, not the current head.
pub(crate) async fn get_version(
    db: &D1Database,
    tenant: &str,
    id: &str,
    version: i64,
) -> Result<Option<Subscription>> {
    let row = bind(
        db,
        "SELECT snapshot FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND version=CAST(? AS INTEGER)",
        &[text(tenant), text(id), number(version)],
    )?
    .first::<SnapshotRow>(None)
    .await?;
    row.map(|r| decode(&r.snapshot)).transpose()
}

#[derive(Deserialize)]
struct RenewalEvidenceRow {
    previous_snapshot: String,
    renewed_snapshot: String,
    request_id: String,
    receipt_request_id: Option<String>,
}

/// Resolve the exact outgoing period against the original immutable ledger.
/// A later usage event or a subsequent renewal cannot overwrite this proof.
/// All joins remain inside the Contracts subscription owner.
pub(crate) async fn renewal_evidence(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    subscription_id: &str,
    period: SubscriptionPeriod,
) -> Result<Option<SubscriptionRenewalEvidence>> {
    let row = bind(
        db,
        "SELECT p.snapshot previous_snapshot,e.snapshot renewed_snapshot,e.request_id,r.original_request_id receipt_request_id FROM crm_subscription_events p JOIN crm_subscription_events e ON e.tenant=p.tenant AND e.subscription_id=p.subscription_id AND e.version=p.version+1 LEFT JOIN crm_subscription_receipts r ON r.tenant=e.tenant AND r.subscription_id=e.subscription_id AND r.version=e.version AND r.key=e.idempotency_key AND r.digest=e.idempotency_digest AND r.state=e.snapshot WHERE p.tenant=? AND p.account_id=? AND p.subscription_id=? AND p.period_start=CAST(? AS INTEGER) AND p.period_end=CAST(? AS INTEGER) AND e.action='renew_period' ORDER BY e.version LIMIT 1",
        &[
            text(tenant),
            text(account_id),
            text(subscription_id),
            number(period.start),
            number(period.end),
        ],
    )?
    .first::<RenewalEvidenceRow>(None)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    if row.receipt_request_id.as_deref() != Some(row.request_id.as_str()) {
        return Err(worker::Error::RustError(
            "SUBSCRIPTION_RENEWAL_RECEIPT_INVALID".to_owned(),
        ));
    }
    let previous: Subscription = decode(&row.previous_snapshot)?;
    let renewed: Subscription = decode(&row.renewed_snapshot)?;
    if previous.source.account_id != account_id
        || previous.subscription_id != subscription_id
        || previous.period != period
    {
        return Err(worker::Error::RustError(
            "SUBSCRIPTION_RENEWAL_SCOPE_INVALID".to_owned(),
        ));
    }
    SubscriptionRenewalEvidence::from_renew_period(previous, renewed, row.request_id)
        .map(Some)
        .map_err(|_| {
            worker::Error::RustError("SUBSCRIPTION_RENEWAL_EVIDENCE_INVALID".to_owned())
        })
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    account_id: Option<&str>,
    contract_id: Option<&str>,
    cursor: &str,
    size: usize,
) -> Result<(Vec<Subscription>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT e.snapshot FROM crm_subscription_events e WHERE e.tenant=? AND e.subscription_id>? AND (? IS NULL OR e.account_id=?) AND (? IS NULL OR e.contract_id=?) AND e.version=(SELECT MAX(p.version) FROM crm_subscription_events p WHERE p.tenant=e.tenant AND p.subscription_id=e.subscription_id) ORDER BY e.subscription_id LIMIT ?",
        &[text(tenant),text(cursor),optional_text(account_id),optional_text(account_id),optional_text(contract_id),optional_text(contract_id),number((size+1) as i64)])?.all().await?.results::<SnapshotRow>()?;
    let more = rows.len() > size;
    if more {
        rows.pop();
    }
    let values = rows
        .into_iter()
        .map(|r| decode::<Subscription>(&r.snapshot))
        .collect::<Result<Vec<_>>>()?;
    let next = if more {
        values.last().map(|s| s.subscription_id.clone())
    } else {
        None
    };
    Ok((values, next))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> Result<Option<EvidenceRow>> {
    bind(db,"SELECT version,original_request_id FROM crm_subscription_receipts WHERE tenant=? AND subscription_id=? AND key=?",
        &[text(tenant),text(id),text(key)])?.first(None).await
}

pub(crate) async fn history(
    db: &D1Database,
    tenant: &str,
    id: &str,
    cursor: i64,
    size: usize,
    case_id: Option<&str>,
) -> Result<(Vec<EventRow>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT version,action,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,snapshot,usage_code,usage_unit,CAST(usage_amount AS TEXT) usage_amount,usage_reference,usage_case_id FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND version>? AND (? IS NULL OR usage_case_id=?) ORDER BY version LIMIT ?",
        &[text(tenant),text(id),number(cursor),optional_text(case_id),optional_text(case_id),number((size+1) as i64)])?.all().await?.results::<EventRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.version.to_string())
    } else {
        None
    };
    Ok((rows, next))
}

// Read linked usage across lineages using the unique Case/grant index.
pub(crate) async fn case_history(
    db: &D1Database,
    tenant: &str,
    account_id: &str,
    case_id: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<EventRow>, Option<String>)> {
    let mut rows = bind(db,
        "SELECT version,action,actor,request_id,CAST(occurred_at AS TEXT) occurred_at,snapshot,usage_code,usage_unit,CAST(usage_amount AS TEXT) usage_amount,usage_reference,usage_case_id FROM crm_subscription_events WHERE tenant=? AND usage_case_id=? AND usage_case_id IS NOT NULL AND account_id=? AND usage_code>? ORDER BY usage_code LIMIT ?",
        &[text(tenant),text(case_id),text(account_id),text(cursor),number((size+1) as i64)])?.all().await?.results::<EventRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().and_then(|row| row.usage_code.clone())
    } else {
        None
    };
    Ok((rows, next))
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct Create {
    pub contract_id: String,
    pub contract_version: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub line_index: u32,
    pub period: SubscriptionPeriod,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) enum Command {
    Activate,
    Suspend,
    Resume,
    Terminate,
    ChangePlan {
        contract_version: i64,
        plan_id: String,
        plan_version: i64,
    },
    RenewPeriod {
        contract_version: i64,
        plan_id: String,
        plan_version: i64,
        period: SubscriptionPeriod,
    },
    RecordUsage {
        grant_code: String,
        amount: i64,
        source_reference: String,
        // Preserve the digest of already committed F1 commands without a Case.
        #[serde(skip_serializing_if = "Option::is_none")]
        case_id: Option<String>,
    },
}

impl Command {
    fn action(&self) -> &'static str {
        match self {
            Self::Activate => "activate",
            Self::Suspend => "suspend",
            Self::Resume => "resume",
            Self::Terminate => "terminate",
            Self::ChangePlan { .. } => "change_plan",
            Self::RenewPeriod { .. } => "renew_period",
            Self::RecordUsage { .. } => "record_usage",
        }
    }
}

async fn load_plan(
    ctx: &Context<'_>,
    id: &str,
    version: i64,
) -> WriteResult<SubscriptionPlanRevision> {
    if version <= 0 {
        return Err(invalid("SUBSCRIPTION_PLAN_VERSION_REQUIRED"));
    }
    get_plan(ctx.db, &ctx.actor.tenant, id, Some(version))
        .await
        .map_err(read_failed)?
        .ok_or_else(|| missing("SUBSCRIPTION_PLAN_NOT_FOUND"))
}

struct Append<'a> {
    expected: i64,
    observed_contract_version: i64,
    action: &'static str,
    hash: &'a str,
    usage: Option<&'a SubscriptionUsage>,
    usage_case_id: Option<&'a str>,
}

async fn append(
    ctx: &Context<'_>,
    value: Subscription,
    input: Append<'_>,
) -> WriteResult<Saved<Subscription>> {
    let snapshot = serde_json::to_string(&value).map_err(|_| decode_failed())?;
    let source = &value.source;
    let u = input.usage;
    // A single atomic D1 statement fences BOTH owner heads. The triggers
    // persist the exact event, receipt and audit or roll everything back.
    // All i64 bindings are decimal strings, avoiding JS precision loss.
    let write = bind(ctx.db,
        "INSERT INTO crm_subscription_events(tenant,subscription_id,version,contract_id,contract_version,observed_contract_version,account_id,line_index,plan_id,plan_version,period_start,period_end,action,usage_code,usage_unit,usage_amount,usage_reference,usage_case_id,snapshot,actor,request_id,occurred_at,idempotency_key,idempotency_digest) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_subscription_events WHERE tenant=? AND subscription_id=?),0)=CAST(? AS INTEGER) AND (SELECT MAX(version) FROM crm_contract_events WHERE tenant=? AND contract_id=?)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_subscription_receipts WHERE tenant=? AND key=?) AND (CAST(? AS INTEGER)>0 OR NOT EXISTS(SELECT 1 FROM crm_subscription_events WHERE tenant=? AND contract_id=? AND line_index=CAST(? AS INTEGER) AND version=1)) AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM crm_subscription_events WHERE tenant=? AND subscription_id=? AND usage_code=? AND usage_reference=? AND action='record_usage')) AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM crm_subscription_events WHERE tenant=? AND usage_case_id=? AND usage_code=? AND usage_case_id IS NOT NULL))",
        &[text(&ctx.actor.tenant),text(&value.subscription_id),number(value.version),text(&source.contract_id),number(source.contract_version),
          number(input.observed_contract_version),text(&source.account_id),number(i64::from(source.line_index)),text(&value.plan.plan_id),number(value.plan.version),
          number(value.period.start),number(value.period.end),text(input.action),optional_text(u.map(|v|v.grant_code.as_str())),optional_text(u.map(|v|v.unit.as_str())),
          optional_number(u.map(|v|v.amount)),optional_text(u.map(|v|v.source_reference.as_str())),optional_text(input.usage_case_id),text(&snapshot),text(&ctx.actor.identity),text(ctx.request_id),
          number(value.updated_at),text(ctx.key),text(input.hash),text(&ctx.actor.tenant),text(&value.subscription_id),number(input.expected),text(&ctx.actor.tenant),
          text(&source.contract_id),number(input.observed_contract_version),text(&ctx.actor.tenant),text(ctx.key),number(input.expected),text(&ctx.actor.tenant),
          text(&source.contract_id),number(i64::from(source.line_index)),optional_text(u.map(|v|v.source_reference.as_str())),text(&ctx.actor.tenant),
          text(&value.subscription_id),optional_text(u.map(|v|v.grant_code.as_str())),optional_text(u.map(|v|v.source_reference.as_str())),optional_text(input.usage_case_id),text(&ctx.actor.tenant),optional_text(input.usage_case_id),optional_text(u.map(|v|v.grant_code.as_str()))])
        .map_err(preparation_failed)?.run().await;
    confirm(
        ctx,
        Ledger::Subscription,
        write,
        input.hash,
        &snapshot,
        value,
    )
    .await
}

pub(crate) async fn create(
    ctx: &Context<'_>,
    id: &str,
    command: &Create,
    now: i64,
) -> WriteResult<Saved<Subscription>> {
    validate(ctx, id)?;
    let hash = digest(ctx, id, 0, "create", command)?;
    if let Some(receipt) = prior(ctx, Ledger::Subscription)
        .await
        .map_err(read_failed)?
    {
        return replay(receipt, &hash);
    }
    let contract = contracts::get(ctx.db, &ctx.actor.tenant, &command.contract_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| missing("SUBSCRIPTION_CONTRACT_NOT_FOUND"))?;
    let plan = load_plan(ctx, &command.plan_id, command.plan_version).await?;
    let value = Subscription::create(
        id,
        &contract,
        command.contract_version,
        plan,
        command.line_index,
        command.period,
        now,
    )
    .map_err(domain)?;
    append(
        ctx,
        value,
        Append {
            expected: 0,
            observed_contract_version: contract.version,
            action: "create",
            hash: &hash,
            usage: None,
            usage_case_id: None,
        },
    )
    .await
}

pub(crate) async fn mutate(
    ctx: &Context<'_>,
    id: &str,
    expected: i64,
    command: &Command,
    now: i64,
) -> WriteResult<Saved<Subscription>> {
    validate(ctx, id)?;
    if expected <= 0 {
        return Err(invalid("SUBSCRIPTION_VERSION_REQUIRED"));
    }
    let action = command.action();
    let hash = digest(ctx, id, expected, action, command)?;
    if let Some(receipt) = prior(ctx, Ledger::Subscription)
        .await
        .map_err(read_failed)?
    {
        return replay(receipt, &hash);
    }
    let mut value = get(ctx.db, &ctx.actor.tenant, id, None)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| missing("SUBSCRIPTION_NOT_FOUND"))?;
    if value.version != expected {
        return Err(conflict("SUBSCRIPTION_VERSION_CONFLICT"));
    }
    let contract = contracts::get(ctx.db, &ctx.actor.tenant, &value.source.contract_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| missing("SUBSCRIPTION_CONTRACT_NOT_FOUND"))?;
    let mut usage = None;
    let mut usage_case_id = None;
    if matches!(command, Command::Activate) && value.state != SubscriptionState::Draft
        || matches!(command, Command::Resume) && value.state != SubscriptionState::Suspended
    {
        return Err(conflict("SUBSCRIPTION_TRANSITION_INVALID"));
    }
    match command {
        Command::Activate | Command::Resume => {
            value.transition(expected, SubscriptionState::Active, &contract, now)
        }
        Command::Suspend => {
            value.transition(expected, SubscriptionState::Suspended, &contract, now)
        }
        Command::Terminate => {
            value.transition(expected, SubscriptionState::Terminated, &contract, now)
        }
        Command::ChangePlan {
            contract_version,
            plan_id,
            plan_version,
        } => {
            let plan = load_plan(ctx, plan_id, *plan_version).await?;
            value.change_plan(expected, &contract, *contract_version, plan, now)
        }
        Command::RenewPeriod {
            contract_version,
            plan_id,
            plan_version,
            period,
        } => {
            let plan = load_plan(ctx, plan_id, *plan_version).await?;
            value.renew_period(expected, &contract, *contract_version, plan, *period, now)
        }
        Command::RecordUsage {
            grant_code,
            amount,
            source_reference,
            case_id,
        } => {
            if let Some(case_id) = case_id.as_deref() {
                if source_reference.as_str() != case_id {
                    return Err(invalid("SUBSCRIPTION_CASE_REFERENCE_MISMATCH"));
                }
                // Case account linkage is immutable; use the original Support
                // owner read rather than trusting a client-supplied Account.
                let case = crate::support_cases::get_case(ctx.db, &ctx.actor.tenant, case_id)
                    .await
                    .map_err(read_failed)?
                    .ok_or_else(|| missing("SUBSCRIPTION_CASE_NOT_FOUND"))?;
                if case.account_id.as_deref() != Some(value.source.account_id.as_str()) {
                    return Err(invalid("SUBSCRIPTION_CASE_ACCOUNT_MISMATCH"));
                }
                if case.commercial_scope.as_ref().is_some_and(|scope| {
                    scope.contract_id != value.source.contract_id
                        || scope.line.line_index != value.source.line_index
                }) {
                    return Err(invalid("SUBSCRIPTION_CASE_COMMERCIAL_LINE_MISMATCH"));
                }
                usage_case_id = Some(case_id);
            }
            value
                .record_usage(
                    expected,
                    &contract,
                    grant_code,
                    *amount,
                    source_reference,
                    now,
                )
                .map(|event| usage = Some(event))
        }
    }
    .map_err(domain)?;
    append(
        ctx,
        value,
        Append {
            expected,
            observed_contract_version: contract.version,
            action,
            hash: &hash,
            usage: usage.as_ref(),
            usage_case_id,
        },
    )
    .await
}

pub(crate) async fn check(
    db: &D1Database,
    tenant: &str,
    id: &str,
    code: &str,
    at: i64,
) -> Result<Option<(Subscription, EntitlementDecision, Option<i64>)>> {
    let Some(value) = get(db, tenant, id, Some(at)).await? else {
        return Ok(None);
    };
    // Historical eligibility uses the last Contract event recorded at or
    // before the requested instant, not a head amended after that instant.
    let row = bind(db,
        "SELECT snapshot FROM crm_contract_events WHERE tenant=? AND contract_id=? AND occurred_at<=CAST(? AS INTEGER) ORDER BY version DESC LIMIT 1",
        &[text(tenant),text(&value.source.contract_id),number(at)])?.first::<SnapshotRow>(None).await?;
    let contract = row
        .map(|r| decode::<crm_contracts::Contract>(&r.snapshot))
        .transpose()?;
    let observed_contract_version = contract.as_ref().map(|value| value.version);
    let decision = match contract {
        Some(contract) => value.check(&contract, code, at),
        None => EntitlementDecision::ContractIneligible,
    };
    Ok(Some((value, decision, observed_contract_version)))
}

/// Original subscription owner protects committed consumption when Support
/// changes an existing Case's commercial line. A new line is not a reversal.
pub(super) async fn case_usage_matches_scope(
    db: &D1Database,
    tenant: &str,
    case_id: &str,
    scope: Option<&crm_contracts::service_terms::ResolvedServiceScope>,
) -> Result<bool> {
    #[derive(Deserialize)]
    struct Count {
        count: i64,
    }
    let (contract, line) = scope.map_or((None, None), |s| {
        (
            Some(s.contract_id.as_str()),
            Some(i64::from(s.line.line_index)),
        )
    });
    let row=bind(db,"SELECT COUNT(*) AS count FROM crm_subscription_events WHERE tenant=? AND usage_case_id=? AND usage_case_id IS NOT NULL AND (? IS NULL OR contract_id IS NOT ? OR line_index IS NOT CAST(? AS INTEGER))",
        &[text(tenant),text(case_id),optional_text(contract),optional_text(contract),optional_number(line)])?.first::<Count>(None).await?;
    Ok(row.is_some_and(|row| row.count == 0))
}
