//! Operator-recorded settlement evidence, not payment execution or verification.
use crate::Order;
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid settlement evidence.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Settlement evidence conflict.",
    )
}

fn required(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value == value.trim()
        && !value.chars().any(char::is_control)
}

fn reference(value: &str) -> bool {
    required(value, 500)
        && !matches!(
            value.to_ascii_lowercase().as_str(),
            "unknown" | "none" | "n/a" | "null" | "-"
        )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementSource {
    BankStatement,
    ErpExport,
    OtherExternalRecord,
}

impl SettlementSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BankStatement => "bank_statement",
            Self::ErpExport => "erp_export",
            Self::OtherExternalRecord => "other_external_record",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementAction {
    Record,
    Review,
    Correct,
    Void,
}

impl SettlementAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Record => "record",
            Self::Review => "review",
            Self::Correct => "correct",
            Self::Void => "void",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementMatch {
    Unknown,
    Under,
    Matched,
    Over,
    CurrencyMismatch,
}

/// Direction of the operator-recorded external evidence, not execution.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettlementDirection {
    #[default]
    Receipt,
    Refund,
}

impl SettlementDirection {
    fn is_receipt(&self) -> bool {
        *self == Self::Receipt
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementFact {
    // Older persisted incoming evidence and its command digest remain unchanged.
    #[serde(default, skip_serializing_if = "SettlementDirection::is_receipt")]
    pub direction: SettlementDirection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_intent_id: Option<String>,
    pub amount_minor: i64,
    pub currency_code: String,
    pub occurred_at_unix_nanos: i64,
    pub evidence_reference: String,
}

impl SettlementFact {
    fn validate(&self, now: i64) -> Result<(), SdkError> {
        if self.amount_minor <= 0
            || self.return_intent_id.as_ref().is_some_and(|id| {
                self.direction != SettlementDirection::Refund
                    || !required(id, 500)
                    || id.contains('/')
                    || crm_module_sdk::RecordId::try_new(id.clone()).is_err()
            })
            || self.occurred_at_unix_nanos <= 0
            || self.occurred_at_unix_nanos > now
            || !reference(&self.evidence_reference)
            || self.currency_code.len() != 3
            || !self.currency_code.bytes().all(|c| c.is_ascii_uppercase())
        {
            return Err(invalid("ORDERS_SETTLEMENT_FACT_INVALID"));
        }
        crm_sales::quotes::quote_currency_precision(&self.currency_code)
            .map_err(|_| invalid("ORDERS_SETTLEMENT_CURRENCY_INVALID"))?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementCommand {
    pub action: SettlementAction,
    pub source: SettlementSource,
    pub source_reference: String,
    pub fact: Option<SettlementFact>,
    pub reason: String,
    pub expected_order_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementEvent {
    pub version: i64,
    pub order_version: i64,
    pub action: SettlementAction,
    pub source: SettlementSource,
    pub source_reference: String,
    pub fact: SettlementFact,
    pub reason: String,
    pub actor: String,
    pub request_id: String,
    pub recorded_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settlement {
    pub order_id: String,
    pub version: i64,
    pub order_version: i64,
    pub order_total_minor: i64,
    pub currency_code: String,
    pub currency_precision: u32,
    // Gross incoming evidence remains independent from outgoing refund evidence.
    pub recorded_minor: i64,
    #[serde(default)]
    pub refunded_minor: i64,
    pub match_state: SettlementMatch,
    // Each persisted receipt carries a constant-size projection. History is
    // loaded separately from immutable events, never embedded in the receipt.
    active_count: i64,
    currency_mismatch_count: i64,
    last_recorded_at_unix_nanos: i64,
    #[serde(skip)]
    pub events: Vec<SettlementEvent>,
    #[serde(skip)]
    pub next_history_before_version: Option<i64>,
}

impl Settlement {
    pub fn for_order(order: &Order) -> Result<Self, SdkError> {
        let calculation = &order.quote.quote.calculation;
        let order_total_minor = calculation
            .net_minor
            .parse::<i64>()
            .map_err(|_| invalid("ORDERS_SETTLEMENT_ORDER_TOTAL_INVALID"))?;
        if order_total_minor < 0 {
            return Err(invalid("ORDERS_SETTLEMENT_ORDER_TOTAL_INVALID"));
        }
        Ok(Self {
            order_id: order.order_id.clone(),
            version: 1,
            order_version: order.version,
            order_total_minor,
            currency_code: calculation.currency_code.clone(),
            currency_precision: calculation.currency_precision,
            recorded_minor: 0,
            refunded_minor: 0,
            match_state: SettlementMatch::Unknown,
            active_count: 0,
            currency_mismatch_count: 0,
            last_recorded_at_unix_nanos: 0,
            events: Vec::new(),
            next_history_before_version: None,
        })
    }

    /// Net operator-recorded evidence, not a balance or verified money movement.
    pub fn net_recorded_minor(&self) -> i64 {
        // Both components are nonnegative i64 values.
        self.recorded_minor - self.refunded_minor
    }

    pub fn apply(
        &mut self,
        expected: i64,
        command: &SettlementCommand,
        previous: Option<&SettlementEvent>,
        actor: &str,
        request_id: &str,
        now: i64,
    ) -> Result<SettlementEvent, SdkError> {
        if expected != self.version || command.expected_order_version != self.order_version {
            return Err(conflict("ORDERS_SETTLEMENT_VERSION_CONFLICT"));
        }
        if !reference(&command.source_reference)
            || !required(&command.reason, 1000)
            || !required(actor, 254)
            || !required(request_id, 120)
            || now <= 0
            || now < self.last_recorded_at_unix_nanos
            || previous.is_some_and(|event| {
                event.source != command.source
                    || event.source_reference != command.source_reference
                    || event.version > self.version
            })
        {
            return Err(invalid("ORDERS_SETTLEMENT_COMMAND_INVALID"));
        }
        let fact = match (command.action, previous, command.fact.as_ref()) {
            (SettlementAction::Record, None, Some(fact)) => {
                fact.validate(now)?;
                fact.clone()
            }
            (SettlementAction::Record, Some(_), _) => {
                return Err(conflict("ORDERS_SETTLEMENT_REFERENCE_DUPLICATE"));
            }
            (_, Some(e), _) if e.action == SettlementAction::Void => {
                return Err(conflict("ORDERS_SETTLEMENT_REFERENCE_VOID"));
            }
            (SettlementAction::Correct, Some(e), Some(fact))
                if fact.direction == e.fact.direction =>
            {
                let mut corrected = fact.clone();
                if let Some(intent) = &e.fact.return_intent_id {
                    if corrected
                        .return_intent_id
                        .as_ref()
                        .is_some_and(|value| value != intent)
                    {
                        return Err(conflict("ORDERS_RETURN_EVIDENCE_LINK_IMMUTABLE"));
                    }
                    corrected.return_intent_id = Some(intent.clone());
                }
                corrected.validate(now)?;
                if corrected == e.fact {
                    return Err(invalid("ORDERS_SETTLEMENT_TRANSITION_INVALID"));
                }
                corrected
            }
            (SettlementAction::Review, Some(e), None) if e.action != SettlementAction::Review => {
                e.fact.clone()
            }
            (SettlementAction::Void, Some(e), None) => e.fact.clone(),
            _ => return Err(invalid("ORDERS_SETTLEMENT_TRANSITION_INVALID")),
        };
        let version = self
            .version
            .checked_add(1)
            .ok_or_else(|| conflict("ORDERS_SETTLEMENT_VERSION_EXHAUSTED"))?;
        let event = SettlementEvent {
            version,
            order_version: self.order_version,
            action: command.action,
            source: command.source,
            source_reference: command.source_reference.clone(),
            fact,
            reason: command.reason.clone(),
            actor: actor.to_owned(),
            request_id: request_id.to_owned(),
            recorded_at_unix_nanos: now,
        };
        // Remove the previous active contribution and apply the new one.
        // Work is constant per command regardless of the history length.
        let mut recorded_minor = self.recorded_minor;
        let mut refunded_minor = self.refunded_minor;
        let mut active_count = self.active_count;
        let mut currency_mismatch_count = self.currency_mismatch_count;
        if let Some(old) = previous.filter(|old| old.action != SettlementAction::Void) {
            active_count -= 1;
            if old.fact.currency_code == self.currency_code {
                let amount = match old.fact.direction {
                    SettlementDirection::Receipt => &mut recorded_minor,
                    SettlementDirection::Refund => &mut refunded_minor,
                };
                *amount = amount
                    .checked_sub(old.fact.amount_minor)
                    .ok_or_else(|| invalid("ORDERS_SETTLEMENT_AMOUNT_OVERFLOW"))?;
            } else {
                currency_mismatch_count -= 1;
            }
        }
        if event.action != SettlementAction::Void {
            active_count += 1;
            if event.fact.currency_code == self.currency_code {
                let amount = match event.fact.direction {
                    SettlementDirection::Receipt => &mut recorded_minor,
                    SettlementDirection::Refund => &mut refunded_minor,
                };
                *amount = amount
                    .checked_add(event.fact.amount_minor)
                    .ok_or_else(|| invalid("ORDERS_SETTLEMENT_AMOUNT_OVERFLOW"))?;
            } else {
                currency_mismatch_count += 1;
            }
        }
        if recorded_minor < 0
            || refunded_minor < 0
            || active_count < 0
            || currency_mismatch_count < 0
            || currency_mismatch_count > active_count
        {
            return Err(invalid("ORDERS_SETTLEMENT_PROJECTION_INVALID"));
        }
        let match_state = if currency_mismatch_count > 0 {
            SettlementMatch::CurrencyMismatch
        } else if active_count == 0 {
            SettlementMatch::Unknown
        } else {
            match (recorded_minor - refunded_minor).cmp(&self.order_total_minor) {
                std::cmp::Ordering::Less => SettlementMatch::Under,
                std::cmp::Ordering::Equal => SettlementMatch::Matched,
                std::cmp::Ordering::Greater => SettlementMatch::Over,
            }
        };
        self.version = version;
        self.recorded_minor = recorded_minor;
        self.refunded_minor = refunded_minor;
        self.match_state = match_state;
        self.active_count = active_count;
        self.currency_mismatch_count = currency_mismatch_count;
        self.last_recorded_at_unix_nanos = now;
        Ok(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state() -> Settlement {
        Settlement {
            order_id: "order-1".into(),
            version: 1,
            order_version: 3,
            order_total_minor: 100,
            currency_code: "USD".into(),
            currency_precision: 2,
            recorded_minor: 0,
            refunded_minor: 0,
            match_state: SettlementMatch::Unknown,
            active_count: 0,
            currency_mismatch_count: 0,
            last_recorded_at_unix_nanos: 0,
            events: Vec::new(),
            next_history_before_version: None,
        }
    }

    fn command(reference: &str, amount: i64, currency: &str) -> SettlementCommand {
        SettlementCommand {
            action: SettlementAction::Record,
            source: SettlementSource::BankStatement,
            source_reference: reference.into(),
            fact: Some(SettlementFact {
                direction: SettlementDirection::Receipt,
                return_intent_id: None,
                amount_minor: amount,
                currency_code: currency.into(),
                occurred_at_unix_nanos: 10,
                evidence_reference: "statement-1/line-1".into(),
            }),
            reason: "Operator records supplied statement".into(),
            expected_order_version: 3,
        }
    }

    fn apply(state: &mut Settlement, command: &SettlementCommand) -> Result<(), SdkError> {
        let previous = state
            .events
            .iter()
            .rev()
            .find(|event| {
                event.source == command.source && event.source_reference == command.source_reference
            })
            .cloned();
        let event = state.apply(
            state.version,
            command,
            previous.as_ref(),
            "admin",
            "request",
            20,
        )?;
        state.events.push(event);
        Ok(())
    }

    #[test]
    fn exact_totals_correction_review_void_and_currency() {
        let mut state = state();
        let a = command("a", 40, "USD");
        apply(&mut state, &a).unwrap();
        assert_eq!(state.match_state, SettlementMatch::Under);
        assert!(apply(&mut state, &a).is_err());
        let mut b = command("b", 60, "USD");
        apply(&mut state, &b).unwrap();
        assert_eq!(state.match_state, SettlementMatch::Matched);
        b.action = SettlementAction::Correct;
        b.fact.as_mut().unwrap().amount_minor = 70;
        apply(&mut state, &b).unwrap();
        assert_eq!(state.match_state, SettlementMatch::Over);
        b.action = SettlementAction::Review;
        b.fact = None;
        apply(&mut state, &b).unwrap();
        assert_eq!(state.recorded_minor, 110);
        let mut c = command("c", 1, "EUR");
        apply(&mut state, &c).unwrap();
        assert_eq!(state.match_state, SettlementMatch::CurrencyMismatch);
        c.action = SettlementAction::Void;
        c.fact = None;
        apply(&mut state, &c).unwrap();
        assert_eq!(state.match_state, SettlementMatch::Over);
        b.action = SettlementAction::Void;
        apply(&mut state, &b).unwrap();
        assert_eq!(state.recorded_minor, 40);
        assert_eq!(state.events[1].fact.amount_minor, 60);
        assert_eq!(state.events[2].fact.amount_minor, 70);
        assert!(apply(&mut state, &command("c", 1, "EUR")).is_err());
    }

    #[test]
    fn correction_across_currencies_updates_only_active_contributions() {
        let mut state = state();
        let mut a = command("a", 40, "USD");
        let mut b = command("b", 60, "EUR");
        let mut c = command("c", 1, "EUR");
        apply(&mut state, &a).unwrap();
        apply(&mut state, &b).unwrap();
        apply(&mut state, &c).unwrap();
        assert_eq!(state.recorded_minor, 40);
        assert_eq!(state.match_state, SettlementMatch::CurrencyMismatch);
        b.action = SettlementAction::Correct;
        b.fact.as_mut().unwrap().currency_code = "USD".into();
        apply(&mut state, &b).unwrap();
        assert_eq!(state.recorded_minor, 100);
        assert_eq!(state.match_state, SettlementMatch::CurrencyMismatch);
        c.action = SettlementAction::Void;
        c.fact = None;
        apply(&mut state, &c).unwrap();
        assert_eq!(state.match_state, SettlementMatch::Matched);
        a.action = SettlementAction::Correct;
        a.fact.as_mut().unwrap().currency_code = "EUR".into();
        apply(&mut state, &a).unwrap();
        assert_eq!(state.recorded_minor, 60);
        assert_eq!(state.match_state, SettlementMatch::CurrencyMismatch);
        a.action = SettlementAction::Void;
        a.fact = None;
        apply(&mut state, &a).unwrap();
        assert_eq!(state.recorded_minor, 60);
        assert_eq!(state.match_state, SettlementMatch::Under);
    }

    #[test]
    fn long_history_does_not_limit_correction_or_void() {
        let mut state = state();
        let mut command = command("a", 1, "USD");
        apply(&mut state, &command).unwrap();
        command.action = SettlementAction::Correct;
        for amount in 2..=250 {
            command.fact.as_mut().unwrap().amount_minor = amount;
            apply(&mut state, &command).unwrap();
        }
        assert_eq!(state.recorded_minor, 250);
        assert_eq!(state.version, 251);
        let receipt = serde_json::to_string(&state).unwrap();
        assert!(!receipt.contains("\"events\""));
        assert!(receipt.len() < 500);
        command.action = SettlementAction::Void;
        command.fact = None;
        apply(&mut state, &command).unwrap();
        assert_eq!(state.match_state, SettlementMatch::Unknown);
        assert_eq!(state.recorded_minor, 0);
        assert_eq!(state.events.len(), 251);
    }

    #[test]
    fn refund_evidence_is_separate_and_net_is_exact() {
        let mut state = state();
        let receipt = command("incoming", 100, "USD");
        apply(&mut state, &receipt).unwrap();
        let mut refund = command("refund", 30, "USD");
        refund.fact.as_mut().unwrap().direction = SettlementDirection::Refund;
        apply(&mut state, &refund).unwrap();
        assert_eq!(state.recorded_minor, 100);
        assert_eq!(state.refunded_minor, 30);
        assert_eq!(state.net_recorded_minor(), 70);
        assert_eq!(state.match_state, SettlementMatch::Under);

        refund.action = SettlementAction::Correct;
        refund.fact.as_mut().unwrap().amount_minor = 20;
        apply(&mut state, &refund).unwrap();
        assert_eq!(state.net_recorded_minor(), 80);
        let before = state.clone();
        refund.fact.as_mut().unwrap().direction = SettlementDirection::Receipt;
        assert!(apply(&mut state, &refund).is_err());
        assert_eq!(state, before);

        refund.fact.as_mut().unwrap().direction = SettlementDirection::Refund;
        refund.fact.as_mut().unwrap().currency_code = "EUR".into();
        apply(&mut state, &refund).unwrap();
        assert_eq!(state.match_state, SettlementMatch::CurrencyMismatch);
        assert_eq!(state.refunded_minor, 0);
        refund.action = SettlementAction::Void;
        refund.fact = None;
        apply(&mut state, &refund).unwrap();
        assert_eq!(state.net_recorded_minor(), 100);
        assert_eq!(state.match_state, SettlementMatch::Matched);
    }

    #[test]
    fn old_incoming_evidence_deserializes_without_changing_digest_input() {
        let original = command("incoming", 25, "USD");
        let serialized = serde_json::to_string(&original).unwrap();
        assert!(!serialized.contains("direction"));
        let decoded: SettlementCommand = serde_json::from_str(&serialized).unwrap();
        assert_eq!(decoded, original);
        let mut old_state = serde_json::to_value(state()).unwrap();
        old_state.as_object_mut().unwrap().remove("refunded_minor");
        let decoded: Settlement = serde_json::from_value(old_state).unwrap();
        assert_eq!(decoded.refunded_minor, 0);
        assert_eq!(decoded.net_recorded_minor(), 0);
    }

    #[test]
    fn refund_only_evidence_can_be_negative_without_inventing_receipts() {
        let mut state = state();
        let mut refund = command("refund", i64::MAX, "USD");
        refund.fact.as_mut().unwrap().direction = SettlementDirection::Refund;
        apply(&mut state, &refund).unwrap();
        assert_eq!(state.recorded_minor, 0);
        assert_eq!(state.net_recorded_minor(), -i64::MAX);
        assert_eq!(state.match_state, SettlementMatch::Under);
        let before = state.clone();
        refund.source_reference = "another".into();
        assert!(apply(&mut state, &refund).is_err());
        assert_eq!(state, before);
    }

    #[test]
    fn stale_invalid_and_overflow_do_not_mutate() {
        let mut state = state();
        let first = command("a", i64::MAX, "USD");
        apply(&mut state, &first).unwrap();
        let previous = state.clone();
        assert!(apply(&mut state, &command("b", 1, "USD")).is_err());
        assert!(apply(&mut state, &command("unknown", 1, "USD")).is_err());
        assert!(apply(&mut state, &command("b", -1, "USD")).is_err());
        assert!(apply(&mut state, &command("b", 1, "ZZZ")).is_err());
        assert!(
            state
                .apply(1, &first, None, "admin", "request", 20)
                .is_err()
        );
        assert_eq!(state, previous);
    }
}
