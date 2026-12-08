use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use crm_sales::quotes::{QuoteAcceptance, QuoteRevision, QuoteStatus};
use serde::{Deserialize, Serialize};

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Order input.",
    )
}
fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Order state has changed.",
    )
}
fn checked_id(value: &str, code: &'static str) -> Result<String, SdkError> {
    if value != value.trim() || value.contains('/') {
        return Err(invalid(code));
    }
    RecordId::try_new(value.to_owned())
        .map(|id| id.as_str().to_owned())
        .map_err(|_| invalid(code))
}
fn required(value: &str, max: usize, code: &'static str) -> Result<String, SdkError> {
    let value = value.trim();
    if value.is_empty() || value.len() > max || value.chars().any(char::is_control) {
        return Err(invalid(code));
    }
    Ok(value.to_owned())
}
fn next_version(version: i64) -> Result<i64, SdkError> {
    version
        .checked_add(1)
        .ok_or_else(|| conflict("ORDERS_VERSION_EXHAUSTED"))
}

/// The only legal Quote-to-Order input. It is assembled from Sales' typed
/// Quote Get/History result, never from browser-supplied prices or status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcceptedQuoteSnapshot {
    pub quote: QuoteRevision,
    pub status: QuoteStatus,
    pub accepted_event_version: i64,
    pub accepted_event_at_unix_nanos: i64,
    pub accepted_request_id: String,
    pub acceptance: QuoteAcceptance,
}
impl AcceptedQuoteSnapshot {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.status != QuoteStatus::Accepted
            || self.accepted_event_version < 1
            || self.accepted_event_at_unix_nanos <= 0
            || self.accepted_request_id.trim().is_empty()
            || self.acceptance.source.trim().is_empty()
            || self.acceptance.evidence_ref.trim().is_empty()
            || self.acceptance.recorded_by.trim().is_empty()
            || self.acceptance.occurred_at_unix_nanos <= 0
            || self.acceptance.occurred_at_unix_nanos > self.accepted_event_at_unix_nanos
            || self.quote.revision < 1
            || self.quote.quote_id.trim().is_empty()
            || self.quote.deal_id.trim().is_empty()
            || self.quote.calculation.lines.is_empty()
        {
            return Err(invalid("ORDERS_ACCEPTED_QUOTE_REQUIRED"));
        }
        self.quote
            .calculation
            .verify()
            .map_err(|_| invalid("ORDERS_QUOTE_SNAPSHOT_INVALID"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderStatus {
    Confirmed,
    FulfillmentPending,
    Fulfilled,
    CancellationPending,
    Cancelled,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
    Fulfillment,
    Cancellation,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationStatus {
    Requested,
    Acknowledged,
    Rejected,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationOutcome {
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderOperation {
    pub operation_id: String,
    pub kind: OperationKind,
    pub status: OperationStatus,
    pub requested_by: String,
    pub requested_at_unix_nanos: i64,
    pub outcome: Option<OperationOutcome>,
    pub outcome_source: Option<String>,
    pub outcome_reference: Option<String>,
    pub outcome_by: Option<String>,
    pub outcome_at_unix_nanos: Option<i64>,
    pub outcome_request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Order {
    pub order_id: String,
    pub quote: AcceptedQuoteSnapshot,
    pub account_id: Option<String>,
    pub status: OrderStatus,
    pub version: i64,
    pub customer_reference: Option<String>,
    pub requested_delivery_at_unix_nanos: Option<i64>,
    pub change_reason: Option<String>,
    pub cancellation_reason: Option<String>,
    pub operations: Vec<OrderOperation>,
    pub created_at_unix_nanos: i64,
    pub updated_at_unix_nanos: i64,
}
impl Order {
    pub fn create(
        order_id: &str,
        quote: AcceptedQuoteSnapshot,
        actor: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        let order_id = checked_id(order_id, "ORDERS_ID_INVALID")?;
        quote.validate()?;
        required(actor, 254, "ORDERS_ACTOR_REQUIRED")?;
        if now <= 0 || now < quote.accepted_event_at_unix_nanos {
            return Err(invalid("ORDERS_TIME_INVALID"));
        }
        let account_id = quote
            .quote
            .calculation
            .lines
            .first()
            .and_then(|line| line.price.customer_account_id.clone());
        Ok(Self {
            order_id,
            quote,
            account_id,
            status: OrderStatus::Confirmed,
            version: 1,
            customer_reference: None,
            requested_delivery_at_unix_nanos: None,
            change_reason: None,
            cancellation_reason: None,
            operations: Vec::new(),
            created_at_unix_nanos: now,
            updated_at_unix_nanos: now,
        })
    }

    pub fn change(
        &mut self,
        expected_version: i64,
        reason: &str,
        customer_reference: Option<&str>,
        requested_delivery_at_unix_nanos: Option<i64>,
        actor: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        if self.version != expected_version || expected_version < 1 {
            return Err(conflict("ORDERS_VERSION_CONFLICT"));
        }
        if !matches!(self.status, OrderStatus::Confirmed) {
            return Err(conflict("ORDERS_CHANGE_STATE_CONFLICT"));
        }
        let reason = required(reason, 1000, "ORDERS_CHANGE_REASON_REQUIRED")?;
        required(actor, 254, "ORDERS_ACTOR_REQUIRED")?;
        if now < self.updated_at_unix_nanos
            || now <= 0
            || requested_delivery_at_unix_nanos.is_some_and(|v| v <= 0)
        {
            return Err(invalid("ORDERS_TIME_INVALID"));
        }
        let reference = customer_reference
            .map(|v| required(v, 180, "ORDERS_CUSTOMER_REFERENCE_INVALID"))
            .transpose()?;
        let next_reference = reference.or_else(|| self.customer_reference.clone());
        let next_delivery =
            requested_delivery_at_unix_nanos.or(self.requested_delivery_at_unix_nanos);
        if next_reference == self.customer_reference
            && next_delivery == self.requested_delivery_at_unix_nanos
        {
            return Err(invalid("ORDERS_CHANGE_EMPTY"));
        }
        self.customer_reference = next_reference;
        self.requested_delivery_at_unix_nanos = next_delivery;
        self.change_reason = Some(reason);
        self.version = next_version(self.version)?;
        self.updated_at_unix_nanos = now;
        Ok(())
    }

    pub fn request_fulfillment(
        &mut self,
        expected_version: i64,
        operation_id: &str,
        actor: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        if self.version != expected_version {
            return Err(conflict("ORDERS_VERSION_CONFLICT"));
        }
        if self.status != OrderStatus::Confirmed {
            return Err(conflict("ORDERS_FULFILLMENT_STATE_CONFLICT"));
        }
        let operation_id = checked_id(operation_id, "ORDERS_OPERATION_ID_INVALID")?;
        required(actor, 254, "ORDERS_ACTOR_REQUIRED")?;
        if now < self.updated_at_unix_nanos
            || now <= 0
            || self
                .operations
                .iter()
                .any(|o| o.operation_id == operation_id)
        {
            return Err(invalid("ORDERS_OPERATION_INVALID"));
        }
        self.operations.push(OrderOperation {
            operation_id,
            kind: OperationKind::Fulfillment,
            status: OperationStatus::Requested,
            requested_by: actor.into(),
            requested_at_unix_nanos: now,
            outcome: None,
            outcome_source: None,
            outcome_reference: None,
            outcome_by: None,
            outcome_at_unix_nanos: None,
            outcome_request_id: None,
        });
        self.status = OrderStatus::FulfillmentPending;
        self.version = next_version(self.version)?;
        self.updated_at_unix_nanos = now;
        Ok(())
    }

    pub fn record_fulfillment(
        &mut self,
        expected_version: i64,
        operation_id: &str,
        outcome: OperationOutcome,
        source: &str,
        reference: &str,
        actor: &str,
        now: i64,
        request_id: &str,
    ) -> Result<(), SdkError> {
        if self.version != expected_version {
            return Err(conflict("ORDERS_VERSION_CONFLICT"));
        }
        if self.status != OrderStatus::FulfillmentPending {
            return Err(conflict("ORDERS_FULFILLMENT_STATE_CONFLICT"));
        }
        self.record_outcome(
            OperationKind::Fulfillment,
            operation_id,
            outcome,
            source,
            reference,
            actor,
            now,
            request_id,
        )?;
        self.status = if outcome == OperationOutcome::Accepted {
            OrderStatus::Fulfilled
        } else {
            OrderStatus::Confirmed
        };
        self.version = next_version(self.version)?;
        self.updated_at_unix_nanos = now;
        Ok(())
    }

    pub fn request_cancellation(
        &mut self,
        expected_version: i64,
        operation_id: &str,
        reason: &str,
        actor: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        if self.version != expected_version {
            return Err(conflict("ORDERS_VERSION_CONFLICT"));
        }
        if !matches!(self.status, OrderStatus::Confirmed) {
            return Err(conflict("ORDERS_CANCELLATION_STATE_CONFLICT"));
        }
        let operation_id = checked_id(operation_id, "ORDERS_OPERATION_ID_INVALID")?;
        let reason = required(reason, 1000, "ORDERS_CANCELLATION_REASON_REQUIRED")?;
        required(actor, 254, "ORDERS_ACTOR_REQUIRED")?;
        if now < self.updated_at_unix_nanos
            || now <= 0
            || self
                .operations
                .iter()
                .any(|o| o.operation_id == operation_id)
        {
            return Err(invalid("ORDERS_OPERATION_INVALID"));
        }
        self.operations.push(OrderOperation {
            operation_id,
            kind: OperationKind::Cancellation,
            status: OperationStatus::Requested,
            requested_by: actor.into(),
            requested_at_unix_nanos: now,
            outcome: None,
            outcome_source: None,
            outcome_reference: None,
            outcome_by: None,
            outcome_at_unix_nanos: None,
            outcome_request_id: None,
        });
        self.cancellation_reason = Some(reason);
        self.status = OrderStatus::CancellationPending;
        self.version = next_version(self.version)?;
        self.updated_at_unix_nanos = now;
        Ok(())
    }

    pub fn record_cancellation(
        &mut self,
        expected_version: i64,
        operation_id: &str,
        outcome: OperationOutcome,
        source: &str,
        reference: &str,
        actor: &str,
        now: i64,
        request_id: &str,
    ) -> Result<(), SdkError> {
        if self.version != expected_version {
            return Err(conflict("ORDERS_VERSION_CONFLICT"));
        }
        if self.status != OrderStatus::CancellationPending {
            return Err(conflict("ORDERS_CANCELLATION_STATE_CONFLICT"));
        }
        self.record_outcome(
            OperationKind::Cancellation,
            operation_id,
            outcome,
            source,
            reference,
            actor,
            now,
            request_id,
        )?;
        self.status = if outcome == OperationOutcome::Accepted {
            OrderStatus::Cancelled
        } else {
            OrderStatus::Confirmed
        };
        self.version = next_version(self.version)?;
        self.updated_at_unix_nanos = now;
        Ok(())
    }

    fn record_outcome(
        &mut self,
        kind: OperationKind,
        operation_id: &str,
        outcome: OperationOutcome,
        source: &str,
        reference: &str,
        actor: &str,
        now: i64,
        request_id: &str,
    ) -> Result<(), SdkError> {
        let operation_id = checked_id(operation_id, "ORDERS_OPERATION_ID_INVALID")?;
        let source = required(source, 120, "ORDERS_OUTCOME_SOURCE_REQUIRED")?;
        if source != "manual" {
            return Err(invalid("ORDERS_OUTCOME_SOURCE_UNSUPPORTED"));
        }
        let reference = required(reference, 500, "ORDERS_OUTCOME_REFERENCE_REQUIRED")?;
        let actor = required(actor, 254, "ORDERS_ACTOR_REQUIRED")?;
        let request_id = required(request_id, 120, "ORDERS_REQUEST_ID_REQUIRED")?;
        if now < self.updated_at_unix_nanos || now <= 0 {
            return Err(invalid("ORDERS_TIME_INVALID"));
        }
        let operation = self
            .operations
            .iter_mut()
            .find(|o| o.operation_id == operation_id && o.kind == kind)
            .ok_or_else(|| conflict("ORDERS_OPERATION_NOT_FOUND"))?;
        if operation.status != OperationStatus::Requested || now < operation.requested_at_unix_nanos
        {
            return Err(conflict("ORDERS_OPERATION_ALREADY_RECORDED"));
        }
        operation.status = if outcome == OperationOutcome::Accepted {
            OperationStatus::Acknowledged
        } else {
            OperationStatus::Rejected
        };
        operation.outcome = Some(outcome);
        operation.outcome_source = Some(source);
        operation.outcome_reference = Some(reference);
        operation.outcome_by = Some(actor);
        operation.outcome_at_unix_nanos = Some(now);
        operation.outcome_request_id = Some(request_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crm_sales::quotes::{QuoteApprovalPolicy, QuoteCalculation, QuotePriceSnapshot};

    fn accepted() -> AcceptedQuoteSnapshot {
        let price = QuotePriceSnapshot {
            catalog_item_id: "item-1".into(),
            catalog_item_version_id: "item-v1".into(),
            catalog_item_version_number: 1,
            item_kind: "product".into(),
            item_name: "Server".into(),
            unit: "each".into(),
            price_book_id: "book-1".into(),
            price_book_version_id: "book-v1".into(),
            price_book_version_number: 1,
            price_entry_id: "entry-1".into(),
            currency_code: "USD".into(),
            quantity_micros: 2_000_000,
            unit_minor: "12500".into(),
            resolved_total_minor: "25000".into(),
            effective_at_unix_nanos: 100,
            effective_from_unix_nanos: 10,
            effective_to_unix_nanos: None,
            customer_account_id: Some("account-1".into()),
            segment_id: None,
            channel_id: None,
            match_explanation: "exact".into(),
            promotion: None,
            configuration: None,
        };
        let calculation = QuoteCalculation::calculate(
            QuoteApprovalPolicy {
                version: 1,
                review_above_bps: 500,
                maximum_discount_bps: 5000,
            },
            vec![(price, 0)],
        )
        .unwrap();
        AcceptedQuoteSnapshot {
            quote: QuoteRevision {
                quote_id: "quote-1".into(),
                deal_id: "deal-1".into(),
                revision: 2,
                author: "seller@example.test".into(),
                expires_at_unix_nanos: 10_000,
                calculation,
            },
            status: QuoteStatus::Accepted,
            accepted_event_version: 5,
            accepted_event_at_unix_nanos: 500,
            accepted_request_id: "quote-accept-request".into(),
            acceptance: QuoteAcceptance {
                source: "email".into(),
                evidence_ref: "message-123".into(),
                occurred_at_unix_nanos: 450,
                recorded_by: "buyer@example.test".into(),
            },
        }
    }

    #[test]
    fn only_customer_accepted_quote_revision_can_create_order_and_snapshot_is_pinned() {
        let mut quote = accepted();
        quote.status = QuoteStatus::Approved;
        assert!(Order::create("order-1", quote, "admin@example.test", 600).is_err());
        let order = Order::create("order-1", accepted(), "admin@example.test", 600).unwrap();
        assert_eq!(order.quote.quote.revision, 2);
        assert_eq!(
            order.quote.quote.calculation.lines[0]
                .price
                .catalog_item_version_id,
            "item-v1"
        );
        assert_eq!(
            order.quote.quote.calculation.lines[0]
                .price
                .price_book_version_id,
            "book-v1"
        );
        assert_eq!(order.quote.quote.calculation.net_minor, "25000");
    }

    #[test]
    fn change_uses_cas_and_requires_reason() {
        let mut order = Order::create("order-1", accepted(), "admin@example.test", 600).unwrap();
        assert!(
            order
                .change(1, "", Some("PO-1"), None, "admin@example.test", 700)
                .is_err()
        );
        assert!(
            order
                .change(
                    2,
                    "Customer requested change",
                    Some("PO-1"),
                    None,
                    "admin@example.test",
                    700
                )
                .is_err()
        );
        order
            .change(
                1,
                "Customer requested change",
                Some("PO-1"),
                None,
                "admin@example.test",
                700,
            )
            .unwrap();
        assert_eq!(order.version, 2);
        assert_eq!(order.customer_reference.as_deref(), Some("PO-1"));
        order
            .change(
                2,
                "Delivery date updated",
                None,
                Some(800),
                "admin@example.test",
                800,
            )
            .unwrap();
        assert_eq!(order.customer_reference.as_deref(), Some("PO-1"));
        assert_eq!(order.requested_delivery_at_unix_nanos, Some(800));
    }

    #[test]
    fn fulfillment_requires_manual_ack_and_retries_are_versioned() {
        let mut order = Order::create("order-1", accepted(), "admin@example.test", 600).unwrap();
        order
            .request_fulfillment(1, "fulfill-1", "admin@example.test", 700)
            .unwrap();
        assert_eq!(order.status, OrderStatus::FulfillmentPending);
        assert!(
            order
                .record_fulfillment(
                    2,
                    "fulfill-1",
                    OperationOutcome::Accepted,
                    "webhook",
                    "provider-event-1",
                    "operator@example.test",
                    800,
                    "request-1"
                )
                .is_err(),
            "no external provider is configured; only explicit manual acknowledgment is supported"
        );
        assert!(
            order
                .record_fulfillment(
                    2,
                    "fulfill-1",
                    OperationOutcome::Accepted,
                    "manual",
                    "",
                    "operator@example.test",
                    800,
                    "request-1"
                )
                .is_err()
        );
        order
            .record_fulfillment(
                2,
                "fulfill-1",
                OperationOutcome::Rejected,
                "manual",
                "dispatch-failed",
                "operator@example.test",
                800,
                "request-1",
            )
            .unwrap();
        assert_eq!(order.status, OrderStatus::Confirmed);
        order
            .request_fulfillment(3, "fulfill-2", "admin@example.test", 900)
            .unwrap();
        order
            .record_fulfillment(
                4,
                "fulfill-2",
                OperationOutcome::Accepted,
                "manual",
                "warehouse-receipt-7",
                "operator@example.test",
                1000,
                "request-2",
            )
            .unwrap();
        assert_eq!(order.status, OrderStatus::Fulfilled);
    }

    #[test]
    fn cancellation_outcome_is_explicit_and_immutable_in_operation_history() {
        let mut order = Order::create("order-1", accepted(), "admin@example.test", 600).unwrap();
        order
            .request_cancellation(
                1,
                "cancel-1",
                "Customer withdrew order",
                "admin@example.test",
                700,
            )
            .unwrap();
        assert_eq!(order.status, OrderStatus::CancellationPending);
        order
            .record_cancellation(
                2,
                "cancel-1",
                OperationOutcome::Accepted,
                "manual",
                "cancel-ref-1",
                "operator@example.test",
                800,
                "request-3",
            )
            .unwrap();
        assert_eq!(order.status, OrderStatus::Cancelled);
        assert_eq!(
            order.operations[0].outcome_reference.as_deref(),
            Some("cancel-ref-1")
        );
        assert!(
            order
                .change(
                    3,
                    "late change",
                    Some("PO-1"),
                    None,
                    "admin@example.test",
                    900
                )
                .is_err()
        );
    }
}
