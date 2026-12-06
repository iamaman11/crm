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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant: Option<GrantReference>,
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

// The grant authorizes only registration, not a decision or a staff role.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantReference {
    pub grant_id: String,
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PartnerGrantScope {
    pub deal_id: String,
    pub deal_version: i64,
    pub partner_account_id: String,
    pub partner_account_version: i64,
    pub contribution: PartnerContribution,
    pub subject: String,
    pub member_version: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PartnerGrant {
    pub grant_id: String,
    pub tenant: String,
    pub scope: PartnerGrantScope,
    pub version: i64,
    pub issued_by: String,
    pub issued_at: i64,
    pub revoked_by: Option<String>,
    pub revoked_at: Option<i64>,
}

impl PartnerGrant {
    pub fn issue(
        grant_id: &str,
        tenant: &str,
        scope: PartnerGrantScope,
        issuer: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        if RecordId::try_new(grant_id.to_owned()).is_err()
            || grant_id.contains('/')
            || !valid(grant_id, 180)
            || !valid(tenant, 180)
            || !valid(issuer, 254)
            || !valid(&scope.subject, 254)
            || !scope.subject.contains('@')
            || scope.subject.starts_with("service:")
            || scope.member_version < 1
            || scope.deal_version < 1
            || scope.partner_account_version < 1
            || now <= 0
            || scope.expires_at <= now
        {
            return Err(invalid("SALES_PARTNER_GRANT_INVALID"));
        }
        Ok(Self {
            grant_id: grant_id.to_owned(),
            tenant: tenant.to_owned(),
            scope,
            version: 1,
            issued_by: issuer.to_owned(),
            issued_at: now,
            revoked_by: None,
            revoked_at: None,
        })
    }

    pub fn revoke(&self, expected: i64, actor: &str, now: i64) -> Result<Self, SdkError> {
        if expected != self.version || self.revoked_at.is_some() {
            return Err(conflict("SALES_PARTNER_GRANT_VERSION_CONFLICT"));
        }
        if !valid(actor, 254) || now < self.issued_at {
            return Err(invalid("SALES_PARTNER_GRANT_INVALID"));
        }
        Ok(Self {
            version: self
                .version
                .checked_add(1)
                .ok_or_else(|| conflict("SALES_PARTNER_GRANT_VERSION_CONFLICT"))?,
            revoked_by: Some(actor.to_owned()),
            revoked_at: Some(now),
            ..self.clone()
        })
    }

    pub fn permits(
        &self,
        reference: &GrantReference,
        scope: &PartnerGrantScope,
        tenant: &str,
        now: i64,
    ) -> bool {
        self.grant_id == reference.grant_id
            && self.version == reference.version
            && self.tenant == tenant
            && self.scope == *scope
            && self.revoked_at.is_none()
            && self.revoked_by.is_none()
            && now >= self.issued_at
            && now < self.scope.expires_at
    }
}
