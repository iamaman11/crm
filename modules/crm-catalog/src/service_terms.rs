//! Shared typed service commitments and calendar warranty calculations.
//! Catalog owns reusable defaults, Contracts owns agreements and evidence;
//! Support owns the referenced SLA policies and the operational clocks.
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

type DomainResult<T> = Result<T, SdkError>;
fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid commercial service commitment.",
    )
}
fn id(value: &str) -> DomainResult<()> {
    if value.trim() != value || value.contains('/') || RecordId::try_new(value.to_owned()).is_err()
    {
        return Err(invalid("CONTRACTS_ID_INVALID"));
    }
    Ok(())
}
fn required(value: &str, max: usize) -> DomainResult<()> {
    let value = value.trim();
    if value.is_empty() || value.len() > max || value.chars().any(|c| c.is_control() && c != '\n') {
        return Err(invalid("CONTRACTS_TEXT_INVALID"));
    }
    Ok(())
}

/// Explicit inheritance is different from explicitly declining a contractual
/// commitment. A declined contractual SLA leaves the operational queue SLA
/// available; a declined warranty does not fall back to another warranty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TermOverride<T> {
    Inherit,
    None,
    Defined(T),
}

/// A reference to an immutable Support-owned policy revision. The adapter
/// must verify existence, tenant, priority and the pinned calendar revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SlaPolicyReference {
    pub policy_id: String,
    pub version: i64,
}

impl SlaPolicyReference {
    pub fn validate(&self) -> DomainResult<()> {
        id(&self.policy_id)?;
        if self.version <= 0 {
            return Err(invalid("CONTRACTS_SERVICE_SLA_VERSION_INVALID"));
        }
        Ok(())
    }
}

/// One policy revision for each existing Support priority. Queue membership
/// remains a routing fact; selecting these references never changes a queue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContractualSla {
    pub low: SlaPolicyReference,
    pub normal: SlaPolicyReference,
    pub high: SlaPolicyReference,
    pub urgent: SlaPolicyReference,
}

impl ContractualSla {
    pub fn validate(&self) -> DomainResult<()> {
        for policy in [&self.low, &self.normal, &self.high, &self.urgent] {
            policy.validate()?;
        }
        Ok(())
    }
}

/// All timestamps use UTC Unix nanoseconds, like the existing Contract owner.
/// Calendar-month expiry must be resolved from recorded evidence and a pinned
/// business timezone by the coverage adapter, never inferred from an Order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarrantyStart {
    Delivery,
    Installation,
    Acceptance,
    Fixed { at: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarrantyDuration {
    CalendarDays(u32),
    CalendarMonths(u32),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WarrantyTerms {
    pub start: WarrantyStart,
    pub duration: WarrantyDuration,
    pub timezone: String,
    pub covered_service_codes: Vec<String>,
    pub excluded_service_codes: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub survives_contract_end: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl WarrantyTerms {
    pub fn validate(&self) -> DomainResult<()> {
        let duration_valid = match self.duration {
            WarrantyDuration::CalendarDays(days) => (1..=36_500).contains(&days),
            WarrantyDuration::CalendarMonths(months) => (1..=1_200).contains(&months),
        };
        if !duration_valid
            || matches!(self.start, WarrantyStart::Fixed { at } if at <= 0)
            || self.timezone.is_empty()
            || self.timezone.len() > 128
            || self.timezone.trim() != self.timezone
            || self.timezone.chars().any(char::is_control)
            || self.covered_service_codes.is_empty()
            || self.covered_service_codes.len() > 100
            || self.excluded_service_codes.len() > 100
        {
            return Err(invalid("CONTRACTS_WARRANTY_TERMS_INVALID"));
        }
        jiff::tz::TimeZoneDatabase::bundled()
            .get(&self.timezone)
            .map_err(|_| invalid("CONTRACTS_WARRANTY_TIMEZONE_INVALID"))?;
        let mut codes = BTreeSet::new();
        for code in self
            .covered_service_codes
            .iter()
            .chain(&self.excluded_service_codes)
        {
            id(code)?;
            if !codes.insert(code) {
                return Err(invalid("CONTRACTS_WARRANTY_SERVICE_CODE_CONFLICT"));
            }
        }
        Ok(())
    }

    /// Scope only: this says nothing about effective dates, an individual
    /// instance, or whether the required delivery evidence exists.
    pub fn service_scope(&self, code: &str) -> WarrantyServiceScope {
        if self.excluded_service_codes.iter().any(|v| v == code) {
            WarrantyServiceScope::Excluded
        } else if self.covered_service_codes.iter().any(|v| v == code) {
            WarrantyServiceScope::Covered
        } else {
            WarrantyServiceScope::Uncovered
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WarrantyServiceScope {
    Covered,
    Excluded,
    Uncovered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceTerms {
    pub sla: TermOverride<ContractualSla>,
    pub warranty: TermOverride<WarrantyTerms>,
}

impl Default for ServiceTerms {
    fn default() -> Self {
        Self {
            sla: TermOverride::Inherit,
            warranty: TermOverride::Inherit,
        }
    }
}

impl ServiceTerms {
    pub fn validate(&self) -> DomainResult<()> {
        if let TermOverride::Defined(sla) = &self.sla {
            sla.validate()?;
        }
        if let TermOverride::Defined(warranty) = &self.warranty {
            warranty.validate()?;
        }
        Ok(())
    }
}

/// A recorded fact is not inferred from a fulfilled Order. Its reference is
/// an operator-recorded evidence identifier, not a claim of external verification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WarrantyEvidence {
    pub occurred_at: i64,
    pub recorded_at: i64,
    pub reference: String,
}

impl WarrantyEvidence {
    pub fn validate(&self) -> DomainResult<()> {
        required(&self.reference, 254)?;
        if self.occurred_at <= 0 || self.recorded_at < self.occurred_at {
            return Err(invalid("CONTRACTS_WARRANTY_EVIDENCE_TIME_INVALID"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct WarrantyInstanceEvidence {
    pub delivery: Option<WarrantyEvidence>,
    pub installation: Option<WarrantyEvidence>,
    pub acceptance: Option<WarrantyEvidence>,
}

impl WarrantyInstanceEvidence {
    pub fn validate(&self) -> DomainResult<()> {
        for evidence in [&self.delivery, &self.installation, &self.acceptance]
            .into_iter()
            .flatten()
        {
            evidence.validate()?;
        }
        Ok(())
    }

    pub fn start_as_of(&self, start: WarrantyStart, at: i64) -> Option<i64> {
        let evidence = match start {
            WarrantyStart::Fixed { at } => return Some(at),
            WarrantyStart::Delivery => &self.delivery,
            WarrantyStart::Installation => &self.installation,
            WarrantyStart::Acceptance => &self.acceptance,
        };
        evidence
            .as_ref()
            .filter(|value| value.recorded_at <= at)
            .map(|value| value.occurred_at)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarrantyStatus {
    AwaitingEvidence,
    NotStarted,
    Active,
    Expired,
    Excluded,
    Uncovered,
    AgreementInactive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WarrantyPeriod {
    pub start: i64,
    pub end: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WarrantyEvaluation {
    pub status: WarrantyStatus,
    pub period: Option<WarrantyPeriod>,
    pub as_of: i64,
}

impl WarrantyTerms {
    /// Add calendar days/months in the agreed timezone, preserving local time
    /// and clamping month-end. For an ambiguous/skipped expiry choose the later
    /// instant explicitly (never shorten the recorded warranty at a DST change).
    /// The caller pins the result alongside the accepted evidence/revision.
    pub fn period_from(&self, start: i64) -> DomainResult<WarrantyPeriod> {
        self.validate()?;
        if start <= 0 {
            return Err(invalid("CONTRACTS_WARRANTY_START_INVALID"));
        }
        let zone = jiff::tz::TimeZoneDatabase::bundled()
            .get(&self.timezone)
            .map_err(|_| invalid("CONTRACTS_WARRANTY_TIMEZONE_INVALID"))?;
        let timestamp = jiff::Timestamp::from_nanosecond(i128::from(start))
            .map_err(|_| invalid("CONTRACTS_WARRANTY_START_INVALID"))?;
        let local = timestamp.to_zoned(zone.clone()).datetime();
        let span = match self.duration {
            WarrantyDuration::CalendarDays(days) => jiff::Span::new().days(i64::from(days)),
            WarrantyDuration::CalendarMonths(months) => jiff::Span::new().months(i64::from(months)),
        };
        let expiry = local
            .checked_add(span)
            .map_err(|_| invalid("CONTRACTS_WARRANTY_EXPIRY_INVALID"))?;
        let end = zone
            .to_ambiguous_timestamp(expiry)
            .later()
            .map_err(|_| invalid("CONTRACTS_WARRANTY_EXPIRY_INVALID"))?;
        let end = i64::try_from(end.as_nanosecond())
            .map_err(|_| invalid("CONTRACTS_WARRANTY_EXPIRY_INVALID"))?;
        if end <= start {
            return Err(invalid("CONTRACTS_WARRANTY_EXPIRY_INVALID"));
        }
        Ok(WarrantyPeriod { start, end })
    }

    /// Warranty coverage is independent of payment and subscription usage.
    /// Agreement/instance selection and validity of the original commitment
    /// are checked by the owner before calling this pure calculation.
    pub fn evaluate(
        &self,
        evidence: &WarrantyInstanceEvidence,
        service_code: &str,
        at: i64,
    ) -> DomainResult<WarrantyEvaluation> {
        self.validate()?;
        evidence.validate()?;
        id(service_code)?;
        if at <= 0 {
            return Err(invalid("CONTRACTS_WARRANTY_AS_OF_INVALID"));
        }
        let period = evidence
            .start_as_of(self.start, at)
            .map(|start| self.period_from(start))
            .transpose()?;
        let status = match self.service_scope(service_code) {
            WarrantyServiceScope::Excluded => WarrantyStatus::Excluded,
            WarrantyServiceScope::Uncovered => WarrantyStatus::Uncovered,
            WarrantyServiceScope::Covered => match period {
                None => WarrantyStatus::AwaitingEvidence,
                Some(p) if at < p.start => WarrantyStatus::NotStarted,
                Some(p) if at >= p.end => WarrantyStatus::Expired,
                Some(_) => WarrantyStatus::Active,
            },
        };
        Ok(WarrantyEvaluation {
            status,
            period,
            as_of: at,
        })
    }
}
