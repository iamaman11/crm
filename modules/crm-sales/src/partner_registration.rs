//! Explicit partner claims and decisions, not inferred commercial attribution.
use crate::{Deal, DealStatus};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartnerContribution {
    Source,
    Influence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartnerDecision {
    Accept,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegistrationInput {
    pub partner_account_id: String,
    pub contribution: PartnerContribution,
    pub source_reference: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Decision {
    pub outcome: PartnerDecision,
    pub reason: String,
    pub actor: String,
    pub at_unix_nanos: i64,
    pub deal_version: i64,
    pub partner_account_version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PartnerRegistration {
    pub registration_id: String,
    pub deal_id: String,
    pub deal_version: i64,
    pub partner_account_version: i64,
    pub version: i64,
    pub input: RegistrationInput,
    pub registered_by: String,
    pub registered_at: i64,
    pub decision: Option<Decision>,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid partner registration.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Partner registration conflict.",
    )
}

fn valid(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value == value.trim()
        && !value.chars().any(char::is_control)
}

impl PartnerRegistration {
    pub fn register(
        registration_id: &str,
        deal: &Deal,
        input: RegistrationInput,
        partner_account_version: i64,
        actor: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        if RecordId::try_new(registration_id.to_owned()).is_err()
            || registration_id.contains('/')
            || registration_id != registration_id.trim()
            || RecordId::try_new(input.partner_account_id.clone()).is_err()
            || !valid(&input.source_reference, 500)
            || !valid(actor, 254)
            || now <= 0
            || partner_account_version <= 0
            || deal
                .account()
                .is_some_and(|account| account.resource_id == input.partner_account_id)
        {
            return Err(invalid("SALES_PARTNER_REGISTRATION_INVALID"));
        }
        if deal.status() != DealStatus::Open {
            return Err(conflict("SALES_PARTNER_DEAL_CLOSED"));
        }
        Ok(Self {
            registration_id: registration_id.to_owned(),
            deal_id: deal.deal_id().as_str().to_owned(),
            deal_version: deal.version(),
            partner_account_version,
            version: 1,
            input,
            registered_by: actor.to_owned(),
            registered_at: now,
            decision: None,
        })
    }

    pub fn decide(&self, expected: i64, deal: &Deal, decision: Decision) -> Result<Self, SdkError> {
        if self.version != expected
            || self.decision.is_some()
            || deal.deal_id().as_str() != self.deal_id
            || deal.version() != decision.deal_version
            || deal.status() != DealStatus::Open
        {
            return Err(conflict("SALES_PARTNER_REGISTRATION_VERSION_CONFLICT"));
        }
        if !valid(&decision.reason, 1000)
            || !valid(&decision.actor, 254)
            || decision.at_unix_nanos < self.registered_at
            || decision.partner_account_version <= 0
            || deal
                .account()
                .is_some_and(|account| account.resource_id == self.input.partner_account_id)
        {
            return Err(invalid("SALES_PARTNER_DECISION_INVALID"));
        }
        Ok(Self {
            version: self
                .version
                .checked_add(1)
                .ok_or_else(|| conflict("SALES_PARTNER_REGISTRATION_VERSION_CONFLICT"))?,
            decision: Some(decision),
            ..self.clone()
        })
    }
}
