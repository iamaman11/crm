//! Durable D1 history for Orders-owned financial reconciliation intents.
//! This stream is not a payment ledger and never changes settlement or return balances.
use super::*;
use crm_orders::financial_reconciliation::{
    FinancialAction, FinancialEvent, FinancialObservationInput, FinancialReconciliation,
    FinancialRequest,
};
use serde::Deserialize;

const UNCONFIRMED: &str = "ORDERS_FINANCIAL_COMMIT_UNCONFIRMED";
const HISTORY_PAGE_SIZE: usize = 50;

pub(crate) struct SavedFinancialReconciliation {
    pub reconciliation: FinancialReconciliation,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

#[derive(Deserialize)]
struct StateRow {
    state: String,
}

#[derive(Deserialize)]
struct EventRow {
    event: String,
}

#[derive(Deserialize)]
struct EvidenceRow {
    version: i64,
    request_id: String,
}

#[derive(Deserialize)]
struct ContractLineageRow {
    order_id: String,
    order_version: i64,
    account_id: String,
    quote_id: String,
    quote_revision: i64,
}

#[derive(Deserialize)]
struct DocumentLineageRow {
    kind: String,
    status: String,
    account_id: String,
    source_id: String,
    source_version: i64,
    source_kind: String,
}

#[derive(Deserialize)]
struct ExistsRow {
    value: i64,
}

fn lineage_read_failed(_: worker::Error) -> MutationFailure {
    MutationFailure::Rejected(Box::new(crm_module_sdk::SdkError::new(
        "ORDERS_FINANCIAL_LINEAGE_UNAVAILABLE",
        ErrorCategory::Unavailable,
        true,
        "A referenced commercial source could not be verified; no financial intent was submitted.",
    )))
}

async fn load(db: &D1Database, tenant: &str, id: &str) -> Result<Option<FinancialReconciliation>> {
    let row = bind(
        db,
        "SELECT state FROM crm_order_financial_reconciliation_heads WHERE tenant=? AND reconciliation_id=?",
        &[text(tenant), text(id)],
    )?
    .first::<StateRow>(None)
    .await?;
    row.map(|r| serde_json::from_str(&r.state).map_err(|e| worker::Error::RustError(e.to_string())))
        .transpose()
}

async fn history(
    db: &D1Database,
    tenant: &str,
    value: &mut FinancialReconciliation,
    before: Option<i64>,
) -> Result<()> {
    let upper = before.map_or(value.version, |cursor| {
        value.version.min(cursor.saturating_sub(1))
    });
    let mut rows = bind(
        db,
        "SELECT event FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=? AND version<=CAST(? AS INTEGER) ORDER BY version DESC LIMIT 51",
        &[
            text(tenant),
            text(&value.reconciliation_id),
            number(upper),
        ],
    )?
    .all()
    .await?
    .results::<EventRow>()?;
    value.next_history_before_version = if rows.len() > HISTORY_PAGE_SIZE {
        rows.pop();
        rows.last()
            .and_then(|row| serde_json::from_str::<FinancialEvent>(&row.event).ok())
            .map(|event| event.version)
    } else {
        None
    };
    rows.reverse();
    value.events = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.event).map_err(|e| worker::Error::RustError(e.to_string()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(())
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    id: &str,
    before: Option<i64>,
) -> Result<Option<FinancialReconciliation>> {
    let Some(mut value) = load(db, tenant, id).await? else {
        return Ok(None);
    };
    history(db, tenant, &mut value, before).await?;
    Ok(Some(value))
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<FinancialReconciliation>, Option<String>)> {
    let mut rows = bind(
        db,
        "SELECT state FROM crm_order_financial_reconciliation_heads WHERE tenant=? AND order_id=? AND reconciliation_id>? ORDER BY reconciliation_id LIMIT ?",
        &[
            text(tenant),
            text(order_id),
            text(cursor),
            number((size + 1) as i64),
        ],
    )?
    .all()
    .await?
    .results::<StateRow>()?;
    let next = if rows.len() > size {
        rows.pop();
        rows.last()
            .and_then(|row| serde_json::from_str::<FinancialReconciliation>(&row.state).ok())
            .map(|value| value.reconciliation_id)
    } else {
        None
    };
    let values = rows
        .into_iter()
        .map(|row| {
            serde_json::from_str(&row.state).map_err(|e| worker::Error::RustError(e.to_string()))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok((values, next))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(
        db,
        "SELECT version,request_id FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=? AND idempotency_key=?",
        &[text(tenant), text(id), text(key)],
    )?
    .first::<EvidenceRow>(None)
    .await
    .map(|row| row.map(|value| (value.version, value.request_id)))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(
        ctx.db,
        "SELECT digest,state,request_id AS original_request_id FROM crm_order_financial_reconciliation_events WHERE tenant=? AND idempotency_key=?",
        &[text(&ctx.actor.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

async fn replay(
    ctx: &Context<'_>,
    receipt: Receipt,
    expected_digest: &str,
) -> WriteResult<SavedFinancialReconciliation> {
    if receipt.digest != expected_digest {
        return Err(conflict("ORDERS_FINANCIAL_IDEMPOTENCY_CONFLICT"));
    }
    let mut value: FinancialReconciliation =
        serde_json::from_str(&receipt.state).map_err(|_| decode_failed())?;
    history(ctx.db, &ctx.actor.tenant, &mut value, None)
        .await
        .map_err(read_failed)?;
    Ok(SavedFinancialReconciliation {
        reconciliation: value,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

async fn validate_source_lineage(
    ctx: &Context<'_>,
    order: &Order,
    value: &FinancialReconciliation,
) -> WriteResult<()> {
    if let Some(intent_id) = value.return_intent_id.as_deref() {
        let available = bind(
            ctx.db,
            "SELECT 1 AS value FROM crm_order_return_intent_heads i WHERE i.tenant=? AND i.order_id=? AND i.intent_id=? AND i.action='request' AND json_extract(i.state,'$.request.kind')='refund' AND json_extract(i.state,'$.request.currency_code')=? AND CAST(? AS INTEGER)<=CAST(json_extract(i.state,'$.request.amount_minor') AS INTEGER)-i.reconciled_minor LIMIT 1",
            &[
                text(&ctx.actor.tenant),
                text(&value.order_id),
                text(intent_id),
                text(&value.currency_code),
                number(value.amount_minor),
            ],
        )
        .map_err(lineage_read_failed)?
        .first::<ExistsRow>(None)
        .await
        .map_err(lineage_read_failed)?;
        if !available.is_some_and(|row| row.value == 1) {
            return Err(conflict("ORDERS_FINANCIAL_RETURN_INTENT_CONFLICT"));
        }
        let already_linked = bind(
            ctx.db,
            "SELECT 1 AS value FROM crm_order_financial_reconciliation_events e WHERE e.tenant=? AND e.action='request' AND json_extract(e.state,'$.return_intent_id')=? LIMIT 1",
            &[text(&ctx.actor.tenant), text(intent_id)],
        )
        .map_err(lineage_read_failed)?
        .first::<ExistsRow>(None)
        .await
        .map_err(lineage_read_failed)?;
        if already_linked.is_some_and(|row| row.value == 1) {
            return Err(conflict("ORDERS_FINANCIAL_RETURN_INTENT_CONFLICT"));
        }
    }

    if let Some(contract_id) = value.contract_id.as_deref() {
        let contract_version = value
            .contract_version
            .ok_or_else(|| invalid("ORDERS_FINANCIAL_REQUEST_INVALID"))?;
        let contract_order_version = value
            .contract_order_version
            .ok_or_else(|| invalid("ORDERS_FINANCIAL_REQUEST_INVALID"))?;
        let row = bind(
            ctx.db,
            "SELECT order_id,order_version,account_id,quote_id,quote_revision FROM crm_contract_events WHERE tenant=? AND contract_id=? AND version=?",
            &[
                text(&ctx.actor.tenant),
                text(contract_id),
                number(contract_version),
            ],
        )
        .map_err(lineage_read_failed)?
        .first::<ContractLineageRow>(None)
        .await
        .map_err(lineage_read_failed)?;
        if row.is_none_or(|row| {
            row.order_id != value.order_id
                || row.order_version != contract_order_version
                || order.account_id.as_deref() != Some(row.account_id.as_str())
                || row.quote_id != value.quote_id
                || row.quote_revision != value.quote_revision
        }) {
            return Err(conflict("ORDERS_FINANCIAL_CONTRACT_LINEAGE_CONFLICT"));
        }
    }

    if let Some(document_id) = value.document_id.as_deref() {
        let document_version = value
            .document_version
            .ok_or_else(|| invalid("ORDERS_FINANCIAL_REQUEST_INVALID"))?;
        let document_source_version = value
            .document_source_version
            .ok_or_else(|| invalid("ORDERS_FINANCIAL_REQUEST_INVALID"))?;
        let row = bind(
            ctx.db,
            "SELECT kind,status,account_id,source_id,source_version,json_extract(state,'$.facts.source.kind') AS source_kind FROM crm_document_events WHERE tenant=? AND document_id=? AND version=?",
            &[
                text(&ctx.actor.tenant),
                text(document_id),
                number(document_version),
            ],
        )
        .map_err(lineage_read_failed)?
        .first::<DocumentLineageRow>(None)
        .await
        .map_err(lineage_read_failed)?;
        if row.is_none_or(|row| {
            row.kind != "payment_request"
                || row.status != "issued"
                || row.source_kind != "order"
                || row.source_id != value.order_id
                || row.source_version != document_source_version
                || order.account_id.as_deref() != Some(row.account_id.as_str())
        }) {
            return Err(conflict("ORDERS_FINANCIAL_DOCUMENT_LINEAGE_CONFLICT"));
        }
    }

    Ok(())
}

pub(crate) async fn request(
    ctx: &Context<'_>,
    id: &str,
    order_id: &str,
    input: FinancialRequest,
    now: i64,
) -> WriteResult<SavedFinancialReconciliation> {
    if !can_mutate(ctx.actor) {
        return Err(rejected(
            "ORDERS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !valid_id(id) || !valid_id(order_id) || !(8..=120).contains(&ctx.key.len()) {
        return Err(invalid("ORDERS_FINANCIAL_REQUEST_INVALID"));
    }
    let expected = input.expected_order_version;
    if expected < 1 {
        return Err(invalid("ORDERS_FINANCIAL_REQUEST_INVALID"));
    }
    let digest = digest(
        ctx,
        order_id,
        expected,
        "financial_reconciliation.request",
        &(&input, id),
    )?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(ctx, receipt, &digest).await;
    }
    let order = super::get(ctx.db, &ctx.actor.tenant, order_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("ORDERS_NOT_FOUND", ErrorCategory::NotFound))?;
    let value = FinancialReconciliation::request(id, &order, input, &ctx.actor.identity, now)
        .map_err(domain)?;
    // Validate immutable cross-owner references before attempting the write.
    // The D1 trigger repeats these checks atomically as a final integrity guard.
    validate_source_lineage(ctx, &order, &value).await?;
    let event = FinancialEvent {
        version: 1,
        order_version: value.order_version,
        action: FinancialAction::Request,
        source_system: value.source_system,
        source_event_reference: None,
        source_sequence: None,
        observation: None,
        actor: ctx.actor.identity.clone(),
        request_id: ctx.request_id.to_owned(),
        recorded_at_unix_nanos: now,
    };
    let state = encode(&value).map_err(|_| decode_failed())?;
    let encoded_event = encode(&event).map_err(|_| decode_failed())?;
    let write = bind(
        ctx.db,
        "INSERT INTO crm_order_financial_reconciliation_events(tenant,reconciliation_id,order_id,version,action,source_system,source_event_reference,source_sequence,actor,request_id,idempotency_key,digest,state,event) SELECT ?,?,?,1,'request',?,NULL,NULL,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM crm_order_records WHERE tenant=? AND order_id=? AND version=CAST(? AS INTEGER)) AND NOT EXISTS(SELECT 1 FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=?) AND NOT EXISTS(SELECT 1 FROM crm_order_financial_reconciliation_events WHERE tenant=? AND idempotency_key=?) AND (?='' OR EXISTS(SELECT 1 FROM crm_order_return_intent_heads i WHERE i.tenant=? AND i.order_id=? AND i.intent_id=? AND i.action='request' AND json_extract(i.state,'$.request.kind')='refund' AND json_extract(i.state,'$.request.currency_code')=? AND CAST(? AS INTEGER)<=CAST(json_extract(i.state,'$.request.amount_minor') AS INTEGER)-i.reconciled_minor)) AND (?='' OR NOT EXISTS(SELECT 1 FROM crm_order_financial_reconciliation_events e WHERE e.tenant=? AND e.action='request' AND json_extract(e.state,'$.return_intent_id')=?))",
        &[
            text(&ctx.actor.tenant),
            text(id),
            text(order_id),
            text(value.source_system.as_str()),
            text(&ctx.actor.identity),
            text(ctx.request_id),
            text(ctx.key),
            text(&digest),
            text(&state),
            text(&encoded_event),
            text(&ctx.actor.tenant),
            text(order_id),
            number(expected),
            text(&ctx.actor.tenant),
            text(id),
            text(&ctx.actor.tenant),
            text(ctx.key),
            text(value.return_intent_id.as_deref().unwrap_or("")),
            text(&ctx.actor.tenant),
            text(order_id),
            text(value.return_intent_id.as_deref().unwrap_or("")),
            text(&value.currency_code),
            number(value.amount_minor),
            text(value.return_intent_id.as_deref().unwrap_or("")),
            text(&ctx.actor.tenant),
            text(value.return_intent_id.as_deref().unwrap_or("")),
        ],
    )
    .map_err(write_preparation_failed)?
    .run()
    .await;
    match d1_write::confirm(
        write,
        prior(ctx),
        "ORDERS_FINANCIAL_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(receipt) => replay(ctx, receipt, &digest).await,
        Confirmation::Applied => {
            let mut value = load(ctx.db, &ctx.actor.tenant, id)
                .await
                .map_err(read_failed)?
                .ok_or_else(decode_failed)?;
            history(ctx.db, &ctx.actor.tenant, &mut value, None)
                .await
                .map_err(read_failed)?;
            Ok(SavedFinancialReconciliation {
                reconciliation: value,
                replayed: false,
                original_request_id: None,
            })
        }
    }
}

pub(crate) async fn observe(
    ctx: &Context<'_>,
    id: &str,
    expected: i64,
    action: FinancialAction,
    input: FinancialObservationInput,
    now: i64,
) -> WriteResult<SavedFinancialReconciliation> {
    if !can_mutate(ctx.actor) {
        return Err(rejected(
            "ORDERS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !valid_id(id)
        || !(8..=120).contains(&ctx.key.len())
        || expected < 1
        || action == FinancialAction::Request
    {
        return Err(invalid("ORDERS_FINANCIAL_OBSERVATION_INVALID"));
    }
    let mut value = load(ctx.db, &ctx.actor.tenant, id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("ORDERS_FINANCIAL_NOT_FOUND", ErrorCategory::NotFound))?;
    let input_digest = digest(
        ctx,
        &value.order_id,
        expected,
        "financial_reconciliation.observe",
        &(id, action, &input),
    )?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(ctx, receipt, &input_digest).await;
    }
    let event = value
        .observe(
            expected,
            action,
            input,
            &ctx.actor.identity,
            ctx.request_id,
            now,
        )
        .map_err(domain)?;
    let state = encode(&value).map_err(|_| decode_failed())?;
    let encoded_event = encode(&event).map_err(|_| decode_failed())?;
    let observation = event.observation.as_ref().ok_or_else(decode_failed)?;
    let source_event_reference = observation.source_event_reference.as_str();
    let source_sequence = observation.source_sequence;
    let write = bind(
        ctx.db,
        "INSERT INTO crm_order_financial_reconciliation_events(tenant,reconciliation_id,order_id,version,action,source_system,source_event_reference,source_sequence,actor,request_id,idempotency_key,digest,state,event) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_order_financial_reconciliation_events WHERE tenant=? AND reconciliation_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_order_financial_reconciliation_events WHERE tenant=? AND idempotency_key=?) AND NOT EXISTS(SELECT 1 FROM crm_order_financial_reconciliation_events WHERE tenant=? AND source_system=? AND source_event_reference=?) AND EXISTS(SELECT 1 FROM crm_order_records WHERE tenant=? AND order_id=?)",
        &[
            text(&ctx.actor.tenant),
            text(id),
            text(&value.order_id),
            number(value.version),
            text(action.as_str()),
            text(value.source_system.as_str()),
            text(source_event_reference),
            number(source_sequence),
            text(&ctx.actor.identity),
            text(ctx.request_id),
            text(ctx.key),
            text(&input_digest),
            text(&state),
            text(&encoded_event),
            text(&ctx.actor.tenant),
            text(id),
            number(expected),
            text(&ctx.actor.tenant),
            text(ctx.key),
            text(&ctx.actor.tenant),
            text(value.source_system.as_str()),
            text(source_event_reference),
            text(&ctx.actor.tenant),
            text(&value.order_id),
        ],
    )
    .map_err(write_preparation_failed)?
    .run()
    .await;
    match d1_write::confirm(
        write,
        prior(ctx),
        "ORDERS_FINANCIAL_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(receipt) => replay(ctx, receipt, &input_digest).await,
        Confirmation::Applied => {
            history(ctx.db, &ctx.actor.tenant, &mut value, None)
                .await
                .map_err(read_failed)?;
            Ok(SavedFinancialReconciliation {
                reconciliation: value,
                replayed: false,
                original_request_id: None,
            })
        }
    }
}
