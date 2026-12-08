//! Versioned renewal, expansion and churn coordination.
//!
//! The aggregate belongs to Customer Success. Sales Deals are referenced by an
//! immutable, typed snapshot; their current status is read independently.
use crate::domain::{
    HealthSnapshot, RenewalReadiness, RenewalReadinessStatus, RenewalStage, SalesDealStatus,
    SuccessPlan,
};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenewalOpportunityKind {
    Renewal,
    Expansion,
    Churn,
}

impl RenewalOpportunityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Renewal => "renewal",
            Self::Expansion => "expansion",
            Self::Churn => "churn",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenewalSourceKind {
    Manual,
    HealthSnapshot,
    RiskEvaluation,
    CustomerReview,
}

impl RenewalSourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::HealthSnapshot => "health_snapshot",
            Self::RiskEvaluation => "risk_evaluation",
            Self::CustomerReview => "customer_review",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenewalDecision {
    Open,
    Proceed,
    Deferred,
    NoGo,
    Renewed,
    NotRenewing,
    Expanded,
    NotExpanded,
    Churned,
    Retained,
}

impl RenewalDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Proceed => "proceed",
            Self::Deferred => "deferred",
            Self::NoGo => "no_go",
            Self::Renewed => "renewed",
            Self::NotRenewing => "not_renewing",
            Self::Expanded => "expanded",
            Self::NotExpanded => "not_expanded",
            Self::Churned => "churned",
            Self::Retained => "retained",
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::NoGo
                | Self::Renewed
                | Self::NotRenewing
                | Self::Expanded
                | Self::NotExpanded
                | Self::Churned
                | Self::Retained
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChurnReasonCategory {
    Budget,
    ProductFit,
    ServiceQuality,
    LowAdoption,
    Competitor,
    BusinessChange,
    Other,
    Unknown,
}

impl RenewalDecision {
    pub fn is_loss(self) -> bool {
        matches!(self, Self::NotRenewing | Self::Churned)
    }
}

fn validate_churn_category(
    decision: RenewalDecision,
    category: Option<ChurnReasonCategory>,
) -> Result<(), SdkError> {
    if decision.is_loss() != category.is_some() {
        return Err(renewal_invalid(
            "CUSTOMER_SUCCESS_CHURN_CATEGORY_REQUIRED_FOR_LOSS",
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenewalDealSnapshot {
    pub deal_id: String,
    pub version: i64,
    pub status: SalesDealStatus,
    pub updated_at_unix_nanos: i64,
}

impl RenewalDealSnapshot {
    pub fn validate(&self) -> Result<(), SdkError> {
        renewal_id(&self.deal_id, "CUSTOMER_SUCCESS_RENEWAL_DEAL_ID_INVALID")?;
        if self.version <= 0 || self.updated_at_unix_nanos < 0 {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_DEAL_SNAPSHOT_INVALID",
            ));
        }
        Ok(())
    }
}

/// Pinned commercial obligation, independent of the signal which initiated
/// coordination. Period boundaries are exact, half-open UTC Unix nanoseconds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenewalCommercialPeriod {
    pub subscription_id: String,
    pub subscription_version: i64,
    pub contract_id: String,
    pub contract_version: i64,
    pub contract_revision: i64,
    pub line_index: u32,
    pub start_unix_nanos: i64,
    pub end_unix_nanos: i64,
}

impl RenewalCommercialPeriod {
    pub fn validate(&self) -> Result<(), SdkError> {
        renewal_id(
            &self.subscription_id,
            "CUSTOMER_SUCCESS_RENEWAL_SUBSCRIPTION_ID_INVALID",
        )?;
        renewal_id(
            &self.contract_id,
            "CUSTOMER_SUCCESS_RENEWAL_CONTRACT_ID_INVALID",
        )?;
        if self.subscription_version <= 0
            || self.contract_version <= 0
            || self.contract_revision <= 0
            || self.start_unix_nanos <= 0
            || self.end_unix_nanos <= self.start_unix_nanos
        {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_PERIOD_INVALID",
            ));
        }
        Ok(())
    }

    /// The queue uses UTC dates for presentation; they never define identity.
    pub fn epoch_days(&self) -> Result<(i32, i32), SdkError> {
        self.validate()?;
        const DAY: i64 = 86_400_000_000_000;
        let day = |nanos: i64| {
            i32::try_from(nanos.div_euclid(DAY))
                .map_err(|_| renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_PERIOD_INVALID"))
        };
        Ok((day(self.start_unix_nanos)?, day(self.end_unix_nanos)?))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenewalCoordination {
    pub record_id: String,
    pub plan_id: String,
    pub account_id: String,
    pub account_version: i64,
    pub plan_version: i64,
    pub opportunity_kind: RenewalOpportunityKind,
    pub source_kind: RenewalSourceKind,
    pub source_id: String,
    pub source_version: i64,
    pub period_start_epoch_day: i32,
    pub period_end_epoch_day: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commercial_period: Option<RenewalCommercialPeriod>,
    pub due_date_epoch_day: i32,
    pub owner_identity: String,
    pub decision: RenewalDecision,
    pub next_action: String,
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub churn_category: Option<ChurnReasonCategory>,
    pub evidence: Option<String>,
    pub linked_deal_snapshot: Option<RenewalDealSnapshot>,
    pub supersedes_record_id: Option<String>,
    pub version: i64,
    pub created_at_unix_nanos: i64,
    pub updated_at_unix_nanos: i64,
}

#[derive(Debug, Clone)]
pub struct CreateRenewalCoordination {
    pub tenant_id: String,
    pub plan_id: String,
    pub account_id: String,
    pub account_version: i64,
    pub plan_version: i64,
    pub opportunity_kind: RenewalOpportunityKind,
    pub source_kind: RenewalSourceKind,
    pub source_id: String,
    pub source_version: i64,
    pub period_start_epoch_day: i32,
    pub period_end_epoch_day: i32,
    pub commercial_period: Option<RenewalCommercialPeriod>,
    pub due_date_epoch_day: i32,
    pub owner_identity: String,
    pub decision: RenewalDecision,
    pub next_action: String,
    pub reason: Option<String>,
    pub churn_category: Option<ChurnReasonCategory>,
    pub evidence: Option<String>,
    pub linked_deal_snapshot: Option<RenewalDealSnapshot>,
    pub supersedes_record_id: Option<String>,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone)]
pub struct UpdateRenewalCoordination {
    pub expected_version: i64,
    pub current_plan_version: i64,
    pub current_account_version: i64,
    pub due_date_epoch_day: i32,
    pub owner_identity: String,
    pub decision: RenewalDecision,
    pub next_action: String,
    pub reason: Option<String>,
    pub churn_category: Option<ChurnReasonCategory>,
    pub evidence: Option<String>,
    pub linked_deal_snapshot: Option<RenewalDealSnapshot>,
    pub occurred_at_unix_nanos: i64,
}

impl RenewalCoordination {
    /// Unlinked signals retain their original source-version identity.
    /// A commercial period has one identity per tenant, subscription, exact
    /// period and kind, regardless of signal, plan or observed version.
    pub fn deterministic_id(command: &CreateRenewalCoordination) -> Result<String, SdkError> {
        let tenant = renewal_text(
            &command.tenant_id,
            160,
            "CUSTOMER_SUCCESS_RENEWAL_TENANT_INVALID",
        )?;
        let plan = renewal_id(&command.plan_id, "CUSTOMER_SUCCESS_RENEWAL_PLAN_ID_INVALID")?;
        let source = renewal_source_id(&command.source_id)?;
        if command.source_version <= 0
            || command.period_start_epoch_day < 0
            || command.period_end_epoch_day < command.period_start_epoch_day
        {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_SOURCE_PERIOD_INVALID",
            ));
        }
        let identity = if let Some(period) = &command.commercial_period {
            if period.epoch_days()?
                != (command.period_start_epoch_day, command.period_end_epoch_day)
            {
                return Err(renewal_invalid(
                    "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_DATE_MISMATCH",
                ));
            }
            serde_json::to_vec(&(
                "commercial-period-v1",
                tenant,
                &period.subscription_id,
                period.start_unix_nanos,
                period.end_unix_nanos,
                command.opportunity_kind,
            ))
        } else {
            serde_json::to_vec(&(
                tenant,
                plan,
                command.opportunity_kind,
                command.source_kind,
                source,
                command.source_version,
                command.period_start_epoch_day,
                command.period_end_epoch_day,
            ))
        }
        .map_err(|_| renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_IDENTITY_INVALID"))?;
        let digest = Sha256::digest(identity);
        let suffix = digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        Ok(format!("renewal-{suffix}"))
    }

    pub fn create(command: CreateRenewalCoordination) -> Result<Self, SdkError> {
        let tenant_id = renewal_text(
            &command.tenant_id,
            160,
            "CUSTOMER_SUCCESS_RENEWAL_TENANT_INVALID",
        )?;
        let plan_id = renewal_id(&command.plan_id, "CUSTOMER_SUCCESS_RENEWAL_PLAN_ID_INVALID")?;
        let account_id = renewal_id(
            &command.account_id,
            "CUSTOMER_SUCCESS_RENEWAL_ACCOUNT_ID_INVALID",
        )?;
        if command.account_version <= 0 || command.plan_version <= 0 || command.source_version <= 0
        {
            return Err(renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_VERSION_INVALID"));
        }
        if command.period_start_epoch_day < 0
            || command.period_end_epoch_day < command.period_start_epoch_day
            || command.due_date_epoch_day < 0
        {
            return Err(renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_PERIOD_INVALID"));
        }
        let source_id = renewal_source_id(&command.source_id)?;
        let owner_identity = renewal_text(
            &command.owner_identity,
            254,
            "CUSTOMER_SUCCESS_RENEWAL_OWNER_INVALID",
        )?;
        let next_action = renewal_text(
            &command.next_action,
            500,
            "CUSTOMER_SUCCESS_RENEWAL_NEXT_ACTION_REQUIRED",
        )?;
        validate_churn_category(command.decision, command.churn_category)?;
        let reason = renewal_optional(command.reason, 2000)?;
        let evidence = renewal_optional(command.evidence, 4000)?;
        let linked_deal_snapshot = command.linked_deal_snapshot;
        if let Some(snapshot) = &linked_deal_snapshot {
            snapshot.validate()?;
        }
        let supersedes_record_id = command
            .supersedes_record_id
            .map(|value| renewal_id(&value, "CUSTOMER_SUCCESS_RENEWAL_SUPERSESSION_ID_INVALID"))
            .transpose()?;
        let record_id = Self::deterministic_id(&CreateRenewalCoordination {
            tenant_id: tenant_id.clone(),
            plan_id: plan_id.clone(),
            account_id: account_id.clone(),
            account_version: command.account_version,
            plan_version: command.plan_version,
            opportunity_kind: command.opportunity_kind,
            source_kind: command.source_kind,
            source_id: source_id.clone(),
            source_version: command.source_version,
            period_start_epoch_day: command.period_start_epoch_day,
            period_end_epoch_day: command.period_end_epoch_day,
            commercial_period: command.commercial_period.clone(),
            due_date_epoch_day: command.due_date_epoch_day,
            owner_identity: owner_identity.clone(),
            decision: command.decision,
            next_action: next_action.clone(),
            reason: reason.clone(),
            churn_category: command.churn_category,
            evidence: evidence.clone(),
            linked_deal_snapshot: linked_deal_snapshot.clone(),
            supersedes_record_id: supersedes_record_id.clone(),
            occurred_at_unix_nanos: command.occurred_at_unix_nanos,
        })?;
        if supersedes_record_id.as_deref() == Some(record_id.as_str()) {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_CANNOT_SUPERSEDE_SELF",
            ));
        }
        let record = Self {
            record_id,
            plan_id,
            account_id,
            account_version: command.account_version,
            plan_version: command.plan_version,
            opportunity_kind: command.opportunity_kind,
            source_kind: command.source_kind,
            source_id,
            source_version: command.source_version,
            period_start_epoch_day: command.period_start_epoch_day,
            period_end_epoch_day: command.period_end_epoch_day,
            commercial_period: command.commercial_period.clone(),
            due_date_epoch_day: command.due_date_epoch_day,
            owner_identity,
            decision: command.decision,
            next_action,
            reason,
            churn_category: command.churn_category,
            evidence,
            linked_deal_snapshot,
            supersedes_record_id,
            version: 1,
            created_at_unix_nanos: command.occurred_at_unix_nanos,
            updated_at_unix_nanos: command.occurred_at_unix_nanos,
        };
        record.validate()?;
        Ok(record)
    }

    pub fn same_create_intent(&self, other: &Self) -> bool {
        self.record_id == other.record_id
            && self.plan_id == other.plan_id
            && self.account_id == other.account_id
            && self.account_version == other.account_version
            && self.plan_version == other.plan_version
            && self.opportunity_kind == other.opportunity_kind
            && self.source_kind == other.source_kind
            && self.source_id == other.source_id
            && self.source_version == other.source_version
            && self.period_start_epoch_day == other.period_start_epoch_day
            && self.period_end_epoch_day == other.period_end_epoch_day
            && self.commercial_period == other.commercial_period
            && self.due_date_epoch_day == other.due_date_epoch_day
            && self.owner_identity == other.owner_identity
            && self.decision == other.decision
            && self.next_action == other.next_action
            && self.reason == other.reason
            && self.churn_category == other.churn_category
            && self.evidence == other.evidence
            && self.linked_deal_snapshot == other.linked_deal_snapshot
            && self.supersedes_record_id == other.supersedes_record_id
    }

    /// A newly validated signal for the same commercial obligation can
    /// resolve to the original create receipt, but must not silently change
    /// the original action, assignment, decision or deal linkage.
    pub fn equivalent_create_intent(&self, other: &Self) -> bool {
        if self.same_create_intent(other) {
            return true;
        }
        let (Some(a), Some(b)) = (&self.commercial_period, &other.commercial_period) else {
            return false;
        };
        self.record_id == other.record_id
            && self.account_id == other.account_id
            && self.opportunity_kind == other.opportunity_kind
            && a.subscription_id == b.subscription_id
            && a.contract_id == b.contract_id
            && a.line_index == b.line_index
            && a.start_unix_nanos == b.start_unix_nanos
            && a.end_unix_nanos == b.end_unix_nanos
            && self.due_date_epoch_day == other.due_date_epoch_day
            && self.owner_identity == other.owner_identity
            && self.decision == other.decision
            && self.next_action == other.next_action
            && self.reason == other.reason
            && self.churn_category == other.churn_category
            && self.evidence == other.evidence
            && self.linked_deal_snapshot == other.linked_deal_snapshot
            && self.supersedes_record_id == other.supersedes_record_id
    }

    pub fn apply_update(&mut self, command: UpdateRenewalCoordination) -> Result<(), SdkError> {
        if command.expected_version != self.version {
            return Err(renewal_conflict(
                "CUSTOMER_SUCCESS_RENEWAL_VERSION_CONFLICT",
            ));
        }
        let plan_stale = command.current_plan_version != self.plan_version
            || command.current_account_version != self.account_version;
        if plan_stale
            && (self.commercial_period.is_none()
                || command.current_plan_version < self.plan_version
                || command.current_account_version < self.account_version)
        {
            return Err(renewal_conflict(
                "CUSTOMER_SUCCESS_RENEWAL_PLAN_VERSION_STALE",
            ));
        }
        if self.decision.is_terminal() {
            return Err(renewal_conflict("CUSTOMER_SUCCESS_RENEWAL_DECISION_FINAL"));
        }
        if !decision_allowed(self.opportunity_kind, command.decision) {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_DECISION_KIND_MISMATCH",
            ));
        }
        let owner_identity = renewal_text(
            &command.owner_identity,
            254,
            "CUSTOMER_SUCCESS_RENEWAL_OWNER_INVALID",
        )?;
        let next_action = renewal_text(
            &command.next_action,
            500,
            "CUSTOMER_SUCCESS_RENEWAL_NEXT_ACTION_REQUIRED",
        )?;
        validate_churn_category(command.decision, command.churn_category)?;
        let reason = renewal_optional(command.reason, 2000)?;
        let evidence = renewal_optional(command.evidence, 4000)?;
        if command.due_date_epoch_day < 0 || command.occurred_at_unix_nanos < 0 {
            return Err(renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_UPDATE_INVALID"));
        }
        if command.decision.is_terminal() && (reason.is_none() || evidence.is_none()) {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_TERMINAL_EVIDENCE_REQUIRED",
            ));
        }
        if let Some(snapshot) = &command.linked_deal_snapshot {
            if self.linked_deal_snapshot.is_some() {
                return Err(renewal_conflict(
                    "CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_IMMUTABLE",
                ));
            }
            snapshot.validate()?;
        }
        if !decision_transition_allowed(self.decision, command.decision) {
            return Err(renewal_conflict(
                "CUSTOMER_SUCCESS_RENEWAL_DECISION_TRANSITION_INVALID",
            ));
        }
        self.plan_version = command.current_plan_version;
        self.account_version = command.current_account_version;
        self.due_date_epoch_day = command.due_date_epoch_day;
        self.owner_identity = owner_identity;
        self.decision = command.decision;
        self.next_action = next_action;
        self.reason = reason;
        self.churn_category = command.churn_category;
        self.evidence = evidence;
        if command.linked_deal_snapshot.is_some() {
            self.linked_deal_snapshot = command.linked_deal_snapshot;
        }
        self.version = self
            .version
            .checked_add(1)
            .ok_or_else(|| renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_VERSION_OVERFLOW"))?;
        let next_updated_at = self
            .updated_at_unix_nanos
            .checked_add(1)
            .ok_or_else(|| renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_TIMESTAMP_OVERFLOW"))?;
        self.updated_at_unix_nanos = command.occurred_at_unix_nanos.max(next_updated_at);
        self.validate()
    }

    pub fn validate(&self) -> Result<(), SdkError> {
        renewal_id(&self.record_id, "CUSTOMER_SUCCESS_RENEWAL_ID_INVALID")?;
        renewal_id(&self.plan_id, "CUSTOMER_SUCCESS_RENEWAL_PLAN_ID_INVALID")?;
        renewal_id(
            &self.account_id,
            "CUSTOMER_SUCCESS_RENEWAL_ACCOUNT_ID_INVALID",
        )?;
        renewal_source_id(&self.source_id)?;
        renewal_text(
            &self.owner_identity,
            254,
            "CUSTOMER_SUCCESS_RENEWAL_OWNER_INVALID",
        )?;
        renewal_text(
            &self.next_action,
            500,
            "CUSTOMER_SUCCESS_RENEWAL_NEXT_ACTION_REQUIRED",
        )?;
        renewal_optional(self.reason.clone(), 2000)?;
        // Historical loss records without a category remain readable.
        if self.churn_category.is_some() {
            validate_churn_category(self.decision, self.churn_category)?;
        }
        renewal_optional(self.evidence.clone(), 4000)?;
        if self.account_version <= 0
            || self.plan_version <= 0
            || self.source_version <= 0
            || self.version <= 0
            || self.created_at_unix_nanos < 0
            || self.updated_at_unix_nanos < self.created_at_unix_nanos
            || self.period_start_epoch_day < 0
            || self.period_end_epoch_day < self.period_start_epoch_day
            || self.due_date_epoch_day < 0
        {
            return Err(renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_RECORD_INVALID"));
        }
        if let Some(period) = &self.commercial_period
            && period.epoch_days()? != (self.period_start_epoch_day, self.period_end_epoch_day)
        {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_COMMERCIAL_DATE_MISMATCH",
            ));
        }
        if !decision_allowed(self.opportunity_kind, self.decision) {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_DECISION_KIND_MISMATCH",
            ));
        }
        if self.decision.is_terminal() && (self.reason.is_none() || self.evidence.is_none()) {
            return Err(renewal_invalid(
                "CUSTOMER_SUCCESS_RENEWAL_TERMINAL_EVIDENCE_REQUIRED",
            ));
        }
        if let Some(snapshot) = &self.linked_deal_snapshot {
            snapshot.validate()?;
        }
        if let Some(previous) = &self.supersedes_record_id {
            renewal_id(previous, "CUSTOMER_SUCCESS_RENEWAL_SUPERSESSION_ID_INVALID")?;
            if previous == &self.record_id {
                return Err(renewal_invalid(
                    "CUSTOMER_SUCCESS_RENEWAL_CANNOT_SUPERSEDE_SELF",
                ));
            }
        }
        Ok(())
    }
}

pub fn evaluate_renewal_coordination_readiness(
    plan: &SuccessPlan,
    health: Option<&HealthSnapshot>,
    as_of_epoch_day: i32,
) -> RenewalReadiness {
    crate::domain::evaluate_renewal_readiness(plan, health, as_of_epoch_day)
}

/// Actual subscription renewal is independent of the recorded human decision
/// and the Sales Deal state. Only the original Contracts event can prove it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommercialRenewalStatus {
    Unlinked,
    Awaiting,
    PeriodEnded,
    Confirmed,
}

pub fn commercial_renewal_status(
    period: Option<&RenewalCommercialPeriod>,
    now: i64,
    owner_confirmed: bool,
) -> CommercialRenewalStatus {
    match period {
        None => CommercialRenewalStatus::Unlinked,
        Some(_) if owner_confirmed => CommercialRenewalStatus::Confirmed,
        Some(period) if now >= period.end_unix_nanos => CommercialRenewalStatus::PeriodEnded,
        Some(_) => CommercialRenewalStatus::Awaiting,
    }
}

/// Reuse the existing health/risk rubric with an authoritative due instant.
/// The recorded stage remains visible, but cannot certify commercial renewal.
pub fn evaluate_commercial_renewal_readiness(
    plan: &SuccessPlan,
    health: Option<&HealthSnapshot>,
    period: &RenewalCommercialPeriod,
    now: i64,
    status: CommercialRenewalStatus,
) -> Result<RenewalReadiness, SdkError> {
    let (_, end_day) = period.epoch_days()?;
    let as_of_day = i32::try_from(now.div_euclid(86_400_000_000_000))
        .map_err(|_| renewal_invalid("CUSTOMER_SUCCESS_CLOCK_OUT_OF_RANGE"))?;
    let mut effective_plan = plan.clone();
    effective_plan.renewal_date_epoch_days = Some(end_day);
    if effective_plan.renewal_stage == RenewalStage::Renewed {
        effective_plan.renewal_stage = RenewalStage::Review;
    }
    let mut result = crate::domain::evaluate_renewal_readiness_with_due(
        &effective_plan,
        health,
        as_of_day,
        now >= period.end_unix_nanos,
    );
    result.stage = plan.renewal_stage;
    result
        .reason_codes
        .push("RENEWAL_DUE_FROM_SUBSCRIPTION_PERIOD".to_owned());
    if status == CommercialRenewalStatus::Confirmed {
        result.status = RenewalReadinessStatus::Renewed;
        result
            .reason_codes
            .retain(|reason| reason == "RENEWAL_DUE_FROM_SUBSCRIPTION_PERIOD");
        result
            .reason_codes
            .push("RENEWAL_CONTRACTS_PERIOD_CONFIRMED".to_owned());
    } else if plan.renewal_stage == RenewalStage::Renewed {
        result
            .reason_codes
            .push("RENEWAL_RECORDED_STAGE_NOT_COMMERCIAL_PROOF".to_owned());
    }
    result.reason_codes.sort();
    result.reason_codes.dedup();
    Ok(result)
}

fn decision_allowed(kind: RenewalOpportunityKind, decision: RenewalDecision) -> bool {
    match kind {
        RenewalOpportunityKind::Renewal => matches!(
            decision,
            RenewalDecision::Open
                | RenewalDecision::Proceed
                | RenewalDecision::Deferred
                | RenewalDecision::NoGo
                | RenewalDecision::Renewed
                | RenewalDecision::NotRenewing
        ),
        RenewalOpportunityKind::Expansion => matches!(
            decision,
            RenewalDecision::Open
                | RenewalDecision::Proceed
                | RenewalDecision::Deferred
                | RenewalDecision::NoGo
                | RenewalDecision::Expanded
                | RenewalDecision::NotExpanded
        ),
        RenewalOpportunityKind::Churn => matches!(
            decision,
            RenewalDecision::Open
                | RenewalDecision::Proceed
                | RenewalDecision::Deferred
                | RenewalDecision::NoGo
                | RenewalDecision::Churned
                | RenewalDecision::Retained
        ),
    }
}

fn decision_transition_allowed(current: RenewalDecision, _next: RenewalDecision) -> bool {
    !current.is_terminal()
}

fn renewal_id(value: &str, code: &'static str) -> Result<String, SdkError> {
    let value = renewal_text(value, 160, code)?;
    RecordId::try_new(value.clone()).map_err(|_| renewal_invalid(code))?;
    Ok(value)
}

fn renewal_source_id(value: &str) -> Result<String, SdkError> {
    let value = value.trim();
    if value.is_empty() || value.len() > 240 || value.chars().any(char::is_control) {
        return Err(renewal_invalid(
            "CUSTOMER_SUCCESS_RENEWAL_SOURCE_ID_INVALID",
        ));
    }
    Ok(value.to_owned())
}

fn renewal_text(value: &str, max: usize, code: &'static str) -> Result<String, SdkError> {
    let value = value.trim();
    if value.is_empty() || value.len() > max || value.chars().any(char::is_control) {
        return Err(renewal_invalid(code));
    }
    Ok(value.to_owned())
}

fn renewal_optional(value: Option<String>, max: usize) -> Result<Option<String>, SdkError> {
    value
        .map(|value| {
            let value = value.trim();
            if value.is_empty() || value.len() > max || value.chars().any(char::is_control) {
                Err(renewal_invalid("CUSTOMER_SUCCESS_RENEWAL_TEXT_INVALID"))
            } else {
                Ok(value.to_owned())
            }
        })
        .transpose()
}

fn renewal_invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "renewal coordination input is invalid",
    )
}

fn renewal_conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        true,
        "renewal coordination changed concurrently",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(
        source_version: i64,
        period_start: i32,
        period_end: i32,
    ) -> CreateRenewalCoordination {
        CreateRenewalCoordination {
            tenant_id: "tenant-a".into(),
            plan_id: "plan-a".into(),
            account_id: "account-a".into(),
            account_version: 1,
            plan_version: 2,
            opportunity_kind: RenewalOpportunityKind::Renewal,
            source_kind: RenewalSourceKind::Manual,
            source_id: "signal-a".into(),
            source_version,
            period_start_epoch_day: period_start,
            period_end_epoch_day: period_end,
            commercial_period: None,
            due_date_epoch_day: period_end + 10,
            owner_identity: "owner@example.test".into(),
            decision: RenewalDecision::Open,
            next_action: "confirm renewal".into(),
            reason: None,
            churn_category: None,
            evidence: None,
            linked_deal_snapshot: None,
            supersedes_record_id: None,
            occurred_at_unix_nanos: 100,
        }
    }

    #[test]
    fn deterministic_source_period_identity_is_stable_and_versioned() {
        let first = RenewalCoordination::deterministic_id(&command(1, 100, 150)).unwrap();
        assert_eq!(
            first,
            RenewalCoordination::deterministic_id(&command(1, 100, 150)).unwrap()
        );
        assert_ne!(
            first,
            RenewalCoordination::deterministic_id(&command(2, 100, 150)).unwrap()
        );
        assert_ne!(
            first,
            RenewalCoordination::deterministic_id(&command(1, 101, 150)).unwrap()
        );
        assert!(first.starts_with("renewal-"));
        assert_eq!(first.len(), 72);
    }

    #[test]
    fn commercial_identity_ignores_signal_plan_and_snapshot_version() {
        let mut input = command(1, 100, 150);
        const DAY: i64 = 86_400_000_000_000;
        input.commercial_period = Some(RenewalCommercialPeriod {
            subscription_id: "subscription-a".into(),
            subscription_version: 1,
            contract_id: "contract-a".into(),
            contract_version: 1,
            contract_revision: 1,
            line_index: 0,
            start_unix_nanos: 100 * DAY + 1,
            end_unix_nanos: 150 * DAY + 1,
        });
        let id = RenewalCoordination::deterministic_id(&input).unwrap();
        let original = RenewalCoordination::create(input.clone()).unwrap();
        input.source_kind = RenewalSourceKind::HealthSnapshot;
        input.source_id = "snapshot-a".into();
        input.source_version = 2;
        input.plan_id = "plan-b".into();
        input.plan_version = 3;
        input
            .commercial_period
            .as_mut()
            .unwrap()
            .subscription_version = 7;
        assert_eq!(id, RenewalCoordination::deterministic_id(&input).unwrap());
        let repeated = RenewalCoordination::create(input.clone()).unwrap();
        assert!(!original.same_create_intent(&repeated));
        assert!(original.equivalent_create_intent(&repeated));
        let mut changed = repeated.clone();
        changed.next_action = "different action".into();
        assert!(!original.equivalent_create_intent(&changed));
        let mut changed = repeated;
        changed.account_id = "account-b".into();
        assert!(!original.equivalent_create_intent(&changed));
        input.commercial_period.as_mut().unwrap().start_unix_nanos += 1;
        assert_ne!(id, RenewalCoordination::deterministic_id(&input).unwrap());
        input.commercial_period.as_mut().unwrap().start_unix_nanos -= 1;
        input.commercial_period.as_mut().unwrap().subscription_id = "subscription-b".into();
        assert_ne!(id, RenewalCoordination::deterministic_id(&input).unwrap());
        input.commercial_period.as_mut().unwrap().subscription_id = "subscription-a".into();
        input.tenant_id = "tenant-b".into();
        assert_ne!(id, RenewalCoordination::deterministic_id(&input).unwrap());
        input.tenant_id = "tenant-a".into();
        input.opportunity_kind = RenewalOpportunityKind::Expansion;
        assert_ne!(id, RenewalCoordination::deterministic_id(&input).unwrap());
        input.period_end_epoch_day += 1;
        assert!(RenewalCoordination::deterministic_id(&input).is_err());
    }

    #[test]
    fn commercial_update_rebinds_only_current_plan_versions_in_place() {
        let mut input = command(1, 100, 150);
        const DAY: i64 = 86_400_000_000_000;
        input.commercial_period = Some(RenewalCommercialPeriod {
            subscription_id: "subscription-a".into(),
            subscription_version: 1,
            contract_id: "contract-a".into(),
            contract_version: 1,
            contract_revision: 1,
            line_index: 0,
            start_unix_nanos: 100 * DAY,
            end_unix_nanos: 150 * DAY,
        });
        let mut record = RenewalCoordination::create(input).unwrap();
        let initial = record.clone();
        let update = UpdateRenewalCoordination {
            expected_version: 1,
            current_plan_version: 3,
            current_account_version: 2,
            due_date_epoch_day: 160,
            owner_identity: "owner@example.test".into(),
            decision: RenewalDecision::Proceed,
            next_action: "confirm".into(),
            reason: None,
            churn_category: None,
            evidence: None,
            linked_deal_snapshot: None,
            occurred_at_unix_nanos: 220,
        };
        record.apply_update(update.clone()).unwrap();
        assert_eq!(record.record_id, initial.record_id);
        assert_eq!(record.commercial_period, initial.commercial_period);
        assert_eq!(
            (record.plan_version, record.account_version, record.version),
            (3, 2, 2)
        );
        let mut stale = update;
        stale.expected_version = 2;
        stale.current_plan_version = 2;
        assert!(record.apply_update(stale).is_err());
    }

    #[test]
    fn commercial_status_is_exact_and_independent_of_manual_decision() {
        let period = RenewalCommercialPeriod {
            subscription_id: "subscription-a".into(),
            subscription_version: 1,
            contract_id: "contract-a".into(),
            contract_version: 1,
            contract_revision: 1,
            line_index: 0,
            start_unix_nanos: 100,
            end_unix_nanos: 200,
        };
        assert_eq!(
            commercial_renewal_status(None, 200, false),
            CommercialRenewalStatus::Unlinked
        );
        assert_eq!(
            commercial_renewal_status(Some(&period), 199, false),
            CommercialRenewalStatus::Awaiting
        );
        assert_eq!(
            commercial_renewal_status(Some(&period), 200, false),
            CommercialRenewalStatus::PeriodEnded
        );
        assert_eq!(
            commercial_renewal_status(Some(&period), 200, true),
            CommercialRenewalStatus::Confirmed
        );
    }

    #[test]
    fn manual_snapshot_serialization_preserves_existing_shape() {
        let record = RenewalCoordination::create(command(1, 100, 150)).unwrap();
        let json = serde_json::to_value(&record).unwrap();
        assert!(json.get("commercial_period").is_none());
        let restored: RenewalCoordination = serde_json::from_value(json).unwrap();
        assert_eq!(restored, record);
    }

    #[test]
    fn terminal_outcomes_require_reason_and_evidence() {
        let mut input = command(1, 100, 150);
        input.decision = RenewalDecision::Renewed;
        assert_eq!(
            RenewalCoordination::create(input).unwrap_err().code,
            "CUSTOMER_SUCCESS_RENEWAL_TERMINAL_EVIDENCE_REQUIRED"
        );
    }

    #[test]
    fn loss_category_is_typed_and_legacy_records_remain_readable() {
        let mut input = command(1, 100, 150);
        input.decision = RenewalDecision::NotRenewing;
        input.reason = Some("customer decision".into());
        input.evidence = Some("notice".into());
        assert_eq!(
            RenewalCoordination::create(input.clone()).unwrap_err().code,
            "CUSTOMER_SUCCESS_CHURN_CATEGORY_REQUIRED_FOR_LOSS"
        );
        input.churn_category = Some(ChurnReasonCategory::Budget);
        let record = RenewalCoordination::create(input.clone()).unwrap();
        assert_eq!(record.churn_category, Some(ChurnReasonCategory::Budget));
        input.churn_category = Some(ChurnReasonCategory::Competitor);
        let other = RenewalCoordination::create(input).unwrap();
        assert_eq!(record.record_id, other.record_id);
        assert!(!record.equivalent_create_intent(&other));
        let mut old = serde_json::to_value(&record).unwrap();
        old.as_object_mut().unwrap().remove("churn_category");
        let restored: RenewalCoordination = serde_json::from_value(old).unwrap();
        assert_eq!(restored.churn_category, None);
        restored.validate().unwrap();
    }

    #[test]
    fn renewal_kind_rejects_expansion_outcomes() {
        let mut input = command(1, 100, 150);
        input.decision = RenewalDecision::Expanded;
        assert_eq!(
            RenewalCoordination::create(input).unwrap_err().code,
            "CUSTOMER_SUCCESS_RENEWAL_DECISION_KIND_MISMATCH"
        );
    }

    #[test]
    fn deal_snapshot_is_pinned_and_cannot_be_replaced() {
        let mut input = command(1, 100, 150);
        input.linked_deal_snapshot = Some(RenewalDealSnapshot {
            deal_id: "deal-a".into(),
            version: 4,
            status: SalesDealStatus::Open,
            updated_at_unix_nanos: 200,
        });
        let mut record = RenewalCoordination::create(input).unwrap();
        let error = record
            .apply_update(UpdateRenewalCoordination {
                expected_version: 1,
                current_plan_version: 2,
                current_account_version: 1,
                due_date_epoch_day: 160,
                owner_identity: "owner@example.test".into(),
                decision: RenewalDecision::Proceed,
                next_action: "confirm".into(),
                reason: None,
                churn_category: None,
                evidence: None,
                linked_deal_snapshot: Some(RenewalDealSnapshot {
                    deal_id: "deal-b".into(),
                    version: 1,
                    status: SalesDealStatus::Open,
                    updated_at_unix_nanos: 210,
                }),
                occurred_at_unix_nanos: 220,
            })
            .unwrap_err();
        assert_eq!(error.code, "CUSTOMER_SUCCESS_RENEWAL_DEAL_LINK_IMMUTABLE");
        assert_eq!(record.linked_deal_snapshot.unwrap().deal_id, "deal-a");
    }

    #[test]
    fn updates_require_current_version_and_pinned_plan() {
        let mut record = RenewalCoordination::create(command(1, 100, 150)).unwrap();
        let stale = record
            .apply_update(UpdateRenewalCoordination {
                expected_version: 1,
                current_plan_version: 3,
                current_account_version: 1,
                due_date_epoch_day: 160,
                owner_identity: "owner@example.test".into(),
                decision: RenewalDecision::Proceed,
                next_action: "confirm".into(),
                reason: None,
                churn_category: None,
                evidence: None,
                linked_deal_snapshot: None,
                occurred_at_unix_nanos: 220,
            })
            .unwrap_err();
        assert_eq!(stale.code, "CUSTOMER_SUCCESS_RENEWAL_PLAN_VERSION_STALE");
        let applied = record.apply_update(UpdateRenewalCoordination {
            expected_version: 1,
            current_plan_version: 2,
            current_account_version: 1,
            due_date_epoch_day: 160,
            owner_identity: "owner@example.test".into(),
            decision: RenewalDecision::Proceed,
            next_action: "confirm".into(),
            reason: None,
            churn_category: None,
            evidence: None,
            linked_deal_snapshot: None,
            occurred_at_unix_nanos: 220,
        });
        assert!(applied.is_ok());
        assert_eq!(record.version, 2);
    }

    #[test]
    fn terminal_decision_cannot_be_reopened() {
        let mut input = command(1, 100, 150);
        input.reason = Some("signed".into());
        input.evidence = Some("signed order".into());
        input.decision = RenewalDecision::Renewed;
        let mut record = RenewalCoordination::create(input).unwrap();
        let error = record
            .apply_update(UpdateRenewalCoordination {
                expected_version: 1,
                current_plan_version: 2,
                current_account_version: 1,
                due_date_epoch_day: 160,
                owner_identity: "owner@example.test".into(),
                decision: RenewalDecision::Open,
                next_action: "reopen".into(),
                reason: None,
                churn_category: None,
                evidence: None,
                linked_deal_snapshot: None,
                occurred_at_unix_nanos: 220,
            })
            .unwrap_err();
        assert_eq!(error.code, "CUSTOMER_SUCCESS_RENEWAL_DECISION_FINAL");
    }

    #[test]
    fn supersession_cannot_point_to_the_record_itself() {
        let mut input = command(1, 100, 150);
        let id = RenewalCoordination::deterministic_id(&input).unwrap();
        input.supersedes_record_id = Some(id);
        assert_eq!(
            RenewalCoordination::create(input).unwrap_err().code,
            "CUSTOMER_SUCCESS_RENEWAL_CANNOT_SUPERSEDE_SELF"
        );
    }
}
