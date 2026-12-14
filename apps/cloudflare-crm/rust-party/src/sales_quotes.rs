//! Quote owner adapter: signed context, typed Catalog reads, D1 append-only CAS.
use super::{
    access::Actor,
    bind, catalog,
    d1_write::{self, Confirmation, WriteResult, rejected},
    diagnostics::{MutationFailure, ReceiptUncertainty},
    now_nanos, sales_deals,
};
use crm_catalog::{CatalogItemKind, ResolvePriceRequest, format_quantity, parse_quantity};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use crm_sales::quotes::{
    QuoteAcceptance, QuoteApprovalPolicy, QuoteCalculation, QuoteCharge,
    QuoteConfigurationOptionSnapshot, QuoteConfigurationSnapshot, QuoteCostSnapshot,
    QuoteMarginRule, QuotePriceSnapshot, QuoteRevision, QuoteStatus,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

pub(super) mod grants;

const UNCONFIRMED: &str = "SALES_QUOTE_COMMIT_UNCONFIRMED";
const FIELDS: &str = "quote_id,deal_id,version,revision,action,status,author,actor,CAST(expires_at_unix_nanos AS TEXT) expires_at,CAST(occurred_at_unix_nanos AS TEXT) occurred_at,snapshot,source_quote_id,source_revision,rejection_reason,acceptance_evidence,idem_digest,request_id";

pub(super) struct Context<'a> {
    pub db: &'a D1Database,
    pub actor: &'a Actor,
    pub key: &'a str,
    pub request_id: &'a str,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct LineInput {
    pub item_id: String,
    pub item_version_id: String,
    pub quantity: String,
    pub discount_bps: u32,
    pub configuration_id: Option<String>,
    pub configuration_version_id: Option<String>,
    pub selected_option_ids: Vec<String>,
    pub selected_bundle_ids: Vec<String>,
    pub charges: Vec<QuoteCharge>,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct Draft {
    pub book_id: String,
    pub book_version_id: String,
    pub currency: String,
    pub expires_at: i64,
    pub lines: Vec<LineInput>,
    pub segment_id: Option<String>,
    pub channel_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub(super) enum Command {
    Create {
        deal_id: String,
        draft: Draft,
    },
    Revise(Draft),
    Clone {
        source_quote_id: String,
        source_revision: i64,
        expires_at: i64,
    },
    Submit,
    Approve,
    /// Only the original Approval decision and admitted scheduler may supply this.
    ApproveAdmitted {
        reviewer: String,
        revision: i64,
    },
    Reject(String),
    Accept {
        source: String,
        evidence_ref: String,
        occurred_at: i64,
    },
    ScopedAccept {
        grant_id: String,
        grant_version: i64,
        revision: i64,
        terms_sha256: String,
    },
    Expire,
}

#[derive(Clone, Deserialize)]
pub(super) struct Event {
    #[serde(default)]
    pub automation_review_rule_id: Option<String>,
    pub quote_id: String,
    pub deal_id: String,
    pub version: i64,
    pub revision: i64,
    pub action: String,
    pub status: QuoteStatus,
    pub author: String,
    pub actor: String,
    pub expires_at: String,
    pub occurred_at: String,
    pub snapshot: String,
    pub source_quote_id: Option<String>,
    pub source_revision: Option<i64>,
    pub rejection_reason: Option<String>,
    pub acceptance_evidence: Option<String>,
    pub idem_digest: String,
    pub request_id: String,
}

impl Event {
    pub fn revision_snapshot(&self) -> Result<QuoteRevision> {
        let bad = || worker::Error::RustError("SALES_QUOTE_SNAPSHOT_CORRUPT".into());
        let revision: QuoteRevision = serde_json::from_str(&self.snapshot).map_err(|_| bad())?;
        if revision.quote_id != self.quote_id
            || revision.deal_id != self.deal_id
            || revision.revision != self.revision
            || revision.author != self.author
            || revision.expires_at_unix_nanos.to_string() != self.expires_at
        {
            return Err(bad());
        }
        revision.calculation.verify().map_err(|_| bad())?;
        Ok(revision)
    }
}

pub(super) struct Saved {
    pub event: Event,
    pub replayed: bool,
}

/// Typed result of Sales GetQuote + ListQuoteHistory capabilities. Consumers
/// receive the exact customer-accepted revision and its evidence, not D1 rows.
pub(super) struct AcceptedQuoteCapability {
    pub quote: QuoteRevision,
    pub accepted_event_version: i64,
    pub accepted_event_at_unix_nanos: i64,
    pub accepted_request_id: String,
    pub acceptance: QuoteAcceptance,
}

pub(super) enum AcceptedQuoteLookup {
    NotFound,
    NotAccepted,
    Accepted(Box<AcceptedQuoteCapability>),
}

fn text(s: &str) -> JsValue {
    JsValue::from_str(s)
}

fn number(n: i64) -> JsValue {
    text(&n.to_string())
}

fn opt(value: Option<&str>) -> JsValue {
    value.map(text).unwrap_or(JsValue::NULL)
}

fn invalid(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::InvalidArgument)
}

fn conflict(code: &'static str) -> MutationFailure {
    rejected(code, ErrorCategory::Conflict)
}

fn domain(error: SdkError) -> MutationFailure {
    MutationFailure::Rejected(Box::new(error))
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

fn id(raw: &str) -> bool {
    raw == raw.trim() && !raw.contains('/') && RecordId::try_new(raw).is_ok()
}

/// Fixed, owner-owned policy V1. Future changes add a new policy version;
/// the original policy travels with each immutable calculation.
fn policy() -> QuoteApprovalPolicy {
    QuoteApprovalPolicy {
        version: 1,
        review_above_bps: 500,
        maximum_discount_bps: 5_000,
    }
}

fn status_name(status: QuoteStatus) -> &'static str {
    match status {
        QuoteStatus::Draft => "draft",
        QuoteStatus::Submitted => "submitted",
        QuoteStatus::Approved => "approved",
        QuoteStatus::Rejected => "rejected",
        QuoteStatus::Accepted => "accepted",
        QuoteStatus::Expired => "expired",
    }
}

pub(super) fn can_mutate(actor: &Actor) -> bool {
    actor.role == "admin"
}

pub(super) fn can_review(actor: &Actor, event: &Event) -> bool {
    can_review_at(actor, event, now_nanos())
}

pub(super) fn can_review_at(actor: &Actor, event: &Event, now: i64) -> bool {
    can_mutate(actor)
        && !actor.identity.starts_with("service:")
        && actor.identity != event.author
        && event.automation_review_rule_id.is_none()
        && event.status == QuoteStatus::Submitted
        && event
            .expires_at
            .parse::<i64>()
            .is_ok_and(|expiry| now < expiry)
}

async fn prior(ctx: &Context<'_>) -> Result<Option<Event>> {
    bind(
        ctx.db,
        &format!("SELECT {FIELDS} FROM crm_sales_quote_events WHERE tenant=? AND idem_key=?"),
        &[text(&ctx.actor.tenant), text(ctx.key)],
    )?
    .first(None)
    .await
}

fn replay(event: Event, digest: &str) -> WriteResult<Saved> {
    if event.idem_digest != digest {
        return Err(conflict("SALES_QUOTE_IDEMPOTENCY_CONFLICT"));
    }
    event
        .revision_snapshot()
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    Ok(Saved {
        event,
        replayed: true,
    })
}

pub(super) async fn get(
    db: &D1Database,
    tenant: &str,
    quote_id: &str,
    revision: Option<i64>,
) -> Result<Option<Event>> {
    let (sql, values) = match revision {
        Some(rev) => (
            format!(
                "SELECT {FIELDS},(SELECT p.rule_id FROM crm_sales_quote_active_review_policy p WHERE p.tenant=q.tenant AND p.quote_id=q.quote_id AND p.quote_revision=q.revision AND p.quote_version=q.version LIMIT 1) AS automation_review_rule_id FROM crm_sales_quote_events q WHERE tenant=? AND quote_id=? AND revision=? ORDER BY version DESC LIMIT 1"
            ),
            vec![text(tenant), text(quote_id), number(rev)],
        ),
        None => (
            format!(
                "SELECT {FIELDS},(SELECT p.rule_id FROM crm_sales_quote_active_review_policy p WHERE p.tenant=q.tenant AND p.quote_id=q.quote_id AND p.quote_revision=q.revision AND p.quote_version=q.version LIMIT 1) AS automation_review_rule_id FROM crm_sales_quote_events q WHERE tenant=? AND quote_id=? ORDER BY version DESC LIMIT 1"
            ),
            vec![text(tenant), text(quote_id)],
        ),
    };
    bind(db, &sql, &values)?.first(None).await
}

pub(super) async fn evidence(
    db: &D1Database,
    tenant: &str,
    quote_id: &str,
    key: &str,
) -> Result<Option<(i64, String)>> {
    let row = bind(
        db,
        &format!("SELECT {FIELDS} FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? AND idem_key=?"),
        &[text(tenant), text(quote_id), text(key)],
    )?
    .first::<Event>(None)
    .await?;
    Ok(row.map(|event| (event.version, event.request_id)))
}

pub(super) struct QuoteListQuery<'a> {
    pub deal_id: Option<&'a str>,
    pub status: Option<QuoteStatus>,
    pub reviewer: Option<&'a str>,
    pub now: i64,
    pub cursor: &'a str,
    pub size: usize,
}

pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    query: QuoteListQuery<'_>,
) -> Result<(Vec<Event>, Option<String>)> {
    let QuoteListQuery {
        deal_id,
        status,
        reviewer,
        now,
        cursor,
        size,
    } = query;
    let mut sql = format!(
        "SELECT {FIELDS},(SELECT p.rule_id FROM crm_sales_quote_active_review_policy p WHERE p.tenant=q.tenant AND p.quote_id=q.quote_id AND p.quote_revision=q.revision AND p.quote_version=q.version LIMIT 1) AS automation_review_rule_id FROM crm_sales_quote_heads q WHERE tenant=? AND quote_id>?"
    );
    let mut values = vec![text(tenant), text(cursor)];
    if let Some(deal_id) = deal_id {
        sql.push_str(" AND deal_id=?");
        values.push(text(deal_id));
    }
    if let Some(status) = status {
        if status == QuoteStatus::Expired {
            sql.push_str(" AND (status='expired' OR (status IN ('draft','submitted','approved') AND expires_at_unix_nanos<=CAST(? AS INTEGER)))");
            values.push(number(now));
        } else {
            sql.push_str(" AND status=?");
            values.push(text(status_name(status)));
            if matches!(
                status,
                QuoteStatus::Draft | QuoteStatus::Submitted | QuoteStatus::Approved
            ) {
                sql.push_str(" AND expires_at_unix_nanos>CAST(? AS INTEGER)");
                values.push(number(now));
            }
        }
    }
    if let Some(reviewer) = reviewer {
        sql.push_str(
            " AND status='submitted' AND author<>? AND expires_at_unix_nanos>CAST(? AS INTEGER) AND NOT EXISTS(SELECT 1 FROM crm_sales_quote_active_review_policy p WHERE p.tenant=q.tenant AND p.quote_id=q.quote_id AND p.quote_revision=q.revision AND p.quote_version=q.version)",
        );
        values.push(text(reviewer));
        values.push(number(now));
    }
    sql.push_str(" ORDER BY quote_id LIMIT ?");
    values.push(number((size + 1) as i64));
    let mut events = bind(db, &sql, &values)?.all().await?.results::<Event>()?;
    let next = if events.len() > size {
        events.pop();
        events.last().map(|event| event.quote_id.clone())
    } else {
        None
    };
    Ok((events, next))
}

pub(super) async fn history(
    db: &D1Database,
    tenant: &str,
    quote_id: &str,
    cursor: i64,
    size: usize,
) -> Result<(Vec<Event>, Option<String>)> {
    let mut events = bind(
        db,
        &format!("SELECT {FIELDS} FROM crm_sales_quote_events WHERE tenant=? AND quote_id=? AND version>? ORDER BY version LIMIT ?"),
        &[text(tenant), text(quote_id), number(cursor), number((size + 1) as i64)],
    )?
    .all()
    .await?
    .results::<Event>()?;
    let next = if events.len() > size {
        events.pop();
        events.last().map(|event| event.version.to_string())
    } else {
        None
    };
    Ok((events, next))
}

/// Consume the Sales GetQuote and ListQuoteHistory capabilities as one typed
/// read. The exact immutable history event must prove customer acceptance.
pub(super) async fn accepted_revision(
    db: &D1Database,
    tenant: &str,
    quote_id: &str,
    revision: i64,
) -> Result<AcceptedQuoteLookup> {
    let Some(event) = get(db, tenant, quote_id, Some(revision)).await? else {
        return Ok(AcceptedQuoteLookup::NotFound);
    };
    if event.status != QuoteStatus::Accepted
        || event.action != "accept"
        || event.acceptance_evidence.is_none()
        || event.version < 1
    {
        return Ok(AcceptedQuoteLookup::NotAccepted);
    }
    let (history, _) = history(db, tenant, quote_id, event.version - 1, 1).await?;
    if !history.iter().any(|entry| {
        entry.version == event.version
            && entry.revision == revision
            && entry.action == "accept"
            && entry.status == QuoteStatus::Accepted
            && entry.request_id == event.request_id
    }) {
        return Ok(AcceptedQuoteLookup::NotAccepted);
    }
    let quote = event.revision_snapshot()?;
    let acceptance: QuoteAcceptance =
        serde_json::from_str(event.acceptance_evidence.as_deref().unwrap_or("")).map_err(|_| {
            worker::Error::RustError("SALES_QUOTE_ACCEPTANCE_EVIDENCE_INVALID".into())
        })?;
    if acceptance.recorded_by != event.actor {
        return Err(worker::Error::RustError(
            "SALES_QUOTE_ACCEPTANCE_ACTOR_MISMATCH".into(),
        ));
    }
    let accepted_event_at_unix_nanos = event
        .occurred_at
        .parse::<i64>()
        .map_err(|_| worker::Error::RustError("SALES_QUOTE_ACCEPTANCE_TIME_INVALID".into()))?;
    if accepted_event_at_unix_nanos <= 0
        || acceptance.occurred_at_unix_nanos <= 0
        || acceptance.occurred_at_unix_nanos > accepted_event_at_unix_nanos
        || event.request_id.trim().is_empty()
    {
        return Err(worker::Error::RustError(
            "SALES_QUOTE_ACCEPTANCE_SNAPSHOT_INVALID".into(),
        ));
    }
    quote
        .calculation
        .verify()
        .map_err(|error| worker::Error::RustError(error.code.to_owned()))?;
    Ok(AcceptedQuoteLookup::Accepted(Box::new(
        AcceptedQuoteCapability {
            quote,
            accepted_event_version: event.version,
            accepted_event_at_unix_nanos,
            accepted_request_id: event.request_id,
            acceptance,
        },
    )))
}

fn pinned_cost(
    item: &crm_catalog::CatalogItemVersion,
    currency: &str,
    now: i64,
) -> Option<QuoteCostSnapshot> {
    item.resolve_cost(currency, now)
        .map(|cost| QuoteCostSnapshot {
            catalog_item_version_id: item.version_id.clone(),
            unit: item.unit.clone(),
            currency_code: cost.currency_code.clone(),
            unit_minor: cost.unit_amount_minor_units.to_string(),
            source_reference: cost.source_reference.clone(),
            effective_from_unix_nanos: cost.effective_from_unix_nanos,
            effective_to_unix_nanos: cost.effective_to_unix_nanos,
        })
}

async fn price_draft(
    ctx: &Context<'_>,
    deal_id: &str,
    draft: Draft,
    now: i64,
) -> WriteResult<QuoteCalculation> {
    if !id(&draft.book_id)
        || !id(&draft.book_version_id)
        || draft.lines.is_empty()
        || draft.lines.len() > 100
        || draft.segment_id.as_ref().is_some_and(|value| !id(value))
        || draft.channel_id.as_ref().is_some_and(|value| !id(value))
        || draft.expires_at <= now
    {
        return Err(invalid("SALES_QUOTE_DRAFT_INVALID"));
    }
    let tenant = &ctx.actor.tenant;
    let deal = sales_deals::load(ctx.db, tenant, deal_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| rejected("SALES_QUOTE_DEAL_NOT_FOUND", ErrorCategory::NotFound))?;
    let account = deal.account().map(|value| value.resource_id.clone());
    let book = catalog::get_book(ctx.db, tenant, &draft.book_id, Some(&draft.book_version_id))
        .await
        .map_err(read_failed)?
        .ok_or_else(|| invalid("SALES_QUOTE_PRICE_BOOK_NOT_FOUND"))?;
    if book.published_at_unix_nanos.is_none() {
        return Err(invalid("SALES_QUOTE_PRICE_BOOK_NOT_PUBLISHED"));
    }
    let mut inputs = Vec::with_capacity(draft.lines.len());
    let mut costs = Vec::with_capacity(draft.lines.len());
    for line in draft.lines {
        if !id(&line.item_id) || !id(&line.item_version_id) {
            return Err(invalid("SALES_QUOTE_ITEM_INVALID"));
        }
        let quantity = parse_quantity(&line.quantity).map_err(domain)?;
        let item = catalog::get_item(ctx.db, tenant, &line.item_id, Some(&line.item_version_id))
            .await
            .map_err(read_failed)?
            .ok_or_else(|| invalid("SALES_QUOTE_CATALOG_ITEM_NOT_FOUND"))?;
        let request = ResolvePriceRequest {
            price_book_id: draft.book_id.clone(),
            price_book_version_id: draft.book_version_id.clone(),
            catalog_item_version_id: line.item_version_id,
            quantity: line.quantity,
            currency_code: draft.currency.clone(),
            effective_at_unix_nanos: now,
            customer_account_id: account.clone(),
            segment_id: draft.segment_id.clone(),
            channel_id: draft.channel_id.clone(),
        };
        let price = catalog::resolve_price(ctx.db, ctx.actor, &request)
            .await
            .map_err(|error| {
                let message = error.to_string();
                for code in [
                    "CATALOG_PRICE_NOT_FOUND",
                    "CATALOG_PRICE_PRECISION",
                    "CATALOG_PRICE_OVERFLOW",
                    "CATALOG_PRICE_AMBIGUOUS",
                    "CATALOG_ITEM_VERSION_UNAVAILABLE",
                    "CATALOG_CUSTOMER_ACCOUNT_INACTIVE",
                    "CATALOG_CURRENCY_INVALID",
                ] {
                    if message.contains(code) {
                        return invalid(code);
                    }
                }
                read_failed(error)
            })?;
        if item.item_id != price.catalog_item_id
            || item.version_id != price.catalog_item_version_id
            || item.published_at_unix_nanos.is_none()
            || book.version_id != price.price_book_version_id
        {
            return Err(conflict("SALES_QUOTE_PRICE_LINEAGE_MISMATCH"));
        }
        let configuration = match (
            line.configuration_id.as_deref(),
            line.configuration_version_id.as_deref(),
        ) {
            (Some(configuration_id), Some(version_id))
                if id(configuration_id) && id(version_id) =>
            {
                let validation = catalog::validate_configuration(
                    ctx.db,
                    tenant,
                    configuration_id,
                    version_id,
                    &line.selected_option_ids,
                    &line.selected_bundle_ids,
                )
                .await
                .map_err(read_failed)?;
                if !validation.valid {
                    return Err(invalid("SALES_QUOTE_CONFIGURATION_INVALID"));
                }
                let snapshot = validation
                    .snapshot
                    .ok_or_else(|| invalid("SALES_QUOTE_CONFIGURATION_SNAPSHOT_MISSING"))?;
                if snapshot.item_id != item.item_id || snapshot.item_version_id != item.version_id {
                    return Err(conflict("SALES_QUOTE_CONFIGURATION_ITEM_VERSION_MISMATCH"));
                }
                Some(QuoteConfigurationSnapshot {
                    configuration_id: snapshot.configuration_id,
                    configuration_version_id: snapshot.configuration_version_id,
                    configuration_version_number: snapshot.configuration_version_number,
                    catalog_item_id: snapshot.item_id,
                    catalog_item_version_id: snapshot.item_version_id,
                    family: snapshot.family,
                    category: snapshot.category,
                    selected_option_ids: snapshot.selected_option_ids,
                    selected_bundle_ids: snapshot.selected_bundle_ids,
                    selected_options: snapshot
                        .selected_options
                        .into_iter()
                        .map(|option| QuoteConfigurationOptionSnapshot {
                            group_id: option.group_id,
                            group_label: option.group_label,
                            option_id: option.option_id,
                            option_label: option.option_label,
                        })
                        .collect(),
                })
            }
            (None, None)
                if line.selected_option_ids.is_empty() && line.selected_bundle_ids.is_empty() =>
            {
                None
            }
            _ => return Err(invalid("SALES_QUOTE_CONFIGURATION_SELECTION_INVALID")),
        };
        costs.push(pinned_cost(&item, &price.currency_code, now));
        inputs.push((
            QuotePriceSnapshot {
                catalog_item_id: item.item_id,
                catalog_item_version_id: item.version_id,
                catalog_item_version_number: item.version_number,
                item_kind: match item.kind {
                    CatalogItemKind::Product => "product",
                    CatalogItemKind::Service => "service",
                }
                .into(),
                item_name: item.name,
                unit: price.unit,
                price_book_id: price.price_book_id,
                price_book_version_id: price.price_book_version_id,
                price_book_version_number: book.version_number,
                price_entry_id: price.price_entry_id,
                currency_code: price.currency_code,
                quantity_micros: i64::try_from(quantity)
                    .map_err(|_| invalid("SALES_QUOTE_QUANTITY_INVALID"))?,
                unit_minor: price.unit_amount_minor_units.to_string(),
                resolved_total_minor: price.total_amount_minor_units.to_string(),
                effective_at_unix_nanos: now,
                effective_from_unix_nanos: price.effective_from_unix_nanos,
                effective_to_unix_nanos: price.effective_to_unix_nanos,
                customer_account_id: account.clone(),
                segment_id: draft.segment_id.clone(),
                channel_id: draft.channel_id.clone(),
                match_explanation: price.match_explanation,
                promotion: price
                    .promotion
                    .map(|value| crm_sales::quotes::QuotePromotionSnapshot {
                        source_reference: value.source_reference,
                        source_version: value.source_version,
                    }),
                configuration,
            },
            line.discount_bps,
            line.charges,
        ));
    }
    QuoteCalculation::calculate_with_charges(policy(), inputs)
        .and_then(|calculation| {
            calculation.with_economics(
                QuoteMarginRule {
                    price_book_version_id: book.version_id,
                    price_book_version_number: book.version_number,
                    minimum_margin_bps: book.minimum_margin_bps,
                },
                costs,
            )
        })
        .map_err(domain)
}

/// Only new transitions validate eligibility against current typed Catalog
/// reads. Never replace the old snapshot or do this during a receipt replay.
async fn require_fresh(ctx: &Context<'_>, revision: &QuoteRevision, now: i64) -> WriteResult<()> {
    let tenant = &ctx.actor.tenant;
    let deal = sales_deals::load(ctx.db, tenant, &revision.deal_id)
        .await
        .map_err(read_failed)?
        .ok_or_else(|| conflict("SALES_QUOTE_DEAL_STALE"))?;
    let account = deal.account().map(|value| value.resource_id.clone());
    for (index, line) in revision.calculation.lines.iter().enumerate() {
        let pin = &line.price;
        if pin.customer_account_id != account {
            return Err(conflict("SALES_QUOTE_CUSTOMER_STALE"));
        }
        let item = catalog::get_item(ctx.db, tenant, &pin.catalog_item_id, None)
            .await
            .map_err(read_failed)?
            .ok_or_else(|| conflict("SALES_QUOTE_PRICE_STALE"))?;
        let book = catalog::get_book(ctx.db, tenant, &pin.price_book_id, None)
            .await
            .map_err(read_failed)?
            .ok_or_else(|| conflict("SALES_QUOTE_PRICE_STALE"))?;
        if item.version_id != pin.catalog_item_version_id
            || book.version_id != pin.price_book_version_id
        {
            return Err(conflict("SALES_QUOTE_PRICE_STALE"));
        }
        if let Some(economics) = &revision.calculation.economics {
            let rule = &economics.rule;
            if rule.price_book_version_id != book.version_id
                || rule.price_book_version_number != book.version_number
                || rule.minimum_margin_bps != book.minimum_margin_bps
                || economics.lines.get(index).map(|value| &value.cost)
                    != Some(&pinned_cost(&item, &pin.currency_code, now))
            {
                return Err(conflict("SALES_QUOTE_ECONOMICS_STALE"));
            }
        }
        if let Some(configuration) = &pin.configuration {
            let current = catalog::get_published_configuration(
                ctx.db,
                tenant,
                &configuration.configuration_id,
            )
            .await
            .map_err(read_failed)?
            .ok_or_else(|| conflict("SALES_QUOTE_CONFIGURATION_STALE"))?;
            if current.version_id != configuration.configuration_version_id
                || current.item_id != configuration.catalog_item_id
                || current.item_version_id != configuration.catalog_item_version_id
            {
                return Err(conflict("SALES_QUOTE_CONFIGURATION_STALE"));
            }
        }
        let request = ResolvePriceRequest {
            price_book_id: pin.price_book_id.clone(),
            price_book_version_id: pin.price_book_version_id.clone(),
            catalog_item_version_id: pin.catalog_item_version_id.clone(),
            quantity: format_quantity(pin.quantity_micros as u64),
            currency_code: pin.currency_code.clone(),
            effective_at_unix_nanos: now,
            customer_account_id: pin.customer_account_id.clone(),
            segment_id: pin.segment_id.clone(),
            channel_id: pin.channel_id.clone(),
        };
        let result = catalog::resolve_price(ctx.db, ctx.actor, &request)
            .await
            .map_err(|_| conflict("SALES_QUOTE_PRICE_STALE"))?;
        if result.price_entry_id != pin.price_entry_id
            || result.unit_amount_minor_units.to_string() != pin.unit_minor
            || result.total_amount_minor_units.to_string() != pin.resolved_total_minor
            || result.effective_from_unix_nanos != pin.effective_from_unix_nanos
            || result.effective_to_unix_nanos != pin.effective_to_unix_nanos
            || result.unit != pin.unit
        {
            return Err(conflict("SALES_QUOTE_PRICE_STALE"));
        }
    }
    Ok(())
}

struct Prepared {
    revision: QuoteRevision,
    version: i64,
    action: &'static str,
    status: QuoteStatus,
    source: Option<(String, i64)>,
    reason: Option<String>,
    acceptance: Option<QuoteAcceptance>,
    snapshot: String,
}

async fn prepare(
    ctx: &Context<'_>,
    quote_id: &str,
    expected: Option<i64>,
    command: Command,
    now: i64,
) -> WriteResult<Prepared> {
    let tenant = &ctx.actor.tenant;
    let head = get(ctx.db, tenant, quote_id, None)
        .await
        .map_err(read_failed)?;
    if head.as_ref().map(|row| row.version) != expected {
        return Err(conflict("SALES_QUOTE_VERSION_CONFLICT"));
    }
    let version = expected
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| conflict("SALES_QUOTE_VERSION_CONFLICT"))?;
    let mut source = None;
    let mut reason = None;
    let mut acceptance = None;
    let actor = &ctx.actor.identity;
    let (revision, action, status, existing_snapshot) = match (head, command) {
        (None, Command::Create { deal_id, draft }) => {
            if !id(&deal_id) {
                return Err(invalid("SALES_QUOTE_DEAL_INVALID"));
            }
            let expires_at = draft.expires_at;
            let calculation = price_draft(ctx, &deal_id, draft, now).await?;
            (
                QuoteRevision {
                    quote_id: quote_id.into(),
                    deal_id,
                    revision: 1,
                    author: actor.clone(),
                    expires_at_unix_nanos: expires_at,
                    calculation,
                },
                "create",
                QuoteStatus::Draft,
                None,
            )
        }
        (
            None,
            Command::Clone {
                source_quote_id,
                source_revision,
                expires_at,
            },
        ) => {
            if !id(&source_quote_id) || source_revision < 1 {
                return Err(invalid("SALES_QUOTE_CLONE_SOURCE_INVALID"));
            }
            let event = get(ctx.db, tenant, &source_quote_id, Some(source_revision))
                .await
                .map_err(read_failed)?
                .ok_or_else(|| {
                    rejected(
                        "SALES_QUOTE_CLONE_SOURCE_NOT_FOUND",
                        ErrorCategory::NotFound,
                    )
                })?;
            let old = event.revision_snapshot().map_err(read_failed)?;
            source = Some((source_quote_id, source_revision));
            (
                QuoteRevision {
                    quote_id: quote_id.into(),
                    deal_id: old.deal_id,
                    revision: 1,
                    author: actor.clone(),
                    expires_at_unix_nanos: expires_at,
                    calculation: old.calculation,
                },
                "clone",
                QuoteStatus::Draft,
                None,
            )
        }
        (Some(event), Command::Revise(draft)) => {
            let expires_at = draft.expires_at;
            let calculation = price_draft(ctx, &event.deal_id, draft, now).await?;
            (
                QuoteRevision {
                    quote_id: quote_id.into(),
                    deal_id: event.deal_id,
                    revision: event
                        .revision
                        .checked_add(1)
                        .ok_or_else(|| conflict("SALES_QUOTE_VERSION_CONFLICT"))?,
                    author: actor.clone(),
                    expires_at_unix_nanos: expires_at,
                    calculation,
                },
                "revise",
                QuoteStatus::Draft,
                None,
            )
        }
        (Some(event), command) => {
            let revision = event.revision_snapshot().map_err(read_failed)?;
            let prior = event.status;
            if now >= revision.expires_at_unix_nanos && !matches!(command, Command::Expire) {
                return Err(conflict("SALES_QUOTE_EXPIRED"));
            }
            let (action, status) = match command {
                Command::Submit if prior == QuoteStatus::Draft => {
                    require_fresh(ctx, &revision, now).await?;
                    ("submit", QuoteStatus::Submitted)
                }
                Command::Approve => {
                    if event.automation_review_rule_id.is_some() {
                        return Err(conflict("SALES_QUOTE_AUTOMATION_APPROVAL_REQUIRED"));
                    }
                    let status = revision
                        .review(prior, actor, can_mutate(ctx.actor), None, now)
                        .map_err(domain)?;
                    require_fresh(ctx, &revision, now).await?;
                    ("approve", status)
                }
                Command::ApproveAdmitted {
                    reviewer,
                    revision: expected_revision,
                } => {
                    if revision.revision != expected_revision {
                        return Err(conflict("SALES_QUOTE_VERSION_CONFLICT"));
                    }
                    let status = revision
                        .review(prior, &reviewer, true, None, now)
                        .map_err(domain)?;
                    require_fresh(ctx, &revision, now).await?;
                    ("approve", status)
                }
                Command::Reject(value) => {
                    if event.automation_review_rule_id.is_some() {
                        return Err(conflict("SALES_QUOTE_AUTOMATION_APPROVAL_REQUIRED"));
                    }
                    let status = revision
                        .review(prior, actor, can_mutate(ctx.actor), Some(&value), now)
                        .map_err(domain)?;
                    reason = Some(value);
                    ("reject", status)
                }
                Command::Accept {
                    source,
                    evidence_ref,
                    occurred_at,
                } => {
                    if grants::declined(ctx.db, tenant, quote_id, event.revision)
                        .await
                        .map_err(read_failed)?
                    {
                        return Err(conflict("SALES_BUYER_DECISION_CONFLICT"));
                    }
                    let value = QuoteAcceptance {
                        source,
                        evidence_ref,
                        occurred_at_unix_nanos: occurred_at,
                        recorded_by: actor.clone(),
                    };
                    let approved_at = event
                        .occurred_at
                        .parse::<i64>()
                        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
                    if occurred_at < approved_at {
                        return Err(invalid("SALES_QUOTE_ACCEPTANCE_BEFORE_APPROVAL"));
                    }
                    let status = revision.accept(prior, &value, actor, now).map_err(domain)?;
                    require_fresh(ctx, &revision, now).await?;
                    acceptance = Some(value);
                    ("accept", status)
                }
                Command::Expire
                    if now >= revision.expires_at_unix_nanos
                        && matches!(
                            prior,
                            QuoteStatus::Draft | QuoteStatus::Submitted | QuoteStatus::Approved
                        ) =>
                {
                    ("expire", QuoteStatus::Expired)
                }
                _ => return Err(conflict("SALES_QUOTE_TRANSITION_CONFLICT")),
            };
            (revision, action, status, Some(event.snapshot))
        }
        _ => return Err(conflict("SALES_QUOTE_TRANSITION_CONFLICT")),
    };
    let snapshot = if let Some(existing) = existing_snapshot {
        existing
    } else {
        revision.validate(now).map_err(domain)?;
        serde_json::to_string(&revision).map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?
    };
    Ok(Prepared {
        revision,
        version,
        action,
        status,
        source,
        reason,
        acceptance,
        snapshot,
    })
}

pub(super) async fn mutate(
    ctx: &Context<'_>,
    quote_id: &str,
    expected: Option<i64>,
    command: Command,
) -> WriteResult<Saved> {
    let scoped = matches!(&command, Command::ScopedAccept { .. });
    let admitted = matches!(&command, Command::ApproveAdmitted { .. });
    if (scoped && ctx.actor.role != "buyer")
        || (admitted
            && (ctx.actor.identity != "service:crm-automation" || ctx.actor.role != "automation"))
        || (!scoped && !admitted && !can_mutate(ctx.actor))
    {
        return Err(rejected(
            "SALES_QUOTE_MUTATION_DENIED",
            ErrorCategory::Authorization,
        ));
    }
    if !id(quote_id) || !(8..=120).contains(&ctx.key.len()) {
        return Err(invalid("SALES_QUOTE_REQUEST_INVALID"));
    }
    if matches!(&command, Command::Accept { source, .. } if source.trim().eq_ignore_ascii_case("scoped_buyer"))
    {
        return Err(rejected(
            "SALES_BUYER_EVIDENCE_RESERVED",
            ErrorCategory::Authorization,
        ));
    }
    let bytes = serde_json::to_vec(&(&ctx.actor.identity, quote_id, expected, &command))
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let digest = format!("{:x}", Sha256::digest(bytes));
    if let Some(event) = prior(ctx).await.map_err(read_failed)? {
        return replay(event, &digest);
    }
    let now = now_nanos();
    let command = match command {
        Command::ScopedAccept {
            grant_id,
            grant_version,
            revision,
            terms_sha256,
        } => {
            let row = grants::buyer_quote(ctx.db, ctx.actor, &grant_id, grant_version, now)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| {
                    rejected("SALES_BUYER_GRANT_DENIED", ErrorCategory::Authorization)
                })?;
            let grant = row.grant().map_err(read_failed)?;
            if !row.can_decide(&grant)
                || grant.quote_id != quote_id
                || grant.quote_revision != revision
                || expected != Some(grant.quote_version)
                || row.terms_hash() != terms_sha256
            {
                return Err(conflict("SALES_BUYER_DECISION_CONFLICT"));
            }
            Command::Accept {
                source: "scoped_buyer".to_owned(),
                evidence_ref: grant_id,
                occurred_at: now,
            }
        }
        other => other,
    };
    let event_actor = match &command {
        Command::ApproveAdmitted { reviewer, .. } => reviewer.clone(),
        _ => ctx.actor.identity.clone(),
    };
    let next = match prepare(ctx, quote_id, expected, command, now).await {
        Ok(next) => next,
        Err(error) => {
            return match prior(ctx).await.map_err(read_failed)? {
                Some(event) => replay(event, &digest),
                None => Err(error),
            };
        }
    };
    let acceptance = next
        .acceptance
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let statement = bind(
        ctx.db,
        "INSERT INTO crm_sales_quote_events(tenant,quote_id,deal_id,version,revision,action,status,author,actor,expires_at_unix_nanos,occurred_at_unix_nanos,snapshot,source_quote_id,source_revision,rejection_reason,acceptance_evidence,idem_key,idem_digest,request_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM crm_sales_quote_events WHERE tenant=? AND quote_id=?),0)=CAST(? AS INTEGER) AND NOT EXISTS (SELECT 1 FROM crm_sales_quote_events WHERE tenant=? AND idem_key=?) AND (? NOT IN ('submit','approve','accept') OR NOT EXISTS (SELECT 1 FROM json_each(?, '$.calculation.lines') l WHERE NOT EXISTS (SELECT 1 FROM crm_catalog_item_records i WHERE i.tenant=? AND i.id=json_extract(l.value,'$.price.catalog_item_id') AND i.current_version_id=json_extract(l.value,'$.price.catalog_item_version_id') AND i.published_version_id=i.current_version_id) OR NOT EXISTS (SELECT 1 FROM crm_catalog_price_book_records b WHERE b.tenant=? AND b.id=json_extract(l.value,'$.price.price_book_id') AND b.current_version_id=json_extract(l.value,'$.price.price_book_version_id') AND b.published_version_id=b.current_version_id))) AND (?<>'accept' OR NOT EXISTS(SELECT 1 FROM crm_sales_buyer_declines WHERE tenant=? AND quote_id=? AND revision=CAST(? AS INTEGER))) AND (?<>'scoped_buyer' OR EXISTS(SELECT 1 FROM crm_sales_buyer_authority g WHERE g.tenant=? AND g.grant_id=? AND g.quote_id=? AND g.quote_revision=CAST(? AS INTEGER) AND g.quote_version=CAST(? AS INTEGER) AND g.subject=? AND g.action='accept_quote' AND g.expires_at>CAST(? AS INTEGER)))",
        &[
            text(&ctx.actor.tenant),
            text(quote_id),
            text(&next.revision.deal_id),
            number(next.version),
            number(next.revision.revision),
            text(next.action),
            text(status_name(next.status)),
            text(&next.revision.author),
            text(&event_actor),
            number(next.revision.expires_at_unix_nanos),
            number(now),
            text(&next.snapshot),
            opt(next.source.as_ref().map(|(id, _)| id.as_str())),
            next.source.as_ref().map(|(_, rev)| number(*rev)).unwrap_or(JsValue::NULL),
            opt(next.reason.as_deref()),
            opt(acceptance.as_deref()),
            text(ctx.key),
            text(&digest),
            text(ctx.request_id),
            text(&ctx.actor.tenant),
            text(quote_id),
            number(expected.unwrap_or(0)),
            text(&ctx.actor.tenant),
            text(ctx.key),
            text(next.action),
            text(&next.snapshot),
            text(&ctx.actor.tenant),
            text(&ctx.actor.tenant),
            text(next.action),
            text(&ctx.actor.tenant),
            text(quote_id),
            number(next.revision.revision),
            text(next.acceptance.as_ref().map(|a| a.source.as_str()).unwrap_or("")),
            text(&ctx.actor.tenant),
            text(next.acceptance.as_ref().map(|a| a.evidence_ref.as_str()).unwrap_or("")),
            text(quote_id),
            number(next.revision.revision),
            number(expected.unwrap_or(0)),
            text(&ctx.actor.identity),
            number(now),
        ],
    )
    .map_err(read_failed)?;
    let write = statement.run().await;
    match d1_write::confirm(
        write,
        prior(ctx),
        "SALES_QUOTE_VERSION_CONFLICT",
        UNCONFIRMED,
    )
    .await?
    {
        Confirmation::Replayed(event) => replay(event, &digest),
        Confirmation::Applied => {
            let event = prior(ctx)
                .await
                .map_err(read_failed)?
                .ok_or_else(|| uncertain(ReceiptUncertainty::NotFound))?;
            let mut saved = replay(event, &digest)?;
            saved.replayed = false;
            Ok(saved)
        }
    }
}

/// Resolve only a current submitted revision in the exact Account through
/// the original Sales owner. This read does not create an approval or a Task.
pub(super) async fn validate_automation_target(
    db: &D1Database,
    tenant: &str,
    target: &crm_activities::automation::ApproveQuoteAction,
) -> std::result::Result<String, connectrpc::ConnectError> {
    use connectrpc::ConnectError;
    target
        .validate()
        .map_err(|error| ConnectError::invalid_argument(error.code))?;
    let unavailable = |_| ConnectError::internal("SALES_QUOTE_OWNER_UNAVAILABLE");
    let stale = || ConnectError::failed_precondition("SALES_QUOTE_AUTOMATION_TARGET_STALE");
    let event = get(db, tenant, &target.quote_id, None)
        .await
        .map_err(unavailable)?
        .ok_or_else(stale)?;
    let revision = event.revision_snapshot().map_err(unavailable)?;
    let deal = sales_deals::load(db, tenant, &event.deal_id)
        .await
        .map_err(unavailable)?
        .ok_or_else(stale)?;
    if event.version != target.quote_version
        || event.revision != target.quote_revision
        || event.status != QuoteStatus::Submitted
        || revision.expires_at_unix_nanos <= now_nanos()
        || deal
            .account()
            .is_none_or(|account| account.resource_id != target.account_id)
    {
        return Err(stale());
    }
    Ok(event.author)
}

/// The executor stays a service, not an impersonated signed human. The
/// commercial event records the actual independent human vote; the reserved
/// effect key and request trace bind it to the original Approval/admission.
/// D1 repeats the entire authority and exact revision fence at insertion.
pub(super) async fn approve_automation(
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
        approve_quote: crm_activities::automation::ApproveQuoteAction,
    }
    #[derive(Deserialize)]
    struct Review {
        reviewer: String,
    }
    #[derive(Deserialize)]
    struct Receipt {
        original_request_id: String,
    }
    let denied = || {
        rejected(
            "SALES_QUOTE_AUTOMATION_EFFECT_FENCE",
            ErrorCategory::Authorization,
        )
    };
    let pinned = bind(
        db,
        "SELECT intent_json FROM crm_activity_automation_action_intents WHERE tenant=? AND effect_key=? AND action_kind='approve_quote' AND capability_version=2",
        &[text(tenant), text(key)],
    )
    .map_err(read_failed)?
    .first::<Pinned>(None)
    .await
    .map_err(read_failed)?
    .ok_or_else(denied)?;
    let intent: Intent = serde_json::from_str(&pinned.intent_json)
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
    let target = intent.approve_quote;
    target.validate().map_err(domain)?;
    if target.quote_id != intent.resource_id
        || target.quote_version != intent.expected_resource_version
        || target.account_id != intent.account_id
    {
        return Err(denied());
    }
    let executor = Actor {
        tenant: tenant.to_owned(),
        identity: "service:crm-automation".into(),
        role: "automation".into(),
        scope_grant_id: None,
    };
    let ctx = Context {
        db,
        actor: &executor,
        key,
        request_id,
    };
    // A committed original event remains recoverable after cancellation,
    // rule replacement, expiry or membership revocation. No fresh authority
    // is inferred from this readback.
    if let Some(event) = prior(&ctx).await.map_err(read_failed)? {
        let receipt = bind(
            db,
            "SELECT original_request_id FROM crm_activity_automation_owner_receipts WHERE tenant=? AND key=? AND resource_id=? AND resource_version=CAST(? AS INTEGER)",
            &[text(tenant), text(key), text(&target.quote_id), number(target.quote_version + 1)],
        )
        .map_err(read_failed)?
        .first::<Receipt>(None)
        .await
        .map_err(read_failed)?
        .ok_or_else(denied)?;
        if receipt.original_request_id != event.request_id {
            return Err(denied());
        }
        let command = Command::ApproveAdmitted {
            reviewer: event.actor.clone(),
            revision: target.quote_revision,
        };
        let bytes = serde_json::to_vec(&(
            &executor.identity,
            &target.quote_id,
            Some(target.quote_version),
            &command,
        ))
        .map_err(|_| uncertain(ReceiptUncertainty::DecodeFailed))?;
        return replay(event, &format!("{:x}", Sha256::digest(bytes)));
    }
    let review = bind(
        db,
        "SELECT reviewer FROM crm_sales_quote_automation_review_authority WHERE tenant=? AND effect_key=? AND request_id=?",
        &[text(tenant), text(key), text(request_id)],
    )
    .map_err(read_failed)?
    .first::<Review>(None)
    .await
    .map_err(read_failed)?
    .ok_or_else(denied)?;
    mutate(
        &ctx,
        &target.quote_id,
        Some(target.quote_version),
        Command::ApproveAdmitted {
            reviewer: review.reviewer,
            revision: target.quote_revision,
        },
    )
    .await
}
