//! Structured commercial service terms. Contracts owns the agreement and
//! its source lineage; Support remains the owner of SLA policy and clocks.
//! These values are independent of usage grants and payment state.
use super::{Contract, conflict, id, invalid};
use crm_module_sdk::SdkError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

type DomainResult<T> = Result<T, SdkError>;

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
    fn validate(&self) -> DomainResult<()> {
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
    fn validate(&self) -> DomainResult<()> {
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
}

impl WarrantyTerms {
    fn validate(&self) -> DomainResult<()> {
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

/// Exact zero-based position of the original accepted commercial calculation.
/// Repeated items are distinct lines even when their catalog IDs match.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceLine {
    pub line_index: u32,
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub price_book_version_id: String,
}

impl ServiceLine {
    pub fn from_contract(contract: &Contract, line_index: u32) -> DomainResult<Self> {
        let price = &contract
            .source
            .quote
            .quote
            .calculation
            .lines
            .get(line_index as usize)
            .ok_or_else(|| invalid("CONTRACTS_SERVICE_LINE_INVALID"))?
            .price;
        Ok(Self {
            line_index,
            catalog_item_id: price.catalog_item_id.clone(),
            catalog_item_version_id: price.catalog_item_version_id.clone(),
            price_book_version_id: price.price_book_version_id.clone(),
        })
    }

    pub fn validate_against(&self, contract: &Contract) -> DomainResult<()> {
        if *self != Self::from_contract(contract, self.line_index)? {
            return Err(conflict("CONTRACTS_SERVICE_LINE_SOURCE_MISMATCH"));
        }
        Ok(())
    }
}

/// The inherited service plan is already agreed for this exact source line.
/// It is not a query for the current catalog or the latest tariff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgreedServiceTerms {
    pub plan_id: String,
    pub plan_version: i64,
    pub line: ServiceLine,
    pub terms: ServiceTerms,
}

impl AgreedServiceTerms {
    pub fn from_plan(
        line: &ServiceLine,
        plan: &super::subscriptions::SubscriptionPlanRevision,
    ) -> DomainResult<Self> {
        if plan.catalog_item_id != line.catalog_item_id
            || plan.catalog_item_version_id != line.catalog_item_version_id
            || plan.price_book_version_id != line.price_book_version_id
        {
            return Err(conflict("CONTRACTS_SERVICE_PLAN_LINE_MISMATCH"));
        }
        let agreed = Self {
            plan_id: plan.plan_id.clone(),
            plan_version: plan.version,
            line: line.clone(),
            terms: plan.service_terms.clone().unwrap_or_default(),
        };
        agreed.validate()?;
        Ok(agreed)
    }

    fn validate(&self) -> DomainResult<()> {
        id(&self.plan_id)?;
        if self.plan_version <= 0 {
            return Err(invalid("CONTRACTS_SERVICE_PLAN_VERSION_INVALID"));
        }
        self.terms.validate()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LineServiceTerms {
    pub line: ServiceLine,
    pub terms: ServiceTerms,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agreed_plan: Option<AgreedPlanReference>,
}

/// The referenced plan is resolved by the original owner, never supplied as
/// a second copy of its terms by the browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgreedPlanReference {
    pub plan_id: String,
    pub version: i64,
}

impl AgreedPlanReference {
    fn validate(&self) -> DomainResult<()> {
        id(&self.plan_id)?;
        if self.version <= 0 {
            return Err(invalid("CONTRACTS_SERVICE_PLAN_VERSION_INVALID"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ContractServiceTerms {
    pub defaults: ServiceTerms,
    pub lines: Vec<LineServiceTerms>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TermsSource {
    ContractLine,
    ContractDefault,
    AgreedPlan,
    Unspecified,
}

/// None at a specified source is an explicit decision, not a missing value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedTerm<'a, T> {
    pub source: TermsSource,
    pub value: Option<&'a T>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedServiceTerms<'a> {
    pub sla: SelectedTerm<'a, ContractualSla>,
    pub warranty: SelectedTerm<'a, WarrantyTerms>,
}

fn select<'a, T>(
    line: Option<&'a TermOverride<T>>,
    defaults: &'a TermOverride<T>,
    plan: Option<&'a TermOverride<T>>,
) -> SelectedTerm<'a, T> {
    for (source, candidate) in [
        (TermsSource::ContractLine, line),
        (TermsSource::ContractDefault, Some(defaults)),
        (TermsSource::AgreedPlan, plan),
    ] {
        match candidate {
            Some(TermOverride::Defined(value)) => {
                return SelectedTerm {
                    source,
                    value: Some(value),
                };
            }
            Some(TermOverride::None) => {
                return SelectedTerm {
                    source,
                    value: None,
                };
            }
            _ => {}
        }
    }
    SelectedTerm {
        source: TermsSource::Unspecified,
        value: None,
    }
}

impl ContractServiceTerms {
    pub fn validate_against(&self, contract: &Contract) -> DomainResult<()> {
        self.defaults.validate()?;
        if self.lines.len() > contract.source.quote.quote.calculation.lines.len() {
            return Err(invalid("CONTRACTS_SERVICE_LINE_COUNT_INVALID"));
        }
        let mut lines = BTreeSet::new();
        for entry in &self.lines {
            entry.line.validate_against(contract)?;
            entry.terms.validate()?;
            if let Some(plan) = &entry.agreed_plan {
                plan.validate()?;
            }
            if !lines.insert(entry.line.line_index) {
                return Err(invalid("CONTRACTS_SERVICE_LINE_DUPLICATE"));
            }
        }
        Ok(())
    }

    /// The caller must load the effective immutable Contract revision and
    /// exact agreed plan from the tenant-scoped owner. This function resolves
    /// precedence, not contract or subscription eligibility.
    pub fn resolve<'a>(
        &'a self,
        contract: &Contract,
        line: &ServiceLine,
        plan: Option<&'a AgreedServiceTerms>,
    ) -> DomainResult<SelectedServiceTerms<'a>> {
        self.validate_against(contract)?;
        line.validate_against(contract)?;
        if let Some(plan) = plan {
            plan.validate()?;
            if plan.line != *line {
                return Err(conflict("CONTRACTS_SERVICE_PLAN_LINE_MISMATCH"));
            }
        }
        let entry = self
            .lines
            .iter()
            .find(|entry| entry.line.line_index == line.line_index);
        if let Some(reference) = entry.and_then(|entry| entry.agreed_plan.as_ref()) {
            if plan.is_none_or(|value| {
                value.plan_id != reference.plan_id || value.plan_version != reference.version
            }) {
                return Err(conflict("CONTRACTS_SERVICE_AGREED_PLAN_MISMATCH"));
            }
        }
        let selected = entry.map(|entry| &entry.terms);
        let agreed = plan.map(|value| &value.terms);
        Ok(SelectedServiceTerms {
            sla: select(
                selected.map(|terms| &terms.sla),
                &self.defaults.sla,
                agreed.map(|terms| &terms.sla),
            ),
            warranty: select(
                selected.map(|terms| &terms.warranty),
                &self.defaults.warranty,
                agreed.map(|terms| &terms.warranty),
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn precedence_stops_on_explicit_decline_and_preserves_source() {
        let plan = TermOverride::Defined(1);
        let defaults = TermOverride::Defined(2);
        let line = TermOverride::Defined(3);
        let inherit = TermOverride::Inherit;
        let none = TermOverride::None;
        assert_eq!(
            select(Some(&line), &defaults, Some(&plan)),
            SelectedTerm {
                source: TermsSource::ContractLine,
                value: Some(&3),
            }
        );
        assert_eq!(
            select(Some(&inherit), &defaults, Some(&plan)),
            SelectedTerm {
                source: TermsSource::ContractDefault,
                value: Some(&2),
            }
        );
        assert_eq!(
            select(None, &inherit, Some(&plan)),
            SelectedTerm {
                source: TermsSource::AgreedPlan,
                value: Some(&1),
            }
        );
        assert_eq!(
            select(Some(&none), &defaults, Some(&plan)),
            SelectedTerm {
                source: TermsSource::ContractLine,
                value: None,
            }
        );
        assert_eq!(
            select(None, &none, Some(&plan)),
            SelectedTerm {
                source: TermsSource::ContractDefault,
                value: None,
            }
        );
        assert_eq!(
            select::<i32>(None, &inherit, None),
            SelectedTerm {
                source: TermsSource::Unspecified,
                value: None,
            }
        );
    }

    fn warranty() -> WarrantyTerms {
        WarrantyTerms {
            start: WarrantyStart::Installation,
            duration: WarrantyDuration::CalendarMonths(24),
            timezone: "Europe/Warsaw".into(),
            covered_service_codes: vec!["repair".into(), "parts".into()],
            excluded_service_codes: vec!["accidental-damage".into()],
        }
    }

    #[test]
    fn warranty_scope_is_explicit_and_never_derived_from_text() {
        let value = warranty();
        assert!(value.validate().is_ok());
        assert_eq!(
            value.service_scope("parts"),
            WarrantyServiceScope::Covered
        );
        assert_eq!(
            value.service_scope("accidental-damage"),
            WarrantyServiceScope::Excluded
        );
        assert_eq!(
            value.service_scope("consulting"),
            WarrantyServiceScope::Uncovered
        );
    }

    #[test]
    fn warranty_rejects_conflicting_codes_and_invalid_periods() {
        let mut value = warranty();
        value.excluded_service_codes.push("repair".into());
        assert!(value.validate().is_err());
        let mut value = warranty();
        value.duration = WarrantyDuration::CalendarMonths(0);
        assert!(value.validate().is_err());
        let mut value = warranty();
        value.start = WarrantyStart::Fixed { at: 0 };
        assert!(value.validate().is_err());
    }

    #[test]
    fn contractual_sla_requires_positive_pinned_versions() {
        let policy = SlaPolicyReference {
            policy_id: "service-premium".into(),
            version: 1,
        };
        let mut sla = ContractualSla {
            low: policy.clone(),
            normal: policy.clone(),
            high: policy.clone(),
            urgent: policy,
        };
        assert!(sla.validate().is_ok());
        sla.urgent.version = 0;
        assert!(sla.validate().is_err());
    }
}
