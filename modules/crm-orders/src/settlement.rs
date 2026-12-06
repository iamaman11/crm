//! Operator-recorded settlement evidence, not payment execution or verification.
use crate::Order;
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettlementFact {
    pub amount_minor: i64,
    pub currency_code: String,
    pub occurred_at_unix_nanos: i64,
    pub evidence_reference: String,
}

impl SettlementFact {
    fn validate(&self, now: i64) -> Result<(), SdkError> {
        if self.amount_minor <= 0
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
    pub recorded_minor: i64,
    pub match_state: SettlementMatch,
    pub events: Vec<SettlementEvent>,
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
            match_state: SettlementMatch::Unknown,
            events: Vec::new(),
        })
    }

    fn totals(&self, events: &[SettlementEvent]) -> Result<(i64, SettlementMatch), SdkError> {
        let mut active = BTreeMap::new();
        for event in events {
            active.insert((event.source, event.source_reference.as_str()), event);
        }
        let mut total = 0i64;
        let mut any = false;
        let mut mismatch = false;
        for event in active.values() {
            if event.action == SettlementAction::Void {
                continue;
            }
            any = true;
            if event.fact.currency_code == self.currency_code {
                total = total
                    .checked_add(event.fact.amount_minor)
                    .ok_or_else(|| invalid("ORDERS_SETTLEMENT_AMOUNT_OVERFLOW"))?;
            } else {
                mismatch = true;
            }
        }
        let state = if mismatch {
            SettlementMatch::CurrencyMismatch
        } else if !any {
            SettlementMatch::Unknown
        } else {
            match total.cmp(&self.order_total_minor) {
                std::cmp::Ordering::Less => SettlementMatch::Under,
                std::cmp::Ordering::Equal => SettlementMatch::Matched,
                std::cmp::Ordering::Greater => SettlementMatch::Over,
            }
        };
        Ok((total, state))
    }

    pub fn apply(
        &mut self,
        expected: i64,
        command: &SettlementCommand,
        actor: &str,
        request_id: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        if expected != self.version || command.expected_order_version != self.order_version {
            return Err(conflict("ORDERS_SETTLEMENT_VERSION_CONFLICT"));
        }
        if !reference(&command.source_reference)
            || !required(&command.reason, 1000)
            || !required(actor, 254)
            || !required(request_id, 120)
            || now <= 0
            || self
                .events
                .last()
                .is_some_and(|e| now < e.recorded_at_unix_nanos)
        {
            return Err(invalid("ORDERS_SETTLEMENT_COMMAND_INVALID"));
        }
        // Keep the receipt snapshot bounded; a larger ledger is a different scope.
        if self.events.len() >= 200 {
            return Err(conflict("ORDERS_SETTLEMENT_HISTORY_LIMIT"));
        }
        let previous =
            self.events.iter().rev().find(|e| {
                e.source == command.source && e.source_reference == command.source_reference
            });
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
            (SettlementAction::Correct, Some(e), Some(fact)) if fact != &e.fact => {
                fact.validate(now)?;
                fact.clone()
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
        let mut events = self.events.clone();
        events.push(SettlementEvent {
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
        });
        let (recorded_minor, match_state) = self.totals(&events)?;
        self.events = events;
        self.version = version;
        self.recorded_minor = recorded_minor;
        self.match_state = match_state;
        Ok(())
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
            match_state: SettlementMatch::Unknown,
            events: Vec::new(),
        }
    }

    fn command(reference: &str, amount: i64, currency: &str) -> SettlementCommand {
        SettlementCommand {
            action: SettlementAction::Record,
            source: SettlementSource::BankStatement,
            source_reference: reference.into(),
            fact: Some(SettlementFact {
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
        state.apply(state.version, command, "admin", "request", 20)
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
    fn stale_invalid_and_overflow_do_not_mutate() {
        let mut state = state();
        let first = command("a", i64::MAX, "USD");
        apply(&mut state, &first).unwrap();
        let previous = state.clone();
        assert!(apply(&mut state, &command("b", 1, "USD")).is_err());
        assert!(apply(&mut state, &command("unknown", 1, "USD")).is_err());
        assert!(apply(&mut state, &command("b", -1, "USD")).is_err());
        assert!(apply(&mut state, &command("b", 1, "ZZZ")).is_err());
        assert!(state.apply(1, &first, "admin", "request", 20).is_err());
        assert_eq!(state, previous);
    }
}
