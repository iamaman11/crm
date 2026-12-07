//! D1 persistence of operator evidence. A single append commits state,
//! immutable replay receipt and audit through the migration trigger.
use super::*;
use crm_orders::settlement::{Settlement, SettlementCommand, SettlementEvent};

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

async fn load(db: &D1Database, tenant: &str, order_id: &str) -> Result<Option<Settlement>> {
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
            || current.recorded_minor < 0
            || current.refunded_minor < 0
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

#[derive(Deserialize)]
struct HistoryRow {
    event: String,
}

const HISTORY_PAGE_SIZE: usize = 50;

async fn history(
    db: &D1Database,
    tenant: &str,
    settlement: &mut Settlement,
    before: Option<i64>,
) -> Result<()> {
    // All events are immutable; pin the query to the snapshot version even
    // when another command commits between the two D1 reads.
    let upper = before.map_or(settlement.version, |cursor| {
        settlement.version.min(cursor.saturating_sub(1))
    });
    let rows = bind(
        db,
        "SELECT event FROM crm_order_settlement_events WHERE tenant=? AND order_id=? AND version<=CAST(? AS INTEGER) ORDER BY version DESC LIMIT 51",
        &[text(tenant), text(&settlement.order_id), number(upper)],
    )?
    .all()
    .await?
    .results::<HistoryRow>()?;
    let mut events: Vec<SettlementEvent> = rows
        .into_iter()
        .map(|row| serde_json::from_str(&row.event).map_err(|_| corrupt()))
        .collect::<Result<_>>()?;
    settlement.next_history_before_version = if events.len() > HISTORY_PAGE_SIZE {
        events.pop();
        events.last().map(|event| event.version)
    } else {
        None
    };
    events.reverse();
    settlement.events = events;
    Ok(())
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
    before: Option<i64>,
) -> Result<Option<Settlement>> {
    let Some(mut settlement) = load(db, tenant, order_id).await? else {
        return Ok(None);
    };
    history(db, tenant, &mut settlement, before).await?;
    Ok(Some(settlement))
}

async fn previous(
    db: &D1Database,
    tenant: &str,
    settlement: &Settlement,
    command: &SettlementCommand,
) -> Result<Option<SettlementEvent>> {
    let row = bind(
        db,
        "SELECT event FROM crm_order_settlement_events WHERE tenant=? AND order_id=? AND source=? AND source_reference=? AND version<=CAST(? AS INTEGER) ORDER BY version DESC LIMIT 1",
        &[
            text(tenant),
            text(&settlement.order_id),
            text(command.source.as_str()),
            text(&command.source_reference),
            number(settlement.version),
        ],
    )?
    .first::<HistoryRow>(None)
    .await?;
    row.map(|row| serde_json::from_str(&row.event).map_err(|_| corrupt()))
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

async fn replay(
    ctx: &Context<'_>,
    receipt: Receipt,
    expected_digest: &str,
) -> WriteResult<SavedSettlement> {
    if receipt.digest != expected_digest {
        return Err(conflict("ORDERS_SETTLEMENT_IDEMPOTENCY_CONFLICT"));
    }
    let mut settlement = serde_json::from_str(&receipt.state).map_err(|_| decode_failed())?;
    history(ctx.db, &ctx.actor.tenant, &mut settlement, None)
        .await
        .map_err(read_failed)?;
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
        return replay(ctx, receipt, &digest).await;
    }
    let mut settlement = load(ctx.db, &ctx.actor.tenant, order_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("ORDERS_NOT_FOUND", ErrorCategory::NotFound))?;
    let previous = previous(ctx.db, &ctx.actor.tenant, &settlement, command)
        .await
        .map_err(read_failed)?;
    let event = settlement
        .apply(
            expected,
            command,
            previous.as_ref(),
            &ctx.actor.identity,
            ctx.request_id,
            now,
        )
        .map_err(domain)?;
    let state = encode(&settlement).map_err(|_| decode_failed())?;
    let link = event.fact.return_intent_id.as_deref().unwrap_or_default();
    let linked_currency = &event.fact.currency_code;
    let linked_amount = event.fact.amount_minor;
    let replaced_amount = previous
        .as_ref()
        .filter(|old| {
            old.action != crm_orders::settlement::SettlementAction::Void
                && old.fact.return_intent_id.as_deref() == Some(link)
        })
        .map_or(0, |old| old.fact.amount_minor);
    let tenant = &ctx.actor.tenant;
    let encoded_event = encode(&event).map_err(|_| decode_failed())?;
    let action = command.action.as_str();
    let source = command.source.as_str();
    let reference = &command.source_reference;
    let write = bind(
        ctx.db,
        "INSERT INTO crm_order_settlement_events(tenant,order_id,version,order_version,action,source,source_reference,actor,request_id,idempotency_key,digest,state,event) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM crm_order_records WHERE tenant=? AND order_id=? AND version=CAST(? AS INTEGER)) AND COALESCE((SELECT MAX(version) FROM crm_order_settlement_events WHERE tenant=? AND order_id=?),1)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_order_settlement_events WHERE tenant=? AND idempotency_key=?) AND (?<>'record' OR NOT EXISTS(SELECT 1 FROM crm_order_settlement_events WHERE tenant=? AND source=? AND source_reference=? AND action='record')) AND (?='' OR ?='void' OR EXISTS(SELECT 1 FROM crm_order_return_intent_heads i WHERE i.tenant=? AND i.order_id=? AND i.intent_id=? AND i.action='request' AND json_extract(i.state,'$.request.kind')='refund' AND json_extract(i.state,'$.request.currency_code')=? AND CAST(? AS INTEGER)<=json_extract(i.state,'$.request.amount_minor')-(i.reconciled_minor-CAST(? AS INTEGER))))",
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
            text(&encoded_event),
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
            text(link),
            text(action),
            text(tenant),
            text(order_id),
            text(link),
            text(linked_currency),
            number(linked_amount),
            number(replaced_amount),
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
        Confirmation::Replayed(receipt) => replay(ctx, receipt, &digest).await,
        Confirmation::Applied => {
            history(ctx.db, tenant, &mut settlement, None)
                .await
                .map_err(read_failed)?;
            Ok(SavedSettlement {
                settlement,
                replayed: false,
                original_request_id: None,
            })
        }
    }
}
