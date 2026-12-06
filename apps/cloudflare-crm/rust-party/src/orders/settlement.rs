//! D1 persistence of operator evidence. A single append commits state,
//! immutable replay receipt and audit through the migration trigger.
use super::*;
use crm_orders::settlement::{Settlement, SettlementCommand};

const SETTLEMENT_UNCONFIRMED: &str = "ORDERS_SETTLEMENT_COMMIT_UNCONFIRMED";

pub(crate) struct SavedSettlement {
    pub settlement: Settlement,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

#[derive(Deserialize)]
struct SettlementRow {
    snapshot: String,
    state: Option<String>,
}

fn corrupt() -> worker::Error {
    worker::Error::RustError("ORDERS_SETTLEMENT_SNAPSHOT_CORRUPT".into())
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
) -> Result<Option<Settlement>> {
    let row = bind(
        db,
        "SELECT o.snapshot,(SELECT e.state FROM crm_order_settlement_events e WHERE e.tenant=o.tenant AND e.order_id=o.order_id ORDER BY e.version DESC LIMIT 1) state FROM crm_order_records o WHERE o.tenant=? AND o.order_id=?",
        &[text(tenant), text(order_id)],
    )?
    .first::<SettlementRow>(None)
    .await?;
    row.map(|row| {
        let order: Order = serde_json::from_str(&row.snapshot).map_err(|_| corrupt())?;
        let initial = Settlement::for_order(&order).map_err(|_| corrupt())?;
        let Some(state) = row.state else {
            return Ok(initial);
        };
        let mut current: Settlement = serde_json::from_str(&state).map_err(|_| corrupt())?;
        if current.order_id != initial.order_id
            || current.order_total_minor != initial.order_total_minor
            || current.currency_code != initial.currency_code
            || current.currency_precision != initial.currency_precision
            || current.order_version > initial.order_version
        {
            return Err(corrupt());
        }
        // The obligation remains pinned to the accepted Quote. CAS also checks
        // the current Order version, without mutating its lifecycle.
        current.order_version = initial.order_version;
        Ok(current)
    })
    .transpose()
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(
        ctx.db,
        "SELECT digest,state,request_id AS original_request_id FROM crm_order_settlement_events WHERE tenant=? AND idempotency_key=?",
        &[text(&ctx.actor.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(
        db,
        "SELECT version,request_id AS original_request_id FROM crm_order_settlement_events WHERE tenant=? AND order_id=? AND idempotency_key=?",
        &[text(tenant), text(order_id), text(key)],
    )?
    .first::<EvidenceRow>(None)
    .await
    .map(|r| r.map(|v| (v.version, v.original_request_id)))
}

fn replay(receipt: Receipt, expected_digest: &str) -> WriteResult<SavedSettlement> {
    if receipt.digest != expected_digest {
        return Err(conflict("ORDERS_SETTLEMENT_IDEMPOTENCY_CONFLICT"));
    }
    let settlement = serde_json::from_str(&receipt.state).map_err(|_| decode_failed())?;
    Ok(SavedSettlement {
        settlement,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

pub(crate) async fn apply(
    ctx: &Context<'_>,
    order_id: &str,
    expected: i64,
    command: &SettlementCommand,
    now: i64,
) -> WriteResult<SavedSettlement> {
    if !can_mutate(ctx.actor) {
        return Err(rejected(
            "ORDERS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !valid_id(order_id) || !(8..=120).contains(&ctx.key.len()) || expected < 1 {
        return Err(invalid("ORDERS_SETTLEMENT_COMMAND_INVALID"));
    }
    let digest = digest(ctx, order_id, expected, "settlement", command)?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let mut settlement = get(ctx.db, &ctx.actor.tenant, order_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("ORDERS_NOT_FOUND", ErrorCategory::NotFound))?;
    settlement
        .apply(expected, command, &ctx.actor.identity, ctx.request_id, now)
        .map_err(domain)?;
    let state = encode(&settlement).map_err(|_| decode_failed())?;
    let tenant = &ctx.actor.tenant;
    let action = command.action.as_str();
    let source = command.source.as_str();
    let reference = &command.source_reference;
    let write = bind(
        ctx.db,
        "INSERT INTO crm_order_settlement_events(tenant,order_id,version,order_version,action,source,source_reference,actor,request_id,idempotency_key,digest,state) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM crm_order_records WHERE tenant=? AND order_id=? AND version=CAST(? AS INTEGER)) AND COALESCE((SELECT MAX(version) FROM crm_order_settlement_events WHERE tenant=? AND order_id=?),1)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_order_settlement_events WHERE tenant=? AND idempotency_key=?) AND (?<>'record' OR NOT EXISTS(SELECT 1 FROM crm_order_settlement_events WHERE tenant=? AND source=? AND source_reference=? AND action='record'))",
        &[
            text(tenant),
            text(order_id),
            number(settlement.version),
            number(settlement.order_version),
            text(action),
            text(source),
            text(reference),
            text(&ctx.actor.identity),
            text(ctx.request_id),
            text(ctx.key),
            text(&digest),
            text(&state),
            text(tenant),
            text(order_id),
            number(command.expected_order_version),
            text(tenant),
            text(order_id),
            number(expected),
            text(tenant),
            text(ctx.key),
            text(action),
            text(tenant),
            text(source),
            text(reference),
        ],
    )
    .map_err(write_preparation_failed)?
    .run()
    .await;
    match d1_write::confirm(
        write,
        prior(ctx),
        "ORDERS_SETTLEMENT_VERSION_OR_REFERENCE_CONFLICT",
        SETTLEMENT_UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(receipt) => replay(receipt, &digest),
        Confirmation::Applied => Ok(SavedSettlement {
            settlement,
            replayed: false,
            original_request_id: None,
        }),
    }
}
