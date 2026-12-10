//! Immutable human forecast decisions, independent of factual Sales captures.
use crate::{ComparisonStatus, PerformanceReport};
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid forecast submission.",
    )
}

fn number(value: &str) -> Result<i128, SdkError> {
    let n: i128 = value
        .parse()
        .map_err(|_| invalid("SALES_FORECAST_AMOUNT_INVALID"))?;
    if n.to_string() != value {
        return Err(invalid("SALES_FORECAST_AMOUNT_INVALID"));
    }
    Ok(n)
}

fn note(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForecastDecision {
    Submitted,
    InReview,
    Approved,
    Rejected,
    Superseded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ForecastAction {
    Review,
    Approve,
    Reject,
    Supersede,
}

impl ForecastAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Review => "review",
            Self::Approve => "approve",
            Self::Reject => "reject",
            Self::Supersede => "supersede",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForecastAdjustment {
    pub name: String,
    /// Signed integer minor units, in the pinned report's single currency.
    pub adjustment_minor_units: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForecastScenario {
    pub adjustment: ForecastAdjustment,
    /// Same exact units as the factual weighted figure: minor units * 10,000.
    pub total_minor_units_times_basis_points: String,
}

pub fn forecast_scenarios(
    source: &PerformanceReport,
    inputs: Vec<ForecastAdjustment>,
) -> Result<Vec<ForecastScenario>, SdkError> {
    source.validate()?;
    if !(2..=10).contains(&inputs.len()) {
        return Err(invalid("SALES_FORECAST_SCENARIOS_REQUIRED"));
    }
    let weighted = number(&source.forecast.weighted)?;
    let limit = number(&source.forecast.open)?
        .checked_mul(10_000)
        .ok_or_else(|| invalid("SALES_FORECAST_AMOUNT_INVALID"))?;
    let mut names = BTreeSet::new();
    let mut scenarios = Vec::new();
    for adjustment in inputs {
        if !note(&adjustment.name, 80)
            || !note(&adjustment.reason, 1000)
            || !names.insert(adjustment.name.clone())
        {
            return Err(invalid("SALES_FORECAST_SCENARIO_INVALID"));
        }
        let total = number(&adjustment.adjustment_minor_units)?
            .checked_mul(10_000)
            .and_then(|n| n.checked_add(weighted))
            .filter(|n| *n >= 0 && *n <= limit)
            .ok_or_else(|| invalid("SALES_FORECAST_AMOUNT_INVALID"))?;
        scenarios.push(ForecastScenario {
            adjustment,
            total_minor_units_times_basis_points: total.to_string(),
        });
    }
    let total = |name| -> Result<i128, SdkError> {
        number(
            &scenarios
                .iter()
                .find(|s| s.adjustment.name == name)
                .ok_or_else(|| invalid("SALES_FORECAST_SCENARIOS_REQUIRED"))?
                .total_minor_units_times_basis_points,
        )
    };
    if total("commit")? > total("best_case")? {
        return Err(invalid("SALES_FORECAST_SCENARIO_ORDER"));
    }
    Ok(scenarios)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForecastRevision {
    pub version: i64,
    pub submission_version: i64,
    pub source: PerformanceReport,
    pub scenarios: Vec<ForecastScenario>,
    pub status: ForecastDecision,
    pub submitted_by: String,
    pub submitted_at: String,
    pub reviewer: Option<String>,
    pub actor: String,
    pub changed_at: String,
    pub decision_reason: String,
}

/// A named scenario may be absent from one revision. That is not a zero
/// adjustment: no scenario total was published for that side.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForecastScenarioDelta {
    pub name: String,
    pub baseline: Option<ForecastScenario>,
    pub selected: Option<ForecastScenario>,
    pub adjustment_delta: Option<String>,
    pub total_delta: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForecastRevisionComparison {
    pub status: ComparisonStatus,
    pub factual_weighted_delta: Option<String>,
    pub scenarios: Vec<ForecastScenarioDelta>,
}

pub struct ForecastSubmission {
    pub source: PerformanceReport,
    pub adjustments: Vec<ForecastAdjustment>,
    pub currency_code: String,
}

impl ForecastRevision {
    pub fn compare_scenarios(
        &self,
        baseline: &Self,
    ) -> Result<ForecastRevisionComparison, SdkError> {
        self.validate()?;
        baseline.validate()?;
        let (status, delta) = self.source.compare(&baseline.source)?;
        let Some(delta) = delta else {
            return Ok(ForecastRevisionComparison {
                status,
                factual_weighted_delta: None,
                scenarios: Vec::new(),
            });
        };
        let names: BTreeSet<_> = self
            .scenarios
            .iter()
            .chain(&baseline.scenarios)
            .map(|s| s.adjustment.name.as_str())
            .collect();
        let difference = |a: &str, b: &str| -> Result<i128, SdkError> {
            number(a)?
                .checked_sub(number(b)?)
                .ok_or_else(|| invalid("SALES_FORECAST_AMOUNT_INVALID"))
        };
        let mut scenarios = Vec::new();
        for name in names {
            let old = baseline
                .scenarios
                .iter()
                .find(|s| s.adjustment.name == name);
            let new = self.scenarios.iter().find(|s| s.adjustment.name == name);
            let (adjustment_delta, total_delta) = match (old, new) {
                (Some(a), Some(b)) => {
                    let adjustment = difference(
                        &b.adjustment.adjustment_minor_units,
                        &a.adjustment.adjustment_minor_units,
                    )?
                    .checked_mul(10_000)
                    .ok_or_else(|| invalid("SALES_FORECAST_AMOUNT_INVALID"))?;
                    let total = difference(
                        &b.total_minor_units_times_basis_points,
                        &a.total_minor_units_times_basis_points,
                    )?;
                    if number(&delta.weighted)?.checked_add(adjustment) != Some(total) {
                        return Err(invalid("SALES_FORECAST_AMOUNT_INVALID"));
                    }
                    (Some(adjustment.to_string()), Some(total.to_string()))
                }
                _ => (None, None),
            };
            scenarios.push(ForecastScenarioDelta {
                name: name.to_owned(),
                baseline: old.cloned(),
                selected: new.cloned(),
                adjustment_delta,
                total_delta,
            });
        }
        Ok(ForecastRevisionComparison {
            status,
            factual_weighted_delta: Some(delta.weighted),
            scenarios,
        })
    }

    pub fn submit(
        prior: Option<&Self>,
        expected: Option<i64>,
        input: ForecastSubmission,
        actor: &str,
        now: i64,
    ) -> Result<Self, SdkError> {
        let version = crate::territories::next_version(prior.map(|p| p.version), expected)?;
        let source = input.source;
        if source.restricted()
            || !source.quota.published
            || source.quota.archived
            || source.quota.currency_code != input.currency_code
        {
            return Err(invalid("SALES_FORECAST_SOURCE_INVALID"));
        }
        if let Some(p) = prior {
            p.validate()?;
            if !matches!(
                p.status,
                ForecastDecision::Rejected | ForecastDecision::Superseded
            ) || source.compare(&p.source)?.0 != ComparisonStatus::Comparable
                || number(&source.captured_at)? < number(&p.source.captured_at)?
                || number(&source.event_sequence)? < number(&p.source.event_sequence)?
                || i128::from(now) < number(&p.changed_at)?
            {
                return Err(SdkError::new(
                    "SALES_FORECAST_SOURCE_OR_TRANSITION_CONFLICT",
                    ErrorCategory::Conflict,
                    false,
                    "Forecast source or state changed.",
                ));
            }
        }
        let scenarios = forecast_scenarios(&source, input.adjustments)?;
        let result = Self {
            version,
            submission_version: version,
            source,
            scenarios,
            status: ForecastDecision::Submitted,
            submitted_by: actor.to_owned(),
            submitted_at: now.to_string(),
            reviewer: None,
            actor: actor.to_owned(),
            changed_at: now.to_string(),
            decision_reason: String::new(),
        };
        result.validate()?;
        Ok(result)
    }

    pub fn transition(
        mut self,
        expected: i64,
        action: ForecastAction,
        actor: &str,
        reason: String,
        now: i64,
    ) -> Result<Self, SdkError> {
        self.validate()?;
        let version = crate::territories::next_version(Some(self.version), Some(expected))?;
        if !note(&reason, 1000) || i128::from(now) < number(&self.changed_at)? {
            return Err(invalid("SALES_FORECAST_DECISION_INVALID"));
        }
        if matches!(
            action,
            ForecastAction::Review | ForecastAction::Approve | ForecastAction::Reject
        ) && (actor == self.submitted_by
            || actor.starts_with("service:")
            || (matches!(action, ForecastAction::Approve | ForecastAction::Reject)
                && self
                    .reviewer
                    .as_deref()
                    .is_some_and(|reviewer| reviewer != actor)))
        {
            return Err(SdkError::new(
                "SALES_FORECAST_REVIEWER_DENIED",
                ErrorCategory::Authorization,
                false,
                "The reviewer must be distinct from the submitter.",
            ));
        }
        self.status = match (self.status, action) {
            (ForecastDecision::Submitted, ForecastAction::Review) => {
                self.reviewer = Some(actor.to_owned());
                ForecastDecision::InReview
            }
            (ForecastDecision::InReview, ForecastAction::Approve)
                if self.reviewer.as_deref() == Some(actor) =>
            {
                ForecastDecision::Approved
            }
            (ForecastDecision::InReview, ForecastAction::Reject)
                if self.reviewer.as_deref() == Some(actor) =>
            {
                ForecastDecision::Rejected
            }
            (
                ForecastDecision::Submitted
                | ForecastDecision::InReview
                | ForecastDecision::Approved,
                ForecastAction::Supersede,
            ) => ForecastDecision::Superseded,
            _ => {
                return Err(SdkError::new(
                    "SALES_FORECAST_TRANSITION_CONFLICT",
                    ErrorCategory::Conflict,
                    false,
                    "Forecast decision is not available in this state.",
                ));
            }
        };
        self.version = version;
        self.actor = actor.to_owned();
        self.changed_at = now.to_string();
        self.decision_reason = reason;
        self.validate()?;
        Ok(self)
    }

    pub fn validate(&self) -> Result<(), SdkError> {
        self.source.validate()?;
        let scenarios = forecast_scenarios(
            &self.source,
            self.scenarios
                .iter()
                .map(|s| s.adjustment.clone())
                .collect(),
        )?;
        if self.source.restricted()
            || !self.source.quota.published
            || self.source.quota.archived
            || scenarios != self.scenarios
            || self.version < self.submission_version
            || self.submission_version < 1
            || !note(&self.submitted_by, 254)
            || !note(&self.actor, 254)
            || self.submitted_by.starts_with("service:")
            || self.actor.starts_with("service:")
            || number(&self.submitted_at)? < number(&self.source.captured_at)?
            || number(&self.changed_at)? < number(&self.submitted_at)?
            || self.reviewer.as_ref().is_some_and(|r| {
                !note(r, 254) || r == &self.submitted_by || r.starts_with("service:")
            })
        {
            return Err(invalid("SALES_FORECAST_REVISION_INVALID"));
        }
        match self.status {
            ForecastDecision::Submitted
                if self.version == self.submission_version
                    && self.reviewer.is_none()
                    && self.actor == self.submitted_by
                    && self.changed_at == self.submitted_at
                    && self.decision_reason.is_empty() => {}
            ForecastDecision::InReview
                if self.version - self.submission_version == 1
                    && self.reviewer.as_deref() == Some(self.actor.as_str())
                    && note(&self.decision_reason, 1000) => {}
            ForecastDecision::Approved | ForecastDecision::Rejected
                if self.version - self.submission_version == 2
                    && self.reviewer.as_deref() == Some(self.actor.as_str())
                    && note(&self.decision_reason, 1000) => {}
            ForecastDecision::Superseded
                if ((self.version - self.submission_version == 1 && self.reviewer.is_none())
                    || ((2..=3).contains(&(self.version - self.submission_version))
                        && self.reviewer.is_some()))
                    && note(&self.decision_reason, 1000) => {}
            _ => return Err(invalid("SALES_FORECAST_REVISION_INVALID")),
        }
        Ok(())
    }

    pub fn decode(raw: &str) -> Result<Self, SdkError> {
        let value: Self =
            serde_json::from_str(raw).map_err(|_| invalid("SALES_FORECAST_REVISION_INVALID"))?;
        value.validate()?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ForecastCoverage, PerformanceActuals, QuotaDate, SalesQuota, SalesQuotaScope};

    fn report() -> PerformanceReport {
        let quota = SalesQuota {
            quota_id: "quota-a".into(),
            name: "Quota".into(),
            scope: SalesQuotaScope::Tenant,
            pipeline_id: None,
            period: crate::QuotaPeriod::new(
                QuotaDate {
                    year: 2026,
                    month: 1,
                    day: 1,
                },
                QuotaDate {
                    year: 2026,
                    month: 1,
                    day: 31,
                },
                "UTC".into(),
                crate::QuotaCadence::Monthly,
            )
            .unwrap(),
            currency_code: "EUR".into(),
            target_minor_units: "1000".into(),
            published: true,
            archived: false,
            revision_reason: "Initial".into(),
            revision_at_unix_nanos: "1".into(),
            version: 1,
        };
        let actuals = PerformanceActuals {
            gross: "0".into(),
            reversals: "0".into(),
            net: "0".into(),
            remaining: "1000".into(),
            attainment: "0".into(),
            won_count: 0,
            lost_count: 0,
            reversal_count: 0,
            missing_amount_count: 0,
            unknown_history_count: 0,
            unallocated_count: 0,
        };
        PerformanceReport {
            report_id: "report-a".into(),
            name: "Baseline".into(),
            quota,
            captured_at: "1".into(),
            captured_by: "actor".into(),
            event_sequence: "0".into(),
            formula_version: 1,
            forecast: ForecastCoverage::new(&actuals, &[]).unwrap(),
            actuals,
            actual_candidate_count: 0,
            admin_only: false,
            recipient_email: None,
            recipient_member_version: None,
            recipients: Vec::new(),
            metric_fields: Vec::new(),
        }
    }

    fn input(source: PerformanceReport) -> ForecastSubmission {
        ForecastSubmission {
            source,
            currency_code: "EUR".into(),
            adjustments: vec![
                ForecastAdjustment {
                    name: "commit".into(),
                    adjustment_minor_units: "0".into(),
                    reason: "Base".into(),
                },
                ForecastAdjustment {
                    name: "best_case".into(),
                    adjustment_minor_units: "0".into(),
                    reason: "Upside".into(),
                },
            ],
        }
    }

    #[test]
    fn restricted_capture_cannot_enter_shared_forecast() {
        let mut source = report();
        source.admin_only = true;
        let result = ForecastRevision::submit(None, None, input(source), "author", 2);
        assert!(result.is_err());
        let mut source = report();
        source.recipient_email = Some("viewer@example.test".into());
        source.recipient_member_version = Some(1);
        assert!(source.validate().is_ok());
        let result = ForecastRevision::submit(None, None, input(source), "author", 2);
        assert!(result.is_err());
    }

    #[test]
    fn immutable_approval_and_replacement() {
        let first = ForecastRevision::submit(None, None, input(report()), "author", 2).unwrap();
        assert_eq!(first.version, 1);
        assert!(
            first
                .clone()
                .transition(1, ForecastAction::Review, "author", "no".into(), 3)
                .is_err()
        );
        let review = first
            .clone()
            .transition(1, ForecastAction::Review, "reviewer", "check".into(), 3)
            .unwrap();
        assert!(
            review
                .clone()
                .transition(1, ForecastAction::Approve, "reviewer", "stale".into(), 4)
                .is_err()
        );
        let approved = review
            .transition(2, ForecastAction::Approve, "reviewer", "yes".into(), 4)
            .unwrap();
        assert_eq!(approved.status, ForecastDecision::Approved);
        assert_eq!(approved.source, first.source);
        assert_eq!(approved.scenarios, first.scenarios);
        let superseded = approved
            .clone()
            .transition(3, ForecastAction::Supersede, "author", "new".into(), 5)
            .unwrap();
        let next =
            ForecastRevision::submit(Some(&superseded), Some(4), input(report()), "author", 6)
                .unwrap();
        assert_eq!(next.submission_version, 5);
        let comparison = next.compare_scenarios(&approved).unwrap();
        assert_eq!(comparison.status, ComparisonStatus::Comparable);
        assert_eq!(comparison.factual_weighted_delta.as_deref(), Some("0"));
        assert_eq!(comparison.scenarios.len(), 2);
        for scenario in comparison.scenarios {
            assert_eq!(scenario.adjustment_delta.as_deref(), Some("0"));
            assert_eq!(scenario.total_delta.as_deref(), Some("0"));
        }
        assert_eq!(approved.status, ForecastDecision::Approved);
        assert_eq!(
            ForecastRevision::decode(&serde_json::to_string(&approved).unwrap()).unwrap(),
            approved
        );
        let mut different = input(report());
        different.currency_code = "USD".into();
        assert!(
            ForecastRevision::submit(Some(&superseded), Some(4), different, "author", 6).is_err()
        );
        let mut invalid = input(report());
        invalid.adjustments[0].adjustment_minor_units = "01".into();
        assert!(ForecastRevision::submit(None, None, invalid, "author", 2).is_err());
    }

    #[test]
    fn rejection_and_forged_decision_versions() {
        let submitted = ForecastRevision::submit(None, None, input(report()), "author", 2).unwrap();
        let reviewed = submitted
            .clone()
            .transition(1, ForecastAction::Review, "reviewer", "check".into(), 3)
            .unwrap();
        assert!(
            reviewed
                .clone()
                .transition(2, ForecastAction::Reject, "other", "no".into(), 4)
                .is_err()
        );
        let rejected = reviewed
            .clone()
            .transition(2, ForecastAction::Reject, "reviewer", "no".into(), 4)
            .unwrap();
        assert_eq!(rejected.status, ForecastDecision::Rejected);
        assert_eq!(rejected.version, 3);
        let mut forged = reviewed.clone();
        forged.status = ForecastDecision::Approved;
        assert!(forged.validate().is_err());
        let mut forged = rejected.clone();
        forged.version = 4;
        assert!(forged.validate().is_err());
        let superseded = submitted
            .transition(1, ForecastAction::Supersede, "author", "replace".into(), 3)
            .unwrap();
        assert!(superseded.validate().is_ok());
        let next = ForecastRevision::submit(Some(&rejected), Some(3), input(report()), "author", 5)
            .unwrap();
        assert_eq!(next.submission_version, 4);
    }
}
