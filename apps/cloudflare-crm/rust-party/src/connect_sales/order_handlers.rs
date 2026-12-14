//! Binary Connect projection for the independent Orders owner.
use super::sales_quote_handlers::configuration_wire;
use super::*;
use crate::{accounts, diagnostics, now_nanos, orders as owner, sales_quotes};
use crm_orders::financial_reconciliation::{
    FinancialAction, FinancialDirection, FinancialEvidenceOrigin, FinancialObservationInput,
    FinancialObservationStatus, FinancialReconciliation, FinancialRequest, FinancialSourceSystem,
    FinancialStatus,
};
use crm_orders::settlement::{
    Settlement, SettlementAction, SettlementCommand, SettlementDirection, SettlementFact,
    SettlementMatch, SettlementSource,
};
use crm_orders::{OperationKind, OperationOutcome, OperationStatus, Order, OrderStatus};
use crm_sales::quotes::{
    QuoteCalculation, QuoteCharge, QuoteChargeKind as DomainQuoteChargeKind,
    QuoteChargeSourceKind as DomainQuoteChargeSourceKind,
};
use proto::crm::orders::v2 as wire;

#[derive(Clone)]
pub(super) struct OrdersV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for OrdersV2Service {
    const OWNER: &'static str = crm_orders::MODULE_ID;
}

fn id(raw: &str) -> std::result::Result<(), ConnectError> {
    if raw != raw.trim()
        || raw.contains('/')
        || crm_module_sdk::RecordId::try_new(raw.to_owned()).is_err()
    {
        return Err(ConnectError::invalid_argument("ORDERS_ID_INVALID"));
    }
    Ok(())
}
fn required_time(value: Option<&Timestamp>) -> std::result::Result<i64, ConnectError> {
    ContactPointV2Service::nanos(
        value.ok_or_else(|| ConnectError::invalid_argument("ORDERS_TIME_REQUIRED"))?,
    )
}
fn page(input: Option<&core_v2::PageRequest>) -> std::result::Result<(&str, usize), ConnectError> {
    let size = input.map(|p| p.page_size).filter(|n| *n > 0).unwrap_or(25);
    if size > 100 {
        return Err(ConnectError::invalid_argument("page_size exceeds 100"));
    }
    Ok((
        input.map(|p| p.page_token.as_str()).unwrap_or_default(),
        size as usize,
    ))
}
fn page_info(next: Option<String>) -> core_v2::PageInfo {
    core_v2::PageInfo {
        next_page_token: next.unwrap_or_default(),
        ..Default::default()
    }
}
fn money(value: &str, currency: &str) -> std::result::Result<core_v2::ExactMoney, ConnectError> {
    Ok(core_v2::ExactMoney {
        minor_units: value
            .parse()
            .map_err(|_| ConnectError::internal("ORDERS_MONEY_CORRUPT"))?,
        currency_code: currency.into(),
        ..Default::default()
    })
}
fn instant(value: i64) -> Timestamp {
    ContactPointV2Service::timestamp(value)
}

fn quote_charge_total(charges: &[QuoteCharge]) -> std::result::Result<i64, ConnectError> {
    let total = charges.iter().try_fold(0i128, |total, charge| {
        let amount = charge
            .amount_minor
            .parse::<i64>()
            .map_err(|_| ConnectError::internal("ORDERS_QUOTE_CHARGE_CORRUPT"))?;
        total
            .checked_add(i128::from(amount))
            .ok_or_else(|| ConnectError::internal("ORDERS_QUOTE_CHARGE_OVERFLOW"))
    })?;
    i64::try_from(total).map_err(|_| ConnectError::internal("ORDERS_QUOTE_CHARGE_OVERFLOW"))
}

fn quote_charge_wire(
    value: &QuoteCharge,
) -> std::result::Result<sale_wire::QuoteChargeSnapshot, ConnectError> {
    Ok(sale_wire::QuoteChargeSnapshot {
        charge_id: value.charge_id.clone(),
        label: value.label.clone(),
        kind: match value.kind {
            DomainQuoteChargeKind::Tax => sale_wire::QuoteChargeKind::QUOTE_CHARGE_KIND_TAX,
            DomainQuoteChargeKind::Fee => sale_wire::QuoteChargeKind::QUOTE_CHARGE_KIND_FEE,
        }
        .into(),
        amount: Some(money(&value.amount_minor, &value.currency_code)?).into(),
        source_kind: match value.source_kind {
            DomainQuoteChargeSourceKind::GovernedInput => {
                sale_wire::QuoteChargeSourceKind::QUOTE_CHARGE_SOURCE_KIND_GOVERNED_INPUT
            }
            DomainQuoteChargeSourceKind::SourceBackedResult => {
                sale_wire::QuoteChargeSourceKind::QUOTE_CHARGE_SOURCE_KIND_SOURCE_BACKED_RESULT
            }
        }
        .into(),
        source_reference: value.source_reference.clone(),
        source_version: value.source_version,
        evidence_ref: value.evidence_ref.clone(),
        rounding_policy: value.rounding_policy.clone(),
        ..Default::default()
    })
}

fn calculation(
    value: &QuoteCalculation,
) -> std::result::Result<sale_wire::QuoteCalculation, ConnectError> {
    let currency = &value.currency_code;
    let lines = value
        .lines
        .iter()
        .map(|line| {
            let p = &line.price;
            let configuration = p.configuration.as_ref().map(configuration_wire);
            let charge_amount = quote_charge_total(&line.charges)?;
            let line_net = line
                .net_minor
                .parse::<i64>()
                .map_err(|_| ConnectError::internal("ORDERS_MONEY_CORRUPT"))?;
            let total_amount = line_net
                .checked_add(charge_amount)
                .ok_or_else(|| ConnectError::internal("ORDERS_MONEY_OVERFLOW"))?;
            let charges = line
                .charges
                .iter()
                .map(quote_charge_wire)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
            Ok(sale_wire::QuoteLineSnapshot {
                catalog_item_id: p.catalog_item_id.clone(),
                catalog_item_version_id: p.catalog_item_version_id.clone(),
                catalog_item_version_number: p.catalog_item_version_number,
                item_kind: p.item_kind.clone(),
                item_name: p.item_name.clone(),
                unit: p.unit.clone(),
                price_book_id: p.price_book_id.clone(),
                price_book_version_id: p.price_book_version_id.clone(),
                price_book_version_number: p.price_book_version_number,
                price_entry_id: p.price_entry_id.clone(),
                quantity: crm_catalog::format_quantity(p.quantity_micros as u64),
                unit_amount: Some(money(&p.unit_minor, currency)?).into(),
                gross_amount: Some(money(&p.resolved_total_minor, currency)?).into(),
                discount_bps: line.discount_bps,
                discount_amount: Some(money(&line.discount_minor, currency)?).into(),
                net_amount: Some(money(&line.net_minor, currency)?).into(),
                effective_at: Some(instant(p.effective_at_unix_nanos)).into(),
                effective_from: Some(instant(p.effective_from_unix_nanos)).into(),
                effective_to: p.effective_to_unix_nanos.map(instant).into(),
                customer_account_id: p.customer_account_id.clone(),
                segment_id: p.segment_id.clone(),
                channel_id: p.channel_id.clone(),
                match_explanation: p.match_explanation.clone(),
                promotion: p
                    .promotion
                    .as_ref()
                    .map(|value| proto::crm::contracts::v2::PromotionReference {
                        source_reference: value.source_reference.clone(),
                        source_version: value.source_version,
                        ..Default::default()
                    })
                    .into(),
                configuration: configuration.into(),
                charges,
                charge_amount: Some(money(&charge_amount.to_string(), currency)?).into(),
                total_amount: Some(money(&total_amount.to_string(), currency)?).into(),
                ..Default::default()
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    Ok(sale_wire::QuoteCalculation {
        currency_code: value.currency_code.clone(),
        currency_precision: value.currency_precision,
        rounding: value.rounding.clone(),
        taxes_included: value.taxes_included,
        approval_policy_version: value.policy.version,
        review_above_bps: value.policy.review_above_bps,
        maximum_discount_bps: value.policy.maximum_discount_bps,
        review_required: value.review_required,
        gross_amount: Some(money(&value.gross_minor, currency)?).into(),
        discount_amount: Some(money(&value.discount_minor, currency)?).into(),
        net_amount: Some(money(&value.net_minor, currency)?).into(),
        charges_amount: Some(money(&value.charges_minor, currency)?).into(),
        tax_amount: Some(money(&value.tax_minor, currency)?).into(),
        fee_amount: Some(money(&value.fee_minor, currency)?).into(),
        lines,
        ..Default::default()
    })
}
fn status(value: OrderStatus) -> wire::OrderStatus {
    match value {
        OrderStatus::Confirmed => wire::OrderStatus::ORDER_STATUS_CONFIRMED,
        OrderStatus::FulfillmentPending => wire::OrderStatus::ORDER_STATUS_FULFILLMENT_PENDING,
        OrderStatus::Fulfilled => wire::OrderStatus::ORDER_STATUS_FULFILLED,
        OrderStatus::CancellationPending => wire::OrderStatus::ORDER_STATUS_CANCELLATION_PENDING,
        OrderStatus::Cancelled => wire::OrderStatus::ORDER_STATUS_CANCELLED,
    }
}
fn operation_kind(value: OperationKind) -> wire::OrderOperationKind {
    match value {
        OperationKind::Fulfillment => wire::OrderOperationKind::ORDER_OPERATION_KIND_FULFILLMENT,
        OperationKind::Cancellation => wire::OrderOperationKind::ORDER_OPERATION_KIND_CANCELLATION,
    }
}
fn operation_status(value: OperationStatus) -> wire::OrderOperationStatus {
    match value {
        OperationStatus::Requested => wire::OrderOperationStatus::ORDER_OPERATION_STATUS_REQUESTED,
        OperationStatus::Acknowledged => {
            wire::OrderOperationStatus::ORDER_OPERATION_STATUS_ACKNOWLEDGED
        }
        OperationStatus::Rejected => wire::OrderOperationStatus::ORDER_OPERATION_STATUS_REJECTED,
    }
}
fn operation_outcome(value: Option<OperationOutcome>) -> wire::OrderOperationOutcome {
    match value {
        Some(OperationOutcome::Accepted) => {
            wire::OrderOperationOutcome::ORDER_OPERATION_OUTCOME_ACCEPTED
        }
        Some(OperationOutcome::Rejected) => {
            wire::OrderOperationOutcome::ORDER_OPERATION_OUTCOME_REJECTED
        }
        None => wire::OrderOperationOutcome::ORDER_OPERATION_OUTCOME_UNSPECIFIED,
    }
}
fn order_wire(value: &Order) -> std::result::Result<wire::Order, ConnectError> {
    let quote = &value.quote;
    let evidence = &quote.acceptance;
    let operations = value
        .operations
        .iter()
        .map(|op| wire::OrderOperation {
            operation_id: op.operation_id.clone(),
            kind: operation_kind(op.kind).into(),
            status: operation_status(op.status).into(),
            requested_by: op.requested_by.clone(),
            requested_at: Some(instant(op.requested_at_unix_nanos)).into(),
            outcome: operation_outcome(op.outcome).into(),
            outcome_source: op.outcome_source.clone(),
            outcome_reference: op.outcome_reference.clone(),
            outcome_by: op.outcome_by.clone(),
            outcome_at: op.outcome_at_unix_nanos.map(instant).into(),
            outcome_request_id: op.outcome_request_id.clone(),
            ..Default::default()
        })
        .collect();
    Ok(wire::Order {
        order_id: value.order_id.clone(),
        account_id: value.account_id.clone().unwrap_or_default(),
        quote_id: quote.quote.quote_id.clone(),
        quote_revision: quote.quote.revision,
        quote_accepted_event_version: quote.accepted_event_version,
        deal_id: quote.quote.deal_id.clone(),
        status: status(value.status).into(),
        version: value.version,
        customer_reference: value.customer_reference.clone(),
        requested_delivery_at: value.requested_delivery_at_unix_nanos.map(instant).into(),
        change_reason: value.change_reason.clone(),
        cancellation_reason: value.cancellation_reason.clone(),
        operations,
        created_at: Some(instant(value.created_at_unix_nanos)).into(),
        updated_at: Some(instant(value.updated_at_unix_nanos)).into(),
        quote_calculation: Some(calculation(&quote.quote.calculation)?).into(),
        quote_acceptance: Some(sale_wire::QuoteAcceptanceEvidence {
            source: evidence.source.clone(),
            evidence_ref: evidence.evidence_ref.clone(),
            occurred_at: Some(instant(evidence.occurred_at_unix_nanos)).into(),
            recorded_by: evidence.recorded_by.clone(),
            ..Default::default()
        })
        .into(),
        accepted_quote_request_id: quote.accepted_request_id.clone(),
        ..Default::default()
    })
}
fn outcome(
    value: buffa::EnumValue<wire::OrderOperationOutcome>,
) -> std::result::Result<OperationOutcome, ConnectError> {
    match value {
        buffa::EnumValue::Known(wire::OrderOperationOutcome::ORDER_OPERATION_OUTCOME_ACCEPTED) => {
            Ok(OperationOutcome::Accepted)
        }
        buffa::EnumValue::Known(wire::OrderOperationOutcome::ORDER_OPERATION_OUTCOME_REJECTED) => {
            Ok(OperationOutcome::Rejected)
        }
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_OPERATION_OUTCOME_INVALID",
        )),
    }
}
fn saved(
    value: owner::Saved,
    request_id: &str,
) -> std::result::Result<(wire::Order, core_v2::MutationReceipt), ConnectError> {
    let version = value.order.version;
    let receipt = core_v2::MutationReceipt {
        request_id: request_id.into(),
        resource_version: version,
        replayed: value.replayed,
        original_request_id: value.original_request_id,
        ..Default::default()
    };
    Ok((order_wire(&value.order)?, receipt))
}
fn settlement_source(
    value: buffa::EnumValue<wire::OrderSettlementSource>,
) -> std::result::Result<SettlementSource, ConnectError> {
    use wire::OrderSettlementSource::*;
    match value {
        buffa::EnumValue::Known(ORDER_SETTLEMENT_SOURCE_BANK_STATEMENT) => {
            Ok(SettlementSource::BankStatement)
        }
        buffa::EnumValue::Known(ORDER_SETTLEMENT_SOURCE_ERP_EXPORT) => {
            Ok(SettlementSource::ErpExport)
        }
        buffa::EnumValue::Known(ORDER_SETTLEMENT_SOURCE_OTHER_EXTERNAL_RECORD) => {
            Ok(SettlementSource::OtherExternalRecord)
        }
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_SETTLEMENT_SOURCE_INVALID",
        )),
    }
}

fn settlement_action(
    value: buffa::EnumValue<wire::OrderSettlementAction>,
) -> std::result::Result<SettlementAction, ConnectError> {
    use wire::OrderSettlementAction::*;
    match value {
        buffa::EnumValue::Known(ORDER_SETTLEMENT_ACTION_RECORD) => Ok(SettlementAction::Record),
        buffa::EnumValue::Known(ORDER_SETTLEMENT_ACTION_REVIEW) => Ok(SettlementAction::Review),
        buffa::EnumValue::Known(ORDER_SETTLEMENT_ACTION_CORRECT) => Ok(SettlementAction::Correct),
        buffa::EnumValue::Known(ORDER_SETTLEMENT_ACTION_VOID) => Ok(SettlementAction::Void),
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_SETTLEMENT_ACTION_INVALID",
        )),
    }
}

fn settlement_wire(value: &Settlement) -> wire::OrderSettlement {
    use wire::{
        OrderSettlementAction as Action, OrderSettlementMatch as Match,
        OrderSettlementSource as Source,
    };
    let amount = |minor_units, currency_code: &str| core_v2::ExactMoney {
        minor_units,
        currency_code: currency_code.to_owned(),
        ..Default::default()
    };
    let events = value
        .events
        .iter()
        .map(|event| wire::OrderSettlementEvent {
            version: event.version,
            order_version: event.order_version,
            action: match event.action {
                SettlementAction::Record => Action::ORDER_SETTLEMENT_ACTION_RECORD,
                SettlementAction::Review => Action::ORDER_SETTLEMENT_ACTION_REVIEW,
                SettlementAction::Correct => Action::ORDER_SETTLEMENT_ACTION_CORRECT,
                SettlementAction::Void => Action::ORDER_SETTLEMENT_ACTION_VOID,
            }
            .into(),
            source: match event.source {
                SettlementSource::BankStatement => Source::ORDER_SETTLEMENT_SOURCE_BANK_STATEMENT,
                SettlementSource::ErpExport => Source::ORDER_SETTLEMENT_SOURCE_ERP_EXPORT,
                SettlementSource::OtherExternalRecord => {
                    Source::ORDER_SETTLEMENT_SOURCE_OTHER_EXTERNAL_RECORD
                }
            }
            .into(),
            source_reference: event.source_reference.clone(),
            fact: Some(wire::OrderSettlementFact {
                amount: Some(amount(event.fact.amount_minor, &event.fact.currency_code)).into(),
                occurred_at: Some(instant(event.fact.occurred_at_unix_nanos)).into(),
                evidence_reference: event.fact.evidence_reference.clone(),
                return_intent_id: event.fact.return_intent_id.clone(),
                direction: match event.fact.direction {
                    SettlementDirection::Receipt => {
                        wire::OrderSettlementDirection::ORDER_SETTLEMENT_DIRECTION_RECEIPT
                    }
                    SettlementDirection::Refund => {
                        wire::OrderSettlementDirection::ORDER_SETTLEMENT_DIRECTION_REFUND
                    }
                }
                .into(),
                ..Default::default()
            })
            .into(),
            reason: event.reason.clone(),
            actor: event.actor.clone(),
            request_id: event.request_id.clone(),
            recorded_at: Some(instant(event.recorded_at_unix_nanos)).into(),
            ..Default::default()
        })
        .collect();
    wire::OrderSettlement {
        order_id: value.order_id.clone(),
        version: value.version,
        order_version: value.order_version,
        order_total: Some(amount(value.order_total_minor, &value.currency_code)).into(),
        currency_precision: value.currency_precision,
        recorded_amount: Some(amount(value.recorded_minor, &value.currency_code)).into(),
        refunded_amount: Some(amount(value.refunded_minor, &value.currency_code)).into(),
        net_recorded_amount: Some(amount(value.net_recorded_minor(), &value.currency_code)).into(),
        match_state: match value.match_state {
            SettlementMatch::Unknown => Match::ORDER_SETTLEMENT_MATCH_UNKNOWN,
            SettlementMatch::Under => Match::ORDER_SETTLEMENT_MATCH_UNDER,
            SettlementMatch::Matched => Match::ORDER_SETTLEMENT_MATCH_MATCHED,
            SettlementMatch::Over => Match::ORDER_SETTLEMENT_MATCH_OVER,
            SettlementMatch::CurrencyMismatch => Match::ORDER_SETTLEMENT_MATCH_CURRENCY_MISMATCH,
        }
        .into(),
        events,
        next_history_before_version: value.next_history_before_version,
        ..Default::default()
    }
}

impl OrdersV2Service {
    fn db(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> owner::Context<'a> {
        owner::Context {
            db,
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }
    fn write_error(
        &self,
        operation: &'static str,
        failure: crate::diagnostics::MutationFailure,
    ) -> ConnectError {
        diagnostics::mutation_error(operation, &self.request_id, failure)
    }
    async fn mutate<T: serde::Serialize, F>(
        &self,
        order_id: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        action: &str,
        input: &T,
        apply: F,
        operation: &'static str,
    ) -> std::result::Result<(wire::Order, core_v2::MutationReceipt), ConnectError>
    where
        F: FnOnce(&mut Order, i64) -> std::result::Result<(), crm_module_sdk::SdkError>,
    {
        id(order_id)?;
        let (key, expected) = wire_precondition(pre, false)?;
        let expected =
            expected.ok_or_else(|| ConnectError::invalid_argument("ORDERS_VERSION_REQUIRED"))?;
        let db = self.db()?;
        let value = owner::mutate(
            &self.context(&db, &key),
            order_id,
            expected,
            action,
            input,
            apply,
        )
        .await
        .map_err(|failure| self.write_error(operation, failure))?;
        saved(value, &self.request_id)
    }
}
fn return_intent_wire(value: &crm_orders::refund_intents::RefundIntent) -> wire::OrderReturnIntent {
    use crm_orders::refund_intents::ReturnKind;
    wire::OrderReturnIntent {
        intent_id: value.intent_id.clone(),
        order_id: value.order_id.clone(),
        order_version: value.order_version,
        version: value.version,
        kind: match value.request.kind {
            ReturnKind::Return => wire::OrderReturnKind::ORDER_RETURN_KIND_RETURN,
            ReturnKind::Refund => wire::OrderReturnKind::ORDER_RETURN_KIND_REFUND,
        }
        .into(),
        amount: Some(core_v2::ExactMoney {
            minor_units: value.request.amount_minor,
            currency_code: value.request.currency_code.clone(),
            ..Default::default()
        })
        .into(),
        reason: value.request.reason.clone(),
        requested_by: value.requested_by.clone(),
        requested_at: Some(instant(value.requested_at)).into(),
        cancelled_by: value.cancelled_by.clone(),
        cancelled_at: value.cancelled_at.map(instant).into(),
        cancellation_reason: value.cancellation_reason.clone(),
        reconciled_amount: Some(core_v2::ExactMoney {
            minor_units: value.reconciled_minor,
            currency_code: value.request.currency_code.clone(),
            ..Default::default()
        })
        .into(),
        ..Default::default()
    }
}

impl OrdersV2Service {
    async fn write_return_intent(
        &self,
        order_id: &str,
        intent_id: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        create: bool,
        command: owner::refund_intents::Command,
        operation: &'static str,
    ) -> std::result::Result<(wire::OrderReturnIntent, core_v2::MutationReceipt), ConnectError>
    {
        id(order_id)?;
        id(intent_id)?;
        let (key, expected) = wire_precondition(pre, create)?;
        let db = self.db()?;
        let saved = owner::refund_intents::mutate(
            &self.context(&db, &key),
            order_id,
            intent_id,
            expected.unwrap_or(0),
            command,
        )
        .await
        .map_err(|failure| self.write_error(operation, failure))?;
        let receipt = diagnostics::receipt(
            operation,
            &self.request_id,
            saved.original_request_id.as_deref(),
            saved.intent.version,
            saved.replayed,
            None,
        );
        Ok((return_intent_wire(&saved.intent), receipt))
    }
}

fn financial_source(
    value: buffa::EnumValue<wire::OrderFinancialSourceSystem>,
) -> std::result::Result<FinancialSourceSystem, ConnectError> {
    use wire::OrderFinancialSourceSystem as W;
    match value {
        buffa::EnumValue::Known(W::ORDER_FINANCIAL_SOURCE_SYSTEM_BANK_STATEMENT) => {
            Ok(FinancialSourceSystem::BankStatement)
        }
        buffa::EnumValue::Known(W::ORDER_FINANCIAL_SOURCE_SYSTEM_ERP_EXPORT) => {
            Ok(FinancialSourceSystem::ErpExport)
        }
        buffa::EnumValue::Known(W::ORDER_FINANCIAL_SOURCE_SYSTEM_PAYMENT_PROCESSOR) => {
            Ok(FinancialSourceSystem::PaymentProcessor)
        }
        buffa::EnumValue::Known(W::ORDER_FINANCIAL_SOURCE_SYSTEM_TAX_AUTHORITY) => {
            Ok(FinancialSourceSystem::TaxAuthority)
        }
        buffa::EnumValue::Known(W::ORDER_FINANCIAL_SOURCE_SYSTEM_OTHER_EXTERNAL_RECORD) => {
            Ok(FinancialSourceSystem::OtherExternalRecord)
        }
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_FINANCIAL_SOURCE_INVALID",
        )),
    }
}

fn financial_direction(
    value: buffa::EnumValue<wire::OrderFinancialDirection>,
) -> std::result::Result<FinancialDirection, ConnectError> {
    match value {
        buffa::EnumValue::Known(
            wire::OrderFinancialDirection::ORDER_FINANCIAL_DIRECTION_RECEIPT,
        ) => Ok(FinancialDirection::Receipt),
        buffa::EnumValue::Known(
            wire::OrderFinancialDirection::ORDER_FINANCIAL_DIRECTION_REFUND,
        ) => Ok(FinancialDirection::Refund),
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_FINANCIAL_DIRECTION_INVALID",
        )),
    }
}

fn financial_action(
    value: buffa::EnumValue<wire::OrderFinancialAction>,
) -> std::result::Result<FinancialAction, ConnectError> {
    match value {
        buffa::EnumValue::Known(wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_OBSERVE) => {
            Ok(FinancialAction::Observe)
        }
        buffa::EnumValue::Known(wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_CORRECT) => {
            Ok(FinancialAction::Correct)
        }
        buffa::EnumValue::Known(wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_VOID) => {
            Ok(FinancialAction::Void)
        }
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_FINANCIAL_ACTION_INVALID",
        )),
    }
}

fn financial_observation_status(
    value: buffa::EnumValue<wire::OrderFinancialObservationStatus>,
) -> std::result::Result<FinancialObservationStatus, ConnectError> {
    match value {
        buffa::EnumValue::Known(
            wire::OrderFinancialObservationStatus::ORDER_FINANCIAL_OBSERVATION_STATUS_UNKNOWN,
        ) => Ok(FinancialObservationStatus::Unknown),
        buffa::EnumValue::Known(
            wire::OrderFinancialObservationStatus::ORDER_FINANCIAL_OBSERVATION_STATUS_SOURCE_REPORTED,
        ) => Ok(FinancialObservationStatus::SourceReported),
        buffa::EnumValue::Known(
            wire::OrderFinancialObservationStatus::ORDER_FINANCIAL_OBSERVATION_STATUS_VOID,
        ) => Ok(FinancialObservationStatus::Void),
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_FINANCIAL_OBSERVATION_STATUS_INVALID",
        )),
    }
}

fn financial_origin(
    value: buffa::EnumValue<wire::OrderFinancialEvidenceOrigin>,
) -> std::result::Result<FinancialEvidenceOrigin, ConnectError> {
    match value {
        buffa::EnumValue::Known(
            wire::OrderFinancialEvidenceOrigin::ORDER_FINANCIAL_EVIDENCE_ORIGIN_MANUAL,
        ) => Ok(FinancialEvidenceOrigin::Manual),
        buffa::EnumValue::Known(
            wire::OrderFinancialEvidenceOrigin::ORDER_FINANCIAL_EVIDENCE_ORIGIN_FIXTURE,
        ) => Ok(FinancialEvidenceOrigin::Fixture),
        _ => Err(ConnectError::invalid_argument(
            "ORDERS_FINANCIAL_EVIDENCE_ORIGIN_INVALID",
        )),
    }
}

fn financial_source_wire(value: FinancialSourceSystem) -> wire::OrderFinancialSourceSystem {
    use wire::OrderFinancialSourceSystem as W;
    match value {
        FinancialSourceSystem::BankStatement => W::ORDER_FINANCIAL_SOURCE_SYSTEM_BANK_STATEMENT,
        FinancialSourceSystem::ErpExport => W::ORDER_FINANCIAL_SOURCE_SYSTEM_ERP_EXPORT,
        FinancialSourceSystem::PaymentProcessor => {
            W::ORDER_FINANCIAL_SOURCE_SYSTEM_PAYMENT_PROCESSOR
        }
        FinancialSourceSystem::TaxAuthority => W::ORDER_FINANCIAL_SOURCE_SYSTEM_TAX_AUTHORITY,
        FinancialSourceSystem::OtherExternalRecord => {
            W::ORDER_FINANCIAL_SOURCE_SYSTEM_OTHER_EXTERNAL_RECORD
        }
    }
}

fn financial_direction_wire(value: FinancialDirection) -> wire::OrderFinancialDirection {
    match value {
        FinancialDirection::Receipt => {
            wire::OrderFinancialDirection::ORDER_FINANCIAL_DIRECTION_RECEIPT
        }
        FinancialDirection::Refund => {
            wire::OrderFinancialDirection::ORDER_FINANCIAL_DIRECTION_REFUND
        }
    }
}

fn financial_status_wire(value: FinancialStatus) -> wire::OrderFinancialStatus {
    match value {
        FinancialStatus::Requested => wire::OrderFinancialStatus::ORDER_FINANCIAL_STATUS_REQUESTED,
        FinancialStatus::Unknown => wire::OrderFinancialStatus::ORDER_FINANCIAL_STATUS_UNKNOWN,
        FinancialStatus::SourceReported => {
            wire::OrderFinancialStatus::ORDER_FINANCIAL_STATUS_SOURCE_REPORTED
        }
        FinancialStatus::Verified => wire::OrderFinancialStatus::ORDER_FINANCIAL_STATUS_VERIFIED,
        FinancialStatus::Void => wire::OrderFinancialStatus::ORDER_FINANCIAL_STATUS_VOID,
    }
}

fn financial_action_wire(value: FinancialAction) -> wire::OrderFinancialAction {
    match value {
        FinancialAction::Request => wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_REQUEST,
        FinancialAction::Observe => wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_OBSERVE,
        FinancialAction::Correct => wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_CORRECT,
        FinancialAction::Void => wire::OrderFinancialAction::ORDER_FINANCIAL_ACTION_VOID,
    }
}

fn financial_observation_status_wire(
    value: FinancialObservationStatus,
) -> wire::OrderFinancialObservationStatus {
    match value {
        FinancialObservationStatus::Unknown => {
            wire::OrderFinancialObservationStatus::ORDER_FINANCIAL_OBSERVATION_STATUS_UNKNOWN
        }
        FinancialObservationStatus::SourceReported => {
            wire::OrderFinancialObservationStatus::ORDER_FINANCIAL_OBSERVATION_STATUS_SOURCE_REPORTED
        }
        FinancialObservationStatus::Void => {
            wire::OrderFinancialObservationStatus::ORDER_FINANCIAL_OBSERVATION_STATUS_VOID
        }
    }
}

fn financial_origin_wire(value: FinancialEvidenceOrigin) -> wire::OrderFinancialEvidenceOrigin {
    match value {
        FinancialEvidenceOrigin::Manual => {
            wire::OrderFinancialEvidenceOrigin::ORDER_FINANCIAL_EVIDENCE_ORIGIN_MANUAL
        }
        FinancialEvidenceOrigin::Fixture => {
            wire::OrderFinancialEvidenceOrigin::ORDER_FINANCIAL_EVIDENCE_ORIGIN_FIXTURE
        }
    }
}

fn financial_observation_wire(
    value: &crm_orders::financial_reconciliation::FinancialObservation,
) -> std::result::Result<wire::OrderFinancialObservation, ConnectError> {
    Ok(wire::OrderFinancialObservation {
        status: financial_observation_status_wire(value.status).into(),
        origin: financial_origin_wire(value.origin).into(),
        source_event_reference: value.source_event_reference.clone(),
        source_sequence: value.source_sequence,
        amount: Some(money(
            &value.amount_minor.to_string(),
            &value.currency_code,
        )?)
        .into(),
        occurred_at: Some(instant(value.occurred_at_unix_nanos)).into(),
        evidence_reference: value.evidence_reference.clone(),
        reason: value.reason.clone(),
        ..Default::default()
    })
}

fn financial_event_wire(
    value: &crm_orders::financial_reconciliation::FinancialEvent,
) -> std::result::Result<wire::OrderFinancialEvent, ConnectError> {
    Ok(wire::OrderFinancialEvent {
        version: value.version,
        order_version: value.order_version,
        action: financial_action_wire(value.action).into(),
        source_system: financial_source_wire(value.source_system).into(),
        source_event_reference: value.source_event_reference.clone(),
        source_sequence: value.source_sequence,
        observation: value
            .observation
            .as_ref()
            .map(financial_observation_wire)
            .transpose()?
            .into(),
        actor: value.actor.clone(),
        request_id: value.request_id.clone(),
        recorded_at: Some(instant(value.recorded_at_unix_nanos)).into(),
        ..Default::default()
    })
}

fn financial_reconciliation_wire(
    value: &FinancialReconciliation,
) -> std::result::Result<wire::OrderFinancialReconciliation, ConnectError> {
    Ok(wire::OrderFinancialReconciliation {
        reconciliation_id: value.reconciliation_id.clone(),
        order_id: value.order_id.clone(),
        order_version: value.order_version,
        quote_id: value.quote_id.clone(),
        quote_revision: value.quote_revision,
        contract_id: value.contract_id.clone(),
        contract_version: value.contract_version,
        contract_order_version: value.contract_order_version,
        document_id: value.document_id.clone(),
        document_version: value.document_version,
        document_source_version: value.document_source_version,
        direction: financial_direction_wire(value.direction).into(),
        amount: Some(money(
            &value.amount_minor.to_string(),
            &value.currency_code,
        )?)
        .into(),
        currency_precision: value.currency_precision,
        source_system: financial_source_wire(value.source_system).into(),
        invoice_reference: value.invoice_reference.clone(),
        payment_reference: value.payment_reference.clone(),
        tax_reference: value.tax_reference.clone(),
        erp_reference: value.erp_reference.clone(),
        return_intent_id: value.return_intent_id.clone(),
        status: financial_status_wire(value.status).into(),
        version: value.version,
        requested_by: value.requested_by.clone(),
        requested_at: Some(instant(value.requested_at_unix_nanos)).into(),
        observation: value
            .observation
            .as_ref()
            .map(financial_observation_wire)
            .transpose()?
            .into(),
        last_source_sequence: value.last_source_sequence,
        events: value
            .events
            .iter()
            .map(financial_event_wire)
            .collect::<std::result::Result<Vec<_>, _>>()?,
        next_history_before_version: value.next_history_before_version,
        ..Default::default()
    })
}

impl wire::OrderService for OrdersV2Service {
    #[worker::send]
    async fn request_order_return_intent(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RequestOrderReturnIntentRequest>,
    ) -> ServiceResult<wire::RequestOrderReturnIntentResponse> {
        use crm_orders::refund_intents::{RequestIntent, ReturnKind};
        let input = req.to_owned_message();
        let kind = match input.kind {
            buffa::EnumValue::Known(wire::OrderReturnKind::ORDER_RETURN_KIND_RETURN) => {
                ReturnKind::Return
            }
            buffa::EnumValue::Known(wire::OrderReturnKind::ORDER_RETURN_KIND_REFUND) => {
                ReturnKind::Refund
            }
            _ => return Err(ConnectError::invalid_argument("ORDERS_RETURN_KIND_INVALID")),
        };
        let amount = input
            .amount
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("ORDERS_RETURN_AMOUNT_REQUIRED"))?;
        let command = owner::refund_intents::Command::Request {
            expected_order_version: input.expected_order_version,
            request: RequestIntent {
                kind,
                amount_minor: amount.minor_units,
                currency_code: amount.currency_code.clone(),
                reason: input.reason.clone(),
            },
        };
        let (intent, receipt) = self
            .write_return_intent(
                &input.order_id,
                &input.intent_id,
                input.precondition.as_option(),
                true,
                command,
                "RequestOrderReturnIntent",
            )
            .await?;
        RpcResponse::ok(wire::RequestOrderReturnIntentResponse {
            intent: Some(intent).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn cancel_order_return_intent(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CancelOrderReturnIntentRequest>,
    ) -> ServiceResult<wire::CancelOrderReturnIntentResponse> {
        let input = req.to_owned_message();
        let (intent, receipt) = self
            .write_return_intent(
                &input.order_id,
                &input.intent_id,
                input.precondition.as_option(),
                false,
                owner::refund_intents::Command::Cancel(input.reason.clone()),
                "CancelOrderReturnIntent",
            )
            .await?;
        RpcResponse::ok(wire::CancelOrderReturnIntentResponse {
            intent: Some(intent).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_order_return_intent(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetOrderReturnIntentRequest>,
    ) -> ServiceResult<wire::GetOrderReturnIntentResponse> {
        let input = req.to_owned_message();
        id(&input.intent_id)?;
        let db = self.db()?;
        let value = owner::refund_intents::get(&db, &self.actor.tenant, &input.intent_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("ORDERS_RETURN_INTENT_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => {
                owner::refund_intents::evidence(&db, &self.actor.tenant, &input.intent_id, key)
                    .await
                    .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            }
            None => None,
        };
        RpcResponse::ok(wire::GetOrderReturnIntentResponse {
            intent: Some(return_intent_wire(&value)).into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_order_return_intents(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListOrderReturnIntentsRequest>,
    ) -> ServiceResult<wire::ListOrderReturnIntentsResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            id(cursor)?;
        }
        let db = self.db()?;
        owner::get(&db, &self.actor.tenant, &input.order_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("ORDERS_NOT_FOUND"))?;
        let (intents, next) =
            owner::refund_intents::list(&db, &self.actor.tenant, &input.order_id, cursor, size)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        RpcResponse::ok(wire::ListOrderReturnIntentsResponse {
            intents: intents.iter().map(return_intent_wire).collect(),
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_order_settlement(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetOrderSettlementRequest>,
    ) -> ServiceResult<wire::GetOrderSettlementResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let db = self.db()?;
        if input
            .history_before_version
            .is_some_and(|version| version <= 2)
        {
            return Err(ConnectError::invalid_argument(
                "ORDERS_SETTLEMENT_HISTORY_CURSOR_INVALID",
            ));
        }
        let value = owner::settlement::get(
            &db,
            &self.actor.tenant,
            &input.order_id,
            input.history_before_version,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
        .ok_or_else(|| ConnectError::not_found("ORDERS_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::settlement::evidence(&db, &self.actor.tenant, &input.order_id, key)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                ),
            None => None,
        };
        RpcResponse::ok(wire::GetOrderSettlementResponse {
            settlement: Some(settlement_wire(&value)).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn apply_order_settlement(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ApplyOrderSettlementRequest>,
    ) -> ServiceResult<wire::ApplyOrderSettlementResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected = expected
            .ok_or_else(|| ConnectError::invalid_argument("ORDERS_SETTLEMENT_VERSION_REQUIRED"))?;
        let fact = input
            .fact
            .as_option()
            .map(|fact| {
                let amount = fact.amount.as_option().ok_or_else(|| {
                    ConnectError::invalid_argument("ORDERS_SETTLEMENT_AMOUNT_REQUIRED")
                })?;
                let direction = match fact.direction {
                    buffa::EnumValue::Known(
                        wire::OrderSettlementDirection::ORDER_SETTLEMENT_DIRECTION_UNSPECIFIED
                        | wire::OrderSettlementDirection::ORDER_SETTLEMENT_DIRECTION_RECEIPT,
                    ) => SettlementDirection::Receipt,
                    buffa::EnumValue::Known(
                        wire::OrderSettlementDirection::ORDER_SETTLEMENT_DIRECTION_REFUND,
                    ) => SettlementDirection::Refund,
                    _ => {
                        return Err(ConnectError::invalid_argument(
                            "ORDERS_SETTLEMENT_DIRECTION_INVALID",
                        ));
                    }
                };
                Ok::<_, ConnectError>(SettlementFact {
                    direction,
                    return_intent_id: fact.return_intent_id.clone(),
                    amount_minor: amount.minor_units,
                    currency_code: amount.currency_code.clone(),
                    occurred_at_unix_nanos: required_time(fact.occurred_at.as_option())?,
                    evidence_reference: fact.evidence_reference.clone(),
                })
            })
            .transpose()?;
        let command = SettlementCommand {
            action: settlement_action(input.action)?,
            source: settlement_source(input.source)?,
            source_reference: input.source_reference.clone(),
            fact,
            reason: input.reason.clone(),
            expected_order_version: input.expected_order_version,
        };
        let db = self.db()?;
        let saved = owner::settlement::apply(
            &self.context(&db, &key),
            &input.order_id,
            expected,
            &command,
            now_nanos(),
        )
        .await
        .map_err(|failure| self.write_error("ApplyOrderSettlement", failure))?;
        let receipt = core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.settlement.version,
            replayed: saved.replayed,
            original_request_id: saved.original_request_id,
            ..Default::default()
        };
        RpcResponse::ok(wire::ApplyOrderSettlementResponse {
            settlement: Some(settlement_wire(&saved.settlement)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn request_order_financial_reconciliation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RequestOrderFinancialReconciliationRequest>,
    ) -> ServiceResult<wire::RequestOrderFinancialReconciliationResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        id(&input.reconciliation_id)?;
        let amount = input
            .amount
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("ORDERS_FINANCIAL_AMOUNT_REQUIRED"))?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let financial_request = FinancialRequest {
            expected_order_version: input.expected_order_version,
            direction: financial_direction(input.direction)?,
            amount_minor: amount.minor_units,
            currency_code: amount.currency_code.clone(),
            source_system: financial_source(input.source_system)?,
            invoice_reference: input.invoice_reference.clone(),
            payment_reference: (!input.payment_reference.is_empty())
                .then(|| input.payment_reference.clone()),
            tax_reference: (!input.tax_reference.is_empty()).then(|| input.tax_reference.clone()),
            erp_reference: (!input.erp_reference.is_empty()).then(|| input.erp_reference.clone()),
            return_intent_id: input.return_intent_id.clone(),
            contract_id: input.contract_id.clone(),
            contract_version: input.contract_version,
            contract_order_version: input.contract_order_version,
            document_id: input.document_id.clone(),
            document_version: input.document_version,
            document_source_version: input.document_source_version,
        };
        let db = self.db()?;
        let saved = owner::financial_reconciliation::request(
            &self.context(&db, &key),
            &input.reconciliation_id,
            &input.order_id,
            financial_request,
            now_nanos(),
        )
        .await
        .map_err(|failure| self.write_error("RequestOrderFinancialReconciliation", failure))?;
        let receipt = core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.reconciliation.version,
            replayed: saved.replayed,
            original_request_id: saved.original_request_id,
            ..Default::default()
        };
        RpcResponse::ok(wire::RequestOrderFinancialReconciliationResponse {
            reconciliation: Some(financial_reconciliation_wire(&saved.reconciliation)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn record_order_financial_observation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordOrderFinancialObservationRequest>,
    ) -> ServiceResult<wire::RecordOrderFinancialObservationResponse> {
        let input = req.to_owned_message();
        id(&input.reconciliation_id)?;
        let observation = input.observation.as_option().ok_or_else(|| {
            ConnectError::invalid_argument("ORDERS_FINANCIAL_OBSERVATION_REQUIRED")
        })?;
        let amount = observation
            .amount
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("ORDERS_FINANCIAL_AMOUNT_REQUIRED"))?;
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let expected = expected
            .ok_or_else(|| ConnectError::invalid_argument("ORDERS_FINANCIAL_VERSION_REQUIRED"))?;
        let command = FinancialObservationInput {
            status: financial_observation_status(observation.status)?,
            origin: financial_origin(observation.origin)?,
            source_event_reference: observation.source_event_reference.clone(),
            source_sequence: observation.source_sequence,
            amount_minor: amount.minor_units,
            currency_code: amount.currency_code.clone(),
            occurred_at_unix_nanos: required_time(observation.occurred_at.as_option())?,
            evidence_reference: observation.evidence_reference.clone(),
            reason: observation.reason.clone(),
        };
        let db = self.db()?;
        let saved = owner::financial_reconciliation::observe(
            &self.context(&db, &key),
            &input.reconciliation_id,
            expected,
            financial_action(input.action)?,
            command,
            now_nanos(),
        )
        .await
        .map_err(|failure| self.write_error("RecordOrderFinancialObservation", failure))?;
        let receipt = core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.reconciliation.version,
            replayed: saved.replayed,
            original_request_id: saved.original_request_id,
            ..Default::default()
        };
        RpcResponse::ok(wire::RecordOrderFinancialObservationResponse {
            reconciliation: Some(financial_reconciliation_wire(&saved.reconciliation)?).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_order_financial_reconciliation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetOrderFinancialReconciliationRequest>,
    ) -> ServiceResult<wire::GetOrderFinancialReconciliationResponse> {
        let input = req.to_owned_message();
        id(&input.reconciliation_id)?;
        if input.history_before_version.is_some_and(|v| v <= 1) {
            return Err(ConnectError::invalid_argument(
                "ORDERS_FINANCIAL_HISTORY_CURSOR_INVALID",
            ));
        }
        let db = self.db()?;
        let value = owner::financial_reconciliation::get(
            &db,
            &self.actor.tenant,
            &input.reconciliation_id,
            input.history_before_version,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
        .ok_or_else(|| ConnectError::not_found("ORDERS_FINANCIAL_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::financial_reconciliation::evidence(
                &db,
                &self.actor.tenant,
                &input.reconciliation_id,
                key,
            )
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .map(
                |(version, original_request_id)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: version,
                    original_request_id,
                    ..Default::default()
                },
            ),
            None => None,
        };
        RpcResponse::ok(wire::GetOrderFinancialReconciliationResponse {
            reconciliation: Some(financial_reconciliation_wire(&value)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_order_financial_reconciliations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListOrderFinancialReconciliationsRequest>,
    ) -> ServiceResult<wire::ListOrderFinancialReconciliationsResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let (values, next) = owner::financial_reconciliation::list(
            &self.db()?,
            &self.actor.tenant,
            &input.order_id,
            cursor,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        let values = values
            .iter()
            .map(financial_reconciliation_wire)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(wire::ListOrderFinancialReconciliationsResponse {
            reconciliations: values,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn create_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateOrderRequest>,
    ) -> ServiceResult<wire::CreateOrderResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        id(&input.quote_id)?;
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.db()?;
        let context = self.context(&db, &key);
        if let Some(value) = owner::replay_create(
            &context,
            &input.order_id,
            &input.quote_id,
            input.accepted_revision,
        )
        .await
        .map_err(|failure| self.write_error("CreateOrder", failure))?
        {
            let (order, receipt) = saved(value, &self.request_id)?;
            return RpcResponse::ok(wire::CreateOrderResponse {
                order: Some(order).into(),
                receipt: Some(receipt).into(),
                ..Default::default()
            });
        }
        let accepted_quote = match sales_quotes::accepted_revision(
            &db,
            &self.actor.tenant,
            &input.quote_id,
            input.accepted_revision,
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
        {
            sales_quotes::AcceptedQuoteLookup::NotFound => {
                return Err(ConnectError::not_found("ORDERS_QUOTE_NOT_FOUND"));
            }
            sales_quotes::AcceptedQuoteLookup::NotAccepted => None,
            sales_quotes::AcceptedQuoteLookup::Accepted(value) => Some(*value),
        };
        let account_identity = if let Some(account_id) = accepted_quote
            .as_ref()
            .and_then(|quote| quote.quote.calculation.lines.first())
            .and_then(|line| line.price.customer_account_id.as_deref())
        {
            accounts::identity(&db, &self.actor.tenant, account_id)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
        } else {
            None
        };
        let value = owner::create(
            &context,
            &input.order_id,
            &input.quote_id,
            input.accepted_revision,
            accepted_quote,
            account_identity,
            now_nanos(),
        )
        .await
        .map_err(|failure| self.write_error("CreateOrder", failure))?;
        let (order, receipt) = saved(value, &self.request_id)?;
        RpcResponse::ok(wire::CreateOrderResponse {
            order: Some(order).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetOrderRequest>,
    ) -> ServiceResult<wire::GetOrderResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let db = self.db()?;
        let value = owner::get(&db, &self.actor.tenant, &input.order_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("ORDERS_NOT_FOUND"))?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.actor.tenant, &input.order_id, key)
                .await
                .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                ),
            None => None,
        };
        RpcResponse::ok(wire::GetOrderResponse {
            order: Some(order_wire(&value)?).into(),
            confirmed_mutation: evidence.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_orders(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListOrdersRequest>,
    ) -> ServiceResult<wire::ListOrdersResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let status = match input.status {
            buffa::EnumValue::Known(wire::OrderStatus::ORDER_STATUS_UNSPECIFIED) => None,
            buffa::EnumValue::Known(wire::OrderStatus::ORDER_STATUS_CONFIRMED) => {
                Some(OrderStatus::Confirmed)
            }
            buffa::EnumValue::Known(wire::OrderStatus::ORDER_STATUS_FULFILLMENT_PENDING) => {
                Some(OrderStatus::FulfillmentPending)
            }
            buffa::EnumValue::Known(wire::OrderStatus::ORDER_STATUS_FULFILLED) => {
                Some(OrderStatus::Fulfilled)
            }
            buffa::EnumValue::Known(wire::OrderStatus::ORDER_STATUS_CANCELLATION_PENDING) => {
                Some(OrderStatus::CancellationPending)
            }
            buffa::EnumValue::Known(wire::OrderStatus::ORDER_STATUS_CANCELLED) => {
                Some(OrderStatus::Cancelled)
            }
            _ => return Err(ConnectError::invalid_argument("ORDERS_STATUS_INVALID")),
        };
        if let Some(account) = input.account_id.as_deref() {
            id(account)?;
        }
        if let Some(filter) = input.economics.as_option() {
            if status.is_some() {
                return Err(ConnectError::invalid_argument(
                    "ORDER_ECONOMICS_STATUS_FILTER",
                ));
            }
            if !cursor.is_empty() {
                id(cursor)?;
            }
            let (economics, next) = owner::economics::read(
                &self.db()?,
                &self.actor.tenant,
                input.account_id.as_deref(),
                filter,
                cursor,
                size,
            )
            .await?;
            return RpcResponse::ok(wire::ListOrdersResponse {
                economics: Some(economics).into(),
                page_info: Some(page_info(next)).into(),
                ..Default::default()
            });
        }
        let (values, next) = owner::list(
            &self.db()?,
            &self.actor.tenant,
            cursor,
            size,
            status,
            input.account_id.as_deref(),
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        let orders = values
            .iter()
            .map(order_wire)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        RpcResponse::ok(wire::ListOrdersResponse {
            orders,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn export_order_economics(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ExportOrderEconomicsRequest>,
    ) -> ServiceResult<wire::ExportOrderEconomicsResponse> {
        let input = req.to_owned_message();
        if self.actor.role != "admin" {
            return Err(ConnectError::permission_denied(
                "ORDER_ECONOMICS_EXPORT_DENIED",
            ));
        }
        if let Some(account) = input.account_id.as_deref() {
            id(account)?;
        }
        let filter = input
            .economics
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("ORDER_ECONOMICS_FILTER_INVALID"))?;
        RpcResponse::ok(
            owner::economics::export(
                &self.db()?,
                &self.actor.tenant,
                input.account_id.as_deref(),
                filter,
            )
            .await?,
        )
    }

    #[worker::send]
    async fn change_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeOrderRequest>,
    ) -> ServiceResult<wire::ChangeOrderResponse> {
        let input = req.to_owned_message();
        let delivery = input
            .requested_delivery_at
            .as_option()
            .map(ContactPointV2Service::nanos)
            .transpose()?;
        let command = (
            input.reason.clone(),
            input.customer_reference.clone(),
            delivery,
        );
        let order_id = input.order_id.clone();
        let reason = input.reason.clone();
        let reference = input.customer_reference.clone();
        let actor = self.actor.identity.clone();
        let now = now_nanos();
        let (order, receipt) = self
            .mutate(
                &order_id,
                input.precondition.as_option(),
                "change",
                &command,
                move |order, expected| {
                    order.change(
                        expected,
                        &reason,
                        reference.as_deref(),
                        delivery,
                        &actor,
                        now,
                    )
                },
                "ChangeOrder",
            )
            .await?;
        RpcResponse::ok(wire::ChangeOrderResponse {
            order: Some(order).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn request_fulfillment(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RequestFulfillmentRequest>,
    ) -> ServiceResult<wire::RequestFulfillmentResponse> {
        let input = req.to_owned_message();
        let actor = self.actor.identity.clone();
        let now = now_nanos();
        let order_id = input.order_id.clone();
        let operation_id = input.operation_id.clone();
        let command = (operation_id.clone(),);
        let (order, receipt) = self
            .mutate(
                &order_id,
                input.precondition.as_option(),
                "fulfillment_requested",
                &command,
                move |order, expected| {
                    order.request_fulfillment(expected, &operation_id, &actor, now)
                },
                "RequestFulfillment",
            )
            .await?;
        RpcResponse::ok(wire::RequestFulfillmentResponse {
            order: Some(order).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn record_fulfillment_outcome(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordFulfillmentOutcomeRequest>,
    ) -> ServiceResult<wire::RecordFulfillmentOutcomeResponse> {
        let input = req.to_owned_message();
        let result = outcome(input.outcome)?;
        let at = required_time(input.occurred_at.as_option())?;
        if at > now_nanos() {
            return Err(ConnectError::invalid_argument("ORDERS_OUTCOME_TIME_FUTURE"));
        }
        let actor = self.actor.identity.clone();
        let request = self.request_id.clone();
        let order_id = input.order_id.clone();
        let operation_id = input.operation_id.clone();
        let source = input.source.clone();
        let reference = input.source_reference.clone();
        let command = (
            operation_id.clone(),
            result,
            source.clone(),
            reference.clone(),
            at,
        );
        let (order, receipt) = self
            .mutate(
                &order_id,
                input.precondition.as_option(),
                "fulfillment_outcome",
                &command,
                move |order, expected| {
                    order.record_fulfillment(
                        expected,
                        &operation_id,
                        result,
                        &source,
                        &reference,
                        &actor,
                        at,
                        &request,
                    )
                },
                "RecordFulfillmentOutcome",
            )
            .await?;
        RpcResponse::ok(wire::RecordFulfillmentOutcomeResponse {
            order: Some(order).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn request_cancellation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RequestCancellationRequest>,
    ) -> ServiceResult<wire::RequestCancellationResponse> {
        let input = req.to_owned_message();
        let actor = self.actor.identity.clone();
        let now = now_nanos();
        let order_id = input.order_id.clone();
        let operation_id = input.operation_id.clone();
        let reason = input.reason.clone();
        let command = (operation_id.clone(), reason.clone());
        let (order, receipt) = self
            .mutate(
                &order_id,
                input.precondition.as_option(),
                "cancellation_requested",
                &command,
                move |order, expected| {
                    order.request_cancellation(expected, &operation_id, &reason, &actor, now)
                },
                "RequestCancellation",
            )
            .await?;
        RpcResponse::ok(wire::RequestCancellationResponse {
            order: Some(order).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn record_cancellation_outcome(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RecordCancellationOutcomeRequest>,
    ) -> ServiceResult<wire::RecordCancellationOutcomeResponse> {
        let input = req.to_owned_message();
        let result = outcome(input.outcome)?;
        let at = required_time(input.occurred_at.as_option())?;
        if at > now_nanos() {
            return Err(ConnectError::invalid_argument("ORDERS_OUTCOME_TIME_FUTURE"));
        }
        let actor = self.actor.identity.clone();
        let request = self.request_id.clone();
        let order_id = input.order_id.clone();
        let operation_id = input.operation_id.clone();
        let source = input.source.clone();
        let reference = input.source_reference.clone();
        let command = (
            operation_id.clone(),
            result,
            source.clone(),
            reference.clone(),
            at,
        );
        let (order, receipt) = self
            .mutate(
                &order_id,
                input.precondition.as_option(),
                "cancellation_outcome",
                &command,
                move |order, expected| {
                    order.record_cancellation(
                        expected,
                        &operation_id,
                        result,
                        &source,
                        &reference,
                        &actor,
                        at,
                        &request,
                    )
                },
                "RecordCancellationOutcome",
            )
            .await?;
        RpcResponse::ok(wire::RecordCancellationOutcomeResponse {
            order: Some(order).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_order_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListOrderHistoryRequest>,
    ) -> ServiceResult<wire::ListOrderHistoryResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|v| *v >= 0)
                .ok_or_else(|| ConnectError::invalid_argument("ORDERS_CURSOR_INVALID"))?
        };
        let (rows, next) = owner::history(
            &self.db()?,
            &self.actor.tenant,
            &input.order_id,
            cursor,
            size,
        )
        .await
        .map_err(|e| diagnostics::read_error(&self.request_id, &e))?;
        let events = rows
            .into_iter()
            .map(|row| {
                let order: Order = serde_json::from_str(&row.snapshot)
                    .map_err(|_| ConnectError::internal("ORDERS_SNAPSHOT_CORRUPT"))?;
                let at = row
                    .occurred_at_unix_nanos
                    .parse::<i64>()
                    .map_err(|_| ConnectError::internal("ORDERS_TIME_CORRUPT"))?;
                Ok(wire::OrderEvent {
                    order: Some(order_wire(&order)?).into(),
                    action: row.action,
                    actor: row.actor,
                    occurred_at: Some(instant(at)).into(),
                    request_id: row.request_id,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListOrderHistoryResponse {
            events,
            page_info: Some(page_info(next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn reconcile_order(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ReconcileOrderRequest>,
    ) -> ServiceResult<wire::ReconcileOrderResponse> {
        let input = req.to_owned_message();
        id(&input.order_id)?;
        let order = owner::get(&self.db()?, &self.actor.tenant, &input.order_id)
            .await
            .map_err(|e| diagnostics::read_error(&self.request_id, &e))?
            .ok_or_else(|| ConnectError::not_found("ORDERS_NOT_FOUND"))?;
        let pending = order
            .operations
            .iter()
            .filter(|op| op.status == OperationStatus::Requested)
            .count() as u32;
        let acknowledged = order
            .operations
            .iter()
            .filter(|op| op.status == OperationStatus::Acknowledged)
            .count() as u32;
        let rejected = order
            .operations
            .iter()
            .filter(|op| op.status == OperationStatus::Rejected)
            .count() as u32;
        RpcResponse::ok(wire::ReconcileOrderResponse {
            order: Some(order_wire(&order)?).into(),
            pending_operations: pending,
            acknowledged_operations: acknowledged,
            rejected_operations: rejected,
            reconciliation_complete: pending == 0,
            ..Default::default()
        })
    }
}
