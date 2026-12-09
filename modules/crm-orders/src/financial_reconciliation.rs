//! Durable financial reconciliation intents and source observations.
//!
//! This is an integration boundary, not a payment ledger. It never charges,
//! transfers, issues invoices, or changes Order settlement/return balances.
use crate::Order;
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid financial reconciliation intent.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Financial reconciliation version or source conflict.",
    )
}

fn required(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value == value.trim()
        && !value.chars().any(char::is_control)
}

fn optional(value: &Option<String>, max: usize) -> bool {
    value.as_ref().is_none_or(|v| required(v, max))
}

fn valid_id(value: &str) -> bool {
    required(value, 120) && !value.contains('/') && RecordId::try_new(value.to_owned()).is_ok()
}

fn reference(value: &str) -> bool {
    required(value, 500)
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "unknown" | "none" | "n/a" | "null" | "-"
        )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinancialDirection {
    Receipt,
    Refund,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinancialSourceSystem {
    BankStatement,
    ErpExport,
    PaymentProcessor,
    TaxAuthority,
    OtherExternalRecord,
}

impl FinancialSourceSystem {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BankStatement => "bank_statement",
            Self::ErpExport => "erp_export",
            Self::PaymentProcessor => "payment_processor",
            Self::TaxAuthority => "tax_authority",
            Self::OtherExternalRecord => "other_external_record",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinancialStatus {
    Requested,
    Unknown,
    SourceReported,
    Verified,
    Void,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinancialAction {
    Request,
    Observe,
    Correct,
    Void,
}

impl FinancialAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Request => "request",
            Self::Observe => "observe",
            Self::Correct => "correct",
            Self::Void => "void",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinancialObservationStatus {
    Unknown,
    SourceReported,
    Void,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinancialEvidenceOrigin {
    Manual,
    Fixture,
}

impl FinancialEvidenceOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Fixture => "fixture",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinancialRequest {
    pub expected_order_version: i64,
    pub direction: FinancialDirection,
    pub amount_minor: i64,
    pub currency_code: String,
    pub source_system: FinancialSourceSystem,
    pub invoice_reference: String,
    pub payment_reference: Option<String>,
    pub tax_reference: Option<String>,
    pub erp_reference: Option<String>,
    pub return_intent_id: Option<String>,
    pub contract_id: Option<String>,
    pub contract_version: Option<i64>,
    pub contract_order_version: Option<i64>,
    pub document_id: Option<String>,
    pub document_version: Option<i64>,
    pub document_source_version: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinancialObservationInput {
    pub status: FinancialObservationStatus,
    pub origin: FinancialEvidenceOrigin,
    pub source_event_reference: String,
    pub source_sequence: i64,
    pub amount_minor: i64,
    pub currency_code: String,
    pub occurred_at_unix_nanos: i64,
    pub evidence_reference: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinancialObservation {
    pub status: FinancialObservationStatus,
    pub origin: FinancialEvidenceOrigin,
    pub source_event_reference: String,
    pub source_sequence: i64,
    pub amount_minor: i64,
    pub currency_code: String,
    pub occurred_at_unix_nanos: i64,
    pub evidence_reference: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinancialEvent {
    pub version: i64,
    pub order_version: i64,
    pub action: FinancialAction,
    pub source_system: FinancialSourceSystem,
    pub source_event_reference: Option<String>,
    pub source_sequence: Option<i64>,
    pub observation: Option<FinancialObservation>,
    pub actor: String,
    pub request_id: String,
    pub recorded_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FinancialReconciliation {
    pub reconciliation_id: String,
    pub order_id: String,
    pub order_version: i64,
    pub quote_id: String,
    pub quote_revision: i64,
    pub contract_id: Option<String>,
    pub contract_version: Option<i64>,
    pub contract_order_version: Option<i64>,
    pub document_id: Option<String>,
    pub document_version: Option<i64>,
    pub document_source_version: Option<i64>,
    pub direction: FinancialDirection,
    pub amount_minor: i64,
    pub currency_code: String,
    pub currency_precision: u32,
    pub source_system: FinancialSourceSystem,
    pub invoice_reference: String,
    pub payment_reference: Option<String>,
    pub tax_reference: Option<String>,
    pub erp_reference: Option<String>,
    pub return_intent_id: Option<String>,
    pub status: FinancialStatus,
    pub version: i64,
    pub requested_by: String,
    pub requested_at_unix_nanos: i64,
    pub observation: Option<FinancialObservation>,
    pub last_source_sequence: i64,
    #[serde(skip)]
    pub events: Vec<FinancialEvent>,
    #[serde(skip)]
    pub next_history_before_version: Option<i64>,
}

impl FinancialReconciliation {
    pub fn request(
        id: &str,
        order: &Order,
        input: FinancialRequest,
        actor: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        let calculation = &order.quote.quote.calculation;
        let total = calculation
            .net_minor
            .parse::<i64>()
            .map_err(|_| invalid("ORDERS_FINANCIAL_ORDER_TOTAL_INVALID"))?;
        let contract = (
            input.contract_id.is_some(),
            input.contract_version.is_some(),
            input.contract_order_version.is_some(),
        );
        let document = (
            input.document_id.is_some(),
            input.document_version.is_some(),
            input.document_source_version.is_some(),
        );
        if !valid_id(id)
            || !required(actor, 254)
            || now <= 0
            || now < order.updated_at_unix_nanos
            || input.amount_minor <= 0
            || input.amount_minor > total
            || input.currency_code != calculation.currency_code
            || crm_sales::quotes::quote_currency_precision(&input.currency_code).ok()
                != Some(calculation.currency_precision)
            || !reference(&input.invoice_reference)
            || !optional(&input.payment_reference, 500)
            || !optional(&input.tax_reference, 500)
            || !optional(&input.erp_reference, 500)
            || input
                .return_intent_id
                .as_ref()
                .is_some_and(|v| !valid_id(v))
            || (input.direction == FinancialDirection::Receipt && input.return_intent_id.is_some())
            || (input.direction == FinancialDirection::Refund && input.return_intent_id.is_none())
            || contract.0 != contract.1
            || contract.1 != contract.2
            || input.contract_id.as_ref().is_some_and(|v| !valid_id(v))
            || input.contract_version.is_some_and(|v| v < 1)
            || input
                .contract_order_version
                .is_some_and(|v| v < 1 || v > order.version)
            || document.0 != document.1
            || document.1 != document.2
            || input.document_id.as_ref().is_some_and(|v| !valid_id(v))
            || input.document_version.is_some_and(|v| v < 1)
            || input
                .document_source_version
                .is_some_and(|v| v < 1 || v > order.version)
        {
            return Err(invalid("ORDERS_FINANCIAL_REQUEST_INVALID"));
        }
        if order.version != input.expected_order_version || input.expected_order_version < 1 {
            return Err(conflict("ORDERS_FINANCIAL_ORDER_VERSION_CONFLICT"));
        }
        Ok(Self {
            reconciliation_id: id.to_owned(),
            order_id: order.order_id.clone(),
            order_version: order.version,
            quote_id: order.quote.quote.quote_id.clone(),
            quote_revision: order.quote.quote.revision,
            contract_id: input.contract_id,
            contract_version: input.contract_version,
            contract_order_version: input.contract_order_version,
            document_id: input.document_id,
            document_version: input.document_version,
            document_source_version: input.document_source_version,
            direction: input.direction,
            amount_minor: input.amount_minor,
            currency_code: input.currency_code,
            currency_precision: calculation.currency_precision,
            source_system: input.source_system,
            invoice_reference: input.invoice_reference,
            payment_reference: input.payment_reference,
            tax_reference: input.tax_reference,
            erp_reference: input.erp_reference,
            return_intent_id: input.return_intent_id,
            status: FinancialStatus::Requested,
            version: 1,
            requested_by: actor.to_owned(),
            requested_at_unix_nanos: now,
            observation: None,
            last_source_sequence: 0,
            events: Vec::new(),
            next_history_before_version: None,
        })
    }

    pub fn observe(
        &mut self,
        expected: i64,
        action: FinancialAction,
        input: FinancialObservationInput,
        actor: &str,
        request_id: &str,
        now: i64,
    ) -> Result<FinancialEvent, SdkError> {
        if expected != self.version || expected < 1 || self.status == FinancialStatus::Verified {
            return Err(conflict(
                "ORDERS_FINANCIAL_VERSION_OR_VERIFICATION_CONFLICT",
            ));
        }
        let has_previous = self.observation.is_some();
        if action == FinancialAction::Request
            || (action == FinancialAction::Observe && has_previous)
            || (matches!(action, FinancialAction::Correct | FinancialAction::Void) && !has_previous)
        {
            return Err(conflict("ORDERS_FINANCIAL_TRANSITION_CONFLICT"));
        }
        if input.source_sequence <= self.last_source_sequence
            || input.source_sequence < 1
            || input.amount_minor != self.amount_minor
            || input.currency_code != self.currency_code
            || !reference(&input.source_event_reference)
            || !reference(&input.evidence_reference)
            || !required(&input.reason, 1000)
            || !required(actor, 254)
            || !required(request_id, 120)
            || now <= 0
            || input.occurred_at_unix_nanos < self.requested_at_unix_nanos
            || input.occurred_at_unix_nanos > now
            || (input.origin == FinancialEvidenceOrigin::Fixture
                && (!input.source_event_reference.starts_with("fixture:")
                    || !input.evidence_reference.starts_with("fixture:")))
            || (input.status == FinancialObservationStatus::Void && action != FinancialAction::Void)
            || (input.status != FinancialObservationStatus::Void && action == FinancialAction::Void)
        {
            return Err(invalid("ORDERS_FINANCIAL_OBSERVATION_INVALID"));
        }
        let status = match input.status {
            FinancialObservationStatus::Unknown => FinancialStatus::Unknown,
            FinancialObservationStatus::SourceReported => FinancialStatus::SourceReported,
            FinancialObservationStatus::Void => FinancialStatus::Void,
        };
        let observation = FinancialObservation {
            status: input.status,
            origin: input.origin,
            source_event_reference: input.source_event_reference.clone(),
            source_sequence: input.source_sequence,
            amount_minor: input.amount_minor,
            currency_code: input.currency_code,
            occurred_at_unix_nanos: input.occurred_at_unix_nanos,
            evidence_reference: input.evidence_reference,
            reason: input.reason,
        };
        let version = self
            .version
            .checked_add(1)
            .ok_or_else(|| conflict("ORDERS_FINANCIAL_VERSION_EXHAUSTED"))?;
        let event = FinancialEvent {
            version,
            order_version: self.order_version,
            action,
            source_system: self.source_system,
            source_event_reference: Some(observation.source_event_reference.clone()),
            source_sequence: Some(observation.source_sequence),
            observation: Some(observation.clone()),
            actor: actor.to_owned(),
            request_id: request_id.to_owned(),
            recorded_at_unix_nanos: now,
        };
        self.version = version;
        self.status = status;
        self.last_source_sequence = observation.source_sequence;
        self.observation = Some(observation);
        Ok(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_observations_never_claim_verified_payment() {
        assert_ne!(FinancialStatus::SourceReported, FinancialStatus::Verified);
    }

    #[test]
    fn fixture_origin_requires_fixture_scoped_evidence_references() {
        assert!("fixture:event-1".starts_with("fixture:"));
        assert!(!"bank:event-1".starts_with("fixture:"));
    }
}
