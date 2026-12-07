//! Internal return/refund requests. No payment or provider side effect.
use crate::{Order, OrderStatus};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReturnKind {
    Return,
    Refund,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestIntent {
    pub kind: ReturnKind,
    pub amount_minor: i64,
    pub currency_code: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RefundIntent {
    pub intent_id: String,
    pub order_id: String,
    pub order_version: i64,
    pub version: i64,
    pub request: RequestIntent,
    pub requested_by: String,
    pub requested_at: i64,
    pub cancelled_by: Option<String>,
    pub cancelled_at: Option<i64>,
    pub cancellation_reason: Option<String>,
    /// Current derived reconciliation, never persisted in an intent receipt.
    #[serde(skip)]
    pub reconciled_minor: i64,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid return or refund intent.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Return or refund intent conflict.",
    )
}

fn valid_reason(reason: &str) -> bool {
    !reason.is_empty()
        && reason == reason.trim()
        && reason.len() <= 1000
        && !reason.chars().any(char::is_control)
}

impl RefundIntent {
    pub fn request(
        intent_id: &str,
        order: &Order,
        expected_order_version: i64,
        input: RequestIntent,
        actor: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        if RecordId::try_new(intent_id.to_owned()).is_err()
            || intent_id != intent_id.trim()
            || intent_id.contains('/')
            || !valid_reason(&input.reason)
            || actor.trim().is_empty()
            || now < order.updated_at_unix_nanos
            || now <= 0
            || input.amount_minor <= 0
        {
            return Err(invalid("ORDERS_RETURN_INTENT_INVALID"));
        }
        let calculation = &order.quote.quote.calculation;
        let total: i64 = calculation
            .net_minor
            .parse()
            .map_err(|_| invalid("ORDERS_RETURN_TOTAL_INVALID"))?;
        if input.currency_code != calculation.currency_code || input.amount_minor > total {
            return Err(invalid("ORDERS_RETURN_AMOUNT_INVALID"));
        }
        if order.version != expected_order_version
            || (input.kind == ReturnKind::Return && order.status != OrderStatus::Fulfilled)
        {
            return Err(conflict("ORDERS_RETURN_ORDER_STATE_CONFLICT"));
        }
        Ok(Self {
            intent_id: intent_id.to_owned(),
            order_id: order.order_id.clone(),
            order_version: order.version,
            version: 1,
            request: input,
            requested_by: actor.to_owned(),
            requested_at: now,
            cancelled_by: None,
            cancelled_at: None,
            cancellation_reason: None,
            reconciled_minor: 0,
        })
    }

    pub fn cancel(
        &self,
        expected: i64,
        reason: &str,
        actor: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        if expected != self.version || self.cancelled_at.is_some() || self.reconciled_minor > 0 {
            return Err(conflict("ORDERS_RETURN_INTENT_VERSION_CONFLICT"));
        }
        if !valid_reason(reason) || actor.trim().is_empty() || now < self.requested_at {
            return Err(invalid("ORDERS_RETURN_INTENT_INVALID"));
        }
        Ok(Self {
            version: self
                .version
                .checked_add(1)
                .ok_or_else(|| conflict("ORDERS_RETURN_INTENT_VERSION_CONFLICT"))?,
            cancelled_by: Some(actor.to_owned()),
            cancelled_at: Some(now),
            cancellation_reason: Some(reason.to_owned()),
            ..self.clone()
        })
    }
}
