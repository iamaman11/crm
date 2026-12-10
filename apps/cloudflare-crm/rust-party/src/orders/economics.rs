//! Read-only Orders reporting over one SQLite statement. No new business
//! owner, mutable aggregate, financial recognition or provider effects.
use super::{bind, text};
use connectrpc::ConnectError;
use crm_connect_contracts::proto::crm::orders::v2 as wire;
use crm_customer_data_operations::{
    CanonicalCsvCell, PARTY_EXPORT_CSV_MEDIA_TYPE, encode_typed_csv_record, party_export_hex,
    party_export_sha256,
};
use crm_orders::{
    Order, OrderStatus, economics::EconomicsAmounts,
    financial_reconciliation::FinancialReconciliation, refund_intents::RefundIntent,
    settlement::Settlement,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use wasm_bindgen::JsValue;
use worker::D1Database;

const MAX_ORDERS: usize = 256;
const MAX_ENTRIES: usize = 2048;
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
struct Entry {
    order_id: String,
    kind: i64,
    source_id: String,
    state: Option<String>,
}

struct Row {
    order: Order,
    amounts: EconomicsAmounts,
    settlement_version: Option<i64>,
    returns: Vec<wire::OrderEconomicsReference>,
    financial: Vec<wire::OrderEconomicsReference>,
}

fn invalid() -> ConnectError {
    ConnectError::internal("ORDER_ECONOMICS_SOURCE_INVALID")
}

fn capacity() -> ConnectError {
    ConnectError::resource_exhausted("ORDER_ECONOMICS_CAPACITY")
}

fn decode<T: serde::de::DeserializeOwned>(state: &str) -> Result<T, ConnectError> {
    serde_json::from_str(state).map_err(|_| invalid())
}

fn amounts(value: EconomicsAmounts) -> wire::OrderEconomicsAmounts {
    wire::OrderEconomicsAmounts {
        currency_code: value.currency,
        order_count: value.order_count,
        cancelled_count: value.cancelled_count,
        active_order_value_minor_units: value.active_value.to_string(),
        cancelled_order_value_minor_units: value.cancelled_value.to_string(),
        discount_minor_units: value.discount.to_string(),
        known_cost_minor_units: value.known_cost.to_string(),
        known_margin_minor_units: value.known_margin.to_string(),
        unknown_cost_order_count: value.unknown_cost_count,
        return_intent_minor_units: value.return_intent.to_string(),
        refund_intent_minor_units: value.refund_intent.to_string(),
        recorded_receipt_minor_units: value.recorded_receipt.to_string(),
        recorded_refund_minor_units: value.recorded_refund.to_string(),
        settlement_evidence_order_count: value.settlement_count,
        settlement_currency_mismatch_count: value.currency_mismatch_count,
        requested_financial_count: value.financial_requested,
        unknown_financial_count: value.financial_unknown,
        source_reported_financial_count: value.financial_reported,
        void_financial_count: value.financial_void,
        ..Default::default()
    }
}

fn row_wire(value: Row) -> wire::OrderEconomicsRow {
    let order = value.order;
    use wire::OrderStatus as W;
    wire::OrderEconomicsRow {
        order_id: order.order_id,
        account_id: order.account_id.unwrap_or_default(),
        order_version: order.version,
        quote_id: order.quote.quote.quote_id,
        quote_revision: order.quote.quote.revision,
        status: match order.status {
            OrderStatus::Confirmed => W::ORDER_STATUS_CONFIRMED,
            OrderStatus::FulfillmentPending => W::ORDER_STATUS_FULFILLMENT_PENDING,
            OrderStatus::Fulfilled => W::ORDER_STATUS_FULFILLED,
            OrderStatus::CancellationPending => W::ORDER_STATUS_CANCELLATION_PENDING,
            OrderStatus::Cancelled => W::ORDER_STATUS_CANCELLED,
        }
        .into(),
        created_at_unix_nanos: order.created_at_unix_nanos,
        amounts: Some(amounts(value.amounts)).into(),
        settlement_version: value.settlement_version,
        return_sources: value.returns,
        financial_sources: value.financial,
        ..Default::default()
    }
}

fn reference(id: String, version: i64) -> wire::OrderEconomicsReference {
    wire::OrderEconomicsReference {
        resource_id: id,
        version,
        ..Default::default()
    }
}

pub(crate) async fn read(
    db: &D1Database,
    tenant: &str,
    account: Option<&str>,
    filter: &wire::OrderEconomicsFilter,
    after: &str,
    size: usize,
) -> Result<(wire::OrderEconomicsReport, Option<String>), ConnectError> {
    if filter.start_unix_nanos < 0
        || filter.end_exclusive_unix_nanos <= filter.start_unix_nanos
        || (!after.is_empty() && filter.source_fingerprint.is_none())
        || filter.source_fingerprint.as_ref().is_some_and(|s| {
            s.len() != 64
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    {
        return Err(ConnectError::invalid_argument(
            "ORDER_ECONOMICS_FILTER_INVALID",
        ));
    }
    // Static variants retain the account/tenant time index. Source
    // projections are bounded separately, with an explicit overflow probe.
    let account_filter = if account.is_some() {
        " AND account_id=?4"
    } else {
        ""
    };
    let sql = format!(
        "WITH selected AS MATERIALIZED (SELECT tenant,order_id,snapshot FROM crm_order_records WHERE tenant=?1 AND created_at_unix_nanos>=CAST(?2 AS INTEGER) AND created_at_unix_nanos<CAST(?3 AS INTEGER){account_filter} ORDER BY created_at_unix_nanos,order_id LIMIT 257), returns AS MATERIALIZED (SELECT i.order_id,i.intent_id source_id,i.state FROM crm_order_return_intent_heads i JOIN selected o ON o.tenant=i.tenant AND o.order_id=i.order_id LIMIT 2049), financial AS MATERIALIZED (SELECT f.order_id,f.reconciliation_id source_id,f.state FROM crm_order_financial_reconciliation_heads f JOIN selected o ON o.tenant=f.tenant AND o.order_id=f.order_id LIMIT 2049), entries AS (SELECT order_id,0 kind,order_id source_id,snapshot state FROM selected UNION ALL SELECT o.order_id,1,o.order_id,(SELECT s.state FROM crm_order_settlement_events s WHERE s.tenant=o.tenant AND s.order_id=o.order_id ORDER BY version DESC LIMIT 1) FROM selected o UNION ALL SELECT order_id,2,source_id,state FROM returns UNION ALL SELECT order_id,3,source_id,state FROM financial) SELECT order_id,kind,source_id,CASE WHEN length(CAST(state AS BLOB))<=65536 THEN state END state FROM entries WHERE state IS NOT NULL ORDER BY order_id,kind,source_id LIMIT 2049"
    );
    let mut args = vec![
        text(tenant),
        text(&filter.start_unix_nanos.to_string()),
        text(&filter.end_exclusive_unix_nanos.to_string()),
    ];
    if let Some(account) = account {
        args.push(JsValue::from_str(account));
    }
    let entries = bind(db, &sql, &args)
        .map_err(|_| invalid())?
        .all()
        .await
        .map_err(|_| invalid())?
        .results::<Entry>()
        .map_err(|_| invalid())?;
    if entries.len() > MAX_ENTRIES {
        return Err(capacity());
    }
    let mut hash = Sha256::new();
    hash.update(
        serde_json::to_vec(&(
            tenant,
            account,
            filter.start_unix_nanos,
            filter.end_exclusive_unix_nanos,
        ))
        .map_err(|_| invalid())?,
    );
    let mut bytes = 0usize;
    let mut rows: BTreeMap<String, Row> = BTreeMap::new();
    for entry in entries {
        let state = entry.state.ok_or_else(capacity)?;
        bytes = bytes.checked_add(state.len()).ok_or_else(capacity)?;
        if bytes > MAX_BYTES {
            return Err(capacity());
        }
        hash.update(
            serde_json::to_vec(&(&entry.order_id, entry.kind, &entry.source_id, &state))
                .map_err(|_| invalid())?,
        );
        if entry.kind == 0 {
            if rows.len() >= MAX_ORDERS {
                return Err(capacity());
            }
            let order: Order = decode(&state)?;
            if order.order_id != entry.order_id
                || order.order_id != entry.source_id
                || account.is_some_and(|a| order.account_id.as_deref() != Some(a))
                || order.created_at_unix_nanos < filter.start_unix_nanos
                || order.created_at_unix_nanos >= filter.end_exclusive_unix_nanos
            {
                return Err(invalid());
            }
            let amounts = EconomicsAmounts::from_order(&order).map_err(|_| invalid())?;
            if rows
                .insert(
                    entry.order_id,
                    Row {
                        order,
                        amounts,
                        settlement_version: None,
                        returns: Vec::new(),
                        financial: Vec::new(),
                    },
                )
                .is_some()
            {
                return Err(invalid());
            }
            continue;
        }
        let row = rows.get_mut(&entry.order_id).ok_or_else(invalid)?;
        match entry.kind {
            1 => {
                let value: Settlement = decode(&state)?;
                if value.order_id != entry.order_id || value.order_version > row.order.version {
                    return Err(invalid());
                }
                row.amounts
                    .observe_settlement(&value)
                    .map_err(|_| invalid())?;
                row.settlement_version = Some(value.version);
            }
            2 => {
                let value: RefundIntent = decode(&state)?;
                if value.order_id != entry.order_id || value.intent_id != entry.source_id {
                    return Err(invalid());
                }
                row.amounts.observe_intent(&value).map_err(|_| invalid())?;
                row.returns.push(reference(value.intent_id, value.version));
            }
            3 => {
                let value: FinancialReconciliation = decode(&state)?;
                if value.order_id != entry.order_id
                    || value.reconciliation_id != entry.source_id
                    || value.quote_id != row.order.quote.quote.quote_id
                    || value.quote_revision != row.order.quote.quote.revision
                {
                    return Err(invalid());
                }
                row.amounts
                    .observe_financial(&value)
                    .map_err(|_| invalid())?;
                row.financial
                    .push(reference(value.reconciliation_id, value.version));
            }
            _ => return Err(invalid()),
        }
    }
    let fingerprint = format!("{:x}", hash.finalize());
    if filter
        .source_fingerprint
        .as_ref()
        .is_some_and(|s| s != &fingerprint)
    {
        return Err(ConnectError::aborted("ORDER_ECONOMICS_SOURCE_CHANGED"));
    }
    let mut currencies: BTreeMap<String, EconomicsAmounts> = BTreeMap::new();
    for row in rows.values() {
        let total = currencies
            .entry(row.amounts.currency.clone())
            .or_insert_with(|| EconomicsAmounts {
                currency: row.amounts.currency.clone(),
                ..Default::default()
            });
        total.add(&row.amounts).map_err(|_| invalid())?;
    }
    let mut page: Vec<_> = rows
        .into_values()
        .filter(|row| row.order.order_id.as_str() > after)
        .take(size + 1)
        .collect();
    let next = if page.len() > size {
        page.pop();
        page.last().map(|row| row.order.order_id.clone())
    } else {
        None
    };
    Ok((
        wire::OrderEconomicsReport {
            start_unix_nanos: filter.start_unix_nanos,
            end_exclusive_unix_nanos: filter.end_exclusive_unix_nanos,
            source_fingerprint: fingerprint,
            currencies: currencies.into_values().map(amounts).collect(),
            rows: page.into_iter().map(row_wire).collect(),
            read_completed_at_unix_nanos: crate::now_nanos(),
            formula_version: 1,
            ..Default::default()
        },
        next,
    ))
}

const EXPORT_SPEC: &str = "order-economics-csv/v1";
const MAX_EXPORT_BYTES: usize = 2 * 1024 * 1024;

struct Csv {
    bytes: Vec<u8>,
    rows: u32,
}

impl Csv {
    fn field(
        &mut self,
        section: &str,
        record: &str,
        field: &str,
        value: CanonicalCsvCell<'_>,
    ) -> Result<(), ConnectError> {
        let encoded = encode_typed_csv_record(&[
            CanonicalCsvCell::Text(section),
            CanonicalCsvCell::Text(record),
            CanonicalCsvCell::Text(field),
            value,
        ])
        .ok_or_else(invalid)?;
        if self.bytes.len().saturating_add(encoded.len()) > MAX_EXPORT_BYTES {
            return Err(capacity());
        }
        self.bytes.extend_from_slice(&encoded);
        self.rows += 1;
        Ok(())
    }

    fn text(
        &mut self,
        section: &str,
        record: &str,
        field: &str,
        value: &str,
    ) -> Result<(), ConnectError> {
        self.field(section, record, field, CanonicalCsvCell::Text(value))
    }

    fn integer(
        &mut self,
        section: &str,
        record: &str,
        field: &str,
        value: impl ToString,
    ) -> Result<(), ConnectError> {
        self.field(
            section,
            record,
            field,
            CanonicalCsvCell::Integer(&value.to_string()),
        )
    }

    fn amounts(
        &mut self,
        section: &str,
        record: &str,
        value: &wire::OrderEconomicsAmounts,
    ) -> Result<(), ConnectError> {
        self.text(section, record, "currency_code", &value.currency_code)?;
        for (field, number) in [
            ("order_count", value.order_count.to_string()),
            ("cancelled_count", value.cancelled_count.to_string()),
            (
                "active_order_value_minor_units",
                value.active_order_value_minor_units.clone(),
            ),
            (
                "cancelled_order_value_minor_units",
                value.cancelled_order_value_minor_units.clone(),
            ),
            ("discount_minor_units", value.discount_minor_units.clone()),
            (
                "known_cost_minor_units",
                value.known_cost_minor_units.clone(),
            ),
            (
                "known_margin_minor_units",
                value.known_margin_minor_units.clone(),
            ),
            (
                "unknown_cost_order_count",
                value.unknown_cost_order_count.to_string(),
            ),
            (
                "return_intent_minor_units",
                value.return_intent_minor_units.clone(),
            ),
            (
                "refund_intent_minor_units",
                value.refund_intent_minor_units.clone(),
            ),
            (
                "recorded_receipt_minor_units",
                value.recorded_receipt_minor_units.clone(),
            ),
            (
                "recorded_refund_minor_units",
                value.recorded_refund_minor_units.clone(),
            ),
            (
                "settlement_evidence_order_count",
                value.settlement_evidence_order_count.to_string(),
            ),
            (
                "settlement_currency_mismatch_count",
                value.settlement_currency_mismatch_count.to_string(),
            ),
            (
                "requested_financial_count",
                value.requested_financial_count.to_string(),
            ),
            (
                "unknown_financial_count",
                value.unknown_financial_count.to_string(),
            ),
            (
                "source_reported_financial_count",
                value.source_reported_financial_count.to_string(),
            ),
            (
                "void_financial_count",
                value.void_financial_count.to_string(),
            ),
        ] {
            self.integer(section, record, field, number)?;
        }
        for (field, evidence) in [
            (
                "confirmed_receipt_minor_units",
                value.confirmed_receipt_minor_units.as_deref(),
            ),
            (
                "confirmed_refund_minor_units",
                value.confirmed_refund_minor_units.as_deref(),
            ),
            (
                "recognized_revenue_minor_units",
                value.recognized_revenue_minor_units.as_deref(),
            ),
        ] {
            if let Some(number) = evidence {
                self.integer(section, record, field, number)?;
            } else {
                self.text(section, record, field, "unknown")?;
            }
        }
        Ok(())
    }
}

pub(crate) async fn export(
    db: &D1Database,
    tenant: &str,
    account: Option<&str>,
    filter: &wire::OrderEconomicsFilter,
) -> Result<wire::ExportOrderEconomicsResponse, ConnectError> {
    if filter.source_fingerprint.is_none() {
        return Err(ConnectError::invalid_argument(
            "ORDER_ECONOMICS_FINGERPRINT_REQUIRED",
        ));
    }
    let (report, next) = read(db, tenant, account, filter, "", MAX_ORDERS).await?;
    if next.is_some() {
        return Err(capacity());
    }
    let mut csv = Csv {
        bytes: Vec::new(),
        rows: 0,
    };
    csv.text("section", "record_id", "field", "value")?;
    csv.rows = 0;
    csv.text("metadata", "", "specification_version", EXPORT_SPEC)?;
    csv.text(
        "metadata",
        "",
        "source_fingerprint",
        &report.source_fingerprint,
    )?;
    csv.text("metadata", "", "account_id", account.unwrap_or(""))?;
    csv.text("metadata", "", "money_unit", "currency_minor_units")?;
    csv.text("metadata", "", "scope", "current_orders_by_creation_period")?;
    csv.text("metadata", "", "external_financial_confirmation", "unknown")?;
    csv.integer("metadata", "", "formula_version", report.formula_version)?;
    csv.integer("metadata", "", "start_unix_nanos", report.start_unix_nanos)?;
    csv.integer(
        "metadata",
        "",
        "end_exclusive_unix_nanos",
        report.end_exclusive_unix_nanos,
    )?;
    csv.integer("metadata", "", "order_count", report.rows.len())?;
    for currency in &report.currencies {
        csv.amounts("currency_total", &currency.currency_code, currency)?;
    }
    for row in &report.rows {
        let id = row.order_id.as_str();
        csv.text("order", id, "account_id", &row.account_id)?;
        csv.integer("order", id, "order_version", row.order_version)?;
        csv.text("order", id, "quote_id", &row.quote_id)?;
        csv.integer("order", id, "quote_revision", row.quote_revision)?;
        csv.integer(
            "order",
            id,
            "created_at_unix_nanos",
            row.created_at_unix_nanos,
        )?;
        use wire::OrderStatus as Status;
        let status = match row.status {
            buffa::EnumValue::Known(Status::ORDER_STATUS_CONFIRMED) => "confirmed",
            buffa::EnumValue::Known(Status::ORDER_STATUS_FULFILLMENT_PENDING) => {
                "fulfillment_pending"
            }
            buffa::EnumValue::Known(Status::ORDER_STATUS_FULFILLED) => "fulfilled",
            buffa::EnumValue::Known(Status::ORDER_STATUS_CANCELLATION_PENDING) => {
                "cancellation_pending"
            }
            buffa::EnumValue::Known(Status::ORDER_STATUS_CANCELLED) => "cancelled",
            _ => return Err(invalid()),
        };
        csv.text("order", id, "status", status)?;
        csv.amounts("order", id, row.amounts.as_option().ok_or_else(invalid)?)?;
        if let Some(version) = row.settlement_version {
            csv.integer("order", id, "settlement_version", version)?;
        }
        for (section, references) in [
            ("return_source", &row.return_sources),
            ("financial_source", &row.financial_sources),
        ] {
            for source in references {
                csv.text(section, &source.resource_id, "order_id", id)?;
                csv.integer(section, &source.resource_id, "version", source.version)?;
            }
        }
    }
    Ok(wire::ExportOrderEconomicsResponse {
        csv_sha256_hex: party_export_hex(&party_export_sha256(&csv.bytes)),
        csv: csv.bytes,
        specification_version: EXPORT_SPEC.to_owned(),
        filename: "crm-order-economics.csv".to_owned(),
        media_type: PARTY_EXPORT_CSV_MEDIA_TYPE.to_owned(),
        row_count: csv.rows,
        source_fingerprint: report.source_fingerprint,
        ..Default::default()
    })
}
