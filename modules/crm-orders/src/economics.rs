//! Current, provider-free economics over original typed Orders facts.
//! Never identifies a quote/order, intent or operator observation as revenue.
use crate::{
    Order, OrderStatus,
    financial_reconciliation::{FinancialReconciliation, FinancialStatus},
    refund_intents::{RefundIntent, ReturnKind},
    settlement::{Settlement, SettlementMatch},
};
use crm_module_sdk::{ErrorCategory, SdkError};

fn invalid() -> SdkError {
    SdkError::new(
        "ORDER_ECONOMICS_SOURCE_INVALID",
        ErrorCategory::InvalidArgument,
        false,
        "Invalid order economics evidence.",
    )
}

fn exact(value: &str) -> Result<i128, SdkError> {
    let n: i64 = value.parse().map_err(|_| invalid())?;
    if n.to_string() != value {
        return Err(invalid());
    }
    Ok(i128::from(n))
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EconomicsAmounts {
    pub currency: String,
    pub order_count: u64,
    pub cancelled_count: u64,
    pub active_value: i128,
    pub cancelled_value: i128,
    pub discount: i128,
    pub known_cost: i128,
    pub known_margin: i128,
    pub unknown_cost_count: u64,
    pub return_intent: i128,
    pub refund_intent: i128,
    pub recorded_receipt: i128,
    pub recorded_refund: i128,
    pub settlement_count: u64,
    pub currency_mismatch_count: u64,
    pub financial_requested: u64,
    pub financial_unknown: u64,
    pub financial_reported: u64,
    pub financial_void: u64,
}

impl EconomicsAmounts {
    pub fn from_order(order: &Order) -> Result<Self, SdkError> {
        order.quote.validate()?;
        let calc = &order.quote.quote.calculation;
        let value = exact(&calc.net_minor)?;
        let mut result = Self {
            currency: calc.currency_code.clone(),
            order_count: 1,
            ..Self::default()
        };
        if order.status == OrderStatus::Cancelled {
            result.cancelled_count = 1;
            result.cancelled_value = value;
        } else {
            result.active_value = value;
            result.discount = exact(&calc.discount_minor)?;
            if let Some((cost, margin)) = calc
                .economics
                .as_ref()
                .and_then(|e| e.cost_minor.as_deref().zip(e.gross_margin_minor.as_deref()))
            {
                result.known_cost = exact(cost)?;
                result.known_margin = exact(margin)?;
            } else {
                result.unknown_cost_count = 1;
            }
        }
        Ok(result)
    }

    pub fn observe_intent(&mut self, intent: &RefundIntent) -> Result<(), SdkError> {
        if intent.request.currency_code != self.currency || intent.request.amount_minor <= 0 {
            return Err(invalid());
        }
        if intent.cancelled_at.is_none() {
            let field = match intent.request.kind {
                ReturnKind::Return => &mut self.return_intent,
                ReturnKind::Refund => &mut self.refund_intent,
            };
            *field = field
                .checked_add(i128::from(intent.request.amount_minor))
                .ok_or_else(invalid)?;
        }
        Ok(())
    }

    pub fn observe_settlement(&mut self, settlement: &Settlement) -> Result<(), SdkError> {
        if settlement.currency_code != self.currency
            || settlement.recorded_minor < 0
            || settlement.refunded_minor < 0
            || self.settlement_count != 0
        {
            return Err(invalid());
        }
        self.recorded_receipt = i128::from(settlement.recorded_minor);
        self.recorded_refund = i128::from(settlement.refunded_minor);
        self.settlement_count = 1;
        self.currency_mismatch_count =
            u64::from(settlement.match_state == SettlementMatch::CurrencyMismatch);
        Ok(())
    }

    pub fn observe_financial(&mut self, value: &FinancialReconciliation) -> Result<(), SdkError> {
        if value.currency_code != self.currency {
            return Err(invalid());
        }
        let field = match value.status {
            FinancialStatus::Requested => &mut self.financial_requested,
            FinancialStatus::Unknown => &mut self.financial_unknown,
            FinancialStatus::SourceReported => &mut self.financial_reported,
            FinancialStatus::Void => &mut self.financial_void,
            // No authoritative adapter in this runtime. Fail closed if a
            // future owner introduces a status this formula cannot interpret.
            FinancialStatus::Verified => return Err(invalid()),
        };
        *field = field.checked_add(1).ok_or_else(invalid)?;
        Ok(())
    }

    pub fn add(&mut self, value: &Self) -> Result<(), SdkError> {
        if self.currency != value.currency {
            return Err(invalid());
        }
        macro_rules! sum {
            ($($field:ident),+ $(,)?) => {
                $(self.$field = self.$field.checked_add(value.$field).ok_or_else(invalid)?;)+
            };
        }
        sum!(
            order_count,
            cancelled_count,
            active_value,
            cancelled_value,
            discount,
            known_cost,
            known_margin,
            unknown_cost_count,
            return_intent,
            refund_intent,
            recorded_receipt,
            recorded_refund,
            settlement_count,
            currency_mismatch_count,
            financial_requested,
            financial_unknown,
            financial_reported,
            financial_void,
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_exactly_and_never_combine_currencies() {
        let mut eur = EconomicsAmounts {
            currency: "EUR".into(),
            active_value: 9_007_199_254_740_993,
            ..Default::default()
        };
        let other = eur.clone();
        eur.add(&other).unwrap();
        assert_eq!(eur.active_value, 18_014_398_509_481_986);
        let usd = EconomicsAmounts {
            currency: "USD".into(),
            ..Default::default()
        };
        assert!(eur.add(&usd).is_err());
    }
}
