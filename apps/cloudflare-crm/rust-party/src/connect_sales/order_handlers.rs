//! Binary Connect projection for the independent Orders owner.
use super::*;
use crate::{accounts, diagnostics, now_nanos, orders as owner, sales_quotes};
use crm_orders::{OperationKind, OperationOutcome, OperationStatus, Order, OrderStatus};
use crm_sales::quotes::{
    QuoteCalculation, QuoteCharge, QuoteChargeKind as DomainQuoteChargeKind,
    QuoteChargeSourceKind as DomainQuoteChargeSourceKind, QuoteConfigurationSnapshot,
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
fn configuration_wire(
    value: &QuoteConfigurationSnapshot,
) -> sale_wire::QuoteConfigurationSnapshot {
    sale_wire::QuoteConfigurationSnapshot {
        configuration_id: value.configuration_id.clone(),
        configuration_version_id: value.configuration_version_id.clone(),
        configuration_version_number: value.configuration_version_number,
        catalog_item_id: value.catalog_item_id.clone(),
        catalog_item_version_id: value.catalog_item_version_id.clone(),
        family: value.family.clone(),
        category: value.category.clone(),
        selected_option_ids: value.selected_option_ids.clone(),
        selected_bundle_ids: value.selected_bundle_ids.clone(),
        selected_options: value
            .selected_options
            .iter()
            .map(|option| sale_wire::QuoteConfigurationOptionSnapshot {
                group_id: option.group_id.clone(),
                group_label: option.group_label.clone(),
                option_id: option.option_id.clone(),
                option_label: option.option_label.clone(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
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
impl wire::OrderService for OrdersV2Service {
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
        let (values, next) = owner::list(&self.db()?, &self.actor.tenant, cursor, size, status)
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
