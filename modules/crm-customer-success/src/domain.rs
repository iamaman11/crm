use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const MAX_NAME: usize = 160;
const MAX_OUTCOME: usize = 2_000;
const MAX_OWNER: usize = 180;
const MAX_EVIDENCE: usize = 4_000;
const MAX_BLOCKERS: usize = 20;
const MAX_BLOCKER: usize = 500;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Customer Success input.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Customer Success state has changed.",
    )
}

fn required_text(value: &str, max: usize, code: &'static str) -> Result<String, SdkError> {
    let value = value.trim();
    if value.is_empty() || value.len() > max {
        return Err(invalid(code));
    }
    Ok(value.to_owned())
}

fn optional_text(
    value: Option<String>,
    max: usize,
    code: &'static str,
) -> Result<Option<String>, SdkError> {
    value
        .map(|value| {
            let value = value.trim();
            if value.is_empty() {
                return Err(invalid(code));
            }
            if value.len() > max {
                return Err(invalid(code));
            }
            Ok(value.to_owned())
        })
        .transpose()
}

fn checked_id(value: &str, code: &'static str) -> Result<String, SdkError> {
    if value != value.trim() || value.contains('/') {
        return Err(invalid(code));
    }
    RecordId::try_new(value.to_owned())
        .map(|id| id.as_str().to_owned())
        .map_err(|_| invalid(code))
}

fn required_task_evidence(value: &str) -> Result<String, SdkError> {
    let value = required_text(
        value,
        MAX_EVIDENCE,
        "CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_REQUIRED",
    )?;
    let reference = value
        .strip_prefix("activities.task:")
        .ok_or_else(|| invalid("CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_INVALID"))?;
    let (task_id, version) = reference
        .rsplit_once("@v")
        .ok_or_else(|| invalid("CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_INVALID"))?;
    let task_id = checked_id(task_id, "CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_INVALID")?;
    let version = version
        .parse::<i64>()
        .ok()
        .filter(|version| *version > 0)
        .ok_or_else(|| invalid("CUSTOMER_SUCCESS_MILESTONE_EVIDENCE_INVALID"))?;
    Ok(format!("activities.task:{task_id}@v{version}"))
}

fn checked_time(value: i64, code: &'static str) -> Result<i64, SdkError> {
    if value < 0 {
        return Err(invalid(code));
    }
    Ok(value)
}

fn normalize_blockers(values: Vec<String>) -> Result<Vec<String>, SdkError> {
    if values.len() > MAX_BLOCKERS {
        return Err(invalid("CUSTOMER_SUCCESS_BLOCKERS_LIMIT"));
    }
    let mut blockers = values
        .into_iter()
        .map(|value| required_text(&value, MAX_BLOCKER, "CUSTOMER_SUCCESS_BLOCKER_INVALID"))
        .collect::<Result<Vec<_>, _>>()?;
    blockers.sort();
    blockers.dedup();
    Ok(blockers)
}

fn validate_renewal_inputs(
    renewal_date_epoch_days: Option<i32>,
    blockers: Vec<String>,
    next_action: Option<String>,
) -> Result<(Vec<String>, Option<String>), SdkError> {
    if renewal_date_epoch_days.is_some_and(|day| day < 0) {
        return Err(invalid("CUSTOMER_SUCCESS_RENEWAL_DATE_INVALID"));
    }
    let blockers = normalize_blockers(blockers)?;
    let next_action = optional_text(
        next_action,
        1_000,
        "CUSTOMER_SUCCESS_RENEWAL_NEXT_ACTION_INVALID",
    )?;
    Ok((blockers, next_action))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Draft,
    Active,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenewalStage {
    Unspecified,
    Planning,
    Review,
    Decision,
    Renewed,
    NotRenewing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenewalRisk {
    Unspecified,
    None,
    Low,
    Medium,
    High,
    Critical,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SuccessPlan {
    pub plan_id: String,
    pub account_id: String,
    pub account_version: i64,
    pub name: String,
    pub desired_outcome: String,
    pub owner_identity: String,
    pub status: PlanStatus,
    pub renewal_date_epoch_days: Option<i32>,
    pub renewal_stage: RenewalStage,
    pub renewal_risk: RenewalRisk,
    pub renewal_blockers: Vec<String>,
    pub renewal_next_action: Option<String>,
    pub version: i64,
    pub created_at_unix_nanos: i64,
    pub updated_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateSuccessPlan {
    pub plan_id: String,
    pub account_id: String,
    pub account_version: i64,
    pub name: String,
    pub desired_outcome: String,
    pub owner_identity: String,
    pub renewal_date_epoch_days: Option<i32>,
    pub renewal_stage: RenewalStage,
    pub renewal_risk: RenewalRisk,
    pub renewal_blockers: Vec<String>,
    pub renewal_next_action: Option<String>,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateSuccessPlan {
    pub expected_version: i64,
    pub current_account_version: i64,
    pub name: String,
    pub desired_outcome: String,
    pub owner_identity: String,
    pub status: PlanStatus,
    pub renewal_date_epoch_days: Option<i32>,
    pub renewal_stage: RenewalStage,
    pub renewal_risk: RenewalRisk,
    pub renewal_blockers: Vec<String>,
    pub renewal_next_action: Option<String>,
    pub occurred_at_unix_nanos: i64,
}

impl SuccessPlan {
    pub fn create(command: CreateSuccessPlan) -> Result<Self, SdkError> {
        let plan_id = checked_id(&command.plan_id, "CUSTOMER_SUCCESS_PLAN_ID_INVALID")?;
        let account_id = checked_id(&command.account_id, "CUSTOMER_SUCCESS_ACCOUNT_ID_INVALID")?;
        if command.account_version <= 0 {
            return Err(invalid("CUSTOMER_SUCCESS_ACCOUNT_VERSION_INVALID"));
        }
        let name = required_text(
            &command.name,
            MAX_NAME,
            "CUSTOMER_SUCCESS_PLAN_NAME_INVALID",
        )?;
        let desired_outcome = required_text(
            &command.desired_outcome,
            MAX_OUTCOME,
            "CUSTOMER_SUCCESS_PLAN_OUTCOME_INVALID",
        )?;
        let owner_identity = required_text(
            &command.owner_identity,
            MAX_OWNER,
            "CUSTOMER_SUCCESS_PLAN_OWNER_INVALID",
        )?;
        let (renewal_blockers, renewal_next_action) = validate_renewal_inputs(
            command.renewal_date_epoch_days,
            command.renewal_blockers,
            command.renewal_next_action,
        )?;
        let occurred_at_unix_nanos = checked_time(
            command.occurred_at_unix_nanos,
            "CUSTOMER_SUCCESS_TIME_INVALID",
        )?;

        Ok(Self {
            plan_id,
            account_id,
            account_version: command.account_version,
            name,
            desired_outcome,
            owner_identity,
            status: PlanStatus::Draft,
            renewal_date_epoch_days: command.renewal_date_epoch_days,
            renewal_stage: command.renewal_stage,
            renewal_risk: command.renewal_risk,
            renewal_blockers,
            renewal_next_action,
            version: 1,
            created_at_unix_nanos: occurred_at_unix_nanos,
            updated_at_unix_nanos: occurred_at_unix_nanos,
        })
    }

    pub fn ensure_account_version(&self, current: i64) -> Result<(), SdkError> {
        if current <= 0 || current != self.account_version {
            return Err(conflict("CUSTOMER_SUCCESS_ACCOUNT_VERSION_STALE"));
        }
        Ok(())
    }

    pub fn apply_update(&mut self, command: UpdateSuccessPlan) -> Result<(), SdkError> {
        if self.version <= 0 || command.expected_version != self.version {
            return Err(conflict("CUSTOMER_SUCCESS_PLAN_VERSION_CONFLICT"));
        }
        self.ensure_account_version(command.current_account_version)?;
        let occurred_at = checked_time(
            command.occurred_at_unix_nanos,
            "CUSTOMER_SUCCESS_TIME_INVALID",
        )?;
        if occurred_at < self.updated_at_unix_nanos {
            return Err(conflict("CUSTOMER_SUCCESS_TIME_REGRESSION"));
        }
        let name = required_text(
            &command.name,
            MAX_NAME,
            "CUSTOMER_SUCCESS_PLAN_NAME_INVALID",
        )?;
        let desired_outcome = required_text(
            &command.desired_outcome,
            MAX_OUTCOME,
            "CUSTOMER_SUCCESS_PLAN_OUTCOME_INVALID",
        )?;
        let owner_identity = required_text(
            &command.owner_identity,
            MAX_OWNER,
            "CUSTOMER_SUCCESS_PLAN_OWNER_INVALID",
        )?;
        let (renewal_blockers, renewal_next_action) = validate_renewal_inputs(
            command.renewal_date_epoch_days,
            command.renewal_blockers,
            command.renewal_next_action,
        )?;
        if !plan_transition_allowed(self.status, command.status) {
            return Err(conflict("CUSTOMER_SUCCESS_PLAN_TRANSITION_DENIED"));
        }
        let changed = self.name != name
            || self.desired_outcome != desired_outcome
            || self.owner_identity != owner_identity
            || self.status != command.status
            || self.renewal_date_epoch_days != command.renewal_date_epoch_days
            || self.renewal_stage != command.renewal_stage
            || self.renewal_risk != command.renewal_risk
            || self.renewal_blockers != renewal_blockers
            || self.renewal_next_action != renewal_next_action;
        if !changed {
            return Err(invalid("CUSTOMER_SUCCESS_PLAN_UPDATE_EMPTY"));
        }
        self.name = name;
        self.desired_outcome = desired_outcome;
        self.owner_identity = owner_identity;
        self.status = command.status;
        self.renewal_date_epoch_days = command.renewal_date_epoch_days;
        self.renewal_stage = command.renewal_stage;
        self.renewal_risk = command.renewal_risk;
        self.renewal_blockers = renewal_blockers;
        self.renewal_next_action = renewal_next_action;
        self.updated_at_unix_nanos = occurred_at;
        self.version = self
            .version
            .checked_add(1)
            .ok_or_else(|| conflict("CUSTOMER_SUCCESS_PLAN_VERSION_EXHAUSTED"))?;
        Ok(())
    }
}

fn plan_transition_allowed(from: PlanStatus, to: PlanStatus) -> bool {
    matches!(
        (from, to),
        (PlanStatus::Draft, PlanStatus::Draft)
            | (PlanStatus::Draft, PlanStatus::Active)
            | (PlanStatus::Draft, PlanStatus::Cancelled)
            | (PlanStatus::Active, PlanStatus::Active)
            | (PlanStatus::Active, PlanStatus::Completed)
            | (PlanStatus::Active, PlanStatus::Cancelled)
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OnboardingStatus {
    NotStarted,
    InProgress,
    Blocked,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OnboardingSummary {
    pub status: OnboardingStatus,
    pub total_milestones: u32,
    pub not_started_milestones: u32,
    pub in_progress_milestones: u32,
    pub blocked_milestones: u32,
    pub completed_milestones: u32,
    pub cancelled_milestones: u32,
    pub completion_percent: u8,
    pub next_due_at_unix_nanos: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MilestoneStatus {
    NotStarted,
    InProgress,
    Blocked,
    Completed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MilestoneCommand {
    Start,
    Block { reason: String },
    Complete { evidence: String },
    Reopen { reason: String },
    Cancel { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OnboardingMilestone {
    pub milestone_id: String,
    pub plan_id: String,
    pub title: String,
    pub owner_identity: String,
    pub due_at_unix_nanos: Option<i64>,
    pub status: MilestoneStatus,
    pub completion_evidence: Option<String>,
    pub last_reason: Option<String>,
    pub version: i64,
    pub created_at_unix_nanos: i64,
    pub updated_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateOnboardingMilestone {
    pub milestone_id: String,
    pub plan_id: String,
    pub title: String,
    pub owner_identity: String,
    pub due_at_unix_nanos: Option<i64>,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateOnboardingMilestone {
    pub expected_version: i64,
    pub title: String,
    pub owner_identity: String,
    pub due_at_unix_nanos: Option<i64>,
    pub command: Option<MilestoneCommand>,
    pub occurred_at_unix_nanos: i64,
}

impl OnboardingMilestone {
    pub fn create(command: CreateOnboardingMilestone) -> Result<Self, SdkError> {
        let milestone_id = checked_id(
            &command.milestone_id,
            "CUSTOMER_SUCCESS_MILESTONE_ID_INVALID",
        )?;
        let plan_id = checked_id(&command.plan_id, "CUSTOMER_SUCCESS_PLAN_ID_INVALID")?;
        let title = required_text(
            &command.title,
            MAX_NAME,
            "CUSTOMER_SUCCESS_MILESTONE_TITLE_INVALID",
        )?;
        let owner_identity = required_text(
            &command.owner_identity,
            MAX_OWNER,
            "CUSTOMER_SUCCESS_MILESTONE_OWNER_INVALID",
        )?;
        let due_at_unix_nanos = command
            .due_at_unix_nanos
            .map(|value| checked_time(value, "CUSTOMER_SUCCESS_MILESTONE_DUE_INVALID"))
            .transpose()?;
        let occurred_at = checked_time(
            command.occurred_at_unix_nanos,
            "CUSTOMER_SUCCESS_TIME_INVALID",
        )?;
        Ok(Self {
            milestone_id,
            plan_id,
            title,
            owner_identity,
            due_at_unix_nanos,
            status: MilestoneStatus::NotStarted,
            completion_evidence: None,
            last_reason: None,
            version: 1,
            created_at_unix_nanos: occurred_at,
            updated_at_unix_nanos: occurred_at,
        })
    }

    pub fn apply_update(&mut self, command: UpdateOnboardingMilestone) -> Result<(), SdkError> {
        if self.version <= 0 || command.expected_version != self.version {
            return Err(conflict("CUSTOMER_SUCCESS_MILESTONE_VERSION_CONFLICT"));
        }
        if matches!(
            self.status,
            MilestoneStatus::Completed | MilestoneStatus::Cancelled
        ) {
            return Err(conflict("CUSTOMER_SUCCESS_MILESTONE_TERMINAL"));
        }
        let occurred_at = checked_time(
            command.occurred_at_unix_nanos,
            "CUSTOMER_SUCCESS_TIME_INVALID",
        )?;
        if occurred_at < self.updated_at_unix_nanos {
            return Err(conflict("CUSTOMER_SUCCESS_TIME_REGRESSION"));
        }
        let title = required_text(
            &command.title,
            MAX_NAME,
            "CUSTOMER_SUCCESS_MILESTONE_TITLE_INVALID",
        )?;
        let owner_identity = required_text(
            &command.owner_identity,
            MAX_OWNER,
            "CUSTOMER_SUCCESS_MILESTONE_OWNER_INVALID",
        )?;
        let due_at = command
            .due_at_unix_nanos
            .map(|value| checked_time(value, "CUSTOMER_SUCCESS_MILESTONE_DUE_INVALID"))
            .transpose()?;
        let mut next_status = self.status;
        let mut next_evidence = self.completion_evidence.clone();
        let mut next_reason = self.last_reason.clone();
        if let Some(action) = command.command {
            match (self.status, action) {
                (MilestoneStatus::NotStarted, MilestoneCommand::Start) => {
                    next_status = MilestoneStatus::InProgress;
                    next_reason = None;
                }
                (MilestoneStatus::Blocked, MilestoneCommand::Reopen { reason }) => {
                    next_status = MilestoneStatus::InProgress;
                    next_reason = Some(required_text(
                        &reason,
                        MAX_EVIDENCE,
                        "CUSTOMER_SUCCESS_MILESTONE_REASON_REQUIRED",
                    )?);
                }
                (
                    MilestoneStatus::NotStarted | MilestoneStatus::InProgress,
                    MilestoneCommand::Block { reason },
                ) => {
                    next_status = MilestoneStatus::Blocked;
                    next_reason = Some(required_text(
                        &reason,
                        MAX_EVIDENCE,
                        "CUSTOMER_SUCCESS_MILESTONE_REASON_REQUIRED",
                    )?);
                }
                (MilestoneStatus::InProgress, MilestoneCommand::Complete { evidence }) => {
                    next_status = MilestoneStatus::Completed;
                    next_evidence = Some(required_task_evidence(&evidence)?);
                    next_reason = None;
                }
                (
                    MilestoneStatus::NotStarted
                    | MilestoneStatus::InProgress
                    | MilestoneStatus::Blocked,
                    MilestoneCommand::Cancel { reason },
                ) => {
                    next_status = MilestoneStatus::Cancelled;
                    next_reason = Some(required_text(
                        &reason,
                        MAX_EVIDENCE,
                        "CUSTOMER_SUCCESS_MILESTONE_REASON_REQUIRED",
                    )?);
                }
                _ => return Err(conflict("CUSTOMER_SUCCESS_MILESTONE_TRANSITION_DENIED")),
            }
        }
        let changed = self.title != title
            || self.owner_identity != owner_identity
            || self.due_at_unix_nanos != due_at
            || self.status != next_status
            || self.completion_evidence != next_evidence
            || self.last_reason != next_reason;
        if !changed {
            return Err(invalid("CUSTOMER_SUCCESS_MILESTONE_UPDATE_EMPTY"));
        }
        self.title = title;
        self.owner_identity = owner_identity;
        self.due_at_unix_nanos = due_at;
        self.status = next_status;
        self.completion_evidence = next_evidence;
        self.last_reason = next_reason;
        self.updated_at_unix_nanos = occurred_at;
        self.version = self
            .version
            .checked_add(1)
            .ok_or_else(|| conflict("CUSTOMER_SUCCESS_MILESTONE_VERSION_EXHAUSTED"))?;
        Ok(())
    }
}

pub fn summarize_onboarding(milestones: &[OnboardingMilestone]) -> OnboardingSummary {
    let total = milestones.len() as u32;
    let not_started = milestones
        .iter()
        .filter(|item| item.status == MilestoneStatus::NotStarted)
        .count() as u32;
    let in_progress = milestones
        .iter()
        .filter(|item| item.status == MilestoneStatus::InProgress)
        .count() as u32;
    let blocked = milestones
        .iter()
        .filter(|item| item.status == MilestoneStatus::Blocked)
        .count() as u32;
    let completed = milestones
        .iter()
        .filter(|item| item.status == MilestoneStatus::Completed)
        .count() as u32;
    let cancelled = milestones
        .iter()
        .filter(|item| item.status == MilestoneStatus::Cancelled)
        .count() as u32;
    let status = if total == 0 || not_started == total {
        OnboardingStatus::NotStarted
    } else if completed == total {
        OnboardingStatus::Completed
    } else if cancelled == total {
        OnboardingStatus::Cancelled
    } else if blocked > 0 {
        OnboardingStatus::Blocked
    } else {
        OnboardingStatus::InProgress
    };
    let next_due_at_unix_nanos = milestones
        .iter()
        .filter(|item| {
            !matches!(
                item.status,
                MilestoneStatus::Completed | MilestoneStatus::Cancelled
            )
        })
        .filter_map(|item| item.due_at_unix_nanos)
        .min();
    OnboardingSummary {
        status,
        total_milestones: total,
        not_started_milestones: not_started,
        in_progress_milestones: in_progress,
        blocked_milestones: blocked,
        completed_milestones: completed,
        cancelled_milestones: cancelled,
        completion_percent: if total == 0 {
            0
        } else {
            ((completed * 100) / total) as u8
        },
        next_due_at_unix_nanos,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SupportCaseStatus {
    Open,
    InProgress,
    Resolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SupportCasePriority {
    Low,
    Normal,
    High,
    Urgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SalesDealStatus {
    Open,
    Won,
    Lost,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountHealthFact {
    pub account_id: String,
    pub version: i64,
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Customer360HealthFact {
    pub account_id: String,
    pub account_version: i64,
    pub primary_party_present: bool,
    pub contact_point_count: u32,
    pub relationship_count: u32,
    pub contact_points_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SupportCaseHealthFact {
    pub case_id: String,
    pub version: i64,
    pub status: SupportCaseStatus,
    pub priority: SupportCasePriority,
    pub updated_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SupportEventHealthFact {
    pub case_id: String,
    pub version: i64,
    pub occurred_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SalesDealHealthFact {
    pub deal_id: String,
    pub version: i64,
    pub status: SalesDealStatus,
    pub updated_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdoptionGrant {
    pub grant_code: String,
    pub unit: String,
    pub limit: i64,
    pub used: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdoptionUsage {
    pub subscription_version: i64,
    pub grant_code: String,
    pub unit: String,
    pub amount: i64,
    pub source_reference: String,
    pub period_start: i64,
    pub recorded_at: i64,
    pub original_request_id: String,
    pub case_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdoptionSubscription {
    pub subscription_id: String,
    pub version: i64,
    pub contract_id: String,
    pub contract_version: i64,
    pub plan_id: String,
    pub plan_version: i64,
    pub period_start: i64,
    pub period_end: i64,
    pub state: String,
    pub observed_at: i64,
    pub grants: Vec<AdoptionGrant>,
    pub usage: Vec<AdoptionUsage>,
    pub history_complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RetentionPeriod {
    pub subscription_id: String,
    pub contract_id: String,
    pub contract_version: i64,
    pub period_start: i64,
    pub period_end: i64,
    pub subscription_version: i64,
    pub was_active: bool,
    pub outcome: String,
    pub outcome_version: Option<i64>,
    pub original_request_id: Option<String>,
    pub outcome_at: Option<i64>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChurnSignal {
    pub record_id: String,
    pub version: i64,
    pub plan_id: String,
    pub decision: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub churn_category: Option<crate::ChurnReasonCategory>,
    pub evidence: String,
    pub commercial_period: Option<crate::RenewalCommercialPeriod>,
    pub recorded_at: i64,
    pub original_request_id: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RetentionEvidence {
    pub formula_version: String,
    pub complete: bool,
    pub confirmed_renewals: u32,
    pub confirmed_terminations: u32,
    pub ended_unconfirmed: u32,
    pub known_outcome_retention_percent: Option<u32>,
    pub periods: Vec<RetentionPeriod>,
    pub churn_signals: Vec<ChurnSignal>,
    pub churn_signals_complete: bool,
}

pub fn calculate_retention(
    captured_at: i64,
    complete: bool,
    mut periods: Vec<RetentionPeriod>,
    churn_signals_complete: bool,
    mut churn_signals: Vec<ChurnSignal>,
) -> Result<RetentionEvidence, SdkError> {
    periods.sort_by(|a, b| {
        a.subscription_id
            .cmp(&b.subscription_id)
            .then(a.period_start.cmp(&b.period_start))
    });
    churn_signals.sort_by(|a, b| a.record_id.cmp(&b.record_id));
    if periods.windows(2).any(|p| {
        p[0].subscription_id == p[1].subscription_id && p[0].period_end > p[1].period_start
    }) || churn_signals
        .windows(2)
        .any(|p| p[0].record_id == p[1].record_id)
    {
        return Err(invalid("CUSTOMER_SUCCESS_RETENTION_DUPLICATE"));
    }
    let mut confirmed_renewals = 0;
    let mut confirmed_terminations = 0;
    let mut ended_unconfirmed = 0;
    for period in &periods {
        if period.period_start <= 0
            || period.period_end <= period.period_start
            || period.subscription_version <= 0
            || period.contract_version <= 0
        {
            return Err(invalid("CUSTOMER_SUCCESS_RETENTION_PERIOD_INVALID"));
        }
        let proof = period
            .outcome_version
            .zip(period.outcome_at)
            .zip(period.original_request_id.as_ref());
        match period.outcome.as_str() {
            "renewed" | "terminated" => {
                let Some(((version, at), request)) = proof else {
                    return Err(invalid("CUSTOMER_SUCCESS_RETENTION_PROOF_REQUIRED"));
                };
                if !period.was_active
                    || request.is_empty()
                    || at > captured_at
                    || at < period.period_start
                    || (period.outcome == "renewed"
                        && (at < period.period_end
                            || period.subscription_version.checked_add(1) != Some(version)))
                    || (period.outcome == "terminated" && version != period.subscription_version)
                {
                    return Err(invalid("CUSTOMER_SUCCESS_RETENTION_PROOF_INVALID"));
                }
                if period.outcome == "renewed" {
                    confirmed_renewals += 1;
                } else {
                    confirmed_terminations += 1;
                }
            }
            "ended_unconfirmed"
                if period.was_active && period.period_end <= captured_at && proof.is_none() =>
            {
                ended_unconfirmed += 1
            }
            "not_due"
                if period.was_active && period.period_end > captured_at && proof.is_none() =>
            {
                ()
            }
            "unactivated" if !period.was_active && proof.is_none() => (),
            _ => return Err(invalid("CUSTOMER_SUCCESS_RETENTION_OUTCOME_INVALID")),
        }
    }
    for signal in &churn_signals {
        if signal.version <= 0
            || signal.recorded_at > captured_at
            || signal.recorded_at <= 0
            || signal.original_request_id.is_empty()
            || signal.reason.trim().is_empty()
            || signal.evidence.trim().is_empty()
        {
            return Err(invalid("CUSTOMER_SUCCESS_RETENTION_SIGNAL_INVALID"));
        }
    }
    let denominator = confirmed_renewals + confirmed_terminations;
    Ok(RetentionEvidence {
        formula_version: "subscription-retention-v1".to_owned(),
        complete,
        confirmed_renewals,
        confirmed_terminations,
        ended_unconfirmed,
        known_outcome_retention_percent: if complete && denominator > 0 {
            Some(confirmed_renewals * 100 / denominator)
        } else {
            None
        },
        periods,
        churn_signals,
        churn_signals_complete,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdoptionEvidence {
    pub formula_version: String,
    pub complete: bool,
    pub measured_grants: u32,
    pub used_grants: u32,
    pub usage_coverage_percent: Option<u32>,
    pub subscriptions: Vec<AdoptionSubscription>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention: Option<RetentionEvidence>,
}

/// A descriptive metric only: fraction of currently active, in-period,
/// metered grants with positive recorded use. Never adds unlike units and
/// never treats an absent plan, truncated input, or unobserved data as zero.
pub fn calculate_adoption(
    captured_at: i64,
    list_complete: bool,
    mut subscriptions: Vec<AdoptionSubscription>,
) -> Result<AdoptionEvidence, SdkError> {
    subscriptions.sort_by(|a, b| a.subscription_id.cmp(&b.subscription_id));
    if subscriptions
        .windows(2)
        .any(|p| p[0].subscription_id == p[1].subscription_id)
    {
        return Err(invalid("CUSTOMER_SUCCESS_ADOPTION_SUBSCRIPTION_DUPLICATE"));
    }
    let mut complete = list_complete;
    let mut measured_grants = 0u32;
    let mut used_grants = 0u32;
    for subscription in &mut subscriptions {
        checked_id(
            &subscription.subscription_id,
            "CUSTOMER_SUCCESS_SUBSCRIPTION_ID_INVALID",
        )?;
        checked_id(
            &subscription.contract_id,
            "CUSTOMER_SUCCESS_CONTRACT_ID_INVALID",
        )?;
        checked_id(
            &subscription.plan_id,
            "CUSTOMER_SUCCESS_SUBSCRIPTION_PLAN_ID_INVALID",
        )?;
        if subscription.version <= 0
            || subscription.contract_version <= 0
            || subscription.plan_version <= 0
            || subscription.period_start <= 0
            || subscription.period_end <= subscription.period_start
            || subscription.observed_at > captured_at
            || subscription.observed_at <= 0
            || !matches!(
                subscription.state.as_str(),
                "draft" | "active" | "suspended" | "terminated"
            )
        {
            return Err(invalid("CUSTOMER_SUCCESS_ADOPTION_SOURCE_INVALID"));
        }
        subscription
            .grants
            .sort_by(|a, b| a.grant_code.cmp(&b.grant_code));
        if subscription
            .grants
            .windows(2)
            .any(|p| p[0].grant_code == p[1].grant_code)
        {
            return Err(invalid("CUSTOMER_SUCCESS_ADOPTION_GRANT_DUPLICATE"));
        }
        let current = subscription.state == "active"
            && subscription.period_start <= captured_at
            && captured_at < subscription.period_end;
        for grant in &subscription.grants {
            if grant.grant_code.is_empty()
                || grant.unit.is_empty()
                || grant.limit <= 0
                || grant.used.is_some_and(|used| used < 0)
            {
                return Err(invalid("CUSTOMER_SUCCESS_ADOPTION_BALANCE_INVALID"));
            }
            if current {
                if let Some(used) = grant.used {
                    measured_grants += 1;
                    if used > 0 {
                        used_grants += 1;
                    }
                } else {
                    complete = false;
                }
            }
        }
        subscription
            .usage
            .sort_by_key(|event| event.subscription_version);
        let mut references = BTreeSet::new();
        if subscription
            .usage
            .windows(2)
            .any(|p| p[0].subscription_version == p[1].subscription_version)
        {
            return Err(invalid("CUSTOMER_SUCCESS_ADOPTION_EVENT_DUPLICATE"));
        }
        for event in &subscription.usage {
            if event.subscription_version <= 0
                || event.subscription_version > subscription.version
                || event.amount <= 0
                || event.period_start <= 0
                || event.recorded_at < event.period_start
                || event.recorded_at > captured_at
                || event.source_reference.is_empty()
                || event.original_request_id.is_empty()
                || event.grant_code.is_empty()
                || event.unit.is_empty()
                || !references.insert((&event.grant_code, &event.source_reference))
            {
                return Err(invalid("CUSTOMER_SUCCESS_ADOPTION_EVENT_INVALID"));
            }
        }
        complete &= subscription.history_complete;
    }
    let usage_coverage_percent = if complete && measured_grants > 0 {
        Some(((u64::from(used_grants) * 100) / u64::from(measured_grants)) as u32)
    } else {
        None
    };
    Ok(AdoptionEvidence {
        formula_version: "subscription-usage-v1".to_owned(),
        complete,
        measured_grants,
        used_grants,
        usage_coverage_percent,
        subscriptions,
        retention: None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthInputs {
    pub captured_at_unix_nanos: i64,
    pub account: Option<AccountHealthFact>,
    pub customer360: Option<Customer360HealthFact>,
    pub support_cases: Option<Vec<SupportCaseHealthFact>>,
    pub support_events: Option<Vec<SupportEventHealthFact>>,
    pub sales_deals: Option<Vec<SalesDealHealthFact>>,
    pub support_complete: bool,
    pub support_events_complete: bool,
    pub sales_complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adoption: Option<AdoptionEvidence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthSourceVersion {
    pub owner: String,
    pub resource_id: String,
    pub version: i64,
    pub observed_at_unix_nanos: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthFactor {
    pub key: String,
    pub source_owner: String,
    pub contribution: u8,
    pub maximum: u8,
    pub explanation: String,
    pub reason_code: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthSnapshotStatus {
    Complete,
    InsufficientData,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HealthBand {
    Healthy,
    Watch,
    AtRisk,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HealthSnapshot {
    pub snapshot_id: String,
    pub account_id: String,
    pub plan_id: Option<String>,
    pub rubric_version: String,
    pub status: HealthSnapshotStatus,
    pub score: Option<u8>,
    pub band: HealthBand,
    pub healthy_threshold: u8,
    pub watch_threshold: u8,
    pub factors: Vec<HealthFactor>,
    pub reason_codes: Vec<String>,
    pub sources: Vec<HealthSourceVersion>,
    pub inputs: HealthInputs,
    pub version: i64,
    pub created_at_unix_nanos: i64,
}

pub fn calculate_health(
    snapshot_id: &str,
    account_id: &str,
    plan_id: Option<&str>,
    rubric_version: &str,
    mut inputs: HealthInputs,
) -> Result<HealthSnapshot, SdkError> {
    let snapshot_id = checked_id(snapshot_id, "CUSTOMER_SUCCESS_HEALTH_SNAPSHOT_ID_INVALID")?;
    let account_id = checked_id(account_id, "CUSTOMER_SUCCESS_ACCOUNT_ID_INVALID")?;
    let created_at_unix_nanos = inputs.captured_at_unix_nanos;
    let plan_id = plan_id
        .map(|id| checked_id(id, "CUSTOMER_SUCCESS_PLAN_ID_INVALID"))
        .transpose()?;
    if rubric_version != crate::HEALTH_RUBRIC_V1 {
        return Err(invalid("CUSTOMER_SUCCESS_HEALTH_RUBRIC_UNSUPPORTED"));
    }
    checked_time(
        inputs.captured_at_unix_nanos,
        "CUSTOMER_SUCCESS_HEALTH_CAPTURE_TIME_INVALID",
    )?;
    if let Some(cases) = inputs.support_cases.as_mut() {
        cases.sort_by(|left, right| left.case_id.cmp(&right.case_id));
        if cases
            .windows(2)
            .any(|pair| pair[0].case_id == pair[1].case_id)
        {
            return Err(invalid("CUSTOMER_SUCCESS_SUPPORT_CASE_DUPLICATE"));
        }
    }
    if let Some(events) = inputs.support_events.as_mut() {
        events.sort_by(|left, right| {
            left.case_id
                .cmp(&right.case_id)
                .then(left.version.cmp(&right.version))
        });
        if events
            .windows(2)
            .any(|pair| pair[0].case_id == pair[1].case_id && pair[0].version == pair[1].version)
        {
            return Err(invalid("CUSTOMER_SUCCESS_SUPPORT_EVENT_DUPLICATE"));
        }
    }
    if let Some(deals) = inputs.sales_deals.as_mut() {
        deals.sort_by(|left, right| left.deal_id.cmp(&right.deal_id));
        if deals
            .windows(2)
            .any(|pair| pair[0].deal_id == pair[1].deal_id)
        {
            return Err(invalid("CUSTOMER_SUCCESS_SALES_DEAL_DUPLICATE"));
        }
    }
    let mut reasons = BTreeSet::new();
    let mut sources = Vec::new();
    let mut factors = Vec::new();

    let account = inputs.account.as_ref();
    let customer360 = inputs.customer360.as_ref();
    let support_cases = inputs.support_cases.as_ref();
    let support_events = inputs.support_events.as_ref();
    let sales_deals = inputs.sales_deals.as_ref();

    if let Some(account) = account {
        checked_id(&account.account_id, "CUSTOMER_SUCCESS_ACCOUNT_ID_INVALID")?;
        if account.account_id != account_id {
            reasons.insert("INPUT_ACCOUNT_ID_MISMATCH".to_owned());
        }
        if account.version <= 0 {
            return Err(invalid("CUSTOMER_SUCCESS_SOURCE_VERSION_INVALID"));
        }
        sources.push(HealthSourceVersion {
            owner: "crm.customer-accounts".to_owned(),
            resource_id: account.account_id.clone(),
            version: account.version,
            observed_at_unix_nanos: inputs.captured_at_unix_nanos,
        });
        let contribution = if account.active { 30 } else { 0 };
        if !account.active {
            reasons.insert("ACCOUNT_INACTIVE".to_owned());
        }
        factors.push(HealthFactor {
            key: "account_status".to_owned(),
            source_owner: "crm.customer-accounts".to_owned(),
            contribution,
            maximum: 30,
            explanation: if account.active {
                "The canonical Account is active.".to_owned()
            } else {
                "The canonical Account is inactive; this is a critical health risk.".to_owned()
            },
            reason_code: if account.active {
                "ACCOUNT_ACTIVE".to_owned()
            } else {
                "ACCOUNT_INACTIVE".to_owned()
            },
        });
    } else {
        reasons.insert("INPUT_MISSING_ACCOUNT".to_owned());
    }

    if let Some(overview) = customer360 {
        checked_id(&overview.account_id, "CUSTOMER_SUCCESS_ACCOUNT_ID_INVALID")?;
        if overview.account_id != account_id {
            reasons.insert("INPUT_CUSTOMER360_ACCOUNT_ID_MISMATCH".to_owned());
        }
        if overview.account_version <= 0 {
            reasons.insert("INPUT_CUSTOMER360_ACCOUNT_MISSING".to_owned());
        } else {
            sources.push(HealthSourceVersion {
                owner: "crm.customer360".to_owned(),
                resource_id: overview.account_id.clone(),
                version: overview.account_version,
                observed_at_unix_nanos: inputs.captured_at_unix_nanos,
            });
        }
        if !overview.primary_party_present || overview.contact_point_count == 0 {
            reasons.insert("CUSTOMER_CONTACT_COVERAGE_LOW".to_owned());
        }
        let complete = overview.primary_party_present && overview.contact_point_count > 0;
        factors.push(HealthFactor {
            key: "customer_coverage".to_owned(),
            source_owner: "crm.customer360".to_owned(),
            contribution: if complete { 20 } else { 0 },
            maximum: 20,
            explanation: if complete {
                format!(
                    "Customer360 has a primary Party and {} contact point(s).",
                    overview.contact_point_count
                )
            } else {
                "Customer360 has no primary Party or no contact points.".to_owned()
            },
            reason_code: if complete {
                "CUSTOMER_CONTACT_COVERAGE_PRESENT".to_owned()
            } else {
                "CUSTOMER_CONTACT_COVERAGE_LOW".to_owned()
            },
        });
        if overview.contact_points_truncated {
            reasons.insert("INPUT_CUSTOMER360_CONTACT_POINTS_TRUNCATED".to_owned());
        }
    } else {
        reasons.insert("INPUT_MISSING_CUSTOMER360".to_owned());
    }

    if let Some(cases) = support_cases {
        let mut ordered = cases.clone();
        ordered.sort_by(|left, right| left.case_id.cmp(&right.case_id));
        let mut penalty: u16 = 0;
        let mut open_count = 0usize;
        for case in &ordered {
            checked_id(&case.case_id, "CUSTOMER_SUCCESS_SUPPORT_CASE_ID_INVALID")?;
            if case.version <= 0 || case.updated_at_unix_nanos < 0 {
                return Err(invalid("CUSTOMER_SUCCESS_SOURCE_VERSION_INVALID"));
            }
            sources.push(HealthSourceVersion {
                owner: "crm.support".to_owned(),
                resource_id: case.case_id.clone(),
                version: case.version,
                observed_at_unix_nanos: case.updated_at_unix_nanos,
            });
            if case.status != SupportCaseStatus::Resolved {
                open_count += 1;
                penalty += match case.priority {
                    SupportCasePriority::Low => 2,
                    SupportCasePriority::Normal => 4,
                    SupportCasePriority::High => 8,
                    SupportCasePriority::Urgent => 12,
                };
                if case.priority == SupportCasePriority::Urgent {
                    reasons.insert("SUPPORT_URGENT_CASE_OPEN".to_owned());
                }
            }
        }
        if open_count > 0 {
            reasons.insert("SUPPORT_OPEN_CASES".to_owned());
        }
        let contribution = 25u16.saturating_sub(penalty.min(25)) as u8;
        factors.push(HealthFactor {
            key: "support_health".to_owned(),
            source_owner: "crm.support".to_owned(),
            contribution,
            maximum: 25,
            explanation: format!(
                "{open_count} unresolved case(s); severity penalty {penalty} of 25."
            ),
            reason_code: if open_count == 0 {
                "SUPPORT_NO_OPEN_CASES".to_owned()
            } else {
                "SUPPORT_OPEN_CASES".to_owned()
            },
        });
    } else {
        reasons.insert("INPUT_MISSING_SUPPORT".to_owned());
    }

    if let (Some(cases), Some(events)) = (support_cases, support_events) {
        let event_case_ids: BTreeSet<&str> =
            events.iter().map(|event| event.case_id.as_str()).collect();
        if cases
            .iter()
            .filter(|case| case.status != SupportCaseStatus::Resolved)
            .any(|case| !event_case_ids.contains(case.case_id.as_str()))
        {
            reasons.insert("INPUT_SUPPORT_EVENT_MISSING".to_owned());
        }
    }

    if let Some(events) = support_events {
        let mut ordered = events.clone();
        ordered.sort_by(|left, right| {
            left.case_id
                .cmp(&right.case_id)
                .then(left.version.cmp(&right.version))
        });
        for event in &ordered {
            checked_id(&event.case_id, "CUSTOMER_SUCCESS_SUPPORT_CASE_ID_INVALID")?;
            if event.version <= 0 || event.occurred_at_unix_nanos < 0 {
                return Err(invalid("CUSTOMER_SUCCESS_SOURCE_VERSION_INVALID"));
            }
            sources.push(HealthSourceVersion {
                owner: "crm.support".to_owned(),
                resource_id: format!("{}:event:{}", event.case_id, event.version),
                version: event.version,
                observed_at_unix_nanos: event.occurred_at_unix_nanos,
            });
        }
    } else {
        reasons.insert("INPUT_MISSING_SUPPORT_EVENTS".to_owned());
    }

    if let Some(deals) = sales_deals {
        let mut ordered = deals.clone();
        ordered.sort_by(|left, right| left.deal_id.cmp(&right.deal_id));
        let mut open_count = 0usize;
        let mut won_count = 0usize;
        let mut lost_count = 0usize;
        for deal in &ordered {
            checked_id(&deal.deal_id, "CUSTOMER_SUCCESS_SALES_DEAL_ID_INVALID")?;
            if deal.version <= 0 || deal.updated_at_unix_nanos < 0 {
                return Err(invalid("CUSTOMER_SUCCESS_SOURCE_VERSION_INVALID"));
            }
            sources.push(HealthSourceVersion {
                owner: "crm.sales".to_owned(),
                resource_id: deal.deal_id.clone(),
                version: deal.version,
                observed_at_unix_nanos: deal.updated_at_unix_nanos,
            });
            match deal.status {
                SalesDealStatus::Open => open_count += 1,
                SalesDealStatus::Won => won_count += 1,
                SalesDealStatus::Lost => lost_count += 1,
            }
        }
        let (contribution, reason_code, explanation) = if open_count > 0 {
            (
                25,
                "SALES_OPEN_DEALS",
                format!("{open_count} open Sales deal(s) are in progress."),
            )
        } else if won_count > 0 {
            (
                20,
                "SALES_WON_HISTORY",
                format!("{won_count} won Sales deal(s); no open deal is present."),
            )
        } else if lost_count > 0 {
            (
                5,
                "SALES_ONLY_LOST_DEALS",
                format!("{lost_count} lost Sales deal(s); no open or won deal is present."),
            )
        } else {
            (
                12,
                "SALES_NO_DEALS",
                "No Sales deals are recorded for this Account.".to_owned(),
            )
        };
        if open_count == 0 && won_count == 0 {
            reasons.insert(reason_code.to_owned());
        }
        factors.push(HealthFactor {
            key: "sales_relationship".to_owned(),
            source_owner: "crm.sales".to_owned(),
            contribution,
            maximum: 25,
            explanation,
            reason_code: reason_code.to_owned(),
        });
    } else {
        reasons.insert("INPUT_MISSING_SALES".to_owned());
    }

    if !inputs.support_complete {
        reasons.insert("INPUT_SUPPORT_TRUNCATED".to_owned());
    }
    if !inputs.support_events_complete {
        reasons.insert("INPUT_SUPPORT_EVENTS_TRUNCATED".to_owned());
    }
    if !inputs.sales_complete {
        reasons.insert("INPUT_SALES_TRUNCATED".to_owned());
    }
    if let (Some(account), Some(overview)) = (account, customer360) {
        if account.account_id != overview.account_id || account.version != overview.account_version
        {
            reasons.insert("INPUT_ACCOUNT_VERSION_MISMATCH".to_owned());
        }
    }

    if let Some(adoption) = &inputs.adoption {
        for subscription in &adoption.subscriptions {
            sources.push(HealthSourceVersion {
                owner: "crm.contracts".to_owned(),
                resource_id: subscription.subscription_id.clone(),
                version: subscription.version,
                observed_at_unix_nanos: subscription.observed_at,
            });
            for event in &subscription.usage {
                sources.push(HealthSourceVersion {
                    owner: "crm.contracts".to_owned(),
                    resource_id: format!(
                        "{}:usage:{}",
                        subscription.subscription_id, event.subscription_version
                    ),
                    version: event.subscription_version,
                    observed_at_unix_nanos: event.recorded_at,
                });
            }
        }
    }

    sources.sort_by(|left, right| {
        left.owner
            .cmp(&right.owner)
            .then(left.resource_id.cmp(&right.resource_id))
            .then(left.version.cmp(&right.version))
    });
    sources.dedup();
    factors.sort_by(|left, right| left.key.cmp(&right.key));

    let complete = reasons.iter().all(|reason| !reason.starts_with("INPUT_"));
    let (status, score, band) = if complete {
        let total: u16 = factors
            .iter()
            .map(|factor| u16::from(factor.contribution))
            .sum();
        let score = total.min(100) as u8;
        let band = if score >= 80 {
            HealthBand::Healthy
        } else if score >= 60 {
            HealthBand::Watch
        } else {
            HealthBand::AtRisk
        };
        (HealthSnapshotStatus::Complete, Some(score), band)
    } else {
        (
            HealthSnapshotStatus::InsufficientData,
            None,
            HealthBand::Unknown,
        )
    };

    Ok(HealthSnapshot {
        snapshot_id,
        account_id,
        plan_id,
        rubric_version: rubric_version.to_owned(),
        status,
        score,
        band,
        healthy_threshold: 80,
        watch_threshold: 60,
        factors,
        reason_codes: reasons.into_iter().collect(),
        sources,
        inputs,
        version: 1,
        created_at_unix_nanos,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenewalReadinessStatus {
    NotReady,
    InsufficientData,
    AtRisk,
    NeedsAttention,
    Ready,
    Renewed,
    NotRenewing,
    Overdue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenewalReadiness {
    pub plan_id: String,
    pub account_id: String,
    pub status: RenewalReadinessStatus,
    pub renewal_date_epoch_days: Option<i32>,
    pub stage: RenewalStage,
    pub risk: RenewalRisk,
    pub blockers: Vec<String>,
    pub next_action: Option<String>,
    pub health_score: Option<u8>,
    pub reason_codes: Vec<String>,
    pub evaluated_at_epoch_day: i32,
}

pub fn evaluate_renewal_readiness(
    plan: &SuccessPlan,
    health: Option<&HealthSnapshot>,
    as_of_epoch_day: i32,
) -> RenewalReadiness {
    evaluate_renewal_readiness_with_due(
        plan,
        health,
        as_of_epoch_day,
        plan.renewal_date_epoch_days
            .is_some_and(|day| day <= as_of_epoch_day),
    )
}

pub(crate) fn evaluate_renewal_readiness_with_due(
    plan: &SuccessPlan,
    health: Option<&HealthSnapshot>,
    as_of_epoch_day: i32,
    due_reached: bool,
) -> RenewalReadiness {
    let mut reasons = BTreeSet::new();
    let health_account_version = health
        .and_then(|snapshot| snapshot.inputs.account.as_ref())
        .map(|account| account.version);
    let status = if health_account_version.is_some_and(|version| version != plan.account_version) {
        reasons.insert("RENEWAL_PLAN_ACCOUNT_VERSION_STALE".to_owned());
        RenewalReadinessStatus::NotReady
    } else if plan.renewal_stage == RenewalStage::NotRenewing {
        reasons.insert("RENEWAL_MARKED_NOT_RENEWING".to_owned());
        RenewalReadinessStatus::NotRenewing
    } else if plan.renewal_stage == RenewalStage::Renewed {
        reasons.insert("RENEWAL_MARKED_RENEWED".to_owned());
        RenewalReadinessStatus::Renewed
    } else if plan.renewal_date_epoch_days.is_none()
        || plan.renewal_stage == RenewalStage::Unspecified
        || plan.renewal_risk == RenewalRisk::Unspecified
        || plan.renewal_next_action.is_none()
    {
        reasons.insert("RENEWAL_INPUTS_INCOMPLETE".to_owned());
        RenewalReadinessStatus::NotReady
    } else if due_reached {
        reasons.insert("RENEWAL_DATE_REACHED".to_owned());
        RenewalReadinessStatus::Overdue
    } else if plan.renewal_risk == RenewalRisk::High
        || plan.renewal_risk == RenewalRisk::Critical
        || !plan.renewal_blockers.is_empty()
    {
        reasons.insert("RENEWAL_EXPLICIT_RISK_OR_BLOCKERS".to_owned());
        RenewalReadinessStatus::AtRisk
    } else if !health.is_some_and(|snapshot| {
        snapshot.status == HealthSnapshotStatus::Complete && snapshot.score.is_some()
    }) {
        reasons.insert("RENEWAL_HEALTH_DATA_INSUFFICIENT".to_owned());
        RenewalReadinessStatus::InsufficientData
    } else {
        let score = health
            .and_then(|snapshot| snapshot.score)
            .unwrap_or_default();
        if score < 60 {
            reasons.insert("RENEWAL_HEALTH_AT_RISK".to_owned());
            RenewalReadinessStatus::AtRisk
        } else if score < 80
            || plan.renewal_stage == RenewalStage::Planning
            || plan.renewal_risk == RenewalRisk::Medium
        {
            reasons.insert(if plan.renewal_risk == RenewalRisk::Medium {
                "RENEWAL_MEDIUM_RISK".to_owned()
            } else {
                "RENEWAL_REVIEW_REQUIRED".to_owned()
            });
            RenewalReadinessStatus::NeedsAttention
        } else {
            reasons.insert("RENEWAL_READY_FROM_EXPLICIT_PLAN".to_owned());
            RenewalReadinessStatus::Ready
        }
    };
    RenewalReadiness {
        plan_id: plan.plan_id.clone(),
        account_id: plan.account_id.clone(),
        status,
        renewal_date_epoch_days: plan.renewal_date_epoch_days,
        stage: plan.renewal_stage,
        risk: plan.renewal_risk,
        blockers: plan.renewal_blockers.clone(),
        next_action: plan.renewal_next_action.clone(),
        health_score: health.and_then(|snapshot| snapshot.score),
        reason_codes: reasons.into_iter().collect(),
        evaluated_at_epoch_day: as_of_epoch_day,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> SuccessPlan {
        SuccessPlan::create(CreateSuccessPlan {
            plan_id: "plan-a".into(),
            account_id: "account-a".into(),
            account_version: 3,
            name: "  Onboarding  ".into(),
            desired_outcome: "Activate the customer".into(),
            owner_identity: "owner@example.test".into(),
            renewal_date_epoch_days: Some(20_000),
            renewal_stage: RenewalStage::Review,
            renewal_risk: RenewalRisk::None,
            renewal_blockers: vec![],
            renewal_next_action: Some("Confirm outcomes".into()),
            occurred_at_unix_nanos: 100,
        })
        .unwrap()
    }

    fn complete_inputs() -> HealthInputs {
        HealthInputs {
            captured_at_unix_nanos: 500,
            account: Some(AccountHealthFact {
                account_id: "account-a".into(),
                version: 3,
                active: true,
            }),
            customer360: Some(Customer360HealthFact {
                account_id: "account-a".into(),
                account_version: 3,
                primary_party_present: true,
                contact_point_count: 2,
                relationship_count: 1,
                contact_points_truncated: false,
            }),
            support_cases: Some(vec![SupportCaseHealthFact {
                case_id: "case-a".into(),
                version: 2,
                status: SupportCaseStatus::Open,
                priority: SupportCasePriority::Normal,
                updated_at_unix_nanos: 450,
            }]),
            support_events: Some(vec![SupportEventHealthFact {
                case_id: "case-a".into(),
                version: 2,
                occurred_at_unix_nanos: 450,
            }]),
            sales_deals: Some(vec![SalesDealHealthFact {
                deal_id: "deal-a".into(),
                version: 4,
                status: SalesDealStatus::Open,
                updated_at_unix_nanos: 420,
            }]),
            support_complete: true,
            support_events_complete: true,
            sales_complete: true,
            adoption: None,
        }
    }

    #[test]
    fn health_score_is_deterministic_and_factors_explain_the_total() {
        let first = calculate_health(
            "snapshot-a",
            "account-a",
            Some("plan-a"),
            crate::HEALTH_RUBRIC_V1,
            complete_inputs(),
        )
        .unwrap();
        let second = calculate_health(
            "snapshot-b",
            "account-a",
            Some("plan-a"),
            crate::HEALTH_RUBRIC_V1,
            complete_inputs(),
        )
        .unwrap();
        assert_eq!(first.score, second.score);
        assert_eq!(first.band, second.band);
        assert_eq!(first.factors, second.factors);
        assert_eq!(first.sources, second.sources);
        assert_eq!(first.reason_codes, second.reason_codes);
        assert_eq!(
            first.score,
            Some(first.factors.iter().map(|factor| factor.contribution).sum())
        );
        assert!(
            first
                .factors
                .iter()
                .all(|factor| factor.maximum > 0 && factor.contribution <= factor.maximum)
        );
        assert_eq!(
            first
                .factors
                .iter()
                .map(|factor| u16::from(factor.maximum))
                .sum::<u16>(),
            100,
            "the versioned rubric must account for exactly 100 points",
        );
        let source_owners: std::collections::BTreeSet<_> = first
            .sources
            .iter()
            .map(|source| source.owner.as_str())
            .collect();
        assert_eq!(
            source_owners,
            [
                "crm.customer-accounts",
                "crm.customer360",
                "crm.sales",
                "crm.support"
            ]
            .into_iter()
            .collect(),
            "health may only use the four providers accepted by #526",
        );
        assert!(
            first
                .sources
                .iter()
                .any(|source| source.owner == "crm.support")
        );
        assert!(
            first
                .sources
                .iter()
                .any(|source| source.owner == "crm.sales")
        );
        let expected_sources = [
            ("crm.customer-accounts", "account-a", 3, 500),
            ("crm.customer360", "account-a", 3, 500),
            ("crm.support", "case-a", 2, 450),
            ("crm.support", "case-a:event:2", 2, 450),
            ("crm.sales", "deal-a", 4, 420),
        ];
        assert_eq!(first.sources.len(), expected_sources.len());
        for (owner, resource_id, version, observed_at) in expected_sources {
            assert!(
                first.sources.iter().any(|source| {
                    source.owner == owner
                        && source.resource_id == resource_id
                        && source.version == version
                        && source.observed_at_unix_nanos == observed_at
                }),
                "missing exact source provenance for {owner}/{resource_id}"
            );
        }
    }

    #[test]
    fn missing_or_truncated_inputs_fail_closed_without_a_score() {
        let mut inputs = complete_inputs();
        inputs.sales_deals = None;
        let missing = calculate_health(
            "snapshot-a",
            "account-a",
            None,
            crate::HEALTH_RUBRIC_V1,
            inputs,
        )
        .unwrap();
        assert_eq!(missing.status, HealthSnapshotStatus::InsufficientData);
        assert_eq!(missing.score, None);
        assert_eq!(missing.band, HealthBand::Unknown);
        assert!(
            missing
                .reason_codes
                .contains(&"INPUT_MISSING_SALES".to_owned())
        );

        let mut inputs = complete_inputs();
        inputs.support_complete = false;
        let truncated = calculate_health(
            "snapshot-b",
            "account-a",
            None,
            crate::HEALTH_RUBRIC_V1,
            inputs,
        )
        .unwrap();
        assert_eq!(truncated.status, HealthSnapshotStatus::InsufficientData);
        assert!(
            truncated
                .reason_codes
                .contains(&"INPUT_SUPPORT_TRUNCATED".to_owned())
        );
    }

    #[test]
    fn account_and_customer360_versions_must_match() {
        let mut inputs = complete_inputs();
        inputs.customer360.as_mut().unwrap().account_version = 2;
        let snapshot = calculate_health(
            "snapshot-a",
            "account-a",
            None,
            crate::HEALTH_RUBRIC_V1,
            inputs,
        )
        .unwrap();
        assert_eq!(snapshot.status, HealthSnapshotStatus::InsufficientData);
        assert!(
            snapshot
                .reason_codes
                .contains(&"INPUT_ACCOUNT_VERSION_MISMATCH".to_owned())
        );
    }

    #[test]
    fn plan_is_versioned_and_pinned_to_the_original_account_version() {
        let mut value = plan();
        assert!(value.ensure_account_version(4).is_err());
        let update = UpdateSuccessPlan {
            expected_version: 1,
            current_account_version: 3,
            name: "Onboarding".into(),
            desired_outcome: "Activate the customer".into(),
            owner_identity: "owner@example.test".into(),
            status: PlanStatus::Active,
            renewal_date_epoch_days: Some(20_000),
            renewal_stage: RenewalStage::Review,
            renewal_risk: RenewalRisk::None,
            renewal_blockers: vec![],
            renewal_next_action: Some("Confirm outcomes".into()),
            occurred_at_unix_nanos: 101,
        };
        value.apply_update(update).unwrap();
        assert_eq!(value.version, 2);
        assert_eq!(value.status, PlanStatus::Active);
        assert!(
            value
                .apply_update(UpdateSuccessPlan {
                    expected_version: 1,
                    current_account_version: 3,
                    name: "Changed".into(),
                    desired_outcome: "Activate the customer".into(),
                    owner_identity: "owner@example.test".into(),
                    status: PlanStatus::Active,
                    renewal_date_epoch_days: Some(20_000),
                    renewal_stage: RenewalStage::Review,
                    renewal_risk: RenewalRisk::None,
                    renewal_blockers: vec![],
                    renewal_next_action: Some("Confirm outcomes".into()),
                    occurred_at_unix_nanos: 102,
                })
                .is_err()
        );
    }

    #[test]
    fn onboarding_summary_is_deterministic_and_uses_all_milestones() {
        let mut milestones = vec![
            OnboardingMilestone::create(CreateOnboardingMilestone {
                milestone_id: "milestone-a".into(),
                plan_id: "plan-a".into(),
                title: "Kickoff".into(),
                owner_identity: "owner@example.test".into(),
                due_at_unix_nanos: Some(900),
                occurred_at_unix_nanos: 100,
            })
            .unwrap(),
            OnboardingMilestone::create(CreateOnboardingMilestone {
                milestone_id: "milestone-b".into(),
                plan_id: "plan-a".into(),
                title: "Training".into(),
                owner_identity: "owner@example.test".into(),
                due_at_unix_nanos: Some(800),
                occurred_at_unix_nanos: 100,
            })
            .unwrap(),
        ];
        let first = summarize_onboarding(&milestones);
        milestones.reverse();
        let second = summarize_onboarding(&milestones);
        assert_eq!(first, second);
        assert_eq!(first.status, OnboardingStatus::NotStarted);
        assert_eq!(first.total_milestones, 2);
        assert_eq!(first.next_due_at_unix_nanos, Some(800));
    }

    #[test]
    fn milestone_completion_requires_evidence_and_completed_is_terminal() {
        let mut milestone = OnboardingMilestone::create(CreateOnboardingMilestone {
            milestone_id: "milestone-a".into(),
            plan_id: "plan-a".into(),
            title: "Kickoff".into(),
            owner_identity: "owner@example.test".into(),
            due_at_unix_nanos: Some(500),
            occurred_at_unix_nanos: 100,
        })
        .unwrap();
        let failed = milestone.apply_update(UpdateOnboardingMilestone {
            expected_version: 1,
            title: "Kickoff".into(),
            owner_identity: "owner@example.test".into(),
            due_at_unix_nanos: Some(500),
            command: Some(MilestoneCommand::Complete {
                evidence: " ".into(),
            }),
            occurred_at_unix_nanos: 101,
        });
        assert!(failed.is_err());
        milestone
            .apply_update(UpdateOnboardingMilestone {
                expected_version: 1,
                title: "Kickoff".into(),
                owner_identity: "owner@example.test".into(),
                due_at_unix_nanos: Some(500),
                command: Some(MilestoneCommand::Start),
                occurred_at_unix_nanos: 101,
            })
            .unwrap();
        let fabricated = milestone.apply_update(UpdateOnboardingMilestone {
            expected_version: 2,
            title: "Kickoff".into(),
            owner_identity: "owner@example.test".into(),
            due_at_unix_nanos: Some(500),
            command: Some(MilestoneCommand::Complete {
                evidence: "Training completed".into(),
            }),
            occurred_at_unix_nanos: 102,
        });
        assert!(fabricated.is_err());
        milestone
            .apply_update(UpdateOnboardingMilestone {
                expected_version: 2,
                title: "Kickoff".into(),
                owner_identity: "owner@example.test".into(),
                due_at_unix_nanos: Some(500),
                command: Some(MilestoneCommand::Complete {
                    evidence: "activities.task:task-a@v2".into(),
                }),
                occurred_at_unix_nanos: 103,
            })
            .unwrap();
        assert_eq!(milestone.status, MilestoneStatus::Completed);
        assert!(
            milestone
                .apply_update(UpdateOnboardingMilestone {
                    expected_version: 3,
                    title: "Kickoff".into(),
                    owner_identity: "owner@example.test".into(),
                    due_at_unix_nanos: Some(500),
                    command: Some(MilestoneCommand::Start),
                    occurred_at_unix_nanos: 103,
                })
                .is_err()
        );
    }

    #[test]
    fn renewal_readiness_requires_explicit_plan_inputs_and_health() {
        let value = plan();
        let health = calculate_health(
            "snapshot-a",
            "account-a",
            Some("plan-a"),
            crate::HEALTH_RUBRIC_V1,
            complete_inputs(),
        )
        .unwrap();
        let readiness = evaluate_renewal_readiness(&value, Some(&health), 19_000);
        assert_eq!(readiness.status, RenewalReadinessStatus::Ready);
        let incomplete = SuccessPlan {
            renewal_date_epoch_days: None,
            renewal_stage: RenewalStage::Unspecified,
            renewal_risk: RenewalRisk::Unspecified,
            renewal_next_action: None,
            ..value
        };
        assert_eq!(
            evaluate_renewal_readiness(&incomplete, Some(&health), 19_000).status,
            RenewalReadinessStatus::NotReady
        );
    }

    #[test]
    fn inactive_account_is_scored_as_a_health_risk() {
        let mut inputs = complete_inputs();
        inputs.account.as_mut().unwrap().active = false;
        let snapshot = calculate_health(
            "snapshot-inactive",
            "account-a",
            None,
            crate::HEALTH_RUBRIC_V1,
            inputs,
        )
        .unwrap();
        assert_eq!(snapshot.status, HealthSnapshotStatus::Complete);
        assert!(
            snapshot
                .reason_codes
                .contains(&"ACCOUNT_INACTIVE".to_owned())
        );
        assert!(
            snapshot
                .score
                .is_some_and(|score| score < snapshot.healthy_threshold)
        );
    }

    #[test]
    fn renewal_readiness_fails_closed_when_health_account_version_differs_from_plan_pin() {
        let plan = plan();
        let mut inputs = complete_inputs();
        inputs.account.as_mut().unwrap().version = 4;
        inputs.customer360.as_mut().unwrap().account_version = 4;
        let health = calculate_health(
            "snapshot-newer-account",
            "account-a",
            Some("plan-a"),
            crate::HEALTH_RUBRIC_V1,
            inputs,
        )
        .unwrap();
        assert_eq!(health.status, HealthSnapshotStatus::Complete);
        let readiness = evaluate_renewal_readiness(&plan, Some(&health), 19_000);
        assert_eq!(readiness.status, RenewalReadinessStatus::NotReady);
        assert!(
            readiness
                .reason_codes
                .contains(&"RENEWAL_PLAN_ACCOUNT_VERSION_STALE".to_owned())
        );
    }

    #[test]
    fn unsupported_rubric_is_rejected() {
        assert!(
            calculate_health("snapshot-a", "account-a", None, "future", complete_inputs()).is_err()
        );
    }
}

#[cfg(test)]
mod adoption_tests {
    use super::*;

    fn subscription(used: Option<i64>) -> AdoptionSubscription {
        AdoptionSubscription {
            subscription_id: "sub-1".into(),
            version: 3,
            contract_id: "contract-1".into(),
            contract_version: 1,
            plan_id: "plan-1".into(),
            plan_version: 1,
            period_start: 10,
            period_end: 100,
            state: "active".into(),
            observed_at: 20,
            grants: vec![AdoptionGrant {
                grant_code: "tickets".into(),
                unit: "ticket".into(),
                limit: 10,
                used,
            }],
            usage: vec![],
            history_complete: true,
        }
    }

    #[test]
    fn zero_is_observed_but_absent_or_incomplete_is_unknown() {
        let zero = calculate_adoption(30, true, vec![subscription(Some(0))]).unwrap();
        assert_eq!(zero.usage_coverage_percent, Some(0));
        assert_eq!(zero.measured_grants, 1);
        assert_eq!(
            calculate_adoption(30, true, vec![])
                .unwrap()
                .usage_coverage_percent,
            None
        );
        assert_eq!(
            calculate_adoption(30, false, vec![subscription(Some(0))])
                .unwrap()
                .usage_coverage_percent,
            None
        );
        assert_eq!(
            calculate_adoption(30, true, vec![subscription(None)])
                .unwrap()
                .usage_coverage_percent,
            None
        );
        assert_eq!(
            calculate_adoption(30, true, vec![subscription(Some(4))])
                .unwrap()
                .usage_coverage_percent,
            Some(100)
        );
        assert_eq!(
            calculate_adoption(100, true, vec![subscription(Some(4))])
                .unwrap()
                .usage_coverage_percent,
            None
        );
    }

    #[test]
    fn duplicate_source_identity_is_rejected() {
        let mut source = subscription(Some(4));
        let event = AdoptionUsage {
            subscription_version: 2,
            grant_code: "tickets".into(),
            unit: "ticket".into(),
            amount: 2,
            source_reference: "source-1".into(),
            period_start: 10,
            recorded_at: 20,
            original_request_id: "request-1".into(),
            case_id: None,
        };
        source.usage = vec![
            event.clone(),
            AdoptionUsage {
                subscription_version: 3,
                ..event
            },
        ];
        assert!(calculate_adoption(30, true, vec![source]).is_err());
    }
}

#[cfg(test)]
mod retention_tests {
    use super::*;
    fn period(outcome: &str, active: bool) -> RetentionPeriod {
        let known = matches!(outcome, "renewed" | "terminated");
        RetentionPeriod {
            subscription_id: outcome.into(),
            contract_id: "contract-1".into(),
            contract_version: 1,
            period_start: 10,
            period_end: 20,
            subscription_version: 3,
            was_active: active,
            outcome: outcome.into(),
            outcome_version: known.then_some(if outcome == "renewed" { 4 } else { 3 }),
            original_request_id: known.then(|| "original-request".into()),
            outcome_at: known.then_some(20),
        }
    }
    #[test]
    fn retention_requires_actual_receipts_and_keeps_unknown_outcomes_separate() {
        let facts = vec![
            period("renewed", true),
            period("terminated", true),
            period("ended_unconfirmed", true),
            period("unactivated", false),
        ];
        let result = calculate_retention(30, true, facts.clone(), true, vec![]).unwrap();
        assert_eq!(result.confirmed_renewals, 1);
        assert_eq!(result.confirmed_terminations, 1);
        assert_eq!(result.ended_unconfirmed, 1);
        assert_eq!(result.known_outcome_retention_percent, Some(50));
        assert_eq!(
            calculate_retention(30, false, facts, true, vec![])
                .unwrap()
                .known_outcome_retention_percent,
            None
        );
        assert_eq!(
            calculate_retention(
                30,
                true,
                vec![period("ended_unconfirmed", true)],
                true,
                vec![]
            )
            .unwrap()
            .known_outcome_retention_percent,
            None
        );
        assert!(
            calculate_retention(
                30,
                true,
                vec![RetentionPeriod {
                    original_request_id: None,
                    ..period("renewed", true)
                }],
                true,
                vec![]
            )
            .is_err()
        );
    }
}
