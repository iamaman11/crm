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
    #[serde(default, skip_serializing_if = "is_false")]
    pub survives_contract_end: bool,
}

fn is_false(value: &bool) -> bool { !*value }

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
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
        match (entry.and_then(|entry| entry.agreed_plan.as_ref()), plan) {
            (None, None) => {}
            (Some(reference), Some(value))
                if value.plan_id == reference.plan_id
                    && value.plan_version == reference.version => {}
            _ => return Err(conflict("CONTRACTS_SERVICE_AGREED_PLAN_MISMATCH")),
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

/// A user selects one explicit commercial line. A browser never submits
/// resolved deadlines, effective contract state or an arbitrary SLA policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceScopeRequest {
    pub contract_id: String,
    pub contract_version: i64,
    pub line_index: u32,
    pub service_code: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance: Option<ServiceInstanceReference>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceInstanceReference {
    pub instance_id: String,
    pub version: i64,
}

impl ServiceScopeRequest {
    pub fn validate(&self) -> DomainResult<()> {
        id(&self.contract_id)?;
        id(&self.service_code)?;
        if self.contract_version <= 0 {
            return Err(invalid("CONTRACTS_SERVICE_SCOPE_VERSION_INVALID"));
        }
        if let Some(instance) = &self.instance {
            id(&instance.instance_id)?;
            if instance.version <= 0 { return Err(invalid("CONTRACTS_SERVICE_INSTANCE_VERSION_INVALID")); }
        }
        Ok(())
    }
}

/// Frozen commercial provenance. A warranty template is not yet a warranty
/// decision; individual delivery or acceptance evidence is evaluated separately.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedServiceScope {
    pub contract_id: String,
    pub contract_version: i64,
    pub contract_revision: Option<i64>,
    pub contract_state: super::EffectiveState,
    pub account_id: String,
    pub line: ServiceLine,
    pub service_code: String,
    pub as_of: i64,
    pub agreed_plan: Option<AgreedPlanReference>,
    pub sla_source: TermsSource,
    pub sla: Option<ContractualSla>,
    pub warranty_source: TermsSource,
    pub warranty: Option<WarrantyTerms>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_warranty: Option<InstanceWarrantyBinding>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstanceWarrantyBinding {
    pub instance_id: String,
    pub version: i64,
    pub registered_contract_version: i64,
    pub contract_revision: i64,
    pub serial: Option<String>,
    pub warranty_source: TermsSource,
    pub terms: Option<WarrantyTerms>,
    pub evaluation: WarrantyEvaluation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension: Option<WarrantyExtension>,
}

impl ResolvedServiceScope {
    /// Resolve a single line of the exact selected agreement. The caller
    /// provides the immutable plan revision retrieved from the original owner.
    /// Inactive agreements still identify the requested service but do not
    /// promise a contractual SLA or grant paid coverage.
    pub fn resolve(
        contract: &Contract,
        account_id: &str,
        request: &ServiceScopeRequest,
        plan: Option<&super::subscriptions::SubscriptionPlanRevision>,
        at: i64,
    ) -> DomainResult<Self> {
        request.validate()?;
        id(account_id)?;
        if contract.contract_id != request.contract_id
            || contract.version != request.contract_version
        {
            return Err(conflict("CONTRACTS_SERVICE_SCOPE_VERSION_CONFLICT"));
        }
        if contract.source.account_id.as_deref() != Some(account_id) {
            return Err(conflict("CONTRACTS_SERVICE_SCOPE_ACCOUNT_MISMATCH"));
        }
        if at <= 0 || at < contract.updated_at {
            return Err(invalid("CONTRACTS_SERVICE_SCOPE_TIME_INVALID"));
        }
        let line = ServiceLine::from_contract(contract, request.line_index)?;
        let revision = contract.terms_as_of(at);
        let empty = ContractServiceTerms::default();
        let terms = revision
            .and_then(|revision| revision.terms.service_terms.as_ref())
            .unwrap_or(&empty);
        let agreed_plan = terms
            .lines
            .iter()
            .find(|entry| entry.line.line_index == request.line_index)
            .and_then(|entry| entry.agreed_plan.clone());
        let plan = plan
            .map(|value| AgreedServiceTerms::from_plan(&line, value))
            .transpose()?;
        let resolved = terms.resolve(contract, &line, plan.as_ref())?;
        let state = contract.state_as_of(at);
        let sla = if state == super::EffectiveState::Active {
            resolved.sla.value.cloned()
        } else {
            None
        };
        Ok(Self {
            contract_id: contract.contract_id.clone(),
            contract_version: contract.version,
            contract_revision: revision.map(|value| value.version),
            contract_state: state,
            account_id: account_id.to_owned(),
            line,
            service_code: request.service_code.clone(),
            as_of: at,
            agreed_plan,
            sla_source: resolved.sla.source,
            sla,
            warranty_source: resolved.warranty.source,
            warranty: resolved.warranty.value.cloned(),
            instance_warranty: None,
        })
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
        super::required(&self.reference, 254)?;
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

    fn start_as_of(&self, start: WarrantyStart, at: i64) -> Option<i64> {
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

/// Immutable source identity of one serviced or installed instance. The
/// persistence adapter must validate tenant/account, revision, quantity and
/// uniqueness before committing any such record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceInstance {
    pub instance_id: String,
    pub contract_id: String,
    pub contract_revision: i64,
    pub line: ServiceLine,
    pub serial: Option<String>,
    pub evidence: WarrantyInstanceEvidence,
}

impl ServiceInstance {
    pub fn validate_against(&self, contract: &Contract) -> DomainResult<()> {
        id(&self.instance_id)?;
        if self.contract_id != contract.contract_id
            || !contract
                .revisions
                .iter()
                .any(|revision| revision.version == self.contract_revision)
        {
            return Err(conflict("CONTRACTS_SERVICE_INSTANCE_SOURCE_MISMATCH"));
        }
        self.line.validate_against(contract)?;
        if let Some(serial) = &self.serial {
            super::required(serial, 254)?;
        }
        self.evidence.validate()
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

/// A persistent serviced unit belongs to one exact commercial line, even
/// when two units share a product and agreed warranty template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegisteredServiceInstance {
    pub instance: ServiceInstance,
    pub version: i64,
    pub account_id: String,
    pub registered_contract_version: i64,
    pub warranty_source: TermsSource,
    pub agreed_plan: Option<AgreedPlanReference>,
    pub warranty: Option<WarrantyTerms>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<WarrantyExtension>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WarrantyExtension {
    pub contract_version: i64,
    pub contract_revision: i64,
    pub agreed_plan: Option<AgreedPlanReference>,
    pub warranty_source: TermsSource,
    pub terms: WarrantyTerms,
    pub previous_end: i64,
    pub extended_end: i64,
    pub recorded_at: i64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegisterServiceInstance {
    pub instance_id: String,
    pub contract_id: String,
    pub contract_version: i64,
    pub line_index: u32,
    pub serial: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarrantyEvidenceKind {
    Delivery,
    Installation,
    Acceptance,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordWarrantyEvidence {
    pub kind: WarrantyEvidenceKind,
    pub occurred_at: i64,
    pub reference: String,
}

/// One registered instance consumes exactly one whole unit of the accepted
/// line quantity. Fractional commercial quantities are never rounded up.
pub fn instance_capacity(contract: &Contract, line_index: u32) -> DomainResult<i64> {
    let line = contract
        .source
        .quote
        .quote
        .calculation
        .lines
        .get(line_index as usize)
        .ok_or_else(|| invalid("CONTRACTS_SERVICE_LINE_INVALID"))?;
    let quantity = i64::try_from(line.price.quantity_micros)
        .map_err(|_| invalid("CONTRACTS_SERVICE_QUANTITY_INVALID"))?;
    let units = quantity / 1_000_000;
    if units <= 0 {
        return Err(invalid("CONTRACTS_SERVICE_INSTANCE_QUANTITY_INVALID"));
    }
    Ok(units)
}

impl RegisteredServiceInstance {
    pub fn register(
        contract: &Contract,
        scope: &ResolvedServiceScope,
        input: &RegisterServiceInstance,
        at: i64,
    ) -> DomainResult<Self> {
        id(&input.instance_id)?;
        if scope.contract_id != input.contract_id
            || scope.contract_version != input.contract_version
            || scope.line.line_index != input.line_index
            || scope.as_of != at
            || scope.contract_state != super::EffectiveState::Active
            || contract.version != input.contract_version
            || contract.state_as_of(at) != super::EffectiveState::Active
            || contract.source.account_id.as_deref() != Some(scope.account_id.as_str())
        {
            return Err(conflict("CONTRACTS_SERVICE_INSTANCE_CONTRACT_INELIGIBLE"));
        }
        let revision = scope
            .contract_revision
            .ok_or_else(|| conflict("CONTRACTS_SERVICE_INSTANCE_REVISION_REQUIRED"))?;
        if contract.terms_as_of(at).map(|value| value.version) != Some(revision) {
            return Err(conflict("CONTRACTS_SERVICE_INSTANCE_REVISION_MISMATCH"));
        }
        instance_capacity(contract, input.line_index)?;
        let serial = input
            .serial
            .as_ref()
            .map(|value| super::required(value, 254))
            .transpose()?;
        let instance = ServiceInstance {
            instance_id: input.instance_id.clone(),
            contract_id: input.contract_id.clone(),
            contract_revision: revision,
            line: scope.line.clone(),
            serial,
            evidence: WarrantyInstanceEvidence::default(),
        };
        instance.validate_against(contract)?;
        Ok(Self {
            instance,
            version: 1,
            account_id: scope.account_id.clone(),
            registered_contract_version: input.contract_version,
            warranty_source: scope.warranty_source,
            agreed_plan: scope.agreed_plan.clone(),
            warranty: scope.warranty.clone(),
            extensions: Vec::new(),
            created_at: at,
            updated_at: at,
        })
    }

    /// The signed server supplies recorded_at. Corrections cannot silently
    /// overwrite a delivery/installation/acceptance fact. A retry is handled
    /// by the owner receipt before applying this transition.
    pub fn record(
        &mut self,
        expected: i64,
        input: &RecordWarrantyEvidence,
        at: i64,
    ) -> DomainResult<()> {
        if expected != self.version || at < self.updated_at {
            return Err(conflict("CONTRACTS_SERVICE_INSTANCE_VERSION_CONFLICT"));
        }
        let evidence = WarrantyEvidence {
            occurred_at: input.occurred_at,
            recorded_at: at,
            reference: super::required(&input.reference, 254)?,
        };
        evidence.validate()?;
        let mut next = self.instance.evidence.clone();
        let slot = match input.kind {
            WarrantyEvidenceKind::Delivery => &mut next.delivery,
            WarrantyEvidenceKind::Installation => &mut next.installation,
            WarrantyEvidenceKind::Acceptance => &mut next.acceptance,
        };
        if slot.is_some() {
            return Err(conflict("CONTRACTS_WARRANTY_EVIDENCE_ALREADY_RECORDED"));
        }
        *slot = Some(evidence);
        // Delivery, installation and acceptance can be recorded in any
        // order but their actual dates must agree when both facts exist.
        for (before, after) in [
            (&next.delivery, &next.installation),
            (&next.delivery, &next.acceptance),
            (&next.installation, &next.acceptance),
        ] {
            if let (Some(before), Some(after)) = (before, after)
                && before.occurred_at > after.occurred_at
            {
                return Err(invalid("CONTRACTS_WARRANTY_EVIDENCE_ORDER_INVALID"));
            }
        }
        self.version = self.version.checked_add(1)
            .ok_or_else(|| conflict("CONTRACTS_SERVICE_INSTANCE_VERSION_CONFLICT"))?;
        self.instance.evidence = next;
        self.updated_at = at;
        Ok(())
    }

    fn extension_as_of(&self, at: i64) -> Option<&WarrantyExtension> {
        self.extensions.iter().rev().find(|e| e.recorded_at <= at)
    }

    fn warranty_as_of(&self, at: i64) -> Option<&WarrantyTerms> {
        self.extension_as_of(at).map(|e| &e.terms).or(self.warranty.as_ref())
    }

    /// Apply a real later effective commercial amendment to this one unit.
    /// No browser-supplied duration, no retroactive evidence change, no
    /// shortening or restarting the original warranty. The extension takes
    /// effect when recorded, so prior coverage decisions remain reproducible.
    pub fn extend_warranty(
        &mut self,
        expected: i64,
        scope: &ResolvedServiceScope,
        reason: &str,
        at: i64,
    ) -> DomainResult<()> {
        if expected != self.version || at < self.updated_at
            || scope.as_of != at || scope.contract_state != super::EffectiveState::Active
            || scope.contract_id != self.instance.contract_id
            || scope.account_id != self.account_id || scope.line != self.instance.line
        {
            return Err(conflict("CONTRACTS_WARRANTY_EXTENSION_SCOPE_CONFLICT"));
        }
        let prior_revision = self.extensions.last()
            .map_or(self.instance.contract_revision, |e| e.contract_revision);
        let revision = scope.contract_revision
            .filter(|revision| *revision > prior_revision)
            .ok_or_else(|| conflict("CONTRACTS_WARRANTY_EXTENSION_REQUIRES_AMENDMENT"))?;
        let old = self.warranty_as_of(at)
            .ok_or_else(|| conflict("CONTRACTS_WARRANTY_EXTENSION_NO_ORIGINAL"))?;
        let new = scope.warranty.as_ref()
            .ok_or_else(|| conflict("CONTRACTS_WARRANTY_EXTENSION_NO_TERMS"))?;
        if old.start != new.start || old.timezone != new.timezone
            || (old.survives_contract_end && !new.survives_contract_end)
            || old.covered_service_codes.iter().any(|code| !new.covered_service_codes.contains(code))
            || new.excluded_service_codes.iter().any(|code| !old.excluded_service_codes.contains(code))
        {
            return Err(conflict("CONTRACTS_WARRANTY_EXTENSION_CANNOT_REDUCE_COVERAGE"));
        }
        let start = self.instance.evidence.start_as_of(old.start, at)
            .ok_or_else(|| conflict("CONTRACTS_WARRANTY_EXTENSION_EVIDENCE_REQUIRED"))?;
        let previous = old.period_from(start)?;
        let extended = new.period_from(start)?;
        if extended.end <= previous.end || extended.end <= at {
            return Err(conflict("CONTRACTS_WARRANTY_EXTENSION_NOT_LONGER"));
        }
        let reason = super::required(reason, 1000)?;
        let version = self.version.checked_add(1)
            .ok_or_else(|| conflict("CONTRACTS_SERVICE_INSTANCE_VERSION_CONFLICT"))?;
        self.extensions.push(WarrantyExtension {
            contract_version: scope.contract_version, contract_revision: revision,
            agreed_plan: scope.agreed_plan.clone(), warranty_source: scope.warranty_source,
            terms: new.clone(), previous_end: previous.end, extended_end: extended.end,
            recorded_at: at, reason,
        });
        self.version = version;
        self.updated_at = at;
        Ok(())
    }

    pub fn bind_warranty(&self, scope: &ResolvedServiceScope, reference: &ServiceInstanceReference) -> DomainResult<InstanceWarrantyBinding> {
        if self.instance.instance_id != reference.instance_id || self.version != reference.version
            || self.instance.contract_id != scope.contract_id || self.account_id != scope.account_id
            || self.instance.line != scope.line || self.updated_at > scope.as_of {
            return Err(conflict("CONTRACTS_SERVICE_INSTANCE_SCOPE_MISMATCH"));
        }
        let mut evaluation = self.evaluate(&scope.service_code, scope.as_of)?;
        let extension = self.extension_as_of(scope.as_of);
        let terms = self.warranty_as_of(scope.as_of);
        if terms.is_some_and(|terms| !terms.survives_contract_end)
            && scope.contract_state != super::EffectiveState::Active
            && !matches!(evaluation.status, WarrantyStatus::Excluded | WarrantyStatus::Uncovered | WarrantyStatus::Expired) {
            evaluation.status = WarrantyStatus::AgreementInactive;
        }
        Ok(InstanceWarrantyBinding {
            instance_id: self.instance.instance_id.clone(), version: self.version,
            registered_contract_version: self.registered_contract_version,
            contract_revision: self.instance.contract_revision, serial: self.instance.serial.clone(),
            warranty_source: extension.map_or(self.warranty_source, |e| e.warranty_source),
            terms: terms.cloned(), evaluation, extension: extension.cloned(),
        })
    }

    /// The original registered warranty template stays pinned even when the
    /// current commercial terms are amended. Coverage depends on individual
    /// evidence, not on the subscription balance.
    pub fn evaluate(
        &self,
        service_code: &str,
        at: i64,
    ) -> DomainResult<WarrantyEvaluation> {
        id(service_code)?;
        if at < self.created_at {
            return Err(invalid("CONTRACTS_WARRANTY_AS_OF_INVALID"));
        }
        match self.warranty_as_of(at) {
            Some(warranty) => warranty.evaluate(&self.instance.evidence, service_code, at),
            None => Ok(WarrantyEvaluation {
                status: WarrantyStatus::Uncovered,
                period: None,
                as_of: at,
            }),
        }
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
            survives_contract_end: false,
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


    fn nanos(value: &str) -> i64 {
        let timestamp: jiff::Timestamp = value.parse().unwrap();
        i64::try_from(timestamp.as_nanosecond()).unwrap()
    }

    #[test]
    fn individual_evidence_and_half_open_calendar_month_warranty() {
        let mut terms = warranty();
        terms.duration = WarrantyDuration::CalendarMonths(1);
        let start = nanos("2024-01-31T12:00:00Z");
        let later = nanos("2024-02-01T12:00:00Z");
        let evidence = WarrantyInstanceEvidence {
            installation: Some(WarrantyEvidence {
                occurred_at: start,
                recorded_at: later,
                reference: "installation-1".into(),
            }),
            ..Default::default()
        };
        assert_eq!(
            terms.evaluate(&evidence, "repair", start).unwrap().status,
            WarrantyStatus::AwaitingEvidence
        );
        let period = terms.period_from(start).unwrap();
        assert_eq!(period.end, nanos("2024-02-29T12:00:00Z"));
        assert_eq!(
            terms.evaluate(&evidence, "repair", later).unwrap().status,
            WarrantyStatus::Active
        );
        assert_eq!(
            terms.evaluate(&evidence, "repair", period.end).unwrap().status,
            WarrantyStatus::Expired
        );
        let second = WarrantyInstanceEvidence {
            installation: Some(WarrantyEvidence {
                occurred_at: later,
                recorded_at: later,
                reference: "installation-2".into(),
            }),
            ..Default::default()
        };
        assert_eq!(
            terms.evaluate(&second, "repair", period.end).unwrap().status,
            WarrantyStatus::Active
        );
        assert_eq!(
            terms.evaluate(&second, "accidental-damage", later).unwrap().status,
            WarrantyStatus::Excluded
        );
    }

    #[test]
    fn calendar_day_keeps_local_time_across_spring_dst() {
        let mut terms = warranty();
        terms.duration = WarrantyDuration::CalendarDays(1);
        let start = nanos("2024-03-30T12:00:00Z");
        assert_eq!(
            terms.period_from(start).unwrap().end,
            nanos("2024-03-31T11:00:00Z")
        );
        terms.timezone = "Not/AZone".into();
        assert!(terms.validate().is_err());
    }

    #[test]
    fn individual_evidence_is_append_only_and_order_checked() {
        let start = nanos("2024-01-31T12:00:00Z");
        let later = nanos("2024-02-01T12:00:00Z");
        let mut value = RegisteredServiceInstance {
            instance: ServiceInstance {
                instance_id: "unit-1".into(),
                contract_id: "contract-1".into(),
                contract_revision: 1,
                line: ServiceLine {
                    line_index: 0,
                    catalog_item_id: "product".into(),
                    catalog_item_version_id: "product-v1".into(),
                    price_book_version_id: "book-v1".into(),
                },
                serial: Some("serial-1".into()),
                evidence: WarrantyInstanceEvidence::default(),
            },
            version: 1,
            account_id: "account-1".into(),
            registered_contract_version: 2,
            warranty_source: TermsSource::ContractLine,
            agreed_plan: None,
            warranty: Some(warranty()),
            extensions: Vec::new(),
            created_at: start,
            updated_at: start,
        };
        let installation = RecordWarrantyEvidence {
            kind: WarrantyEvidenceKind::Installation,
            occurred_at: start,
            reference: "installed-1".into(),
        };
        assert_eq!(value.evaluate("repair", start).unwrap().status, WarrantyStatus::AwaitingEvidence);
        value.record(1, &installation, later).unwrap();
        assert_eq!(value.version, 2);
        assert_eq!(value.evaluate("repair", start).unwrap().status, WarrantyStatus::AwaitingEvidence);
        assert_eq!(value.evaluate("repair", later).unwrap().status, WarrantyStatus::Active);
        let before = value.clone();
        assert!(value.record(2, &installation, later).is_err());
        assert!(value.record(1, &RecordWarrantyEvidence {
            kind: WarrantyEvidenceKind::Delivery,
            occurred_at: start,
            reference: "delivery".into(),
        }, later).is_err());
        assert!(value.record(2, &RecordWarrantyEvidence {
            kind: WarrantyEvidenceKind::Delivery,
            occurred_at: later,
            reference: "bad-order".into(),
        }, later).is_err());
        assert_eq!(value, before);
        value.record(2, &RecordWarrantyEvidence {
            kind: WarrantyEvidenceKind::Delivery,
            occurred_at: start,
            reference: "delivered-1".into(),
        }, later).unwrap();
        assert_eq!(value.version, 3);
        let old_end = value.evaluate("repair", later).unwrap().period.unwrap().end;
        let mut longer = warranty();
        longer.duration = WarrantyDuration::CalendarMonths(36);
        let scope = ResolvedServiceScope {
            contract_id: value.instance.contract_id.clone(), contract_version: 3,
            contract_revision: Some(2), contract_state: super::super::EffectiveState::Active,
            account_id: value.account_id.clone(), line: value.instance.line.clone(),
            service_code: "repair".into(), as_of: later+1, agreed_plan: None,
            sla_source: TermsSource::Unspecified, sla: None,
            warranty_source: TermsSource::ContractLine, warranty: Some(longer), instance_warranty: None,
        };
        let mut reduced = scope.clone();
        reduced.warranty.as_mut().unwrap().duration = WarrantyDuration::CalendarMonths(1);
        let original = value.clone();
        assert!(value.extend_warranty(3, &reduced, "shortening", later+1).is_err());
        assert_eq!(value, original);
        value.extend_warranty(3, &scope, "amendment", later+1).unwrap();
        assert_eq!(value.version, 4);
        assert_eq!(value.evaluate("repair", later).unwrap().period.unwrap().end, old_end);
        assert!(value.evaluate("repair", later+1).unwrap().period.unwrap().end > old_end);
        assert!(value.extend_warranty(4, &scope, "repeat", later+1).is_err());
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
