//! Subscription lifecycle and entitlement decisions belong to Contracts.
//! Time is expressed in UTC Unix nanoseconds, with half-open periods.
//! No billing, provider, scheduled action or service-delivery fact is inferred.
use super::{Contract, EffectiveState, conflict, id, invalid, required};
use crm_module_sdk::SdkError;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

type DomainResult<T> = Result<T, SdkError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubscriptionPeriod {
    pub start: i64,
    pub end: i64,
}

impl SubscriptionPeriod {
    pub fn validate(self) -> DomainResult<Self> {
        if self.start <= 0 || self.end <= self.start {
            return Err(invalid("SUBSCRIPTION_PERIOD_INVALID"));
        }
        Ok(self)
    }

    pub fn contains(self, at: i64) -> bool {
        self.start <= at && at < self.end
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntitlementRule {
    pub code: String,
    pub unit: String,
    pub limit: i64,
}

/// A reusable immutable plan revision. Its product and price-book source
/// must actually occur in the accepted Order snapshot of the Contract.
/// Grants are explicit operator-approved terms, never parsed from free text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubscriptionPlanRevision {
    pub plan_id: String,
    pub version: i64,
    pub label: String,
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub price_book_version_id: String,
    pub grants: Vec<EntitlementRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_terms: Option<super::service_terms::ServiceTerms>,
}

impl SubscriptionPlanRevision {
    pub fn validate(mut self) -> DomainResult<Self> {
        id(&self.plan_id)?;
        id(&self.catalog_item_id)?;
        id(&self.catalog_item_version_id)?;
        id(&self.price_book_version_id)?;
        self.label = required(&self.label, 254)?;
        // A service-only plan can define SLA or warranty without a fabricated
        // usage grant. An empty plan with no actual commitment stays invalid.
        let commitment = self.service_terms.as_ref().is_some_and(|terms| {
            matches!(&terms.sla, super::service_terms::TermOverride::Defined(_))
                || matches!(
                    &terms.warranty,
                    super::service_terms::TermOverride::Defined(_)
                )
        });
        if self.version <= 0 || self.grants.len() > 100 || (self.grants.is_empty() && !commitment) {
            return Err(invalid("SUBSCRIPTION_PLAN_INVALID"));
        }
        let mut codes = BTreeSet::new();
        for grant in &self.grants {
            id(&grant.code)?;
            id(&grant.unit)?;
            if grant.limit <= 0 || !codes.insert(grant.code.clone()) {
                return Err(invalid("SUBSCRIPTION_GRANT_INVALID"));
            }
        }
        if let Some(terms) = &self.service_terms {
            terms.validate()?;
        }
        self.grants.sort_by(|a, b| a.code.cmp(&b.code));
        Ok(self)
    }
}

/// Pinned commercial facts from the original Contract owner. Line index is
/// zero-based in the immutable accepted Quote calculation, not a catalog query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubscriptionSource {
    pub contract_id: String,
    pub contract_version: i64,
    pub contract_revision: i64,
    pub account_id: String,
    pub order_id: String,
    pub order_version: i64,
    pub quote_id: String,
    pub quote_revision: i64,
    pub line_index: u32,
    pub catalog_item_id: String,
    pub catalog_item_version_id: String,
    pub price_book_version_id: String,
    pub currency_code: String,
    pub currency_precision: u32,
    pub quantity_micros: String,
    pub unit_minor: String,
    pub net_minor: String,
    pub gross_minor: String,
}

impl SubscriptionSource {
    fn at(
        contract: &Contract,
        expected_version: i64,
        plan: &SubscriptionPlanRevision,
        line_index: u32,
        at: i64,
        now: i64,
    ) -> DomainResult<Self> {
        if expected_version <= 0 || contract.version != expected_version {
            return Err(conflict("SUBSCRIPTION_CONTRACT_VERSION_CONFLICT"));
        }
        if now <= 0
            || contract.updated_at > now
            || contract
                .execution
                .as_ref()
                .is_none_or(|execution| execution.recorded_at > now)
            || contract.state_as_of(at) != EffectiveState::Active
        {
            return Err(conflict("SUBSCRIPTION_CONTRACT_INELIGIBLE"));
        }
        let revision = contract
            .terms_as_of(at)
            .ok_or_else(|| conflict("SUBSCRIPTION_CONTRACT_TERMS_MISSING"))?;
        let order = &contract.source;
        let quote = &order.quote.quote;
        let calculation = &quote.calculation;
        let line = calculation
            .lines
            .get(line_index as usize)
            .ok_or_else(|| invalid("SUBSCRIPTION_SOURCE_LINE_INVALID"))?;
        let price = &line.price;
        if price.catalog_item_id != plan.catalog_item_id
            || price.catalog_item_version_id != plan.catalog_item_version_id
            || price.price_book_version_id != plan.price_book_version_id
        {
            return Err(conflict("SUBSCRIPTION_PLAN_SOURCE_MISMATCH"));
        }
        let account_id = order
            .account_id
            .clone()
            .ok_or_else(|| conflict("SUBSCRIPTION_ACCOUNT_MISSING"))?;
        Ok(Self {
            contract_id: contract.contract_id.clone(),
            contract_version: contract.version,
            contract_revision: revision.version,
            account_id,
            order_id: order.order_id.clone(),
            order_version: order.version,
            quote_id: quote.quote_id.clone(),
            quote_revision: quote.revision,
            line_index,
            catalog_item_id: price.catalog_item_id.clone(),
            catalog_item_version_id: price.catalog_item_version_id.clone(),
            price_book_version_id: price.price_book_version_id.clone(),
            currency_code: calculation.currency_code.clone(),
            currency_precision: calculation.currency_precision,
            quantity_micros: price.quantity_micros.to_string(),
            unit_minor: price.unit_minor.clone(),
            net_minor: line.net_minor.clone(),
            gross_minor: price.resolved_total_minor.clone(),
        })
    }

    fn same_lineage(&self, other: &Self) -> bool {
        let mut expected = self.clone();
        expected.contract_version = other.contract_version;
        expected.contract_revision = other.contract_revision;
        expected == *other
    }

    fn for_period(
        contract: &Contract,
        expected_version: i64,
        plan: &SubscriptionPlanRevision,
        line_index: u32,
        period: SubscriptionPeriod,
        from: i64,
        now: i64,
    ) -> DomainResult<Self> {
        if !period.contains(from) || period.end <= now {
            return Err(invalid("SUBSCRIPTION_PERIOD_INVALID"));
        }
        let start = Self::at(contract, expected_version, plan, line_index, from, now)?;
        let end = Self::at(
            contract,
            expected_version,
            plan,
            line_index,
            period.end - 1,
            now,
        )?;
        if start != end {
            return Err(conflict("SUBSCRIPTION_CONTRACT_PERIOD_CONFLICT"));
        }
        Ok(start)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubscriptionState {
    Draft,
    Active,
    Suspended,
    Terminated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageBalance {
    pub unit: String,
    pub used: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntitlementDecision {
    Available { remaining: i64 },
    SubscriptionInactive,
    OutsidePeriod,
    ContractIneligible,
    GrantMissing,
    Exhausted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Subscription {
    pub subscription_id: String,
    pub version: i64,
    pub source: SubscriptionSource,
    pub plan: SubscriptionPlanRevision,
    pub period: SubscriptionPeriod,
    pub state: SubscriptionState,
    /// Retain usage for removed grants until the explicit next period.
    /// This prevents removing/re-adding a grant to reset its balance.
    pub balances: BTreeMap<String, UsageBalance>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubscriptionUsage {
    pub subscription_id: String,
    pub subscription_version: i64,
    pub period_start: i64,
    pub grant_code: String,
    pub unit: String,
    pub amount: i64,
    pub source_reference: String,
    pub recorded_at: i64,
}

/// Immutable proof of an explicit renewal of a particular previous period.
/// The persistence owner must supply the two adjacent committed events,
/// with the second event recorded as `renew_period`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubscriptionRenewalEvidence {
    pub previous: Subscription,
    pub renewed: Subscription,
    pub request_id: String,
}

impl SubscriptionRenewalEvidence {
    pub fn from_renew_period(
        previous: Subscription,
        renewed: Subscription,
        request_id: String,
    ) -> DomainResult<Self> {
        previous.period.validate()?;
        renewed.period.validate()?;
        if previous.version <= 0
            || previous.version.checked_add(1) != Some(renewed.version)
            || previous.subscription_id != renewed.subscription_id
            || !previous.source.same_lineage(&renewed.source)
            || previous.created_at != renewed.created_at
            || !matches!(
                previous.state,
                SubscriptionState::Active | SubscriptionState::Suspended
            )
            || previous.state != renewed.state
            || renewed.updated_at < previous.updated_at
            || renewed.updated_at < previous.period.end
            || renewed.period.start < previous.period.end
            || !renewed.period.contains(renewed.updated_at)
            || !renewed.balances.is_empty()
            || request_id.trim().is_empty()
        {
            return Err(conflict("SUBSCRIPTION_RENEWAL_EVIDENCE_INVALID"));
        }
        Ok(Self {
            previous,
            renewed,
            request_id,
        })
    }
}

impl Subscription {
    pub fn create(
        subscription_id: &str,
        contract: &Contract,
        expected_contract_version: i64,
        plan: SubscriptionPlanRevision,
        line_index: u32,
        period: SubscriptionPeriod,
        now: i64,
    ) -> DomainResult<Self> {
        let subscription_id = id(subscription_id)?;
        let plan = plan.validate()?;
        let period = period.validate()?;
        let source = SubscriptionSource::for_period(
            contract,
            expected_contract_version,
            &plan,
            line_index,
            period,
            period.start,
            now,
        )?;
        Ok(Self {
            subscription_id,
            version: 1,
            source,
            plan,
            period,
            state: SubscriptionState::Draft,
            balances: BTreeMap::new(),
            created_at: now,
            updated_at: now,
        })
    }

    fn next_version(&self, expected: i64, now: i64) -> DomainResult<i64> {
        if expected <= 0 || expected != self.version {
            return Err(conflict("SUBSCRIPTION_VERSION_CONFLICT"));
        }
        if now <= 0 || now < self.updated_at {
            return Err(invalid("SUBSCRIPTION_TIME_INVALID"));
        }
        self.version
            .checked_add(1)
            .ok_or_else(|| conflict("SUBSCRIPTION_VERSION_EXHAUSTED"))
    }

    fn current_source(&self, contract: &Contract, now: i64) -> bool {
        SubscriptionSource::at(
            contract,
            contract.version,
            &self.plan,
            self.source.line_index,
            now,
            now,
        )
        .is_ok_and(|source| {
            self.source.same_lineage(&source)
                && self.source.contract_revision == source.contract_revision
        })
    }

    pub fn transition(
        &mut self,
        expected: i64,
        target: SubscriptionState,
        contract: &Contract,
        now: i64,
    ) -> DomainResult<()> {
        let next = self.next_version(expected, now)?;
        let valid = matches!(
            (self.state, target),
            (SubscriptionState::Draft, SubscriptionState::Active)
                | (SubscriptionState::Active, SubscriptionState::Suspended)
                | (SubscriptionState::Suspended, SubscriptionState::Active)
                | (
                    SubscriptionState::Draft
                        | SubscriptionState::Active
                        | SubscriptionState::Suspended,
                    SubscriptionState::Terminated
                )
        );
        if !valid {
            return Err(conflict("SUBSCRIPTION_TRANSITION_INVALID"));
        }
        if target == SubscriptionState::Active
            && (!self.period.contains(now) || !self.current_source(contract, now))
        {
            return Err(conflict("SUBSCRIPTION_CONTRACT_INELIGIBLE"));
        }
        self.state = target;
        self.version = next;
        self.updated_at = now;
        Ok(())
    }

    /// Change explicit plan terms or rebind to amended Contract terms.
    /// A change during a period never resets its consumed units.
    pub fn change_plan(
        &mut self,
        expected: i64,
        contract: &Contract,
        expected_contract_version: i64,
        plan: SubscriptionPlanRevision,
        now: i64,
    ) -> DomainResult<()> {
        let next = self.next_version(expected, now)?;
        if self.state == SubscriptionState::Terminated || now >= self.period.end {
            return Err(conflict("SUBSCRIPTION_PLAN_CHANGE_INELIGIBLE"));
        }
        let plan = plan.validate()?;
        self.validate_plan_change(&plan)?;
        let source = SubscriptionSource::for_period(
            contract,
            expected_contract_version,
            &plan,
            self.source.line_index,
            self.period,
            now.max(self.period.start),
            now,
        )?;
        if !self.source.same_lineage(&source) {
            return Err(conflict("SUBSCRIPTION_SOURCE_LINEAGE_CONFLICT"));
        }
        self.plan = plan;
        self.source = source;
        self.version = next;
        self.updated_at = now;
        Ok(())
    }

    fn validate_plan_change(&self, plan: &SubscriptionPlanRevision) -> DomainResult<()> {
        self.validate_plan_revision(plan)?;
        for grant in &plan.grants {
            if let Some(balance) = self.balances.get(&grant.code)
                && (balance.unit != grant.unit || balance.used > grant.limit)
            {
                return Err(conflict("SUBSCRIPTION_PLAN_USAGE_CONFLICT"));
            }
        }
        Ok(())
    }

    fn validate_plan_revision(&self, plan: &SubscriptionPlanRevision) -> DomainResult<()> {
        if self.plan.plan_id == plan.plan_id
            && (plan.version < self.plan.version
                || (plan.version == self.plan.version && *plan != self.plan))
        {
            return Err(conflict("SUBSCRIPTION_PLAN_REVISION_CONFLICT"));
        }
        Ok(())
    }

    /// Explicit new period only after the previous one ends. There is no
    /// implicit renewal, billing or timer. Persist the previous event first.
    pub fn renew_period(
        &mut self,
        expected: i64,
        contract: &Contract,
        expected_contract_version: i64,
        plan: SubscriptionPlanRevision,
        period: SubscriptionPeriod,
        now: i64,
    ) -> DomainResult<()> {
        let next = self.next_version(expected, now)?;
        let period = period.validate()?;
        if !matches!(
            self.state,
            SubscriptionState::Active | SubscriptionState::Suspended
        ) || now < self.period.end
            || period.start < self.period.end
            || !period.contains(now)
        {
            return Err(conflict("SUBSCRIPTION_RENEWAL_INELIGIBLE"));
        }
        let plan = plan.validate()?;
        self.validate_plan_revision(&plan)?;
        let source = SubscriptionSource::for_period(
            contract,
            expected_contract_version,
            &plan,
            self.source.line_index,
            period,
            period.start,
            now,
        )?;
        if !self.source.same_lineage(&source) {
            return Err(conflict("SUBSCRIPTION_SOURCE_LINEAGE_CONFLICT"));
        }
        self.plan = plan;
        self.source = source;
        self.period = period;
        self.balances.clear();
        self.version = next;
        self.updated_at = now;
        Ok(())
    }

    pub fn check(&self, contract: &Contract, code: &str, now: i64) -> EntitlementDecision {
        if self.state != SubscriptionState::Active {
            return EntitlementDecision::SubscriptionInactive;
        }
        if !self.period.contains(now) {
            return EntitlementDecision::OutsidePeriod;
        }
        if !self.current_source(contract, now) {
            return EntitlementDecision::ContractIneligible;
        }
        self.balance_decision(code)
    }

    fn balance_decision(&self, code: &str) -> EntitlementDecision {
        let Some(grant) = self.plan.grants.iter().find(|grant| grant.code == code) else {
            return EntitlementDecision::GrantMissing;
        };
        let used = match self.balances.get(code) {
            Some(balance) if balance.unit == grant.unit && balance.used >= 0 => balance.used,
            Some(_) => return EntitlementDecision::Exhausted,
            None => 0,
        };
        match grant.limit.checked_sub(used) {
            Some(remaining) if remaining > 0 => EntitlementDecision::Available { remaining },
            _ => EntitlementDecision::Exhausted,
        }
    }

    /// Persistence MUST atomically guard both expected subscription version
    /// and the observed current Contract head (same owner). It also owns
    /// uniqueness of (subscription, grant, source_reference) across periods,
    /// the request-key receipt, event and audit. Do not retry an uncertain
    /// commit here or interpret an accepted usage reference as service delivery.
    pub fn record_usage(
        &mut self,
        expected: i64,
        contract: &Contract,
        code: &str,
        amount: i64,
        source_reference: &str,
        now: i64,
    ) -> DomainResult<SubscriptionUsage> {
        let next = self.next_version(expected, now)?;
        let source_reference = id(source_reference)?;
        if amount <= 0 {
            return Err(invalid("SUBSCRIPTION_USAGE_AMOUNT_INVALID"));
        }
        if !matches!(
            self.check(contract, code, now),
            EntitlementDecision::Available { remaining } if amount <= remaining
        ) {
            return Err(conflict("SUBSCRIPTION_USAGE_NOT_ALLOWED"));
        }
        let unit = self.add_usage(code, amount)?;
        self.version = next;
        self.updated_at = now;
        Ok(SubscriptionUsage {
            subscription_id: self.subscription_id.clone(),
            subscription_version: next,
            period_start: self.period.start,
            grant_code: code.to_owned(),
            unit,
            amount,
            source_reference,
            recorded_at: now,
        })
    }

    fn add_usage(&mut self, code: &str, amount: i64) -> DomainResult<String> {
        if amount <= 0
            || !matches!(
                self.balance_decision(code),
                EntitlementDecision::Available { remaining } if amount <= remaining
            )
        {
            return Err(conflict("SUBSCRIPTION_USAGE_NOT_ALLOWED"));
        }
        let grant = self
            .plan
            .grants
            .iter()
            .find(|grant| grant.code == code)
            .ok_or_else(|| invalid("SUBSCRIPTION_GRANT_MISSING"))?;
        let unit = grant.unit.clone();
        let used = self
            .balances
            .get(code)
            .map_or(0, |balance| balance.used)
            .checked_add(amount)
            .ok_or_else(|| conflict("SUBSCRIPTION_USAGE_OVERFLOW"))?;
        self.balances.insert(
            code.to_owned(),
            UsageBalance {
                unit: unit.clone(),
                used,
            },
        );
        Ok(unit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(limit: i64) -> SubscriptionPlanRevision {
        SubscriptionPlanRevision {
            plan_id: "plan".into(),
            version: 1,
            label: "Support".into(),
            catalog_item_id: "service".into(),
            catalog_item_version_id: "service-v1".into(),
            price_book_version_id: "price-v1".into(),
            grants: vec![EntitlementRule {
                code: "support".into(),
                unit: "ticket".into(),
                limit,
            }],
            service_terms: None,
        }
    }

    fn subscription() -> Subscription {
        Subscription {
            subscription_id: "subscription".into(),
            version: 1,
            source: SubscriptionSource {
                contract_id: "contract".into(),
                contract_version: 2,
                contract_revision: 1,
                account_id: "account".into(),
                order_id: "order".into(),
                order_version: 1,
                quote_id: "quote".into(),
                quote_revision: 1,
                line_index: 0,
                catalog_item_id: "service".into(),
                catalog_item_version_id: "service-v1".into(),
                price_book_version_id: "price-v1".into(),
                currency_code: "EUR".into(),
                currency_precision: 2,
                quantity_micros: "1000000".into(),
                unit_minor: "1000".into(),
                net_minor: "1000".into(),
                gross_minor: "1000".into(),
            },
            plan: plan(10),
            period: SubscriptionPeriod { start: 10, end: 20 },
            state: SubscriptionState::Active,
            balances: BTreeMap::new(),
            created_at: 10,
            updated_at: 10,
        }
    }

    #[test]
    fn renewal_evidence_requires_adjacent_period_transition_and_same_lineage() {
        let previous = subscription();
        let mut renewed = previous.clone();
        renewed.version = 2;
        renewed.period = SubscriptionPeriod { start: 20, end: 30 };
        renewed.updated_at = 20;
        renewed.source.contract_version = 3;
        let evidence = SubscriptionRenewalEvidence::from_renew_period(
            previous.clone(),
            renewed.clone(),
            "request-1".into(),
        )
        .unwrap();
        assert_eq!(evidence.previous.period, previous.period);
        assert_eq!(evidence.renewed.period, renewed.period);
        assert_eq!(evidence.request_id, "request-1");

        let rejects = |candidate: Subscription| {
            assert!(
                SubscriptionRenewalEvidence::from_renew_period(
                    previous.clone(),
                    candidate,
                    "request-1".into(),
                )
                .is_err()
            );
        };
        let mut candidate = renewed.clone();
        candidate.period = previous.period;
        rejects(candidate);
        let mut candidate = renewed.clone();
        candidate.version = 3;
        rejects(candidate);
        let mut candidate = renewed.clone();
        candidate.source.account_id = "other-account".into();
        rejects(candidate);
        let mut candidate = renewed.clone();
        candidate.subscription_id = "other-subscription".into();
        rejects(candidate);
        let mut candidate = renewed.clone();
        candidate.updated_at = 19;
        rejects(candidate);
        let mut candidate = renewed.clone();
        candidate.state = SubscriptionState::Terminated;
        rejects(candidate);
        let mut candidate = renewed.clone();
        candidate.add_usage("support", 1).unwrap();
        rejects(candidate);
        assert!(
            SubscriptionRenewalEvidence::from_renew_period(
                previous,
                renewed,
                String::new(),
            )
            .is_err()
        );
    }

    #[test]
    fn periods_are_half_open() {
        let period = SubscriptionPeriod { start: 10, end: 20 };
        assert_eq!(period.validate().unwrap(), period);
        assert!(!period.contains(9));
        assert!(period.contains(10));
        assert!(period.contains(19));
        assert!(!period.contains(20));
        assert!(
            SubscriptionPeriod { start: 20, end: 20 }
                .validate()
                .is_err()
        );
    }

    #[test]
    fn grants_are_unique_positive_and_bounded() {
        assert!(plan(0).validate().is_err());
        let mut duplicate = plan(10);
        duplicate.grants.push(duplicate.grants[0].clone());
        assert!(duplicate.validate().is_err());
        let mut invalid_unit = plan(10);
        invalid_unit.grants[0].unit.clear();
        assert!(invalid_unit.validate().is_err());
    }

    #[test]
    fn service_only_plan_requires_an_explicit_commitment() {
        use super::super::service_terms::{
            ContractualSla, ServiceTerms, SlaPolicyReference, TermOverride, WarrantyDuration,
            WarrantyStart, WarrantyTerms,
        };
        let mut candidate = plan(10);
        candidate.grants.clear();
        assert!(candidate.clone().validate().is_err());
        candidate.service_terms = Some(ServiceTerms::default());
        assert!(candidate.clone().validate().is_err());
        let reference = SlaPolicyReference {
            policy_id: "premium".into(),
            version: 1,
        };
        candidate.service_terms = Some(ServiceTerms {
            sla: TermOverride::Defined(ContractualSla {
                low: reference.clone(),
                normal: reference.clone(),
                high: reference.clone(),
                urgent: reference,
            }),
            warranty: TermOverride::Inherit,
        });
        assert!(candidate.clone().validate().is_ok());
        candidate.service_terms = Some(ServiceTerms {
            sla: TermOverride::None,
            warranty: TermOverride::Defined(WarrantyTerms {
                start: WarrantyStart::Delivery,
                duration: WarrantyDuration::CalendarMonths(12),
                timezone: "UTC".into(),
                covered_service_codes: vec!["repair".into()],
                excluded_service_codes: vec![],
                survives_contract_end: true,
            }),
        });
        assert!(candidate.validate().is_ok());
    }

    #[test]
    fn usage_never_exceeds_limit_or_changes_state_on_rejection() {
        let mut sub = subscription();
        assert_eq!(
            sub.balance_decision("support"),
            EntitlementDecision::Available { remaining: 10 }
        );
        sub.add_usage("support", 8).unwrap();
        let before = sub.clone();
        assert!(sub.add_usage("support", 3).is_err());
        assert!(sub.add_usage("support", -1).is_err());
        assert_eq!(sub, before);
        sub.add_usage("support", 2).unwrap();
        assert_eq!(
            sub.balance_decision("support"),
            EntitlementDecision::Exhausted
        );
        assert!(sub.add_usage("support", 1).is_err());
    }

    #[test]
    fn plan_change_cannot_reduce_below_usage_or_change_consumed_unit() {
        let mut sub = subscription();
        sub.add_usage("support", 8).unwrap();
        let mut successor = plan(7);
        successor.version = 2;
        assert!(sub.validate_plan_change(&successor).is_err());
        successor.grants[0].limit = 8;
        assert!(sub.validate_plan_change(&successor).is_ok());
        successor.grants[0].unit = "hours".into();
        assert!(sub.validate_plan_change(&successor).is_err());
        assert!(sub.validate_plan_revision(&plan(9)).is_err());
    }

    #[test]
    fn removing_grant_does_not_reset_consumed_units() {
        let mut sub = subscription();
        sub.add_usage("support", 6).unwrap();
        let mut successor = plan(10);
        successor.version = 2;
        successor.grants[0].code = "other".into();
        sub.validate_plan_change(&successor).unwrap();
        sub.plan = successor;
        assert_eq!(
            sub.balance_decision("support"),
            EntitlementDecision::GrantMissing
        );
        let mut readded = plan(10);
        readded.version = 3;
        sub.validate_plan_change(&readded).unwrap();
        sub.plan = readded;
        assert_eq!(
            sub.balance_decision("support"),
            EntitlementDecision::Available { remaining: 4 }
        );
    }

    #[test]
    fn lineage_and_version_guards() {
        let sub = subscription();
        let mut source = sub.source.clone();
        source.contract_version = 3;
        source.contract_revision = 3;
        assert!(sub.source.same_lineage(&source));
        source.line_index = 1;
        assert!(!sub.source.same_lineage(&source));
        assert!(sub.next_version(0, 10).is_err());
        assert!(sub.next_version(1, 9).is_err());
        assert_eq!(sub.next_version(1, 10).unwrap(), 2);
    }
}
