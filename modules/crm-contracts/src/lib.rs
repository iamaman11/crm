#![forbid(unsafe_code)]

//! Contracts owns effective-dated commercial commitments, not Orders,
//! Quotes, signatures, or billing. Subscription terms and entitlements extend
//! this same commercial owner.
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use crm_orders::{Order, OrderStatus};
use serde::{Deserialize, Serialize};

pub mod service_terms;
pub mod subscriptions;

pub const MODULE_ID: &str = "crm.contracts";

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid contract input.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Contract state or source has changed.",
    )
}

fn id(value: &str) -> Result<String, SdkError> {
    if value.trim() != value || value.contains('/') {
        return Err(invalid("CONTRACTS_ID_INVALID"));
    }
    RecordId::try_new(value.to_owned())
        .map(|v| v.as_str().to_owned())
        .map_err(|_| invalid("CONTRACTS_ID_INVALID"))
}

fn required(value: &str, max: usize) -> Result<String, SdkError> {
    let value = value.trim();
    if value.is_empty() || value.len() > max || value.chars().any(|c| c.is_control() && c != '\n') {
        return Err(invalid("CONTRACTS_TEXT_INVALID"));
    }
    Ok(value.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Terms {
    pub effective_from: i64,
    pub expires_at: i64,
    pub terms: String,
    pub obligations: Vec<String>,
    pub renewal_reference: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_terms: Option<service_terms::ContractServiceTerms>,
}

impl Terms {
    pub fn validate(self) -> Result<Self, SdkError> {
        if self.effective_from <= 0
            || self.expires_at <= self.effective_from
            || self.obligations.len() > 100
        {
            return Err(invalid("CONTRACTS_EFFECTIVE_INTERVAL_INVALID"));
        }
        let terms = required(&self.terms, 16000)?;
        let obligations = self
            .obligations
            .iter()
            .map(|v| required(v, 2000))
            .collect::<Result<Vec<_>, _>>()?;
        let renewal_reference = self
            .renewal_reference
            .as_deref()
            .map(|v| required(v, 254))
            .transpose()?;
        Ok(Self {
            terms,
            obligations,
            renewal_reference,
            ..self
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Revision {
    pub version: i64,
    pub terms: Terms,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub renewed_from_revision: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Execution {
    pub reference: String,
    pub recorded_by: String,
    pub recorded_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Termination {
    pub effective_at: i64,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectiveState {
    Draft,
    Scheduled,
    Active,
    Expired,
    Terminated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contract {
    pub contract_id: String,
    pub source: Order,
    pub version: i64,
    pub revisions: Vec<Revision>,
    pub execution: Option<Execution>,
    pub termination: Option<Termination>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Contract {
    pub fn validate_source(
        source: &Order,
        order_id: &str,
        expected: i64,
        account_id: &str,
    ) -> Result<(), SdkError> {
        id(order_id)?;
        id(account_id)?;
        if expected < 1 || source.order_id != order_id || source.version != expected {
            return Err(conflict("CONTRACTS_SOURCE_VERSION_MISMATCH"));
        }
        if !matches!(
            source.status,
            OrderStatus::Confirmed | OrderStatus::Fulfilled
        ) {
            return Err(conflict("CONTRACTS_SOURCE_INELIGIBLE"));
        }
        if source.account_id.as_deref() != Some(account_id)
            || source.quote.quote.calculation.lines.iter().any(|line| {
                line.price
                    .customer_account_id
                    .as_deref()
                    .is_some_and(|id| id != account_id)
            })
        {
            return Err(conflict("CONTRACTS_SOURCE_ACCOUNT_MISMATCH"));
        }
        source.quote.validate()?;
        Ok(())
    }

    pub fn create(
        contract_id: &str,
        source: Order,
        expected: i64,
        account_id: &str,
        terms: Terms,
        now: i64,
    ) -> Result<Self, SdkError> {
        let contract_id = id(contract_id)?;
        Self::validate_source(&source, &source.order_id, expected, account_id)?;
        if now <= 0 || now < source.updated_at_unix_nanos {
            return Err(invalid("CONTRACTS_TIME_INVALID"));
        }
        let terms = terms.validate()?;
        let value = Self {
            contract_id,
            source,
            version: 1,
            revisions: vec![Revision {
                version: 1,
                terms,
                reason: "initial".into(),
                renewed_from_revision: None,
            }],
            execution: None,
            termination: None,
            created_at: now,
            updated_at: now,
        };
        value.validate_service_terms(value.latest_terms()?)?;
        Ok(value)
    }

    fn next(&self, expected: i64, now: i64) -> Result<i64, SdkError> {
        if self.version != expected || expected < 1 {
            return Err(conflict("CONTRACTS_VERSION_CONFLICT"));
        }
        if now <= 0 || now < self.updated_at {
            return Err(invalid("CONTRACTS_TIME_INVALID"));
        }
        self.version
            .checked_add(1)
            .ok_or_else(|| conflict("CONTRACTS_VERSION_EXHAUSTED"))
    }

    pub fn execute(
        &mut self,
        expected: i64,
        reference: &str,
        actor: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        let version = self.next(expected, now)?;
        if self.execution.is_some()
            || self.termination.is_some()
            || now >= self.latest_terms()?.expires_at
        {
            return Err(conflict("CONTRACTS_EXECUTION_STATE_CONFLICT"));
        }
        let execution = Execution {
            reference: required(reference, 254)?,
            recorded_by: required(actor, 254)?,
            recorded_at: now,
        };
        self.execution = Some(execution);
        self.version = version;
        self.updated_at = now;
        Ok(())
    }

    fn validate_service_terms(&self, terms: &Terms) -> Result<(), SdkError> {
        if let Some(service_terms) = &terms.service_terms {
            service_terms.validate_against(self)?;
        }
        Ok(())
    }

    pub fn latest_terms(&self) -> Result<&Terms, SdkError> {
        self.revisions
            .last()
            .map(|v| &v.terms)
            .ok_or_else(|| conflict("CONTRACTS_TERMS_MISSING"))
    }

    pub fn amend(
        &mut self,
        expected: i64,
        terms: Terms,
        reason: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        let version = self.next(expected, now)?;
        let mut terms = terms.validate()?;
        let previous = self.latest_terms()?;
        // Older clients omit the additive field. Only a supplied structure
        // changes existing structured commitments.
        if terms.service_terms.is_none() {
            terms.service_terms = previous.service_terms.clone();
        }
        self.validate_service_terms(&terms)?;
        if self.execution.is_none()
            || self.termination.is_some()
            || now >= previous.expires_at
            || terms.effective_from < now
            || terms.effective_from <= previous.effective_from
            || terms.effective_from > previous.expires_at
        {
            return Err(conflict("CONTRACTS_AMENDMENT_INTERVAL_CONFLICT"));
        }
        let reason = required(reason, 1000)?;
        self.revisions.push(Revision {
            version,
            terms,
            reason,
            renewed_from_revision: None,
        });
        self.version = version;
        self.updated_at = now;
        Ok(())
    }

    /// Record a contiguous, prospective renewal of the exact latest terms revision.
    /// The original commercial lineage and all prior revisions remain unchanged.
    pub fn renew(
        &mut self,
        expected: i64,
        previous_revision: i64,
        terms: Terms,
        reason: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        self.next(expected, now)?;
        let previous = self
            .revisions
            .last()
            .ok_or_else(|| conflict("CONTRACTS_TERMS_MISSING"))?;
        if previous.version != previous_revision
            || terms.effective_from != previous.terms.expires_at
        {
            return Err(conflict("CONTRACTS_RENEWAL_REVISION_OR_INTERVAL_CONFLICT"));
        }
        if terms
            .renewal_reference
            .as_deref()
            .is_none_or(|reference| reference.trim().is_empty())
        {
            return Err(invalid("CONTRACTS_RENEWAL_REFERENCE_REQUIRED"));
        }
        self.amend(expected, terms, reason, now)?;
        self.revisions
            .last_mut()
            .ok_or_else(|| conflict("CONTRACTS_TERMS_MISSING"))?
            .renewed_from_revision = Some(previous_revision);
        Ok(())
    }

    pub fn terminate(
        &mut self,
        expected: i64,
        effective_at: i64,
        reason: &str,
        now: i64,
    ) -> Result<(), SdkError> {
        let version = self.next(expected, now)?;
        let previous = self.latest_terms()?;
        if self.execution.is_none()
            || self.termination.is_some()
            || effective_at < now
            || effective_at < previous.effective_from
            || effective_at >= previous.expires_at
        {
            return Err(conflict("CONTRACTS_TERMINATION_INTERVAL_CONFLICT"));
        }
        let reason = required(reason, 1000)?;
        self.termination = Some(Termination {
            effective_at,
            reason,
        });
        self.version = version;
        self.updated_at = now;
        Ok(())
    }

    pub fn terms_as_of(&self, at: i64) -> Option<&Revision> {
        revision_at(&self.revisions, at)
    }

    pub fn state_as_of(&self, at: i64) -> EffectiveState {
        if self.execution.as_ref().is_none_or(|e| e.recorded_at > at) {
            return EffectiveState::Draft;
        }
        if self
            .termination
            .as_ref()
            .is_some_and(|v| at >= v.effective_at)
        {
            return EffectiveState::Terminated;
        }
        match self.terms_as_of(at) {
            None => EffectiveState::Scheduled,
            Some(r) if at >= r.terms.expires_at => EffectiveState::Expired,
            Some(_) => EffectiveState::Active,
        }
    }
}

// A successor supersedes the prior terms at its own effective instant.
// The recorded prior revision and its original expiry are not rewritten.
fn revision_at(revisions: &[Revision], at: i64) -> Option<&Revision> {
    revisions
        .iter()
        .rev()
        .find(|revision| revision.terms.effective_from <= at)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn successor_supersedes_at_exact_boundary_without_rewriting_history() {
        let first = Revision {
            version: 1,
            terms: Terms {
                effective_from: 10,
                expires_at: 40,
                terms: "original".into(),
                obligations: vec!["delivery".into()],
                renewal_reference: None,
                service_terms: None,
            },
            reason: "initial".into(),
            renewed_from_revision: None,
        };
        let second = Revision {
            version: 3,
            terms: Terms {
                effective_from: 20,
                expires_at: 50,
                terms: "amended".into(),
                obligations: vec!["renewal".into()],
                renewal_reference: Some("manual-reference".into()),
                service_terms: None,
            },
            reason: "amend".into(),
            renewed_from_revision: None,
        };
        let revisions = vec![first.clone(), second.clone()];
        assert!(revision_at(&revisions, 9).is_none());
        assert_eq!(revision_at(&revisions, 10), Some(&first));
        assert_eq!(revision_at(&revisions, 19), Some(&first));
        assert_eq!(revision_at(&revisions, 20), Some(&second));
        assert_eq!(revision_at(&revisions, 50), Some(&second));
        assert_eq!(revisions[0].terms.expires_at, 40);
    }

    #[test]
    fn terms_intervals_are_half_open_and_text_is_bounded() {
        let terms = Terms {
            effective_from: 10,
            expires_at: 20,
            terms: " terms ".into(),
            obligations: vec!["delivery".into()],
            renewal_reference: None,
            service_terms: None,
        };
        assert_eq!(terms.clone().validate().unwrap().terms, "terms");
        assert!(
            Terms {
                expires_at: 10,
                ..terms.clone()
            }
            .validate()
            .is_err()
        );
        assert!(
            Terms {
                terms: " ".into(),
                ..terms
            }
            .validate()
            .is_err()
        );
    }
}
