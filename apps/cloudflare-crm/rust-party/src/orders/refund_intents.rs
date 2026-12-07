//! Independent intent history within the original Orders owner.
use super::*;
use crm_orders::refund_intents::{RefundIntent, RequestIntent};

const INTENT_UNCONFIRMED: &str = "ORDERS_RETURN_INTENT_COMMIT_UNCONFIRMED";
const INTENT_CONFLICT: &str = "ORDERS_RETURN_INTENT_VERSION_OR_AMOUNT_CONFLICT";

#[derive(Serialize)]
pub(crate) enum Command {
    Request {
        expected_order_version: i64,
        request: RequestIntent,
    },
    Cancel(String),
}

pub(crate) struct SavedIntent {
    pub intent: RefundIntent,
    pub replayed: bool,
    pub original_request_id: Option<String>,
}

#[derive(Deserialize)]
struct Row {
    state: String,
    reconciled_minor: String,
}

fn decode(row: Row) -> Result<RefundIntent> {
    let corrupt = |_| worker::Error::RustError("ORDERS_RETURN_INTENT_CORRUPT".into());
    let mut intent: RefundIntent = serde_json::from_str(&row.state).map_err(corrupt)?;
    intent.reconciled_minor = row
        .reconciled_minor
        .parse()
        .map_err(|_| worker::Error::RustError("ORDERS_RETURN_INTENT_CORRUPT".into()))?;
    if intent.reconciled_minor < 0 || intent.reconciled_minor > intent.request.amount_minor {
        return Err(worker::Error::RustError(
            "ORDERS_RETURN_INTENT_CORRUPT".into(),
        ));
    }
    Ok(intent)
}

pub(crate) async fn get(
    db: &D1Database,
    tenant: &str,
    intent_id: &str,
) -> Result<Option<RefundIntent>> {
    bind(
        db,
        "SELECT state,CAST(reconciled_minor AS TEXT) reconciled_minor FROM crm_order_return_intent_heads WHERE tenant=? AND intent_id=?",
        &[text(tenant), text(intent_id)],
    )?
    .first::<Row>(None)
    .await?
    .map(decode)
    .transpose()
}

pub(crate) async fn list(
    db: &D1Database,
    tenant: &str,
    order_id: &str,
    cursor: &str,
    size: usize,
) -> Result<(Vec<RefundIntent>, Option<String>)> {
    let rows = bind(
        db,
        "SELECT state,CAST(reconciled_minor AS TEXT) reconciled_minor FROM crm_order_return_intent_heads WHERE tenant=? AND order_id=? AND intent_id>? ORDER BY intent_id LIMIT ?",
        &[text(tenant), text(order_id), text(cursor), number((size + 1) as i64)],
    )?
    .all()
    .await?
    .results::<Row>()?;
    let mut intents = rows.into_iter().map(decode).collect::<Result<Vec<_>>>()?;
    let next = if intents.len() > size {
        intents.truncate(size);
        intents.last().map(|intent| intent.intent_id.clone())
    } else {
        None
    };
    Ok((intents, next))
}

pub(crate) async fn evidence(
    db: &D1Database,
    tenant: &str,
    intent_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    bind(
        db,
        "SELECT version,request_id AS original_request_id FROM crm_order_return_intent_events WHERE tenant=? AND intent_id=? AND idempotency_key=?",
        &[text(tenant), text(intent_id), text(key)],
    )?
    .first::<EvidenceRow>(None)
    .await
    .map(|row| row.map(|v| (v.version, v.original_request_id)))
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Receipt>> {
    bind(
        ctx.db,
        "SELECT digest,state,request_id AS original_request_id FROM crm_order_return_intent_events WHERE tenant=? AND idempotency_key=?",
        &[text(&ctx.actor.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

fn replay(receipt: Receipt, expected_digest: &str) -> WriteResult<SavedIntent> {
    if receipt.digest != expected_digest {
        return Err(conflict("ORDERS_RETURN_INTENT_IDEMPOTENCY_CONFLICT"));
    }
    Ok(SavedIntent {
        intent: serde_json::from_str(&receipt.state).map_err(|_| decode_failed())?,
        replayed: true,
        original_request_id: receipt.original_request_id,
    })
}

pub(crate) async fn mutate(
    ctx: &Context<'_>,
    order_id: &str,
    intent_id: &str,
    expected: i64,
    command: Command,
) -> WriteResult<SavedIntent> {
    if !can_mutate(ctx.actor) {
        return Err(rejected(
            "ORDERS_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !valid_id(order_id) || !valid_id(intent_id) || !(8..=120).contains(&ctx.key.len()) {
        return Err(invalid("ORDERS_RETURN_INTENT_INVALID"));
    }
    let digest = digest(
        ctx,
        order_id,
        expected,
        "return_intent",
        &(intent_id, &command),
    )?;
    if let Some(receipt) = prior(ctx).await.map_err(read_failed)? {
        return replay(receipt, &digest);
    }
    let tenant = &ctx.actor.tenant;
    let now = crate::now_nanos();
    let (intent, action) = match command {
        Command::Request {
            expected_order_version,
            request,
        } => {
            if expected != 0
                || get(ctx.db, tenant, intent_id)
                    .await
                    .map_err(read_failed)?
                    .is_some()
            {
                return Err(conflict(INTENT_CONFLICT));
            }
            let order = super::load(ctx.db, tenant, order_id)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| rejected("ORDERS_NOT_FOUND", ErrorCategory::NotFound))?;
            (
                RefundIntent::request(
                    intent_id,
                    &order,
                    expected_order_version,
                    request,
                    &ctx.actor.identity,
                    now,
                )
                .map_err(domain)?,
                "request",
            )
        }
        Command::Cancel(reason) => {
            let current = get(ctx.db, tenant, intent_id)
                .await
                .map_err(read_failed)?
                .filter(|intent| intent.order_id == order_id)
                .ok_or_else(|| {
                    rejected("ORDERS_RETURN_INTENT_NOT_FOUND", ErrorCategory::NotFound)
                })?;
            (
                current
                    .cancel(expected, &reason, &ctx.actor.identity, now)
                    .map_err(domain)?,
                "cancel",
            )
        }
    };
    let state = encode(&intent).map_err(|_| decode_failed())?;
    // CAS over the intent head and the original settlement-derived capacity.
    // A linked correction or void changes the projection, not the intent history.
    let kind = match intent.request.kind {
        crm_orders::refund_intents::ReturnKind::Return => "return",
        crm_orders::refund_intents::ReturnKind::Refund => "refund",
    };
    let write = bind(
        ctx.db,
        "INSERT INTO crm_order_return_intent_events(tenant,intent_id,order_id,version,action,state,actor,request_id,idempotency_key,digest) SELECT ?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_order_return_intent_events WHERE tenant=? AND intent_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_order_return_intent_events WHERE tenant=? AND idempotency_key=?) AND ((?='cancel' AND EXISTS(SELECT 1 FROM crm_order_return_intent_heads i WHERE i.tenant=? AND i.intent_id=? AND i.reconciled_minor=0)) OR (?='request' AND EXISTS(SELECT 1 FROM crm_order_return_capacity c WHERE c.tenant=? AND c.order_id=? AND c.version=CAST(? AS INTEGER) AND CAST(? AS INTEGER)<=CASE WHEN ?='refund' THEN c.refund_available_minor ELSE c.return_available_minor END)))",
        &[
            text(tenant), text(intent_id), text(order_id), number(intent.version), text(action),
            text(&state), text(&ctx.actor.identity), text(ctx.request_id), text(ctx.key), text(&digest),
            text(tenant), text(intent_id), number(expected), text(tenant), text(ctx.key),
            text(action), text(tenant), text(intent_id),
            text(action), text(tenant), text(order_id), number(intent.order_version), number(intent.request.amount_minor), text(kind),
        ],
    )
    .map_err(write_preparation_failed)?
    .run()
    .await;
    match d1_write::confirm(write, prior(ctx), INTENT_CONFLICT, INTENT_UNCONFIRMED).await? {
        Confirmation::Applied => Ok(SavedIntent {
            intent,
            replayed: false,
            original_request_id: None,
        }),
        Confirmation::Replayed(receipt) => replay(receipt, &digest),
    }
}
