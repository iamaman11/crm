//! Independent Orders D1 owner. Sales Quote and Account are resolved through
//! typed owner capabilities; this module persists only Orders-owned tables.
use crate::{
    access::Actor,
    accounts::AccountIdentity,
    bind,
    d1_write::{self, Confirmation, Receipt, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    sales_quotes::AcceptedQuoteCapability,
};
use crm_module_sdk::ErrorCategory;
use crm_orders::{AcceptedQuoteSnapshot, Order, OrderStatus};
use crm_sales::quotes::QuoteStatus;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

pub(super) mod economics;
pub(super) mod financial_reconciliation;
pub(super) mod refund_intents;
pub(super) mod settlement;

const UNCONFIRMED: &str = "ORDERS_COMMIT_UNCONFIRMED";
pub(super) struct Context<'a> {
    pub db: &'a D1Database,
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}
pub(super) struct Saved {
    pub order: Order,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}
#[derive(Deserialize)]
struct SnapshotRow {
    snapshot: String,
}
#[derive(Deserialize)]
pub(super) struct EventRow {
    pub version: i64,
    pub action: String,
    pub actor: String,
    pub request_id: String,
    pub occurred_at_unix_nanos: String,
    pub snapshot: String,
}
#[derive(Deserialize)]
struct EvidenceRow {
    version: i64,
    original_request_id: String,
}

fn text(value: &str) -> JsValue {
    JsValue::from_str(value)
}
fn number(value: i64) -> JsValue {
    text(&value.to_string())
}
fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}
fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}
fn domain(error: crm_module_sdk::SdkError) -> MutationFailure {
    MutationFailure::Rejected(Box::new(error))
}
fn read_failed(_: worker::Error) -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::ReadFailed,
    }
}
fn decode_failed() -> MutationFailure {
    MutationFailure::CommitUnconfirmed {
        code: UNCONFIRMED,
        reason: ReceiptUncertainty::DecodeFailed,
    }
}
fn write_preparation_failed(_: worker::Error) -> MutationFailure {
    MutationFailure::Rejected(Box::new(crm_module_sdk::SdkError::new(
        "ORDERS_WRITE_PREPARATION_FAILED",
        ErrorCategory::Unavailable,
        true,
        "The current write was not submitted.",
    )))
}
fn encode<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| worker::Error::RustError(e.to_string()))
}
fn digest<T: Serialize>(
    ctx: &Context<'_>,
    order_id: &str,
    expected: i64,
    action: &str,
    input: &T,
) -> WriteResult<String> {
    let bytes = serde_json::to_vec(&(
        ctx.actor.identity.as_str(),
        order_id,
        expected,
        action,
        input,
    ))
    .map_err(|_| decode_failed())?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn valid_id(value: &str) -> bool {
    value == value.trim()
        && !value.contains('/')
        && crm_module_sdk::RecordId::try_new(value.to_owned()).is_ok()
}
pub(super) fn can_mutate(actor: &Actor) -> bool {
    actor.role == "admin"
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(
        ctx.db,
        "SELECT digest,state,original_request_id FROM crm_order_receipts WHERE tenant=? AND key=?",
        &[text(&ctx.actor.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}
fn replay(receipt: Receipt, expected_digest: &str) -> WriteResult<Saved> {
    if receipt.digest != expected_digest {
        return Err(conflict("ORDERS_IDEMPOTENCY_CONFLICT"));
    }
    let order: Order = serde_json::from_str(&receipt.state).map_err(|_| decode_failed())?;
    Ok(Saved {
        order,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}
async fn load(db: &D1Database, tenant: &str, order_id: &str) -> Result<Option<Order>> {
    let row = bind(
        db,
        "SELECT snapshot FROM crm_order_records WHERE tenant=? AND order_id=?",
        &[text(tenant), text(order_id)],
    )?
    .first::<SnapshotRow>(None)
    .await?;
    row.map(|r| {
        serde_json::from_str(&r.snapshot).map_err(|e| worker::Error::RustError(e.to_string()))
    })
    .transpose()
}
pub(super) async fn get(db: &D1Database, tenant: &str, order_id: &str) -> Result<Option<Order>> {
    load(db, tenant, order_id).await
}
pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(db,"SELECT version,original_request_id FROM crm_order_receipts WHERE tenant=? AND order_id=? AND key=?",
        &[text(tenant),text(order_id),text(key)])?.first::<EvidenceRow>(None).await
        .map(|r|r.map(|v|(v.version,v.original_request_id)))
}
pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    cursor: &str,
    size: usize,
    status: Option<OrderStatus>,
    account_id: Option<&str>,
) -> Result<(Vec<Order>, Option<String>)> {
    let (sql, args) = match (account_id, status) {
        (Some(account), Some(status)) => (
            "SELECT snapshot FROM crm_order_records WHERE tenant=? AND account_id=? AND order_id>? AND status=? ORDER BY order_id LIMIT ?",
            vec![
                text(tenant),
                text(account),
                text(cursor),
                text(status_name(status)),
                number((size + 1) as i64),
            ],
        ),
        (Some(account), None) => (
            "SELECT snapshot FROM crm_order_records WHERE tenant=? AND account_id=? AND order_id>? ORDER BY order_id LIMIT ?",
            vec![
                text(tenant),
                text(account),
                text(cursor),
                number((size + 1) as i64),
            ],
        ),
        (None, Some(status)) => (
            "SELECT snapshot FROM crm_order_records WHERE tenant=? AND order_id>? AND status=? ORDER BY order_id LIMIT ?",
            vec![
                text(tenant),
                text(cursor),
                text(status_name(status)),
                number((size + 1) as i64),
            ],
        ),
        (None, None) => (
            "SELECT snapshot FROM crm_order_records WHERE tenant=? AND order_id>? ORDER BY order_id LIMIT ?",
            vec![text(tenant), text(cursor), number((size + 1) as i64)],
        ),
    };
    let mut rows = bind(db, sql, &args)?
        .all()
        .await?
        .results::<SnapshotRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last()
            .and_then(|r| serde_json::from_str::<Order>(&r.snapshot).ok())
            .map(|o| o.order_id)
    } else {
        None
    };
    let orders = rows
        .into_iter()
        .map(|r| {
            serde_json::from_str(&r.snapshot).map_err(|e| worker::Error::RustError(e.to_string()))
        })
        .collect::<Result<Vec<Order>>>()?;
    Ok((orders, next))
}
pub(super) async fn history(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<EventRow>, Option<String>)> {
    let mut rows=bind(db,"SELECT version,action,actor,request_id,CAST(occurred_at_unix_nanos AS TEXT) occurred_at_unix_nanos,snapshot FROM crm_order_events WHERE tenant=? AND order_id=? AND version>? ORDER BY version LIMIT ?",
        &[text(tenant),text(order_id),number(cursor),number((size+1) as i64)])?.all().await?.results::<EventRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last().map(|r| r.version.to_string())
    } else {
        None
    };
    Ok((rows, next))
}
fn status_name(status: OrderStatus) -> &'static str {
    match status {
        OrderStatus::Confirmed => "confirmed",
        OrderStatus::FulfillmentPending => "fulfillment_pending",
        OrderStatus::Fulfilled => "fulfilled",
        OrderStatus::CancellationPending => "cancellation_pending",
        OrderStatus::Cancelled => "cancelled",
    }
}

async fn append(
    ctx: &Context<'_>,
    order: Order,
    expected: i64,
    action: &str,
    digest: &str,
) -> WriteResult<Saved> {
    let quote_snapshot = encode(&order.quote).map_err(|_| decode_failed())?;
    let snapshot = encode(&order).map_err(|_| decode_failed())?;
    // Fresh creation must still have its exact accepted quote and active account
    // when the INSERT executes. Historical receipts and later lifecycle events
    // do not depend on current eligibility.
    let write=bind(ctx.db,
        "INSERT INTO crm_order_events(tenant,order_id,version,action,actor,request_id,occurred_at_unix_nanos,quote_id,quote_revision,account_id,quote_snapshot,snapshot,idempotency_key,idempotency_digest) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_order_events WHERE tenant=? AND order_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_order_events WHERE tenant=? AND idempotency_key=?) AND (CAST(? AS INTEGER)>0 OR NOT EXISTS(SELECT 1 FROM crm_order_records WHERE tenant=? AND quote_id=? AND quote_revision=CAST(? AS INTEGER))) AND (CAST(? AS INTEGER)>0 OR EXISTS(SELECT 1 FROM crm_order_create_authority a WHERE a.tenant=? AND a.quote_id=? AND a.quote_revision=CAST(? AS INTEGER) AND a.accepted_event_version=CAST(? AS INTEGER) AND a.accepted_event_at_unix_nanos=CAST(? AS INTEGER) AND a.accepted_request_id=? AND a.account_id IS ?)) AND (?<>'service:crm-automation' OR EXISTS(SELECT 1 FROM crm_order_automation_create_authority a WHERE a.tenant=? AND a.effect_key=? AND a.request_id=? AND a.order_id=? AND a.quote_id=? AND a.quote_revision=CAST(? AS INTEGER) AND a.quote_version=CAST(? AS INTEGER) AND a.account_id IS ?))",
        &[text(&ctx.actor.tenant),text(&order.order_id),number(order.version),text(action),text(&ctx.actor.identity),
          text(ctx.request_id),number(order.updated_at_unix_nanos),text(&order.quote.quote.quote_id),
          number(order.quote.quote.revision),order.account_id.as_deref().map(text).unwrap_or(JsValue::NULL),text(&quote_snapshot),text(&snapshot),text(ctx.key),text(digest),
          text(&ctx.actor.tenant),text(&order.order_id),number(expected),text(&ctx.actor.tenant),text(ctx.key),
          number(expected),text(&ctx.actor.tenant),text(&order.quote.quote.quote_id),number(order.quote.quote.revision),
          number(expected),text(&ctx.actor.tenant),text(&order.quote.quote.quote_id),number(order.quote.quote.revision),
          number(order.quote.accepted_event_version),number(order.quote.accepted_event_at_unix_nanos),text(&order.quote.accepted_request_id),
          order.account_id.as_deref().map(text).unwrap_or(JsValue::NULL),
          text(&ctx.actor.identity),text(&ctx.actor.tenant),text(ctx.key),text(ctx.request_id),text(&order.order_id),
          text(&order.quote.quote.quote_id),number(order.quote.quote.revision),number(order.quote.accepted_event_version),
          order.account_id.as_deref().map(text).unwrap_or(JsValue::NULL)])
        .map_err(write_preparation_failed)?
        .run().await;
    let zero_code = if expected == 0 {
        "ORDERS_ORDER_OR_QUOTE_CONFLICT"
    } else {
        "ORDERS_VERSION_CONFLICT"
    };
    match d1_write::confirm(write, prior(ctx), zero_code, UNCONFIRMED).await? {
        Confirmation::Replayed(receipt) => replay(receipt, digest),
        // The event and receipt contain this exact snapshot. Another writer
        // can already have advanced the mutable head by the time we respond.
        Confirmation::Applied => Ok(Saved {
            order,
            replayed: false,
            original_request_id: None,
        }),
    }
}

pub(super) async fn replay_create(
    ctx: &Context<'_>,
    order_id: &str,
    quote_id: &str,
    revision: i64,
) -> WriteResult<Option<Saved>> {
    if !can_mutate(ctx.actor) {
        return Err(rejected(
            "ORDERS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    replay_create_receipt(ctx, order_id, quote_id, revision).await
}

async fn replay_create_receipt(
    ctx: &Context<'_>,
    order_id: &str,
    quote_id: &str,
    revision: i64,
) -> WriteResult<Option<Saved>> {
    if !valid_id(order_id)
        || !valid_id(quote_id)
        || revision < 1
        || !(8..=120).contains(&ctx.key.len())
    {
        return Err(invalid("ORDERS_CREATE_INVALID"));
    }
    let input = (quote_id, revision);
    let digest = digest(ctx, order_id, 0, "create", &input)?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest).map(Some);
    }
    Ok(None)
}

pub(super) async fn create(
    ctx: &Context<'_>,
    order_id: &str,
    quote_id: &str,
    revision: i64,
    accepted_quote: Option<AcceptedQuoteCapability>,
    account_identity: Option<AccountIdentity>,
    now: i64,
) -> WriteResult<Saved> {
    if let Some(value) = replay_create(ctx, order_id, quote_id, revision).await? {
        return Ok(value);
    }
    create_new(
        ctx,
        order_id,
        quote_id,
        revision,
        accepted_quote,
        account_identity,
        now,
    )
    .await
}

async fn create_new(
    ctx: &Context<'_>,
    order_id: &str,
    quote_id: &str,
    revision: i64,
    accepted_quote: Option<AcceptedQuoteCapability>,
    account_identity: Option<AccountIdentity>,
    now: i64,
) -> WriteResult<Saved> {
    let input = (quote_id, revision);
    let digest = digest(ctx, order_id, 0, "create", &input)?;
    let accepted_quote = accepted_quote.ok_or_else(|| {
        rejected(
            "ORDERS_CUSTOMER_ACCEPTANCE_REQUIRED",
            ErrorCategory::Conflict,
        )
    })?;
    if accepted_quote.quote.quote_id != quote_id || accepted_quote.quote.revision != revision {
        return Err(conflict("ORDERS_QUOTE_REVISION_MISMATCH"));
    }
    let quote_account_id = accepted_quote
        .quote
        .calculation
        .lines
        .first()
        .and_then(|line| line.price.customer_account_id.as_deref());
    let account_id = match (quote_account_id, account_identity) {
        (None, None) => None,
        (Some(expected), Some(identity))
            if identity.account_id == expected && identity.version > 0 =>
        {
            if identity.status != crm_customer_accounts::AccountStatus::Active {
                return Err(conflict("ORDERS_ACCOUNT_INACTIVE"));
            }
            Some(expected.to_owned())
        }
        (Some(_), None) => {
            return Err(rejected(
                "ORDERS_ACCOUNT_NOT_FOUND",
                ErrorCategory::NotFound,
            ));
        }
        (Some(_), Some(_)) => return Err(conflict("ORDERS_ACCOUNT_IDENTITY_MISMATCH")),
        (None, Some(_)) => return Err(conflict("ORDERS_ACCOUNT_UNEXPECTED")),
    };
    let accepted = AcceptedQuoteSnapshot {
        quote: accepted_quote.quote,
        status: QuoteStatus::Accepted,
        accepted_event_version: accepted_quote.accepted_event_version,
        accepted_event_at_unix_nanos: accepted_quote.accepted_event_at_unix_nanos,
        accepted_request_id: accepted_quote.accepted_request_id,
        acceptance: accepted_quote.acceptance,
    };
    let order = Order::create(order_id, accepted, &ctx.actor.identity, now).map_err(domain)?;
    if order.account_id != account_id {
        return Err(conflict("ORDERS_ACCOUNT_IDENTITY_MISMATCH"));
    }
    append(ctx, order, 0, "create", &digest).await
}

/// Validate the exact immutable customer acceptance. Current account authority
/// and live action admission are also rechecked at commit time.
pub(super) async fn validate_automation_target(
    db: &D1Database,
    tenant: &str,
    target: &crm_activities::automation::CreateOrderAction,
) -> std::result::Result<(), connectrpc::ConnectError> {
    target
        .validate()
        .map_err(|e| connectrpc::ConnectError::invalid_argument(e.code))?;
    let eligible = bind(
        db,
        "SELECT accepted_request_id FROM crm_order_create_authority WHERE tenant=? AND quote_id=? AND quote_revision=CAST(? AS INTEGER) AND accepted_event_version=CAST(? AS INTEGER) AND account_id=?",
        &[text(tenant),text(&target.quote_id),number(target.quote_revision),number(target.quote_version),text(&target.account_id)],
    )
    .map_err(|_| connectrpc::ConnectError::unavailable("ORDERS_AUTHORITY_READ_FAILED"))?
    .first::<serde_json::Value>(None)
    .await
    .map_err(|_| connectrpc::ConnectError::unavailable("ORDERS_AUTHORITY_READ_FAILED"))?;
    if eligible.is_none() {
        return Err(connectrpc::ConnectError::invalid_argument(
            "ORDERS_AUTOMATION_TARGET_NOT_ELIGIBLE",
        ));
    }
    Ok(())
}

/// Only the existing immutable Automation intent can invoke this path. No
/// public RPC obtains the service actor or a general Orders mutation right.
pub(super) async fn create_automation(
    db: &D1Database,
    tenant: &str,
    key: &str,
    request_id: &str,
) -> WriteResult<Saved> {
    #[derive(Deserialize)]
    struct Pinned {
        intent_json: String,
    }
    #[derive(Deserialize)]
    struct Intent {
        resource_id: String,
        expected_resource_version: i64,
        account_id: String,
        create_order: crm_activities::automation::CreateOrderAction,
    }
    let denied = || {
        rejected(
            "ORDERS_AUTOMATION_EFFECT_FENCE",
            ErrorCategory::Authorization,
        )
    };
    let pinned = bind(
        db,
        "SELECT intent_json FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=? AND action_kind='create_order' AND capability_version=2",
        &[text(tenant), text(key)],
    )
    .map_err(read_failed)?
    .first::<Pinned>(None)
    .await
    .map_err(read_failed)?
    .ok_or_else(denied)?;
    let intent: Intent = serde_json::from_str(&pinned.intent_json).map_err(|_| decode_failed())?;
    let target = intent.create_order;
    target.validate().map_err(domain)?;
    if intent.resource_id != key
        || intent.expected_resource_version != 0
        || intent.account_id != target.account_id
    {
        return Err(denied());
    }
    let actor = Actor {
        tenant: tenant.to_owned(),
        identity: "service:crm-automation".into(),
        role: "automation".into(),
        scope_grant_id: None,
    };
    let ctx = Context {
        db,
        actor: &actor,
        key,
        request_id,
    };
    if let Some(saved) =
        replay_create_receipt(&ctx, key, &target.quote_id, target.quote_revision).await?
    {
        // Readback uses durable original admission and receipt, not live lease.
        let original = bind(
            db,
            "SELECT resource_version AS version,original_request_id FROM crm_order_automation_owner_receipts WHERE tenant=? AND key=? AND resource_id=? AND resource_version=1",
            &[text(tenant), text(key), text(key)],
        )
        .map_err(read_failed)?
        .first::<EvidenceRow>(None)
        .await
        .map_err(read_failed)?
        .ok_or_else(denied)?;
        if saved.original_request_id.as_deref() != Some(original.original_request_id.as_str()) {
            return Err(denied());
        }
        return Ok(saved);
    }
    let live = bind(
        db,
        "SELECT order_id FROM crm_order_automation_create_authority WHERE tenant=? AND effect_key=? AND request_id=? AND order_id=?",
        &[text(tenant), text(key), text(request_id), text(key)],
    )
    .map_err(read_failed)?
    .first::<serde_json::Value>(None)
    .await
    .map_err(read_failed)?;
    if live.is_none() {
        return Err(denied());
    }
    let accepted = match crate::sales_quotes::accepted_revision(
        db,
        tenant,
        &target.quote_id,
        target.quote_revision,
    )
    .await
    .map_err(read_failed)?
    {
        crate::sales_quotes::AcceptedQuoteLookup::Accepted(value)
            if value.accepted_event_version == target.quote_version =>
        {
            *value
        }
        _ => return Err(denied()),
    };
    let identity = crate::accounts::identity(db, tenant, &target.account_id)
        .await
        .map_err(read_failed)?;
    create_new(
        &ctx,
        key,
        &target.quote_id,
        target.quote_revision,
        Some(accepted),
        identity,
        crate::now_nanos(),
    )
    .await
}

pub(super) async fn mutate<T: Serialize, F>(
    ctx: &Context<'_>,
    order_id: &str,
    expected: i64,
    action: &str,
    input: &T,
    apply: F,
) -> WriteResult<Saved>
where
    F: FnOnce(&mut Order, i64) -> Result<(), crm_module_sdk::SdkError>,
{
    if !can_mutate(ctx.actor) {
        return Err(rejected(
            "ORDERS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !valid_id(order_id) || !(8..=120).contains(&ctx.key.len()) || expected < 1 {
        return Err(invalid("ORDERS_MUTATION_INVALID"));
    }
    let digest = digest(ctx, order_id, expected, action, input)?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let mut order = load(ctx.db, &ctx.actor.tenant, order_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("ORDERS_NOT_FOUND", ErrorCategory::NotFound))?;
    if order.version != expected {
        return Err(conflict("ORDERS_VERSION_CONFLICT"));
    }
    apply(&mut order, expected).map_err(domain)?;
    append(ctx, order, expected, action, &digest).await
}
