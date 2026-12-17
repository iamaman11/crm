//! Activities-owned typed planning for the first bounded automation use cases.
//! This pure domain module never executes a Task or grants authority: the
//! existing Access policy, Task owner and D1 receipt must authorize/commit it.
//! No UI/client rule interpreter, generic JSON workflow or second Task owner.
use crate::domain::{Task, TaskOwner, TaskPriority, TaskStatus, TeamId};
use crate::interactions::Interaction;
use crm_module_sdk::{ActorId, ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AutomationTrigger {
    InteractionCreated,
    TaskOverdue,
    DealCreated,
    DealChanged,
    CaseAssignmentChanged,
    HealthThresholdCrossed,
    TaskAssignmentChanged,
    ScheduleDue,
    ImportFinished,
}

impl AutomationTrigger {
    const fn code(self) -> &'static str {
        match self {
            Self::InteractionCreated => "interaction_created",
            Self::TaskOverdue => "task_overdue",
            Self::DealCreated => "deal_created",
            Self::DealChanged => "deal_changed",
            Self::CaseAssignmentChanged => "case_assignment_changed",
            Self::HealthThresholdCrossed => "health_threshold_crossed",
            Self::TaskAssignmentChanged => "task_assignment_changed",
            Self::ScheduleDue => "schedule_due",
            Self::ImportFinished => "import_finished",
        }
    }
}

/// Conditions refer only to facts already verified by the original source
/// owner. Missing optional facts are unknown, not empty strings or false.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionField {
    AccountId,
    DealId,
    SourceVersion,
    DealEventAction,
    PreviousStageId,
    CurrentStageId,
    PreviousStatus,
    CurrentStatus,
    PreviousHealthBand,
    CurrentHealthBand,
    PreviousHealthScore,
    CurrentHealthScore,
    HealthScoreDelta,
    PreviousQueueId,
    CurrentQueueId,
    PreviousOwnerKind,
    CurrentOwnerKind,
    PreviousAssigneeId,
    CurrentAssigneeId,
    PreviousTeamId,
    CurrentTeamId,
    ImportOutcome,
    ImportSucceededRows,
    ImportInvalidRows,
    ImportTotalRows,
    ImportCheckpoint,
    ImportUnprocessedRows,
    ImportInvalidRateBps,
    ImportSuccessRateBps,
    SourceTaskPriority,
    SourceTaskDescriptionLength,
    SourceTaskHasReminder,
    RelatedDealStatus,
    InteractionKind,
    TelegramDirection,
    ScheduleUtcWeekday,
    ScheduleUtcHour,
    ScheduleLocalWeekday,
    ScheduleLocalHour,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionOperator {
    Equal,
    NotEqual,
    AtLeast,
    AtMost,
    IsMissing,
    IsPresent,
    IsTrue,
    IsFalse,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ConditionPredicate {
    pub field: ConditionField,
    pub operator: ConditionOperator,
    pub text_operand: Option<String>,
    pub integer_operand: Option<i64>,
    pub negate: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ConditionGroup {
    pub all_of: Vec<ConditionPredicate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ConditionGroupSource>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_action: Option<ConditionTaskAction>,
}

/// Bounded decision-table output. Missing fields inherit the rule's original
/// action. All effects still use the same Task owner, lease and receipt.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ConditionTaskAction {
    pub subject: String,
    pub priority: Option<ConditionTaskPriority>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_after_seconds: Option<i64>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionTaskPriority {
    Low,
    Normal,
    High,
    Urgent,
}

impl From<ConditionTaskPriority> for TaskPriority {
    fn from(value: ConditionTaskPriority) -> Self {
        match value {
            ConditionTaskPriority::Low => Self::Low,
            ConditionTaskPriority::Normal => Self::Normal,
            ConditionTaskPriority::High => Self::High,
            ConditionTaskPriority::Urgent => Self::Urgent,
        }
    }
}

/// Exact published native group, with predicates materialized in the caller.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ConditionGroupSource {
    pub rule_id: String,
    pub version: i64,
    pub group_number: i32,
}

/// OR of AND groups, with explicit NOT on each predicate. No executable
/// expressions, SQL, external facts or arbitrary action identifiers.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RuleConditions {
    pub any_of: Vec<ConditionGroup>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionOutcome {
    #[default]
    Matched,
    False,
    Unknown,
}

impl ConditionOutcome {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Matched => "matched",
            Self::False => "false",
            Self::Unknown => "unknown",
        }
    }

    const fn negate(self) -> Self {
        match self {
            Self::Matched => Self::False,
            Self::False => Self::Matched,
            Self::Unknown => Self::Unknown,
        }
    }
}

/// Facts from one immutable original Sales lifecycle event, never from the
/// current mutable Deal record.
#[derive(Clone, Copy, Debug)]
pub struct DealChangeFacts<'a> {
    pub action: &'a str,
    pub previous_stage_id: Option<&'a str>,
    pub stage_id: &'a str,
    pub previous_status: Option<&'a str>,
    pub status: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub struct HealthChangeFacts<'a> {
    pub previous_band: &'a str,
    pub current_band: &'a str,
    pub previous_score: i64,
    pub current_score: i64,
}

/// Typed status obtained from the linked record's original Sales owner.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RelatedDealStatus {
    Open,
    Won,
    Lost,
}

impl RelatedDealStatus {
    fn code(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Won => "won",
            Self::Lost => "lost",
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum SourceChangeFacts<'a> {
    Deal(DealChangeFacts<'a>),
    Health(HealthChangeFacts<'a>),
    CaseQueue(AssignmentChangeFacts<'a>),
    TaskOwner(AssignmentChangeFacts<'a>),
    Import(ImportResultFacts<'a>),
    Overdue(&'a Task),
    Interaction(&'a Interaction),
    RelatedInteraction(&'a Interaction, RelatedDealStatus),
    Schedule(i64, Option<ScheduleLocalFacts>),
}

/// Civil facts resolved by the original calendar series owner.
#[derive(Clone, Copy, Debug)]
pub struct ScheduleLocalFacts {
    pub weekday: i64,
    pub hour: i64,
}

#[derive(Clone, Copy, Debug)]
pub struct AssignmentChangeFacts<'a> {
    pub previous: Option<&'a str>,
    pub current: Option<&'a str>,
    pub previous_assignee: Option<&'a str>,
    pub current_assignee: Option<&'a str>,
    pub previous_team: Option<&'a str>,
    pub current_team: Option<&'a str>,
}

#[derive(Clone, Copy, Debug)]
pub struct ImportResultFacts<'a> {
    pub outcome: &'a str,
    pub total_rows: i64,
    pub succeeded_rows: i64,
    pub invalid_rows: i64,
    pub checkpoint: i64,
}

/// Integer basis points, rounded down, of all source rows (including
/// unprocessed rows). Never divide by zero or turn unknown into zero.
fn import_rate_bps(count: i64, total: i64) -> Option<i64> {
    if total <= 0 || !(0..=total).contains(&count) {
        return None;
    }
    count.checked_mul(10_000)?.checked_div(total)
}

impl ConditionPredicate {
    fn validate(&self) -> Result<(), SdkError> {
        use ConditionField as Field;
        use ConditionOperator as Op;
        let compatible = match (self.field, self.operator) {
            (
                Field::AccountId
                | Field::DealId
                | Field::PreviousStageId
                | Field::CurrentStageId
                | Field::PreviousQueueId
                | Field::CurrentQueueId
                | Field::PreviousTeamId
                | Field::CurrentTeamId,
                Op::Equal | Op::NotEqual,
            ) => {
                self.integer_operand.is_none()
                    && self.text_operand.as_ref().is_some_and(|value| {
                        value.trim() == value && RecordId::try_new(value.clone()).is_ok()
                    })
            }
            (Field::PreviousAssigneeId | Field::CurrentAssigneeId, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && self.text_operand.as_ref().is_some_and(|value| {
                        value.trim() == value && ActorId::try_new(value.clone()).is_ok()
                    })
            }
            (Field::DealEventAction, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(
                        self.text_operand.as_deref(),
                        Some("updated" | "moved" | "closed" | "reopened")
                    )
            }
            (
                Field::PreviousStatus | Field::CurrentStatus | Field::RelatedDealStatus,
                Op::Equal | Op::NotEqual,
            ) => {
                self.integer_operand.is_none()
                    && matches!(self.text_operand.as_deref(), Some("open" | "won" | "lost"))
            }
            (Field::InteractionKind, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(
                        self.text_operand.as_deref(),
                        Some("call" | "meeting" | "note" | "telegram")
                    )
            }
            (Field::TelegramDirection, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(self.text_operand.as_deref(), Some("inbound" | "outbound"))
            }
            (Field::SourceTaskPriority, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(
                        self.text_operand.as_deref(),
                        Some("low" | "normal" | "high" | "urgent")
                    )
            }
            (Field::PreviousOwnerKind | Field::CurrentOwnerKind, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(self.text_operand.as_deref(), Some("actor" | "team"))
            }
            (Field::PreviousHealthBand | Field::CurrentHealthBand, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(
                        self.text_operand.as_deref(),
                        Some("healthy" | "watch" | "at_risk")
                    )
            }
            (
                Field::PreviousHealthScore | Field::CurrentHealthScore,
                Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost,
            ) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (0..=100).contains(&value))
            }
            (Field::HealthScoreDelta, Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (-100..=100).contains(&value))
            }
            (Field::ImportOutcome, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && matches!(
                        self.text_operand.as_deref(),
                        Some("completed" | "partial" | "rejected" | "cancelled")
                    )
            }
            (
                Field::ImportSucceededRows
                | Field::ImportInvalidRows
                | Field::ImportTotalRows
                | Field::ImportCheckpoint
                | Field::ImportUnprocessedRows,
                Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost,
            ) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (0..=100_000).contains(&value))
            }
            (
                Field::ImportInvalidRateBps | Field::ImportSuccessRateBps,
                Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost,
            ) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (0..=10_000).contains(&value))
            }
            (
                Field::DealId
                | Field::PreviousAssigneeId
                | Field::CurrentAssigneeId
                | Field::PreviousTeamId
                | Field::CurrentTeamId
                | Field::TelegramDirection,
                Op::IsMissing | Op::IsPresent,
            ) => self.text_operand.is_none() && self.integer_operand.is_none(),
            (
                Field::ScheduleUtcWeekday | Field::ScheduleLocalWeekday,
                Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost,
            ) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (1..=7).contains(&value))
            }
            (
                Field::ScheduleUtcHour | Field::ScheduleLocalHour,
                Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost,
            ) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (0..=23).contains(&value))
            }
            (
                Field::SourceTaskDescriptionLength,
                Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost,
            ) => {
                self.text_operand.is_none()
                    && self
                        .integer_operand
                        .is_some_and(|value| (0..=16_384).contains(&value))
            }
            (Field::SourceTaskDescriptionLength, Op::IsMissing | Op::IsPresent)
            | (Field::SourceTaskHasReminder, Op::IsTrue | Op::IsFalse) => {
                self.text_operand.is_none() && self.integer_operand.is_none()
            }
            (Field::SourceVersion, Op::Equal | Op::NotEqual | Op::AtLeast | Op::AtMost) => {
                self.text_operand.is_none() && self.integer_operand.is_some_and(|value| value > 0)
            }
            _ => false,
        };
        if compatible {
            Ok(())
        } else {
            Err(invalid("ACTIVITIES_AUTOMATION_CONDITION_OPERAND_INVALID"))
        }
    }

    fn evaluate(
        &self,
        account_id: &str,
        deal_id: Option<&str>,
        version: i64,
        change: Option<SourceChangeFacts<'_>>,
    ) -> ConditionOutcome {
        use ConditionField as Field;
        use ConditionOperator as Op;
        let deal_change = match change {
            Some(SourceChangeFacts::Deal(facts)) => Some(facts),
            _ => None,
        };
        let health_change = match change {
            Some(SourceChangeFacts::Health(facts)) => Some(facts),
            _ => None,
        };
        let case_queue = match change {
            Some(SourceChangeFacts::CaseQueue(facts)) => Some(facts),
            _ => None,
        };
        let task_owner = match change {
            Some(SourceChangeFacts::TaskOwner(facts)) => Some(facts),
            _ => None,
        };
        let overdue = match change {
            Some(SourceChangeFacts::Overdue(task)) => Some(task),
            _ => None,
        };
        let interaction = match change {
            Some(
                SourceChangeFacts::Interaction(item)
                | SourceChangeFacts::RelatedInteraction(item, _),
            ) => Some(item),
            _ => None,
        };
        let import = match change {
            Some(SourceChangeFacts::Import(facts)) => Some(facts),
            _ => None,
        };
        let schedule = match change {
            Some(SourceChangeFacts::Schedule(millis, local)) if millis > 0 => Some((millis, local)),
            _ => None,
        };
        let result = match (self.field, self.operator) {
            (Field::DealId, Op::IsMissing) => Some(deal_id.is_none()),
            (Field::DealId, Op::IsPresent) => Some(deal_id.is_some()),
            (Field::SourceTaskDescriptionLength, Op::IsMissing | Op::IsPresent) => {
                overdue.map(|task| task.description().is_some() == (self.operator == Op::IsPresent))
            }
            (Field::SourceTaskHasReminder, Op::IsTrue | Op::IsFalse) => overdue.map(|task| {
                task.reminder_at_unix_nanos().is_some() == (self.operator == Op::IsTrue)
            }),
            (
                field @ (Field::SourceVersion
                | Field::SourceTaskDescriptionLength
                | Field::PreviousHealthScore
                | Field::CurrentHealthScore
                | Field::HealthScoreDelta
                | Field::ImportSucceededRows
                | Field::ImportInvalidRows
                | Field::ImportTotalRows
                | Field::ImportCheckpoint
                | Field::ImportUnprocessedRows
                | Field::ImportInvalidRateBps
                | Field::ImportSuccessRateBps
                | Field::ScheduleUtcWeekday
                | Field::ScheduleUtcHour
                | Field::ScheduleLocalWeekday
                | Field::ScheduleLocalHour),
                operator,
            ) => {
                let fact = match field {
                    Field::SourceVersion => Some(version),
                    Field::SourceTaskDescriptionLength => overdue
                        .and_then(Task::description)
                        .and_then(|text| i64::try_from(text.chars().count()).ok()),
                    Field::PreviousHealthScore => health_change.map(|f| f.previous_score),
                    Field::CurrentHealthScore => health_change.map(|f| f.current_score),
                    Field::HealthScoreDelta => {
                        health_change.and_then(|f| f.current_score.checked_sub(f.previous_score))
                    }
                    Field::ImportSucceededRows => import.map(|f| f.succeeded_rows),
                    Field::ImportInvalidRows => import.map(|f| f.invalid_rows),
                    Field::ImportTotalRows => import.map(|f| f.total_rows),
                    Field::ImportCheckpoint => import.map(|f| f.checkpoint),
                    Field::ImportUnprocessedRows => {
                        import.and_then(|f| f.total_rows.checked_sub(f.checkpoint))
                    }
                    Field::ImportInvalidRateBps => {
                        import.and_then(|f| import_rate_bps(f.invalid_rows, f.total_rows))
                    }
                    Field::ImportSuccessRateBps => {
                        import.and_then(|f| import_rate_bps(f.succeeded_rows, f.total_rows))
                    }
                    // Unix day zero was Thursday (ISO weekday 4).
                    Field::ScheduleUtcWeekday => {
                        schedule.map(|(ms, _)| (ms / 86_400_000 + 3) % 7 + 1)
                    }
                    Field::ScheduleUtcHour => schedule.map(|(ms, _)| (ms / 3_600_000) % 24),
                    Field::ScheduleLocalWeekday => schedule
                        .and_then(|(_, local)| local)
                        .map(|local| local.weekday),
                    Field::ScheduleLocalHour => schedule
                        .and_then(|(_, local)| local)
                        .map(|local| local.hour),
                    _ => None,
                };
                fact.zip(self.integer_operand)
                    .and_then(|(actual, expected)| match operator {
                        Op::Equal => Some(actual == expected),
                        Op::NotEqual => Some(actual != expected),
                        Op::AtLeast => Some(actual >= expected),
                        Op::AtMost => Some(actual <= expected),
                        _ => None,
                    })
            }
            (field, operator) => {
                let fact = match field {
                    Field::AccountId => Some(account_id),
                    Field::DealId => deal_id,
                    Field::DealEventAction => deal_change.map(|f| f.action),
                    Field::PreviousStageId => deal_change.and_then(|f| f.previous_stage_id),
                    Field::CurrentStageId => deal_change.map(|f| f.stage_id),
                    Field::PreviousStatus => deal_change.and_then(|f| f.previous_status),
                    Field::CurrentStatus => deal_change.map(|f| f.status),
                    Field::RelatedDealStatus => match change {
                        Some(SourceChangeFacts::RelatedInteraction(_, status)) => {
                            Some(status.code())
                        }
                        _ => None,
                    },
                    Field::PreviousHealthBand => health_change.map(|f| f.previous_band),
                    Field::CurrentHealthBand => health_change.map(|f| f.current_band),
                    Field::PreviousQueueId => case_queue.and_then(|f| f.previous),
                    Field::CurrentQueueId => case_queue.and_then(|f| f.current),
                    Field::PreviousOwnerKind => task_owner.and_then(|f| f.previous),
                    Field::CurrentOwnerKind => task_owner.and_then(|f| f.current).or_else(|| {
                        overdue.map(|task| match task.owner() {
                            TaskOwner::Actor(_) => "actor",
                            TaskOwner::Team(_) => "team",
                        })
                    }),
                    Field::InteractionKind => interaction.map(|item| match item.kind {
                        crate::interactions::InteractionKind::Call => "call",
                        crate::interactions::InteractionKind::Meeting => "meeting",
                        crate::interactions::InteractionKind::Note => "note",
                        crate::interactions::InteractionKind::Telegram => "telegram",
                    }),
                    Field::TelegramDirection => interaction
                        .and_then(|item| item.telegram_source.as_ref())
                        .map(|source| {
                            if source.inbound {
                                "inbound"
                            } else {
                                "outbound"
                            }
                        }),
                    Field::SourceTaskPriority => overdue.map(|task| match task.priority() {
                        TaskPriority::Low => "low",
                        TaskPriority::Normal => "normal",
                        TaskPriority::High => "high",
                        TaskPriority::Urgent => "urgent",
                    }),
                    Field::PreviousAssigneeId => {
                        case_queue.or(task_owner).and_then(|f| f.previous_assignee)
                    }
                    Field::CurrentAssigneeId => case_queue
                        .or(task_owner)
                        .and_then(|f| f.current_assignee)
                        .or_else(|| match overdue?.owner() {
                            TaskOwner::Actor(actor) => Some(actor.as_str()),
                            TaskOwner::Team(_) => None,
                        }),
                    Field::PreviousTeamId => {
                        case_queue.or(task_owner).and_then(|f| f.previous_team)
                    }
                    Field::CurrentTeamId => case_queue
                        .or(task_owner)
                        .and_then(|f| f.current_team)
                        .or_else(|| match overdue?.owner() {
                            TaskOwner::Team(team) => Some(team.as_str()),
                            TaskOwner::Actor(_) => None,
                        }),
                    Field::ImportOutcome => import.map(|f| f.outcome),
                    Field::SourceVersion
                    | Field::SourceTaskDescriptionLength
                    | Field::SourceTaskHasReminder
                    | Field::PreviousHealthScore
                    | Field::CurrentHealthScore
                    | Field::HealthScoreDelta
                    | Field::ImportSucceededRows
                    | Field::ImportInvalidRows
                    | Field::ImportTotalRows
                    | Field::ImportCheckpoint
                    | Field::ImportUnprocessedRows
                    | Field::ImportInvalidRateBps
                    | Field::ImportSuccessRateBps
                    | Field::ScheduleUtcWeekday
                    | Field::ScheduleUtcHour
                    | Field::ScheduleLocalWeekday
                    | Field::ScheduleLocalHour => None,
                };
                match operator {
                    Op::IsMissing | Op::IsPresent => {
                        // A missing value is not proof of absence. An exclusive
                        // owner kind or a non-Telegram interaction can establish
                        // absence; an omitted or unknown source fact cannot.
                        let known_absent = match field {
                            Field::PreviousAssigneeId => {
                                task_owner.and_then(|f| f.previous) == Some("team")
                            }
                            Field::PreviousTeamId => {
                                task_owner.and_then(|f| f.previous) == Some("actor")
                            }
                            Field::CurrentAssigneeId => {
                                task_owner.and_then(|f| f.current) == Some("team")
                                    || overdue.is_some_and(|task| {
                                        matches!(task.owner(), TaskOwner::Team(_))
                                    })
                            }
                            Field::CurrentTeamId => {
                                task_owner.and_then(|f| f.current) == Some("actor")
                                    || overdue.is_some_and(|task| {
                                        matches!(task.owner(), TaskOwner::Actor(_))
                                    })
                            }
                            Field::TelegramDirection => interaction.is_some_and(|item| {
                                item.kind != crate::interactions::InteractionKind::Telegram
                            }),
                            _ => false,
                        };
                        let present = if fact.is_some() && known_absent {
                            // Contradictory synthetic facts cannot prove presence.
                            None
                        } else {
                            fact.map(|_| true).or(known_absent.then_some(false))
                        };
                        present.map(|present| present == (operator == Op::IsPresent))
                    }
                    _ => fact
                        .zip(self.text_operand.as_deref())
                        .and_then(|(actual, expected)| match operator {
                            Op::Equal => Some(actual == expected),
                            Op::NotEqual => Some(actual != expected),
                            _ => None,
                        }),
                }
            }
        };
        let outcome = match result {
            Some(true) => ConditionOutcome::Matched,
            Some(false) => ConditionOutcome::False,
            None => ConditionOutcome::Unknown,
        };
        if self.negate {
            outcome.negate()
        } else {
            outcome
        }
    }
}

impl RuleConditions {
    /// Bound new definitions independently of historical readback and replay.
    pub fn validate_definition_budget(&self) -> Result<(), SdkError> {
        if self.any_of.len() > 16
            || self.any_of.iter().any(|group| group.all_of.len() > 16)
            || self
                .any_of
                .iter()
                .map(|group| group.all_of.len())
                .sum::<usize>()
                > 64
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_CONDITION_BUDGET_EXCEEDED"));
        }
        Ok(())
    }

    pub fn decode(value: &str) -> Result<Option<Self>, SdkError> {
        if value.is_empty() {
            return Ok(None);
        }
        let conditions: Self = serde_json::from_str(value)
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_CONDITIONS_INVALID"))?;
        conditions.validate()?;
        Ok(Some(conditions))
    }

    pub fn validate(&self) -> Result<(), SdkError> {
        if self.any_of.is_empty() || self.any_of.iter().any(|group| group.all_of.is_empty()) {
            return Err(invalid("ACTIVITIES_AUTOMATION_CONDITIONS_INVALID"));
        }
        for group in &self.any_of {
            if let Some(source) = &group.source
                && (source.rule_id.trim() != source.rule_id
                    || RecordId::try_new(source.rule_id.clone()).is_err()
                    || !(1..=9_007_199_254_740_991).contains(&source.version)
                    || source.group_number <= 0)
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_GROUP_SOURCE_INVALID"));
            }
            if let Some(action) = &group.task_action
                && ((action.subject.is_empty()
                    && action.priority.is_none()
                    && action.due_after_seconds.is_none())
                    || action
                        .due_after_seconds
                        .is_some_and(|seconds| !(1..=31_536_000).contains(&seconds))
                    || action.subject.trim() != action.subject
                    || action.subject.len() > 240
                    || action.subject.chars().any(char::is_control))
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_BRANCH_ACTION_INVALID"));
            }
            for predicate in &group.all_of {
                predicate.validate()?;
            }
        }
        Ok(())
    }

    fn evaluate(
        &self,
        account: &str,
        deal: Option<&str>,
        version: i64,
        change: Option<SourceChangeFacts<'_>>,
    ) -> (ConditionOutcome, Vec<Vec<ConditionOutcome>>) {
        // Evaluate all pure predicates, including those after a decisive result.
        // Persist only outcomes in published group/predicate order, not raw facts.
        let evidence: Vec<Vec<_>> = self
            .any_of
            .iter()
            .map(|group| {
                group
                    .all_of
                    .iter()
                    .map(|predicate| predicate.evaluate(account, deal, version, change))
                    .collect()
            })
            .collect();
        let mut matched = false;
        let mut unknown = false;
        for group in &evidence {
            if !group.contains(&ConditionOutcome::False) {
                if group.contains(&ConditionOutcome::Unknown) {
                    unknown = true;
                } else {
                    matched = true;
                }
            }
        }
        let outcome = if matched {
            ConditionOutcome::Matched
        } else if unknown {
            ConditionOutcome::Unknown
        } else {
            ConditionOutcome::False
        };
        (outcome, evidence)
    }
}

/// Rule revisions are immutable once published. Each revision has its own
/// source identity, while retries of the same revision remain idempotent.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutomationRule {
    pub rule_id: RecordId,
    pub version: i64,
    pub trigger: AutomationTrigger,
    pub task_subject: String,
    pub target: TaskOwner,
    pub priority: TaskPriority,
    pub due_after_seconds: Option<i64>,
    pub enabled: bool,
    pub conditions: Option<RuleConditions>,
}

pub enum AutomationSource<'a> {
    InteractionCreated(&'a Interaction),
    ImportFinished {
        job_id: &'a str,
        account_id: &'a str,
        source_version: i64,
        facts: ImportResultFacts<'a>,
    },
    ScheduleDue {
        occurrence_id: &'a str,
        account_id: &'a str,
        occurrence_millis: i64,
        local: Option<ScheduleLocalFacts>,
    },
    TaskOverdue {
        task: &'a Task,
        generated_by_automation: bool,
    },
    DealCreated {
        deal_id: &'a str,
        account_id: &'a str,
        source_version: i64,
    },
    DealChanged {
        deal_id: &'a str,
        account_id: &'a str,
        source_version: i64,
        facts: DealChangeFacts<'a>,
    },
    CaseAssignmentChanged {
        case_id: &'a str,
        account_id: &'a str,
        source_version: i64,
        facts: AssignmentChangeFacts<'a>,
    },
    HealthThresholdCrossed {
        snapshot_id: &'a str,
        account_id: &'a str,
        source_version: i64,
        facts: HealthChangeFacts<'a>,
    },
    TaskAssignmentChanged {
        task_id: &'a str,
        account_id: &'a str,
        source_version: i64,
        facts: AssignmentChangeFacts<'a>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlannedAutomationTask {
    pub source_trigger: AutomationTrigger,
    pub source_task: Option<Task>,
    pub existing_tasks: BTreeMap<String, Task>,
    pub task_id: RecordId,
    pub idempotency_key: String,
    pub source_id: String,
    pub source_version: i64,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub subject: String,
    pub target: TaskOwner,
    pub priority: TaskPriority,
    pub due_after_seconds: Option<i64>,
    pub condition_outcome: ConditionOutcome,
    pub condition_evidence: Vec<Vec<ConditionOutcome>>,
}

/// Additional typed Task nodes in an immutable rule revision. The original
/// The optional implicit Task is node "primary"; explicit nodes retain their own identities.
/// This is planning only: a worker must still claim and authorize each effect.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskActionKind {
    #[default]
    CreateTask,
    UpdateTask,
    ScheduleReminder,
    CompleteTask,
    AdvanceStage,
    EnrollCadence,
    ChangeCadence,
    CreateDocument,
    QueuePurposeContact,
    PublishOutbound,
    SendWebChat,
    IssueDocument,
    CancelDocumentDraft,
    VoidDocument,
    EscalateSla,
    ApplyProjectTemplate,
    ApproveQuote,
    CreateOrder,
}

impl TaskActionKind {
    pub fn is_create_task(&self) -> bool {
        *self == Self::CreateTask
    }

    pub const fn is_task_mutation(self) -> bool {
        matches!(
            self,
            Self::UpdateTask | Self::ScheduleReminder | Self::CompleteTask
        )
    }

    pub const fn requires_open_task(self) -> bool {
        matches!(self, Self::ScheduleReminder | Self::CompleteTask)
    }

    pub const fn is_document_change(self) -> bool {
        matches!(
            self,
            Self::IssueDocument | Self::CancelDocumentDraft | Self::VoidDocument
        )
    }

    pub const fn document_change_subject(self) -> Option<&'static str> {
        match self {
            Self::IssueDocument => Some("IssueDocument"),
            Self::CancelDocumentDraft => Some("CancelDocumentDraft"),
            Self::VoidDocument => Some("VoidDocument"),
            _ => None,
        }
    }

    pub const fn capability_version(self) -> i32 {
        2
    }

    pub const fn capability_method(self) -> &'static str {
        match self {
            Self::CreateTask => "crm.activities.v2.TaskService/CreateTask",
            Self::UpdateTask => "crm.activities.v2.TaskService/UpdateTask",
            Self::ScheduleReminder => "crm.activities.v2.TaskService/ScheduleReminder",
            Self::CompleteTask => "crm.activities.v2.TaskService/CompleteTask",
            Self::AdvanceStage => "crm.sales.v2.DealService/AdvanceStage",
            Self::EnrollCadence => "crm.sales.v2.CadenceEnrollmentService/EnrollCadence",
            Self::ChangeCadence => "crm.sales.v2.CadenceEnrollmentService/ChangeCadenceEnrollment",
            Self::CreateDocument => "crm.documents.v2.DocumentService/CreateDocument",
            Self::QueuePurposeContact => {
                "crm.communications.v2.PurposeContactService/QueuePurposeContact"
            }
            Self::PublishOutbound => {
                "crm.customer_data_operations.v2.CustomerDataOperationsService/PublishOutboundSyncRecord"
            }
            Self::SendWebChat => "crm.communications.v2.WebChatService/QueueWebChatReply",
            Self::IssueDocument => "crm.documents.v2.DocumentService/IssueDocument",
            Self::CancelDocumentDraft => "crm.documents.v2.DocumentService/CancelDocumentDraft",
            Self::VoidDocument => "crm.documents.v2.DocumentService/VoidDocument",
            Self::EscalateSla => "crm.support.v2.SlaService/EscalateCase",
            Self::ApplyProjectTemplate => "crm.projects.v2.ProjectService/ChangeProject",
            Self::ApproveQuote => "crm.sales.v2.QuoteService/ApproveQuote",
            Self::CreateOrder => "crm.orders.v2.OrderService/CreateOrder",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ExistingTaskTarget {
    pub task_id: String,
    pub version: i64,
}

/// Exact original Sales move parameters. Source Deal and version are pinned
/// by the immutable source event; the Sales owner enforces all stage rules.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AdvanceStageAction {
    pub pipeline_id: String,
    pub stage_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition_reason_code: Option<String>,
    pub exit_checklist_catalog_version: i64,
    pub completed_exit_item_ids: Vec<String>,
}

impl AdvanceStageAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if RecordId::try_new(self.pipeline_id.as_str()).is_err()
            || RecordId::try_new(self.stage_id.as_str()).is_err()
            || self.transition_reason_code.as_ref().is_some_and(|reason| {
                reason.is_empty() || reason.trim() != reason || reason.chars().any(char::is_control)
            })
            || self.exit_checklist_catalog_version < 0
            || (self.exit_checklist_catalog_version == 0
                && !self.completed_exit_item_ids.is_empty())
            || self
                .completed_exit_item_ids
                .iter()
                .any(|id| RecordId::try_new(id.as_str()).is_err())
            || self
                .completed_exit_item_ids
                .iter()
                .collect::<BTreeSet<_>>()
                .len()
                != self.completed_exit_item_ids.len()
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_INVALID"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CadenceRiskPlaybook {
    pub playbook_id: String,
    pub playbook_version: i64,
}

/// Enrollment target pinned in the published rule. The source event supplies
/// the operation identity and must belong to this exact account.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EnrollCadenceAction {
    pub cadence_id: String,
    pub cadence_version: i64,
    pub account_id: String,
    pub party_id: String,
    pub contact_point_id: String,
    pub assignee_identity: String,
    pub timezone: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_playbook: Option<CadenceRiskPlaybook>,
}

impl EnrollCadenceAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.cadence_version < 1
            || self.risk_playbook.as_ref().is_some_and(|p| {
                p.playbook_version < 1 || RecordId::try_new(p.playbook_id.as_str()).is_err()
            })
            || [
                &self.cadence_id,
                &self.account_id,
                &self.party_id,
                &self.contact_point_id,
            ]
            .into_iter()
            .any(|value| RecordId::try_new(value.as_str()).is_err())
            || ActorId::try_new(self.assignee_identity.as_str()).is_err()
            || self.assignee_identity.starts_with("service:")
            || self.timezone.is_empty()
            || self.timezone.trim() != self.timezone
            || self.timezone.chars().any(char::is_control)
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ENROLL_CADENCE_INVALID"));
        }
        Ok(())
    }
}

/// Exact original Sales enrollment revision; no automatic rebasing.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceChangeCommand {
    Pause,
    Resume,
    Cancel,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeCadenceAction {
    pub account_id: String,
    pub enrollment_id: String,
    pub enrollment_version: i64,
    pub command: CadenceChangeCommand,
}

impl ChangeCadenceAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.enrollment_version < 1
            || self.enrollment_version == i64::MAX
            || [&self.account_id, &self.enrollment_id]
                .into_iter()
                .any(|value| RecordId::try_new(value.as_str()).is_err())
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_CHANGE_CADENCE_INVALID"));
        }
        Ok(())
    }
}

/// Exact commercial source and template revision; the Documents owner
/// resolves the source kind from that template, not from caller input.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CreateDocumentAction {
    pub account_id: String,
    pub template_id: String,
    pub template_revision: i64,
    pub source_id: String,
    pub source_version: i64,
}

impl CreateDocumentAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.template_revision < 1
            || self.source_version < 1
            || [&self.account_id, &self.template_id, &self.source_id]
                .into_iter()
                .any(|value| RecordId::try_new(value.as_str()).is_err())
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_TARGET_INVALID"));
        }
        Ok(())
    }
}

/// Prepare a consent-bound human follow-up through the original Communications
/// owner. This is not an outbound message or a provider delivery receipt.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct QueuePurposeContactAction {
    pub account_id: String,
    pub party_id: String,
    pub contact_point_id: String,
    pub purpose: String,
    pub subject: String,
    pub assignee_identity: String,
    pub assignee_version: i64,
}

impl QueuePurposeContactAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.assignee_version < 1
            || ActorId::try_new(self.assignee_identity.as_str()).is_err()
            || self.assignee_identity.starts_with("service:")
            || [&self.account_id, &self.party_id, &self.contact_point_id]
                .into_iter()
                .any(|value| RecordId::try_new(value.as_str()).is_err())
            || [(&self.purpose, 128), (&self.subject, 240)]
                .into_iter()
                .any(|(value, limit)| {
                    value.is_empty()
                        || value.trim() != value
                        || value.chars().count() > limit
                        || value.chars().any(char::is_control)
                })
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_PURPOSE_CONTACT_INVALID"));
        }
        Ok(())
    }
}

/// Exact source-bound integration event; the owner recomputes the envelope
/// and rechecks the live contract before publication.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PublishOutboundAction {
    pub account_id: String,
    pub source_id: String,
    pub party_id: String,
    pub external_id_sha256: String,
    pub party_version: i64,
    pub envelope_sha256: String,
    pub contract_revision: i64,
}

impl PublishOutboundAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.party_version <= 0
            || self.contract_revision < 0
            || [&self.account_id, &self.source_id, &self.party_id]
                .into_iter()
                .any(|value| RecordId::try_new(value.as_str()).is_err())
            || [&self.external_id_sha256, &self.envelope_sha256]
                .into_iter()
                .any(|value| {
                    value.len() != 64
                        || !value
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_PUBLICATION_INVALID"));
        }
        Ok(())
    }
}

/// A direct, verified Web Chat recipient and an immutable active Support
/// reply template. No plaintext message is stored in the Workflow ledger.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SendWebChatAction {
    pub account_id: String,
    pub party_id: String,
    pub contact_point_id: String,
    pub thread_id: String,
    pub thread_version: i64,
    pub source_version: i64,
    pub grant_version: i64,
    pub employee_identity: String,
    pub membership_version: i64,
    pub template_id: String,
    pub template_version: i64,
}
impl SendWebChatAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if [
            self.thread_version,
            self.source_version,
            self.grant_version,
            self.membership_version,
            self.template_version,
        ]
        .into_iter()
        .any(|v| v < 1)
            || [
                &self.account_id,
                &self.party_id,
                &self.contact_point_id,
                &self.thread_id,
                &self.template_id,
            ]
            .into_iter()
            .any(|v| RecordId::try_new(v.as_str()).is_err())
            || ActorId::try_new(self.employee_identity.as_str()).is_err()
            || self.employee_identity.starts_with("service:")
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_WEB_CHAT_INVALID"));
        }
        Ok(())
    }
}

/// A mutation of the exact document revision produced by an original
/// owner receipt. The action kind determines the owner operation.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeDocumentAction {
    pub account_id: String,
    pub document_id: String,
    pub document_version: i64,
    pub original_receipt_key: String,
    pub reason: String,
}

impl ChangeDocumentAction {
    pub fn validate(&self, kind: TaskActionKind) -> Result<(), SdkError> {
        if !kind.is_document_change()
            || self.document_version < 1
            || self.document_version == i64::MAX
            || [&self.account_id, &self.document_id]
                .into_iter()
                .any(|value| RecordId::try_new(value.as_str()).is_err())
            || !(8..=120).contains(&self.original_receipt_key.len())
            || self.original_receipt_key.trim() != self.original_receipt_key
            || self.original_receipt_key.chars().any(char::is_control)
            || self.reason.len() > 2000
            || if kind == TaskActionKind::IssueDocument {
                !self.reason.is_empty()
            } else {
                self.reason.trim().is_empty()
            }
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_CHANGE_INVALID"));
        }
        Ok(())
    }
}

/// The original Support clock, not a second Automation SLA clock.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SlaEscalationClock {
    FirstResponse,
    Resolution,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SlaEscalationPriority {
    Low,
    Normal,
    High,
    Urgent,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SlaEscalationTarget {
    Priority(SlaEscalationPriority),
    Queue(String),
    Assignee(String),
}

/// An explicit account-scoped case revision selected for a scheduled check.
/// The Support owner decides whether the original clock is actually overdue.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EscalateSlaAction {
    pub account_id: String,
    pub case_id: String,
    pub case_version: i64,
    pub sla_version: i64,
    pub policy_id: String,
    pub policy_version: i64,
    pub calendar_id: String,
    pub calendar_version: i64,
    pub clock: SlaEscalationClock,
    pub target: SlaEscalationTarget,
    pub reason: String,
}

impl EscalateSlaAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        self.policy().validate()?;
        if RecordId::try_new(self.case_id.as_str()).is_err()
            || self.case_version < 1
            || self.sla_version < 1
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ESCALATE_SLA_INVALID"));
        }
        Ok(())
    }
}

/// Account-scoped selection, resolved by the original Support owner.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SlaPolicyEscalation {
    pub account_id: String,
    pub policy_id: String,
    pub policy_version: i64,
    pub calendar_id: String,
    pub calendar_version: i64,
    pub clock: SlaEscalationClock,
    pub target: SlaEscalationTarget,
    pub reason: String,
}

impl SlaPolicyEscalation {
    pub fn validate(&self) -> Result<(), SdkError> {
        if [&self.account_id, &self.policy_id, &self.calendar_id]
            .into_iter()
            .any(|id| RecordId::try_new(id.as_str()).is_err())
            || self.policy_version < 1
            || self.calendar_version < 1
            || self.reason.is_empty()
            || self.reason.trim() != self.reason
            || self.reason.len() > 4000
            || match &self.target {
                SlaEscalationTarget::Priority(_) => false,
                SlaEscalationTarget::Queue(id) => RecordId::try_new(id.as_str()).is_err(),
                SlaEscalationTarget::Assignee(email) => {
                    ActorId::try_new(email.as_str()).is_err() || email.starts_with("service:")
                }
            }
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ESCALATE_SLA_INVALID"));
        }
        Ok(())
    }

    pub fn pin(&self, case_id: String, case_version: i64, sla_version: i64) -> EscalateSlaAction {
        EscalateSlaAction {
            account_id: self.account_id.clone(),
            case_id,
            case_version,
            sla_version,
            policy_id: self.policy_id.clone(),
            policy_version: self.policy_version,
            calendar_id: self.calendar_id.clone(),
            calendar_version: self.calendar_version,
            clock: self.clock,
            target: self.target.clone(),
            reason: self.reason.clone(),
        }
    }
}

impl EscalateSlaAction {
    pub fn policy(&self) -> SlaPolicyEscalation {
        SlaPolicyEscalation {
            account_id: self.account_id.clone(),
            policy_id: self.policy_id.clone(),
            policy_version: self.policy_version,
            calendar_id: self.calendar_id.clone(),
            calendar_version: self.calendar_version,
            clock: self.clock,
            target: self.target.clone(),
            reason: self.reason.clone(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum SlaEscalationDefinition {
    Exact(EscalateSlaAction),
    Policy(SlaPolicyEscalation),
}

impl SlaEscalationDefinition {
    pub fn validate(&self) -> Result<(), SdkError> {
        match self {
            Self::Exact(value) => value.validate(),
            Self::Policy(value) => value.validate(),
        }
    }

    pub fn account_id(&self) -> &str {
        match self {
            Self::Exact(value) => &value.account_id,
            Self::Policy(value) => &value.account_id,
        }
    }
}

/// A recurring application uses the original Project owner and exact template edition.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ApplyProjectTemplateAction {
    pub account_id: String,
    pub project_id: String,
    pub template_id: String,
    pub template_version: i64,
}

impl ApplyProjectTemplateAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.template_version < 1
            || [&self.account_id, &self.project_id, &self.template_id]
                .into_iter()
                .any(|id| RecordId::try_new(id.as_str()).is_err())
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_PROJECT_TEMPLATE_INVALID"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PlannedProjectTemplate {
    pub target: ApplyProjectTemplateAction,
    pub period_key: String,
    pub application_id: String,
}

impl PlannedProjectTemplate {
    pub fn validate_occurrence(&self, occurrence: i64, effect_key: &str) -> bool {
        self.target.validate().is_ok()
            && occurrence > 0
            && self.period_key == format!("schedule-{occurrence}")
            && effect_key
                .strip_prefix("automation-")
                .and_then(|digest| digest.get(..32))
                .is_some_and(|digest| self.application_id == format!("auto-{digest}"))
    }
}

/// Exact submitted commercial revision, reviewed by the existing action gate.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ApproveQuoteAction {
    pub account_id: String,
    pub quote_id: String,
    pub quote_revision: i64,
    pub quote_version: i64,
}

impl ApproveQuoteAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.quote_revision < 1
            || self.quote_version < self.quote_revision
            || self.quote_version == i64::MAX
            || [&self.account_id, &self.quote_id]
                .into_iter()
                .any(|id| RecordId::try_new(id.as_str()).is_err())
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_TARGET_INVALID"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct CreateOrderAction {
    pub account_id: String,
    pub quote_id: String,
    pub quote_revision: i64,
    pub quote_version: i64,
}

impl CreateOrderAction {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.quote_revision < 1
            || self.quote_version < self.quote_revision
            || self.quote_version == i64::MAX
            || [&self.account_id, &self.quote_id]
                .into_iter()
                .any(|id| RecordId::try_new(id.as_str()).is_err())
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ORDER_TARGET_INVALID"));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct TaskActionNode {
    #[serde(default, skip_serializing_if = "TaskActionKind::is_create_task")]
    pub kind: TaskActionKind,
    pub key: String,
    pub depends_on: Vec<String>,
    pub subject: String,
    // UpdateTask: absent selects primary; otherwise a named creation node.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_action_key: Option<String>,
    // Exact existing owner revision, independent of source and graph creation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_task: Option<ExistingTaskTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub advance_stage: Option<AdvanceStageAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enroll_cadence: Option<EnrollCadenceAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_cadence: Option<ChangeCadenceAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_document: Option<CreateDocumentAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_document: Option<ChangeDocumentAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_purpose_contact: Option<QueuePurposeContactAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publish_outbound: Option<PublishOutboundAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub send_web_chat: Option<SendWebChatAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalate_sla: Option<SlaEscalationDefinition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apply_project_template: Option<ApplyProjectTemplateAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approve_quote: Option<ApproveQuoteAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub create_order: Option<CreateOrderAction>,
    // UpdateTask: absent = Keep, empty = Clear, nonempty = Set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description_patch: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clear_due: bool,
    pub priority: Option<ConditionTaskPriority>,
    pub due_after_seconds: Option<i64>,
    // Omit inheritance from serialized historical rule snapshots and digests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_delay_seconds: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_attempt_limit: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<crate::automation_approvals::ActionApprovalPolicy>,
    // None inherits the rule. Some(0) explicitly disables the reminder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_after_seconds: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_team_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub wait_for_completion: bool,
    // Any completion satisfies the human wait, but all creation receipts remain required.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub completion_join_any: bool,
    /// Optional earliest start relative to immutable run creation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_after_seconds: Option<i64>,
}

impl TaskActionNode {
    pub fn target_override(&self) -> Result<Option<TaskOwner>, SdkError> {
        let error = || invalid("ACTIVITIES_AUTOMATION_ASSIGNEE_INVALID");
        match (&self.assignee_email, &self.owner_team_id) {
            (None, None) => Ok(None),
            (Some(email), None) => ActorId::try_new(email.as_str())
                .map(TaskOwner::Actor)
                .map(Some)
                .map_err(|_| error()),
            (None, Some(team)) => TeamId::try_new(team.as_str())
                .map(TaskOwner::Team)
                .map(Some)
                .map_err(|_| error()),
            (Some(_), Some(_)) => Err(error()),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlannedTaskEffect {
    pub source_task: Option<Task>,
    pub advance_stage: Option<AdvanceStageAction>,
    pub enroll_cadence: Option<EnrollCadenceAction>,
    pub change_cadence: Option<ChangeCadenceAction>,
    pub create_document: Option<CreateDocumentAction>,
    pub change_document: Option<ChangeDocumentAction>,
    pub queue_purpose_contact: Option<QueuePurposeContactAction>,
    pub publish_outbound: Option<PublishOutboundAction>,
    pub send_web_chat: Option<SendWebChatAction>,
    pub escalate_sla: Option<EscalateSlaAction>,
    pub apply_project_template: Option<PlannedProjectTemplate>,
    pub approve_quote: Option<ApproveQuoteAction>,
    pub create_order: Option<CreateOrderAction>,
    pub kind: TaskActionKind,
    pub key: String,
    /// Unique effect identity, not necessarily a new Task resource.
    pub task_id: RecordId,
    pub resource_id: RecordId,
    pub expected_resource_version: i64,
    pub depends_on: Vec<RecordId>,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub subject: String,
    pub description_patch: Option<String>,
    pub clear_due: bool,
    pub target: TaskOwner,
    pub priority: TaskPriority,
    pub due_after_seconds: Option<i64>,
    pub retry_delay_seconds: Option<i64>,
    pub retry_attempt_limit: Option<i64>,
    pub approval_policy: Option<crate::automation_approvals::ActionApprovalPolicy>,
    pub reminder_after_seconds: Option<i64>,
    pub wait_for_completion: bool,
    pub completion_join_any: bool,
    pub start_after_seconds: Option<i64>,
}

impl PlannedTaskEffect {
    /// An observed receipt is not enough: callers supply only effect IDs
    /// already confirmed by their original owner. No I/O or authority here.
    pub fn ready(&self, confirmed: &[RecordId]) -> bool {
        self.ready_with_completion(confirmed, &[])
    }

    pub fn ready_with_completion(&self, confirmed: &[RecordId], completed: &[RecordId]) -> bool {
        !confirmed.contains(&self.task_id)
            && self
                .depends_on
                .iter()
                .all(|dependency| confirmed.contains(dependency))
            && (!self.wait_for_completion
                || if self.completion_join_any {
                    self.depends_on
                        .iter()
                        .any(|dependency| completed.contains(dependency))
                } else {
                    self.depends_on
                        .iter()
                        .all(|dependency| completed.contains(dependency))
                })
    }
}

/// Reserved target for the original overdue Task, not a graph node key.
pub const SOURCE_TASK_TARGET: &str = "source-task";

/// Validate a draft graph without a source event. The same canonical ordering
/// is consumed by the effect planner; no fabricated Task or source is needed.
pub fn ordered_task_nodes(
    include_primary: bool,
    additional: &[TaskActionNode],
) -> Result<Vec<&TaskActionNode>, SdkError> {
    const PRIMARY: &str = "primary";
    if additional.len() >= 16 || (!include_primary && additional.is_empty()) {
        return Err(invalid("ACTIVITIES_AUTOMATION_ACTION_LIMIT"));
    }
    if additional
        .iter()
        .filter(|node| node.kind == TaskActionKind::AdvanceStage)
        .count()
        > 1
    {
        return Err(invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_DUPLICATE"));
    }
    let mut pending = BTreeMap::new();
    let mut cadence_targets = BTreeSet::new();
    let mut document_targets = BTreeSet::new();
    let mut quote_targets = BTreeSet::new();
    let mut order_targets = BTreeSet::new();
    for node in additional {
        if node.key == PRIMARY
            || node.key == SOURCE_TASK_TARGET
            || node.key.is_empty()
            || node.key.len() > 32
            || !node
                .key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
            || (node.kind == TaskActionKind::CreateTask && node.subject.is_empty())
            || node.subject.trim() != node.subject
            || node.subject.len() > 240
            || node.subject.chars().any(char::is_control)
            || node
                .due_after_seconds
                .is_some_and(|seconds| !(1..=31_536_000).contains(&seconds))
            || node.reminder_after_seconds.is_some_and(|seconds| {
                !(0..=31_536_000).contains(&seconds)
                    || node.due_after_seconds.is_some_and(|due| seconds > due)
            })
            || node
                .start_after_seconds
                .is_some_and(|seconds| !(1..=31_536_000).contains(&seconds))
            || node
                .retry_delay_seconds
                .is_some_and(|seconds| !(1..=3600).contains(&seconds))
            || node
                .retry_attempt_limit
                .is_some_and(|attempts| !(1..=5).contains(&attempts))
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ACTION_INVALID"));
        }
        if node.kind == TaskActionKind::ApproveQuote {
            let target = node
                .approve_quote
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_QUOTE_TARGET_INVALID"))?;
            target.validate()?;
            if include_primary || node.approval_policy.is_none() {
                return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_APPROVAL_REQUIRED"));
            }
            if !quote_targets.insert(target.quote_id.as_str()) {
                return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_TARGET_DUPLICATE"));
            }
        } else if node.approve_quote.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_TARGET_INVALID"));
        }
        if node.kind == TaskActionKind::CreateOrder {
            let target = node
                .create_order
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ORDER_TARGET_INVALID"))?;
            target.validate()?;
            if include_primary
                || !order_targets.insert((target.quote_id.as_str(), target.quote_revision))
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_ORDER_TARGET_INVALID"));
            }
        } else if node.create_order.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_ORDER_TARGET_INVALID"));
        }
        if node.kind == TaskActionKind::ApplyProjectTemplate {
            node.apply_project_template
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_PROJECT_TEMPLATE_INVALID"))?
                .validate()?;
        } else if node.apply_project_template.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_PROJECT_TEMPLATE_INVALID"));
        }
        if node.kind == TaskActionKind::EscalateSla {
            node.escalate_sla
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ESCALATE_SLA_INVALID"))?
                .validate()?;
        } else if node.escalate_sla.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_ESCALATE_SLA_INVALID"));
        }
        if node.kind.is_document_change() {
            let target = node
                .change_document
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_DOCUMENT_CHANGE_INVALID"))?;
            target.validate(node.kind)?;
            if include_primary {
                return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_ONE_OFF_REQUIRED"));
            }
            if !document_targets.insert(target.document_id.as_str()) {
                return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_CHANGE_DUPLICATE"));
            }
        } else if node.change_document.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_CHANGE_INVALID"));
        }
        if node.kind == TaskActionKind::QueuePurposeContact {
            node.queue_purpose_contact
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_PURPOSE_CONTACT_INVALID"))?
                .validate()?;
            if include_primary {
                return Err(invalid("ACTIVITIES_AUTOMATION_CONTACT_ONE_OFF_REQUIRED"));
            }
            // Deferred Communications preparation requires a committed run.
            // Queue only after every other effect is confirmed; do not make
            // an uncommitted contact intent a prerequisite of another effect.
            if node.depends_on.len() != additional.len() - 1
                || additional
                    .iter()
                    .any(|other| other.key != node.key && !node.depends_on.contains(&other.key))
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_CONTACT_MUST_BE_LAST"));
            }
        } else if node.queue_purpose_contact.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_PURPOSE_CONTACT_INVALID"));
        }
        if node.kind == TaskActionKind::PublishOutbound {
            node.publish_outbound
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_PUBLICATION_INVALID"))?
                .validate()?;
            if include_primary {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_PUBLICATION_ONE_OFF_REQUIRED",
                ));
            }
        } else if node.publish_outbound.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_PUBLICATION_INVALID"));
        }
        if node.kind == TaskActionKind::SendWebChat {
            node.send_web_chat
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_WEB_CHAT_INVALID"))?
                .validate()?;
            // Transport can only begin after the original run commits.
            if include_primary
                || node.depends_on.len() != additional.len() - 1
                || additional
                    .iter()
                    .any(|other| other.key != node.key && !node.depends_on.contains(&other.key))
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_WEB_CHAT_MUST_BE_LAST"));
            }
        } else if node.send_web_chat.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_WEB_CHAT_INVALID"));
        }
        if node.kind == TaskActionKind::CreateDocument {
            node.create_document
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_DOCUMENT_TARGET_INVALID"))?
                .validate()?;
            if include_primary {
                return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_ONE_OFF_REQUIRED"));
            }
        } else if node.create_document.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_TARGET_INVALID"));
        }
        if node.kind == TaskActionKind::ChangeCadence {
            let target = node
                .change_cadence
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_CHANGE_CADENCE_INVALID"))?;
            target.validate()?;
            if include_primary {
                return Err(invalid(
                    "ACTIVITIES_AUTOMATION_CHANGE_CADENCE_ONE_OFF_REQUIRED",
                ));
            }
            if !cadence_targets.insert(target.enrollment_id.as_str()) {
                return Err(invalid("ACTIVITIES_AUTOMATION_CHANGE_CADENCE_DUPLICATE"));
            }
        } else if node.change_cadence.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_CHANGE_CADENCE_INVALID"));
        }
        if node.kind == TaskActionKind::EnrollCadence {
            node.enroll_cadence
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ENROLL_CADENCE_INVALID"))?
                .validate()?;
        } else if node.enroll_cadence.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_ENROLL_CADENCE_INVALID"));
        }
        if node.kind == TaskActionKind::AdvanceStage {
            node.advance_stage
                .as_ref()
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_INVALID"))?
                .validate()?;
        } else if node.advance_stage.is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_INVALID"));
        }
        if matches!(
            node.kind,
            TaskActionKind::AdvanceStage
                | TaskActionKind::EnrollCadence
                | TaskActionKind::ChangeCadence
                | TaskActionKind::CreateDocument
                | TaskActionKind::QueuePurposeContact
                | TaskActionKind::PublishOutbound
                | TaskActionKind::SendWebChat
                | TaskActionKind::IssueDocument
                | TaskActionKind::CancelDocumentDraft
                | TaskActionKind::VoidDocument
                | TaskActionKind::EscalateSla
                | TaskActionKind::ApplyProjectTemplate
                | TaskActionKind::ApproveQuote
                | TaskActionKind::CreateOrder
        ) {
            if !node.subject.is_empty()
                || node.target_action_key.is_some()
                || node.existing_task.is_some()
                || node.description_patch.is_some()
                || node.clear_due
                || node.priority.is_some()
                || node.due_after_seconds.is_some()
                || node.reminder_after_seconds.is_some()
                || node.assignee_email.is_some()
                || node.owner_team_id.is_some()
                || node.wait_for_completion
                || node.completion_join_any
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_OWNER_ACTION_INVALID"));
            }
        }
        node.target_override()?;
        crate::domain::validate_optional_description(node.description_patch.as_deref())?;
        if node.existing_task.as_ref().is_some_and(|target| {
            node.kind.is_create_task()
                || node.target_action_key.is_some()
                || target.version < 1
                || RecordId::try_new(target.task_id.as_str()).is_err()
        }) || (node.kind == TaskActionKind::CreateTask && node.target_action_key.is_some())
            || (node.kind != TaskActionKind::UpdateTask
                && (node.description_patch.is_some() || node.clear_due))
            || node.target_action_key.as_deref() == Some(PRIMARY)
            || (!include_primary
                && node.kind.is_task_mutation()
                && node.target_action_key.is_none()
                && node.existing_task.is_none())
            || (node.clear_due && node.due_after_seconds.is_some())
            || (node.kind == TaskActionKind::UpdateTask
                && node.subject.is_empty()
                && node.description_patch.is_none()
                && node.priority.is_none()
                && node.assignee_email.is_none()
                && node.owner_team_id.is_none()
                && node.due_after_seconds.is_none()
                && !node.clear_due)
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"));
        }
        if matches!(
            node.kind,
            TaskActionKind::ScheduleReminder | TaskActionKind::CompleteTask
        ) && (!node.subject.is_empty()
            || node.priority.is_some()
            || node.assignee_email.is_some()
            || node.owner_team_id.is_some()
            || node.due_after_seconds.is_some()
            || (node.kind == TaskActionKind::ScheduleReminder
                && !node
                    .reminder_after_seconds
                    .is_some_and(|seconds| seconds > 0))
            || (node.kind == TaskActionKind::CompleteTask && node.reminder_after_seconds.is_some()))
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_TASK_MUTATION_SCOPE_INVALID"));
        }
        if (node.wait_for_completion && node.depends_on.is_empty())
            || (node.completion_join_any
                && (!node.wait_for_completion || node.depends_on.len() < 2))
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_ACTION_DEPENDENCY_INVALID"));
        }
        if let Some(policy) = &node.approval_policy {
            policy.validate()?;
        }
        if pending.insert(node.key.clone(), node).is_some() {
            return Err(invalid("ACTIVITIES_AUTOMATION_ACTION_DUPLICATE"));
        }
    }
    // A mutation receipt is a dependency, not a newly created Task.
    // Human completion waits can only refer to Task creation nodes.
    for node in additional {
        if (!node.kind.is_create_task() && node.wait_for_completion)
            || (node.kind == TaskActionKind::UpdateTask && node.reminder_after_seconds.is_some())
            || (node.wait_for_completion
                && node.depends_on.iter().any(|key| {
                    pending
                        .get(key)
                        .is_some_and(|other| !other.kind.is_create_task())
                }))
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"));
        }
        let mut seen = BTreeSet::new();
        for dependency in &node.depends_on {
            if dependency == &node.key
                || (!(include_primary && dependency == PRIMARY)
                    && !pending.contains_key(dependency))
                || !seen.insert(dependency)
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_ACTION_DEPENDENCY_INVALID"));
            }
        }
    }

    let mut resolved = BTreeSet::new();
    if include_primary {
        resolved.insert(PRIMARY.to_owned());
    }
    let mut ordered = Vec::with_capacity(additional.len());
    while !pending.is_empty() {
        let ready = pending
            .iter()
            .find(|(_, node)| {
                node.depends_on
                    .iter()
                    .all(|dependency| resolved.contains(dependency))
            })
            .map(|(key, _)| key.clone())
            .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ACTION_CYCLE"))?;
        let node = pending
            .remove(&ready)
            .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ACTION_INVALID"))?;
        resolved.insert(ready);
        ordered.push(node);
    }
    // Mutations of one resource must form a single explicit dependency
    // chain. The published order pins CAS versions; no runtime rebasing.
    let mut previous = BTreeMap::new();
    if include_primary {
        previous.insert(PRIMARY, PRIMARY);
    }
    let mut existing_previous = BTreeMap::<&str, (&str, i64)>::new();
    let mut completed_targets = BTreeSet::new();
    for node in &ordered {
        if matches!(
            node.kind,
            TaskActionKind::AdvanceStage
                | TaskActionKind::EnrollCadence
                | TaskActionKind::ChangeCadence
                | TaskActionKind::CreateDocument
                | TaskActionKind::QueuePurposeContact
                | TaskActionKind::PublishOutbound
                | TaskActionKind::SendWebChat
                | TaskActionKind::IssueDocument
                | TaskActionKind::CancelDocumentDraft
                | TaskActionKind::VoidDocument
                | TaskActionKind::EscalateSla
                | TaskActionKind::ApplyProjectTemplate
                | TaskActionKind::ApproveQuote
                | TaskActionKind::CreateOrder
        ) {
            continue;
        }
        if node.kind.is_task_mutation() {
            // Distinguish selected owner IDs from graph node keys. The Task
            // owner allows edits after completion but cannot schedule another
            // reminder or produce a second completion receipt.
            let identity = match &node.existing_task {
                Some(target) => (true, target.task_id.as_str()),
                None => (false, node.target_action_key.as_deref().unwrap_or(PRIMARY)),
            };
            if node.kind.requires_open_task() && completed_targets.contains(&identity) {
                return Err(invalid("ACTIVITIES_TASK_ALREADY_COMPLETED"));
            }
            if node.kind == TaskActionKind::CompleteTask {
                completed_targets.insert(identity);
            }
        }
        if let Some(target) = &node.existing_task {
            if let Some((prior, version)) = existing_previous.get(target.task_id.as_str())
                && (*version != target.version || !node.depends_on.iter().any(|key| key == prior))
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"));
            }
            existing_previous.insert(target.task_id.as_str(), (node.key.as_str(), target.version));
            continue;
        }
        if node.kind == TaskActionKind::CreateTask {
            previous.insert(node.key.as_str(), node.key.as_str());
        } else {
            let target = node.target_action_key.as_deref().unwrap_or(PRIMARY);
            if target == SOURCE_TASK_TARGET {
                // Resolving an overdue episode may invalidate its source.
                // All other effects must have been confirmed before this mutation.
                if node.depends_on.len() != additional.len() - 1 + usize::from(include_primary)
                    || (include_primary && !node.depends_on.iter().any(|key| key == PRIMARY))
                    || additional
                        .iter()
                        .any(|other| other.key != node.key && !node.depends_on.contains(&other.key))
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_SOURCE_TASK_MUST_BE_LAST"));
                }
                continue;
            }
            let prior = previous
                .get(target)
                .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"))?;
            if !node.depends_on.iter().any(|key| key.as_str() == *prior) {
                return Err(invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"));
            }
            previous.insert(target, node.key.as_str());
        }
    }
    Ok(ordered)
}

fn ordered_source_collision(nodes: &[TaskActionNode], id: &str, source: Option<&Task>) -> bool {
    source.is_some_and(|task| task.task_id().as_str() == id)
        && nodes
            .iter()
            .any(|node| node.target_action_key.as_deref() == Some(SOURCE_TASK_TARGET))
}

impl PlannedAutomationTask {
    /// A bounded DAG of Task effects, in canonical topological order. Node
    /// keys, not editor position, determine retry identity. The same source
    /// and exact rule revision therefore produce the same IDs after reload.
    /// No effects are planned when the original condition is false/unknown.
    pub fn plan_effects(
        &self,
        include_primary: bool,
        additional: &[TaskActionNode],
    ) -> Result<Vec<PlannedTaskEffect>, SdkError> {
        const PRIMARY: &str = "primary";
        let ordered = ordered_task_nodes(include_primary, additional)?;
        if self.condition_outcome != ConditionOutcome::Matched {
            return Ok(Vec::new());
        }
        let mut existing_revisions = BTreeMap::<&str, usize>::new();
        let mut identities = BTreeMap::new();
        let primary = PlannedTaskEffect {
            source_task: None,
            advance_stage: None,
            enroll_cadence: None,
            change_cadence: None,
            create_document: None,
            change_document: None,
            queue_purpose_contact: None,
            publish_outbound: None,
            send_web_chat: None,
            escalate_sla: None,
            apply_project_template: None,
            approve_quote: None,
            create_order: None,
            kind: TaskActionKind::CreateTask,
            key: PRIMARY.to_owned(),
            task_id: self.task_id.clone(),
            resource_id: self.task_id.clone(),
            expected_resource_version: 0,
            depends_on: Vec::new(),
            account_id: self.account_id.clone(),
            deal_id: self.deal_id.clone(),
            subject: self.subject.clone(),
            description_patch: None,
            clear_due: false,
            target: self.target.clone(),
            priority: self.priority,
            due_after_seconds: self.due_after_seconds,
            retry_delay_seconds: None,
            retry_attempt_limit: None,
            approval_policy: None,
            reminder_after_seconds: None,
            wait_for_completion: false,
            completion_join_any: false,
            start_after_seconds: None,
        };
        let mut effects = Vec::new();
        let mut revisions = BTreeMap::new();
        if include_primary {
            identities.insert(PRIMARY.to_owned(), self.task_id.clone());
            revisions.insert(PRIMARY, 0_usize);
            effects.push(primary.clone());
        }
        for node in ordered {
            let identity = serde_json::to_vec(&(self.task_id.as_str(), node.key.as_str()))
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?;
            let task_id = RecordId::try_new(format!("automation-{:x}", Sha256::digest(identity)))
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?;
            let mut dependencies = node.depends_on.clone();
            dependencies.sort_unstable();
            let depends_on = dependencies
                .iter()
                .map(|key| {
                    identities
                        .get(key)
                        .cloned()
                        .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_ACTION_DEPENDENCY_INVALID"))
                })
                .collect::<Result<Vec<_>, _>>()?;
            identities.insert(node.key.clone(), task_id.clone());
            if let Some(advance_stage) = &node.advance_stage {
                if !matches!(
                    self.source_trigger,
                    AutomationTrigger::DealCreated | AutomationTrigger::DealChanged
                ) {
                    return Err(invalid(
                        "ACTIVITIES_AUTOMATION_ADVANCE_STAGE_SOURCE_REQUIRED",
                    ));
                }
                let resource_id = RecordId::try_new(self.deal_id.as_deref().ok_or_else(|| {
                    invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_SOURCE_REQUIRED")
                })?)
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_ADVANCE_STAGE_SOURCE_REQUIRED"))?;
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: Some(advance_stage.clone()),
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: self.source_version,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: self.deal_id.clone(),
                    subject: "AdvanceStage".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.create_document {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_SOURCE_REQUIRED"));
                }
                let resource_id = task_id.clone();
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: Some(target.clone()),
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "CreateDocument".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.queue_purpose_contact {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_CONTACT_SOURCE_REQUIRED"));
                }
                let resource_id = task_id.clone();
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: Some(target.clone()),
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "QueuePurposeContact".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.publish_outbound {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_PUBLICATION_SOURCE_REQUIRED"));
                }
                let resource_id = task_id.clone();
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: Some(target.clone()),
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "PublishOutbound".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.send_web_chat {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_WEB_CHAT_SOURCE_REQUIRED"));
                }
                let resource_id = task_id.clone();
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: Some(target.clone()),
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "SendWebChat".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.change_document {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_DOCUMENT_SOURCE_REQUIRED"));
                }
                let resource_id = RecordId::try_new(target.document_id.as_str())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_DOCUMENT_CHANGE_INVALID"))?;
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: Some(target.clone()),
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: target.document_version,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: node
                        .kind
                        .document_change_subject()
                        .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_DOCUMENT_CHANGE_INVALID"))?
                        .to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.change_cadence {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid(
                        "ACTIVITIES_AUTOMATION_CHANGE_CADENCE_SOURCE_REQUIRED",
                    ));
                }
                let resource_id = RecordId::try_new(target.enrollment_id.as_str())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_CHANGE_CADENCE_INVALID"))?;
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: Some(target.clone()),
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: target.enrollment_version,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "ChangeCadenceEnrollment".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(enroll_cadence) = &node.enroll_cadence {
                if self.source_trigger == AutomationTrigger::InteractionCreated
                    || enroll_cadence.account_id != self.account_id
                    || (self.source_trigger == AutomationTrigger::HealthThresholdCrossed)
                        != enroll_cadence.risk_playbook.is_some()
                {
                    return Err(invalid(
                        "ACTIVITIES_AUTOMATION_ENROLL_CADENCE_SOURCE_REQUIRED",
                    ));
                }
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: Some(enroll_cadence.clone()),
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    resource_id: task_id.clone(),
                    task_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: self.deal_id.clone(),
                    subject: "EnrollCadence".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(definition) = &node.escalate_sla {
                let SlaEscalationDefinition::Exact(escalate_sla) = definition else {
                    return Err(invalid("ACTIVITIES_AUTOMATION_SLA_SELECTION_NOT_RESOLVED"));
                };
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || escalate_sla.account_id != self.account_id
                {
                    return Err(invalid(
                        "ACTIVITIES_AUTOMATION_ESCALATE_SLA_SOURCE_REQUIRED",
                    ));
                }
                let resource_id = RecordId::try_new(escalate_sla.case_id.as_str())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_ESCALATE_SLA_INVALID"))?;
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: Some(escalate_sla.clone()),
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: escalate_sla.case_version,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "EscalateSla".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.approve_quote {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_QUOTE_SOURCE_REQUIRED"));
                }
                let resource_id = RecordId::try_new(target.quote_id.as_str())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_QUOTE_TARGET_INVALID"))?;
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: Some(target.clone()),
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: target.quote_version,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "ApproveQuote".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.create_order {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_ORDER_SOURCE_REQUIRED"));
                }
                let resource_id = task_id.clone();
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: None,
                    approve_quote: None,
                    create_order: Some(target.clone()),
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "CreateOrder".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            if let Some(target) = &node.apply_project_template {
                if self.source_trigger != AutomationTrigger::ScheduleDue
                    || target.account_id != self.account_id
                {
                    return Err(invalid(
                        "ACTIVITIES_AUTOMATION_PROJECT_TEMPLATE_SOURCE_REQUIRED",
                    ));
                }
                let resource_id = RecordId::try_new(target.project_id.as_str())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_PROJECT_TEMPLATE_INVALID"))?;
                let digest = task_id
                    .as_str()
                    .strip_prefix("automation-")
                    .and_then(|value| value.get(..32))
                    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?;
                let project_template = PlannedProjectTemplate {
                    target: target.clone(),
                    period_key: format!("schedule-{}", self.source_version),
                    application_id: format!("auto-{digest}"),
                };
                effects.push(PlannedTaskEffect {
                    source_task: None,
                    advance_stage: None,
                    enroll_cadence: None,
                    change_cadence: None,
                    create_document: None,
                    change_document: None,
                    queue_purpose_contact: None,
                    publish_outbound: None,
                    send_web_chat: None,
                    escalate_sla: None,
                    apply_project_template: Some(project_template),
                    approve_quote: None,
                    create_order: None,
                    kind: node.kind,
                    key: node.key.clone(),
                    task_id,
                    resource_id,
                    expected_resource_version: 0,
                    depends_on,
                    account_id: self.account_id.clone(),
                    deal_id: None,
                    subject: "ApplyProjectTemplate".to_owned(),
                    description_patch: None,
                    clear_due: false,
                    target: self.target.clone(),
                    priority: self.priority,
                    due_after_seconds: None,
                    retry_delay_seconds: node.retry_delay_seconds,
                    retry_attempt_limit: node.retry_attempt_limit,
                    approval_policy: node.approval_policy.clone(),
                    reminder_after_seconds: None,
                    wait_for_completion: false,
                    completion_join_any: false,
                    start_after_seconds: node.start_after_seconds,
                });
                continue;
            }
            let update = node.kind.is_task_mutation();
            let target_key = node.target_action_key.as_deref().unwrap_or(PRIMARY);
            let existing_prior = node
                .existing_task
                .as_ref()
                .and_then(|target| existing_revisions.get(target.task_id.as_str()).copied());
            let source_task = if let Some(target) = &node.existing_task {
                let snapshot = self
                    .existing_tasks
                    .get(&target.task_id)
                    .filter(|task| task.version() == target.version)
                    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_TARGET_REVISION_NOT_FOUND"))?;
                if node.kind.requires_open_task() && snapshot.status() == TaskStatus::Completed {
                    return Err(invalid("ACTIVITIES_TASK_ALREADY_COMPLETED"));
                }
                if ordered_source_collision(additional, &target.task_id, self.source_task.as_ref())
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"));
                }
                existing_prior.is_none().then_some(snapshot)
            } else if target_key == SOURCE_TASK_TARGET {
                Some(
                    self.source_task
                        .as_ref()
                        .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_SOURCE_TASK_REQUIRED"))?,
                )
            } else {
                None
            };
            let base = if let Some(index) = existing_prior {
                &effects[index]
            } else if update && source_task.is_none() {
                &effects[*revisions
                    .get(target_key)
                    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_TASK_UPDATE_SCOPE_INVALID"))?]
            } else {
                &primary
            };
            let resource_id = if let Some(source) = source_task {
                source.task_id().clone()
            } else if update {
                base.resource_id.clone()
            } else {
                task_id.clone()
            };
            let expected_resource_version = if let Some(source) = source_task {
                source.version()
            } else if update {
                base.expected_resource_version + 1
            } else {
                0
            };
            let subject = if node.subject.is_empty() {
                source_task.map_or_else(|| base.subject.clone(), |task| task.subject().to_owned())
            } else {
                node.subject.clone()
            };
            let target = node.target_override()?.unwrap_or_else(|| {
                source_task.map_or_else(|| base.target.clone(), |task| task.owner().clone())
            });
            let priority = node.priority.map_or_else(
                || source_task.map_or(base.priority, Task::priority),
                TaskPriority::from,
            );
            if let Some(target) = &node.existing_task {
                existing_revisions.insert(target.task_id.as_str(), effects.len());
            } else {
                revisions.insert(
                    if update {
                        target_key
                    } else {
                        node.key.as_str()
                    },
                    effects.len(),
                );
            }
            effects.push(PlannedTaskEffect {
                source_task: source_task.cloned(),
                advance_stage: None,
                enroll_cadence: None,
                change_cadence: None,
                create_document: None,
                change_document: None,
                queue_purpose_contact: None,
                publish_outbound: None,
                send_web_chat: None,
                escalate_sla: None,
                apply_project_template: None,
                approve_quote: None,
                create_order: None,
                kind: node.kind,
                key: node.key.clone(),
                resource_id,
                expected_resource_version,
                task_id,
                depends_on,
                account_id: self.account_id.clone(),
                deal_id: self.deal_id.clone(),
                subject,
                description_patch: node.description_patch.clone(),
                clear_due: node.clear_due,
                target,
                priority,
                due_after_seconds: if update {
                    node.due_after_seconds
                } else {
                    node.due_after_seconds.or(self.due_after_seconds)
                },
                retry_delay_seconds: node.retry_delay_seconds,
                retry_attempt_limit: node.retry_attempt_limit,
                approval_policy: node.approval_policy.clone(),
                reminder_after_seconds: node.reminder_after_seconds,
                wait_for_completion: node.wait_for_completion,
                completion_join_any: node.completion_join_any,
                start_after_seconds: node.start_after_seconds,
            });
        }
        Ok(effects)
    }
}

/// An approved duration is resolved only at the first durable effect attempt.
pub fn deadline_from_attempt(anchor_millis: i64, seconds: i64) -> Result<i64, SdkError> {
    if anchor_millis <= 0 || !(1..=31_536_000).contains(&seconds) {
        return Err(invalid("ACTIVITIES_AUTOMATION_TIME_INVALID"));
    }
    anchor_millis
        .checked_mul(1_000_000)
        .and_then(|anchor| anchor.checked_add(seconds * 1_000_000_000))
        .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_TIME_OVERFLOW"))
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Activities automation",
    )
}

/// Eligibility before a Task overdue episode is claimed. A grace period does
/// not change the original deadline, start a wait, or consume an episode.
pub fn overdue_threshold_reached(due: Option<i64>, grace_seconds: i64, now_nanos: i64) -> bool {
    if !(0..=31_536_000).contains(&grace_seconds) {
        return false;
    }
    due.zip(now_nanos.checked_sub(grace_seconds * 1_000_000_000))
        .is_some_and(|(due, threshold)| due <= threshold)
}

impl AutomationRule {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.version < 1
            || self.task_subject.trim().is_empty()
            || self.task_subject.len() > 240
            || self
                .due_after_seconds
                .is_some_and(|v| !(0..=31_536_000).contains(&v))
        {
            return Err(invalid("ACTIVITIES_AUTOMATION_RULE_INVALID"));
        }
        if let Some(conditions) = &self.conditions {
            conditions.validate()?;
            if conditions
                .any_of
                .iter()
                .flat_map(|group| &group.all_of)
                .any(|p| {
                    use ConditionField as Field;
                    match p.field {
                        Field::AccountId | Field::DealId | Field::SourceVersion => false,
                        Field::ImportOutcome
                        | Field::ImportSucceededRows
                        | Field::ImportInvalidRows
                        | Field::ImportTotalRows
                        | Field::ImportCheckpoint
                        | Field::ImportUnprocessedRows
                        | Field::ImportInvalidRateBps
                        | Field::ImportSuccessRateBps => {
                            self.trigger != AutomationTrigger::ImportFinished
                        }
                        Field::DealEventAction
                        | Field::PreviousStageId
                        | Field::CurrentStageId
                        | Field::PreviousStatus
                        | Field::CurrentStatus => self.trigger != AutomationTrigger::DealChanged,
                        Field::PreviousHealthBand
                        | Field::CurrentHealthBand
                        | Field::PreviousHealthScore
                        | Field::CurrentHealthScore
                        | Field::HealthScoreDelta => {
                            self.trigger != AutomationTrigger::HealthThresholdCrossed
                        }
                        Field::PreviousQueueId | Field::CurrentQueueId => {
                            self.trigger != AutomationTrigger::CaseAssignmentChanged
                        }
                        Field::ScheduleUtcWeekday
                        | Field::ScheduleUtcHour
                        | Field::ScheduleLocalWeekday
                        | Field::ScheduleLocalHour => {
                            self.trigger != AutomationTrigger::ScheduleDue
                        }
                        Field::InteractionKind
                        | Field::TelegramDirection
                        | Field::RelatedDealStatus => {
                            self.trigger != AutomationTrigger::InteractionCreated
                        }
                        Field::SourceTaskPriority
                        | Field::SourceTaskDescriptionLength
                        | Field::SourceTaskHasReminder => {
                            self.trigger != AutomationTrigger::TaskOverdue
                        }
                        Field::PreviousOwnerKind => {
                            self.trigger != AutomationTrigger::TaskAssignmentChanged
                        }
                        Field::CurrentOwnerKind => !matches!(
                            self.trigger,
                            AutomationTrigger::TaskAssignmentChanged
                                | AutomationTrigger::TaskOverdue
                        ),
                        Field::PreviousAssigneeId | Field::PreviousTeamId => !matches!(
                            self.trigger,
                            AutomationTrigger::CaseAssignmentChanged
                                | AutomationTrigger::TaskAssignmentChanged
                        ),
                        Field::CurrentAssigneeId | Field::CurrentTeamId => !matches!(
                            self.trigger,
                            AutomationTrigger::CaseAssignmentChanged
                                | AutomationTrigger::TaskAssignmentChanged
                                | AutomationTrigger::TaskOverdue
                        ),
                    }
                })
            {
                return Err(invalid("ACTIVITIES_AUTOMATION_CONDITION_SOURCE_INVALID"));
            }
        }
        Ok(())
    }

    /// Pure planning, not permission evaluation or execution.
    /// A Task is never eligible when its trusted persisted run provenance
    /// says it was created by automation, so timer rules cannot self-loop.
    pub fn task_id_for_source(
        &self,
        kind: AutomationTrigger,
        source_id: &str,
    ) -> Result<RecordId, SdkError> {
        let identity =
            serde_json::to_vec(&(self.rule_id.as_str(), self.version, kind.code(), source_id))
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?;
        RecordId::try_new(format!("automation-{:x}", Sha256::digest(identity)))
            .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))
    }

    pub fn plan(
        &self,
        source: AutomationSource<'_>,
        now_nanos: i64,
    ) -> Result<Option<PlannedAutomationTask>, SdkError> {
        self.plan_with_related_deal(source, now_nanos, None)
    }

    /// The caller resolves only an authorized original linked Deal. Missing
    /// facts remain unknown; no caller-supplied simulation values are accepted.
    pub fn plan_with_related_deal(
        &self,
        source: AutomationSource<'_>,
        now_nanos: i64,
        related_deal: Option<RelatedDealStatus>,
    ) -> Result<Option<PlannedAutomationTask>, SdkError> {
        self.validate()?;
        if now_nanos < 0 {
            return Err(invalid("ACTIVITIES_AUTOMATION_TIME_INVALID"));
        }
        if !self.enabled {
            return Ok(None);
        }
        let (kind, source_id, source_version, account_id, deal_id, change) = match source {
            AutomationSource::InteractionCreated(interaction) => {
                if self.trigger != AutomationTrigger::InteractionCreated {
                    return Ok(None);
                }
                interaction.verify_stored()?;
                (
                    AutomationTrigger::InteractionCreated,
                    interaction.interaction_id.as_str(),
                    interaction.version,
                    interaction.account_id.clone(),
                    interaction.deal_id.clone(),
                    Some(
                        match related_deal.filter(|_| interaction.deal_id.is_some()) {
                            Some(status) => {
                                SourceChangeFacts::RelatedInteraction(interaction, status)
                            }
                            None => SourceChangeFacts::Interaction(interaction),
                        },
                    ),
                )
            }
            AutomationSource::DealCreated {
                deal_id,
                account_id,
                source_version,
            } => {
                if self.trigger != AutomationTrigger::DealCreated || source_version < 1 {
                    return Ok(None);
                }
                RecordId::try_new(deal_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
                RecordId::try_new(account_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                (
                    AutomationTrigger::DealCreated,
                    deal_id,
                    source_version,
                    account_id.to_owned(),
                    Some(deal_id.to_owned()),
                    None,
                )
            }
            AutomationSource::DealChanged {
                deal_id,
                account_id,
                source_version,
                facts,
            } => {
                if self.trigger != AutomationTrigger::DealChanged || source_version < 2 {
                    return Ok(None);
                }
                if !matches!(facts.action, "updated" | "moved" | "closed" | "reopened") {
                    return Err(invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"));
                }
                RecordId::try_new(deal_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
                RecordId::try_new(account_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                (
                    AutomationTrigger::DealChanged,
                    deal_id,
                    source_version,
                    account_id.to_owned(),
                    Some(deal_id.to_owned()),
                    Some(SourceChangeFacts::Deal(facts)),
                )
            }
            AutomationSource::CaseAssignmentChanged {
                case_id,
                account_id,
                source_version,
                facts,
            } => {
                if self.trigger != AutomationTrigger::CaseAssignmentChanged || source_version < 2 {
                    return Ok(None);
                }
                RecordId::try_new(case_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
                RecordId::try_new(account_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                (
                    AutomationTrigger::CaseAssignmentChanged,
                    case_id,
                    source_version,
                    account_id.to_owned(),
                    None,
                    Some(SourceChangeFacts::CaseQueue(facts)),
                )
            }
            AutomationSource::HealthThresholdCrossed {
                snapshot_id,
                account_id,
                source_version,
                facts,
            } => {
                if self.trigger != AutomationTrigger::HealthThresholdCrossed || source_version != 1
                {
                    return Ok(None);
                }
                if !matches!(facts.previous_band, "healthy" | "watch" | "at_risk")
                    || !matches!(facts.current_band, "healthy" | "watch" | "at_risk")
                    || facts.previous_band == facts.current_band
                    || facts.previous_score == facts.current_score
                    || !(0..=100).contains(&facts.previous_score)
                    || !(0..=100).contains(&facts.current_score)
                {
                    return Err(invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"));
                }
                RecordId::try_new(snapshot_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
                RecordId::try_new(account_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                (
                    AutomationTrigger::HealthThresholdCrossed,
                    snapshot_id,
                    source_version,
                    account_id.to_owned(),
                    None,
                    Some(SourceChangeFacts::Health(facts)),
                )
            }
            AutomationSource::TaskAssignmentChanged {
                task_id,
                account_id,
                source_version,
                facts,
            } => {
                if self.trigger != AutomationTrigger::TaskAssignmentChanged || source_version < 2 {
                    return Ok(None);
                }
                RecordId::try_new(task_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
                RecordId::try_new(account_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                (
                    AutomationTrigger::TaskAssignmentChanged,
                    task_id,
                    source_version,
                    account_id.to_owned(),
                    None,
                    Some(SourceChangeFacts::TaskOwner(facts)),
                )
            }
            AutomationSource::ImportFinished {
                job_id,
                account_id,
                source_version,
                facts,
            } => {
                if self.trigger != AutomationTrigger::ImportFinished || source_version <= 0 {
                    return Ok(None);
                }
                RecordId::try_new(job_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ID_INVALID"))?;
                RecordId::try_new(account_id.to_owned())
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                let valid_outcome = match facts.outcome {
                    "completed" => {
                        facts.checkpoint == facts.total_rows
                            && facts.succeeded_rows == facts.total_rows
                            && facts.invalid_rows == 0
                    }
                    "partial" => {
                        facts.checkpoint == facts.total_rows
                            && facts.succeeded_rows > 0
                            && facts.invalid_rows > 0
                            && facts.succeeded_rows.checked_add(facts.invalid_rows)
                                == Some(facts.total_rows)
                    }
                    "rejected" => {
                        facts.checkpoint == facts.total_rows
                            && facts.invalid_rows == facts.total_rows
                            && facts.succeeded_rows == 0
                    }
                    "cancelled" => true,
                    _ => false,
                };
                if !(1..=100_000).contains(&facts.total_rows)
                    || !(0..=facts.total_rows).contains(&facts.checkpoint)
                    || !(0..=facts.checkpoint).contains(&facts.succeeded_rows)
                    || !(0..=facts.total_rows - facts.succeeded_rows).contains(&facts.invalid_rows)
                    || !valid_outcome
                {
                    return Err(invalid("AUTOMATION_IMPORT_RESULT_INVALID"));
                }
                (
                    AutomationTrigger::ImportFinished,
                    job_id,
                    source_version,
                    account_id.to_owned(),
                    None,
                    Some(SourceChangeFacts::Import(facts)),
                )
            }
            AutomationSource::ScheduleDue {
                occurrence_id,
                account_id,
                occurrence_millis,
                local,
            } => {
                if self.trigger != AutomationTrigger::ScheduleDue
                    || occurrence_millis <= 0
                    || occurrence_millis > now_nanos / 1_000_000
                {
                    return Ok(None);
                }
                if local.is_some_and(|facts| {
                    !(1..=7).contains(&facts.weekday) || !(0..=23).contains(&facts.hour)
                }) {
                    return Err(invalid("ACTIVITIES_AUTOMATION_SOURCE_INVALID"));
                }
                (
                    AutomationTrigger::ScheduleDue,
                    occurrence_id,
                    occurrence_millis,
                    account_id.to_owned(),
                    None,
                    Some(SourceChangeFacts::Schedule(occurrence_millis, local)),
                )
            }
            AutomationSource::TaskOverdue {
                task,
                generated_by_automation,
            } => {
                if self.trigger != AutomationTrigger::TaskOverdue
                    || generated_by_automation
                    || task.status() != TaskStatus::Open
                    || !task.due_at_unix_nanos().is_some_and(|due| due <= now_nanos)
                {
                    return Ok(None);
                }
                let account = task
                    .related_resources()
                    .iter()
                    .find(|reference| reference.resource_type == "crm.customer-accounts")
                    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_SOURCE_ACCOUNT_REQUIRED"))?;
                let deal_id = task
                    .related_resources()
                    .iter()
                    .find(|reference| reference.resource_type == "sales.deal")
                    .map(|reference| reference.resource_id.clone());
                (
                    AutomationTrigger::TaskOverdue,
                    task.task_id().as_str(),
                    task.version(),
                    account.resource_id.clone(),
                    deal_id,
                    Some(SourceChangeFacts::Overdue(task)),
                )
            }
        };
        // Length-delimited serialization prevents ambiguous concatenated IDs.
        // A published rule version is part of source identity: each revision
        // can consume a source once, while retries of that exact revision stay idempotent.
        // A Deal may change repeatedly within one rule revision. Use the
        // immutable owner event composite (Deal id, Deal version), not rowid.
        // Old created/manual/timer source IDs and their hashes remain exact.
        let source_id = match kind {
            AutomationTrigger::DealChanged
            | AutomationTrigger::CaseAssignmentChanged
            | AutomationTrigger::TaskAssignmentChanged => {
                let event = serde_json::to_vec(&(source_id, source_version))
                    .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?;
                let prefix = match kind {
                    AutomationTrigger::DealChanged => "deal-event",
                    AutomationTrigger::CaseAssignmentChanged => "case-assignment-event",
                    _ => "task-assignment-event",
                };
                format!("{prefix}-{:x}", Sha256::digest(event))
            }
            _ => source_id.to_owned(),
        };
        let task_id = self.task_id_for_source(kind, &source_id)?;
        let (condition_outcome, condition_evidence) = self.conditions.as_ref().map_or(
            (ConditionOutcome::Matched, Vec::new()),
            |conditions| {
                conditions.evaluate(&account_id, deal_id.as_deref(), source_version, change)
            },
        );
        // First fully matched group in the published order wins. False and
        // unknown groups never select an action; no second effect is planned.
        let action = self.conditions.as_ref().and_then(|conditions| {
            condition_evidence
                .iter()
                .position(|group| {
                    group
                        .iter()
                        .all(|value| *value == ConditionOutcome::Matched)
                })
                .and_then(|index| conditions.any_of.get(index))
                .and_then(|group| group.task_action.as_ref())
        });
        Ok(Some(PlannedAutomationTask {
            source_trigger: kind,
            existing_tasks: BTreeMap::new(),
            source_task: match change {
                Some(SourceChangeFacts::Overdue(task)) => Some(task.clone()),
                _ => None,
            },
            idempotency_key: task_id.as_str().to_owned(),
            task_id,
            source_id,
            source_version,
            account_id,
            deal_id,
            subject: action
                .filter(|value| !value.subject.is_empty())
                .map_or_else(|| self.task_subject.clone(), |value| value.subject.clone()),
            target: self.target.clone(),
            priority: action
                .and_then(|value| value.priority)
                .map_or(self.priority, TaskPriority::from),
            due_after_seconds: action
                .and_then(|value| value.due_after_seconds)
                .or(self.due_after_seconds),
            condition_outcome,
            condition_evidence,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{CompleteTask, CreateTask, TaskMutation, TeamId};
    use crate::interactions::{CreateInteraction, InteractionKind};
    use crm_module_sdk::{ActorId, ResourceRef};

    fn rule(trigger: AutomationTrigger) -> AutomationRule {
        AutomationRule {
            rule_id: RecordId::try_new("follow-up-rule").unwrap(),
            version: 1,
            trigger,
            task_subject: "Follow up with customer".into(),
            target: TaskOwner::Team(TeamId::try_new("team-one").unwrap()),
            priority: TaskPriority::High,
            due_after_seconds: Some(3_600),
            enabled: true,
            conditions: None,
        }
    }

    fn interaction() -> Interaction {
        Interaction::create(
            CreateInteraction {
                interaction_id: "interaction-1".into(),
                account_id: "account-1".into(),
                deal_id: Some("deal-1".into()),
                kind: InteractionKind::Call,
                text: "Call completed".into(),
                occurred_at_nanos: 10,
            },
            "alice",
            20,
        )
        .unwrap()
    }

    fn task() -> Task {
        Task::create(CreateTask {
            task_id: RecordId::try_new("task-one").unwrap(),
            subject: "Existing task".into(),
            description: None,
            owner: TaskOwner::Actor(ActorId::try_new("alice").unwrap()),
            related_resources: vec![ResourceRef {
                resource_type: "crm.customer-accounts".into(),
                resource_id: "account-1".into(),
                version: None,
            }],
            priority: TaskPriority::Normal,
            due_at_unix_nanos: Some(10),
            reminder_at_unix_nanos: None,
            occurred_at_unix_nanos: 1,
        })
        .unwrap()
    }

    #[test]
    fn immutable_interaction_creates_stable_authority_free_intent() {
        let rule = rule(AutomationTrigger::InteractionCreated);
        let source = interaction();
        let plan = rule
            .plan(AutomationSource::InteractionCreated(&source), 20)
            .unwrap()
            .unwrap();
        assert_eq!(plan.account_id, "account-1");
        assert_eq!(plan.deal_id.as_deref(), Some("deal-1"));
        assert_eq!(plan.source_version, 1);
        assert_eq!(plan.due_after_seconds, Some(3_600));
        assert_eq!(deadline_from_attempt(20, 3_600).unwrap(), 3_600_020_000_000);
        assert!(plan.idempotency_key.len() <= 120);
        let mut revised = rule.clone();
        revised.version = 2;
        revised.task_subject = "New published revision".into();
        let next = revised
            .plan(AutomationSource::InteractionCreated(&source), 25)
            .unwrap()
            .unwrap();
        assert_ne!(plan.task_id, next.task_id);
        assert_ne!(plan.idempotency_key, next.idempotency_key);
        assert_ne!(plan.subject, next.subject);
    }

    #[test]
    fn interaction_predicates_use_verified_kind_and_optional_direction() {
        let call = interaction();
        let telegram = |inbound| {
            Interaction::telegram(
                "telegram-interaction".into(),
                "account-1".into(),
                crate::interactions::TelegramInteractionSource {
                    conversation_id: "conversation-1".into(),
                    message_id: "message-1".into(),
                    provider_sender_id: 42,
                    inbound,
                },
                if inbound { None } else { Some("alice") },
                10,
                20,
            )
            .unwrap()
        };
        let inbound = telegram(true);
        let outbound = telegram(false);
        let mut rule = rule(AutomationTrigger::InteractionCreated);
        for (field, operand, negate, expected) in [
            (
                ConditionField::InteractionKind,
                "call",
                false,
                [
                    ConditionOutcome::Matched,
                    ConditionOutcome::False,
                    ConditionOutcome::False,
                ],
            ),
            (
                ConditionField::TelegramDirection,
                "inbound",
                false,
                [
                    ConditionOutcome::Unknown,
                    ConditionOutcome::Matched,
                    ConditionOutcome::False,
                ],
            ),
            (
                ConditionField::TelegramDirection,
                "inbound",
                true,
                [
                    ConditionOutcome::Unknown,
                    ConditionOutcome::False,
                    ConditionOutcome::Matched,
                ],
            ),
        ] {
            rule.conditions = Some(RuleConditions {
                any_of: vec![ConditionGroup {
                    source: None,
                    task_action: None,
                    all_of: vec![ConditionPredicate {
                        field,
                        operator: ConditionOperator::Equal,
                        text_operand: Some(operand.into()),
                        integer_operand: None,
                        negate,
                    }],
                }],
            });
            for (source, outcome) in [&call, &inbound, &outbound].into_iter().zip(expected) {
                let plan = rule
                    .plan(AutomationSource::InteractionCreated(source), 20)
                    .unwrap()
                    .unwrap();
                assert_eq!(plan.condition_outcome, outcome);
                assert_eq!(plan.condition_evidence, vec![vec![outcome]]);
            }
        }
        rule.trigger = AutomationTrigger::DealCreated;
        assert!(rule.validate().is_err());
    }

    #[test]
    fn decision_table_selects_first_matched_action_and_inherits_default() {
        let source = interaction();
        let mut rule = rule(AutomationTrigger::InteractionCreated);
        let group = |operand: &str, subject: &str, priority| ConditionGroup {
            source: None,
            task_action: Some(ConditionTaskAction {
                subject: subject.into(),
                priority,
                due_after_seconds: Some(900),
            }),
            all_of: vec![ConditionPredicate {
                field: ConditionField::InteractionKind,
                operator: ConditionOperator::Equal,
                text_operand: Some(operand.into()),
                integer_operand: None,
                negate: false,
            }],
        };
        rule.conditions = Some(RuleConditions {
            any_of: vec![
                group("meeting", "Wrong branch", Some(ConditionTaskPriority::Low)),
                group("call", "First call", Some(ConditionTaskPriority::Urgent)),
                group("call", "Second call", Some(ConditionTaskPriority::Normal)),
            ],
        });
        let plan = rule
            .plan(AutomationSource::InteractionCreated(&source), 20)
            .unwrap()
            .unwrap();
        assert_eq!(plan.subject, "First call");
        assert_eq!(plan.priority, TaskPriority::Urgent);
        assert_eq!(plan.due_after_seconds, Some(900));
        assert_eq!(plan.condition_outcome, ConditionOutcome::Matched);
        let groups = &mut rule.conditions.as_mut().unwrap().any_of;
        groups[1].task_action = None;
        let inherited = rule
            .plan(AutomationSource::InteractionCreated(&source), 20)
            .unwrap()
            .unwrap();
        assert_eq!(inherited.subject, rule.task_subject);
        assert_eq!(inherited.priority, rule.priority);
        assert_eq!(inherited.due_after_seconds, rule.due_after_seconds);
        assert_eq!(inherited.task_id, plan.task_id);
        rule.conditions.as_mut().unwrap().any_of[1].task_action = Some(ConditionTaskAction {
            subject: String::new(),
            priority: None,
            due_after_seconds: None,
        });
        assert!(rule.validate().is_err());
    }

    #[test]
    fn document_mutations_require_exact_original_receipt_and_typed_operation() {
        let mut target = ChangeDocumentAction {
            account_id: "account-1".into(),
            document_id: "document-1".into(),
            document_version: 2,
            original_receipt_key: "receipt-1".into(),
            reason: String::new(),
        };
        assert!(target.validate(TaskActionKind::IssueDocument).is_ok());
        assert!(target.validate(TaskActionKind::VoidDocument).is_err());
        assert!(target.validate(TaskActionKind::CreateDocument).is_err());
        target.reason = "Original action compensation".into();
        assert!(target.validate(TaskActionKind::IssueDocument).is_err());
        assert!(target.validate(TaskActionKind::CancelDocumentDraft).is_ok());
        assert!(target.validate(TaskActionKind::VoidDocument).is_ok());
        target.document_version = i64::MAX;
        assert!(target.validate(TaskActionKind::VoidDocument).is_err());
        target.document_version = 2;
        target.original_receipt_key.clear();
        assert!(target.validate(TaskActionKind::VoidDocument).is_err());
    }

    #[test]
    fn task_effect_graph_is_deterministic_and_requires_confirmed_dependencies() {
        let scheduled_rule = rule(AutomationTrigger::ScheduleDue);
        let source = interaction();
        let rule = rule(AutomationTrigger::InteractionCreated);
        let mut plan = rule
            .plan(AutomationSource::InteractionCreated(&source), 20)
            .unwrap()
            .unwrap();
        let node = |key: &str, dependencies: &[&str]| TaskActionNode {
            kind: TaskActionKind::CreateTask,
            key: key.into(),
            depends_on: dependencies.iter().map(|value| (*value).into()).collect(),
            subject: format!("Task {key}"),
            target_action_key: None,
            existing_task: None,
            advance_stage: None,
            enroll_cadence: None,
            change_cadence: None,
            create_document: None,
            change_document: None,
            queue_purpose_contact: None,
            publish_outbound: None,
            send_web_chat: None,
            escalate_sla: None,
            apply_project_template: None,
            approve_quote: None,
            create_order: None,
            description_patch: None,
            clear_due: false,
            priority: None,
            due_after_seconds: None,
            retry_delay_seconds: None,
            retry_attempt_limit: None,
            approval_policy: None,
            reminder_after_seconds: None,
            assignee_email: None,
            owner_team_id: None,
            wait_for_completion: false,
            completion_join_any: false,
            start_after_seconds: None,
        };
        let scheduled = scheduled_rule
            .plan(
                AutomationSource::ScheduleDue {
                    occurrence_id: "schedule-1",
                    account_id: "account-1",
                    occurrence_millis: 1000,
                    local: None,
                },
                2_000_000_000,
            )
            .unwrap()
            .unwrap();
        let prepare = node("prepare", &[]);
        let mut document = node("document", &["prepare"]);
        document.kind = TaskActionKind::CreateDocument;
        document.subject.clear();
        document.create_document = Some(CreateDocumentAction {
            account_id: "account-1".into(),
            template_id: "template-1".into(),
            template_revision: 2,
            source_id: "source-1".into(),
            source_version: 3,
        });
        let review = node("review", &["document"]);
        let mixed = scheduled
            .plan_effects(false, &[review.clone(), document.clone(), prepare.clone()])
            .unwrap();
        assert_eq!(
            mixed
                .iter()
                .map(|effect| effect.key.as_str())
                .collect::<Vec<_>>(),
            vec!["prepare", "document", "review"]
        );
        assert_eq!(mixed[1].kind, TaskActionKind::CreateDocument);
        assert_eq!(mixed[1].create_document, document.create_document);
        assert_eq!(mixed[1].resource_id, mixed[1].task_id);
        assert_eq!(mixed[1].expected_resource_version, 0);
        assert!(!mixed[1].ready(&[]));
        assert!(mixed[1].ready(&[mixed[0].task_id.clone()]));
        assert!(!mixed[2].ready(&[mixed[0].task_id.clone()]));
        assert!(mixed[2].ready(&[mixed[0].task_id.clone(), mixed[1].task_id.clone()]));

        let mut order = node("order", &[]);
        order.kind = TaskActionKind::CreateOrder;
        order.subject.clear();
        order.create_order = Some(CreateOrderAction {
            account_id: "account-1".into(),
            quote_id: "quote-1".into(),
            quote_revision: 1,
            quote_version: 4,
        });
        let after_order = node("after-order", &["order"]);
        let planned = scheduled
            .plan_effects(false, &[after_order.clone(), order.clone()])
            .unwrap();
        assert_eq!(planned[0].kind, TaskActionKind::CreateOrder);
        assert_eq!(planned[0].resource_id, planned[0].task_id);
        assert_eq!(planned[0].expected_resource_version, 0);
        assert_eq!(planned[0].create_order, order.create_order);
        assert!(!planned[1].ready(&[]));
        assert!(planned[1].ready(&[planned[0].task_id.clone()]));
        let again = scheduled
            .plan_effects(false, &[order.clone(), after_order])
            .unwrap();
        assert_eq!(planned[0].task_id, again[0].task_id);
        let mut duplicate_order = order.clone();
        duplicate_order.key = "duplicate-order".into();
        assert!(
            scheduled
                .plan_effects(false, &[order.clone(), duplicate_order])
                .is_err()
        );
        assert!(scheduled.plan_effects(true, &[order.clone()]).is_err());
        assert!(plan.plan_effects(false, &[order.clone()]).is_err());
        order.create_order.as_mut().unwrap().account_id = "account-other".into();
        assert!(scheduled.plan_effects(false, &[order]).is_err());
        assert!(
            scheduled
                .plan_effects(true, &[prepare, document, review])
                .is_err()
        );

        let mut pause = node("pause", &[]);
        pause.kind = TaskActionKind::ChangeCadence;
        pause.subject.clear();
        pause.change_cadence = Some(ChangeCadenceAction {
            account_id: "account-1".into(),
            enrollment_id: "enrollment-1".into(),
            enrollment_version: 3,
            command: CadenceChangeCommand::Pause,
        });
        let follow_up = node("follow-up", &["pause"]);
        let cadence_effects = scheduled
            .plan_effects(false, &[follow_up.clone(), pause.clone()])
            .unwrap();
        assert_eq!(cadence_effects[0].kind, TaskActionKind::ChangeCadence);
        assert_eq!(cadence_effects[0].resource_id.as_str(), "enrollment-1");
        assert_eq!(cadence_effects[0].expected_resource_version, 3);
        assert!(!cadence_effects[1].ready(&[]));
        assert!(cadence_effects[1].ready(&[cadence_effects[0].task_id.clone()]));
        let mut duplicate = pause.clone();
        duplicate.key = "resume".into();
        duplicate.depends_on = vec!["pause".into()];
        duplicate.change_cadence.as_mut().unwrap().command = CadenceChangeCommand::Resume;
        assert!(scheduled.plan_effects(false, &[pause, duplicate]).is_err());

        let mut issue = node("issue", &[]);
        issue.kind = TaskActionKind::IssueDocument;
        issue.subject.clear();
        issue.change_document = Some(ChangeDocumentAction {
            account_id: "account-1".into(),
            document_id: "document-1".into(),
            document_version: 2,
            original_receipt_key: "receipt-1".into(),
            reason: String::new(),
        });
        let mut cancel = issue.clone();
        cancel.kind = TaskActionKind::CancelDocumentDraft;
        cancel.key = "cancel".into();
        let cancel_target = cancel.change_document.as_mut().unwrap();
        cancel_target.document_id = "document-2".into();
        cancel_target.reason = "Withdraw original draft".into();
        let join_documents = node("join-documents", &["issue", "cancel"]);
        let lifecycle_effects = scheduled
            .plan_effects(false, &[join_documents, issue.clone(), cancel.clone()])
            .unwrap();
        assert_eq!(
            lifecycle_effects[0].kind,
            TaskActionKind::CancelDocumentDraft
        );
        assert_eq!(lifecycle_effects[1].kind, TaskActionKind::IssueDocument);
        assert_eq!(lifecycle_effects[1].resource_id.as_str(), "document-1");
        assert_eq!(lifecycle_effects[1].expected_resource_version, 2);
        let confirmed = [
            lifecycle_effects[1].task_id.clone(),
            lifecycle_effects[0].task_id.clone(),
        ];
        assert!(!lifecycle_effects[2].ready(&confirmed[..1]));
        assert!(lifecycle_effects[2].ready(&confirmed));
        cancel.change_document.as_mut().unwrap().document_id = "document-1".into();
        assert!(scheduled.plan_effects(false, &[issue, cancel]).is_err());

        let mut contact = node("contact", &["prepare-contact"]);
        contact.kind = TaskActionKind::QueuePurposeContact;
        contact.subject.clear();
        contact.queue_purpose_contact = Some(QueuePurposeContactAction {
            account_id: "account-1".into(),
            party_id: "party-1".into(),
            contact_point_id: "contact-1".into(),
            purpose: "customer.followup".into(),
            subject: "Prepare authorized contact".into(),
            assignee_identity: "owner@example.test".into(),
            assignee_version: 1,
        });
        let prepare_contact = node("prepare-contact", &[]);
        let contact_effects = scheduled
            .plan_effects(false, &[contact.clone(), prepare_contact.clone()])
            .unwrap();
        assert_eq!(contact_effects[1].kind, TaskActionKind::QueuePurposeContact);
        assert_eq!(contact_effects[1].resource_id, contact_effects[1].task_id);
        assert!(!contact_effects[1].ready(&[]));
        assert!(contact_effects[1].ready(std::slice::from_ref(&contact_effects[0].task_id)));
        let after_contact = node("after-contact", &["contact"]);
        assert!(
            scheduled
                .plan_effects(false, &[contact, prepare_contact, after_contact])
                .is_err()
        );

        let mut left = node("left", &["primary"]);
        left.reminder_after_seconds = Some(0);
        let mut right = node("right", &["primary"]);
        right.reminder_after_seconds = Some(60);
        right.assignee_email = Some("other@example.test".into());
        left.owner_team_id = Some("other-team".into());
        let mut join = node("join", &["right", "left"]);
        join.wait_for_completion = true;
        let independent = node("independent", &[]);
        let nodes = vec![
            join.clone(),
            right.clone(),
            independent.clone(),
            left.clone(),
        ];
        let effects = plan.plan_effects(true, &nodes).unwrap();
        assert_eq!(
            effects
                .iter()
                .find(|effect| effect.key == "left")
                .unwrap()
                .reminder_after_seconds,
            Some(0)
        );
        assert_eq!(
            effects
                .iter()
                .find(|effect| effect.key == "right")
                .unwrap()
                .reminder_after_seconds,
            Some(60)
        );
        assert_eq!(effects[0].reminder_after_seconds, None);
        assert_eq!(
            effects
                .iter()
                .find(|effect| effect.key == "right")
                .unwrap()
                .target,
            TaskOwner::Actor(ActorId::try_new("other@example.test").unwrap())
        );
        assert_eq!(
            effects
                .iter()
                .find(|effect| effect.key == "left")
                .unwrap()
                .target,
            TaskOwner::Team(TeamId::try_new("other-team").unwrap())
        );
        assert_eq!(effects[0].target, plan.target);
        assert_eq!(
            effects
                .iter()
                .map(|effect| effect.key.as_str())
                .collect::<Vec<_>>(),
            vec!["primary", "independent", "left", "right", "join"]
        );
        assert_eq!(effects[0].task_id, plan.task_id);
        assert_eq!(
            plan.plan_effects(
                true,
                &[left.clone(), independent, right.clone(), join.clone()]
            )
            .unwrap(),
            effects
        );
        assert!(effects[0].ready(&[]));
        assert!(effects[1].ready(&[]));
        assert!(!effects[2].ready(&[]));
        let confirmed = vec![effects[0].task_id.clone()];
        assert!(!effects[0].ready(&confirmed));
        assert!(effects[2].ready(&confirmed));
        assert!(effects[3].ready(&confirmed));
        assert!(!effects[4].ready(&confirmed));
        assert!(!effects[4].ready(&[effects[2].task_id.clone()]));
        let predecessors = [effects[2].task_id.clone(), effects[3].task_id.clone()];
        assert!(!effects[4].ready(&predecessors));
        assert!(!effects[4].ready_with_completion(&predecessors, &predecessors[..1]));
        assert!(effects[4].ready_with_completion(&predecessors, &predecessors));
        let mut any_join = join.clone();
        any_join.completion_join_any = true;
        let any_effects = plan
            .plan_effects(true, &[left.clone(), right.clone(), any_join.clone()])
            .unwrap();
        let any_effect = any_effects.last().unwrap();
        assert_eq!(any_effect.task_id, effects[4].task_id);
        assert!(!any_effect.ready(&predecessors));
        assert!(!any_effect.ready_with_completion(&predecessors[..1], &predecessors[1..]));
        assert!(any_effect.ready_with_completion(&predecessors, &predecessors[1..]));
        any_join.wait_for_completion = false;
        assert!(
            plan.plan_effects(true, &[left.clone(), right.clone(), any_join])
                .is_err()
        );
        assert_eq!(effects[4].account_id, plan.account_id);
        assert_eq!(effects[4].target, plan.target);
        assert_eq!(effects[4].due_after_seconds, plan.due_after_seconds);

        for outcome in [ConditionOutcome::False, ConditionOutcome::Unknown] {
            plan.condition_outcome = outcome;
            assert!(plan.plan_effects(true, &nodes).unwrap().is_empty());
        }
    }

    #[test]
    fn task_effect_graph_rejects_cycles_duplicates_missing_nodes_and_quota() {
        let source = interaction();
        let plan = rule(AutomationTrigger::InteractionCreated)
            .plan(AutomationSource::InteractionCreated(&source), 20)
            .unwrap()
            .unwrap();
        let node = |key: &str, dependencies: &[&str]| TaskActionNode {
            kind: TaskActionKind::CreateTask,
            key: key.into(),
            depends_on: dependencies.iter().map(|value| (*value).into()).collect(),
            subject: "Follow up".into(),
            target_action_key: None,
            existing_task: None,
            advance_stage: None,
            enroll_cadence: None,
            change_cadence: None,
            create_document: None,
            change_document: None,
            queue_purpose_contact: None,
            publish_outbound: None,
            send_web_chat: None,
            escalate_sla: None,
            apply_project_template: None,
            approve_quote: None,
            create_order: None,
            description_patch: None,
            clear_due: false,
            priority: None,
            due_after_seconds: None,
            retry_delay_seconds: None,
            retry_attempt_limit: None,
            approval_policy: None,
            reminder_after_seconds: None,
            assignee_email: None,
            owner_team_id: None,
            wait_for_completion: false,
            completion_join_any: false,
            start_after_seconds: None,
        };
        for nodes in [
            vec![node("a", &["b"]), node("b", &["a"])],
            vec![node("a", &["a"])],
            vec![node("a", &["missing"])],
            vec![node("a", &["primary", "primary"])],
            vec![node("a", &[]), node("a", &[])],
            vec![node("primary", &[])],
            (0..16).map(|i| node(&format!("node-{i}"), &[])).collect(),
        ] {
            assert!(plan.plan_effects(true, &nodes).is_err());
        }
        assert_eq!(
            plan.plan_effects(true, &[]).unwrap()[0].task_id,
            plan.task_id
        );
        let mut override_node = node("override", &["primary"]);
        override_node.priority = Some(ConditionTaskPriority::Urgent);
        override_node.due_after_seconds = Some(900);
        override_node.retry_delay_seconds = Some(17);
        override_node.retry_attempt_limit = Some(2);
        let effects = plan.plan_effects(true, &[override_node.clone()]).unwrap();
        assert_eq!(effects[1].priority, TaskPriority::Urgent);
        assert_eq!(effects[1].due_after_seconds, Some(900));
        assert_eq!(effects[1].retry_delay_seconds, Some(17));
        assert_eq!(effects[1].retry_attempt_limit, Some(2));
        let mut invalid_attempts = override_node.clone();
        invalid_attempts.retry_attempt_limit = Some(6);
        assert!(plan.plan_effects(true, &[invalid_attempts]).is_err());
        assert_eq!(effects[0].retry_delay_seconds, None);
        let mut invalid_retry = override_node.clone();
        invalid_retry.retry_delay_seconds = Some(3601);
        assert!(plan.plan_effects(true, &[invalid_retry]).is_err());
        override_node.due_after_seconds = Some(0);
        assert!(plan.plan_effects(true, &[override_node]).is_err());

        let mut first = node("first", &["primary"]);
        first.kind = TaskActionKind::UpdateTask;
        first.subject = "Renamed".into();
        first.priority = Some(ConditionTaskPriority::Urgent);
        first.assignee_email = Some("other@example.test".into());
        let mut second = node("second", &["first"]);
        second.kind = TaskActionKind::UpdateTask;
        second.subject.clear();
        second.description_patch = Some("New description".into());
        let effects = plan
            .plan_effects(true, &[second.clone(), first.clone()])
            .unwrap();
        assert_eq!(effects[1].resource_id, plan.task_id);
        assert_eq!(effects[2].resource_id, plan.task_id);
        assert_eq!(effects[1].expected_resource_version, 1);
        assert_eq!(effects[2].expected_resource_version, 2);
        assert_eq!(effects[2].subject, first.subject);
        assert_eq!(effects[2].priority, TaskPriority::Urgent);
        assert_eq!(effects[2].target, effects[1].target);
        assert_eq!(effects[2].depends_on, vec![effects[1].task_id.clone()]);
        assert_ne!(effects[1].task_id, effects[2].task_id);
        let branch = node("branch", &["primary"]);
        let mut branch_patch = node("branch-patch", &["branch"]);
        branch_patch.kind = TaskActionKind::UpdateTask;
        branch_patch.target_action_key = Some("branch".into());
        branch_patch.subject.clear();
        branch_patch.priority = Some(ConditionTaskPriority::Low);
        let mut branch_next = node("branch-next", &["branch-patch"]);
        branch_next.kind = TaskActionKind::UpdateTask;
        branch_next.target_action_key = Some("branch".into());
        branch_next.subject.clear();
        branch_next.description_patch = Some("Branch notes".into());
        let graph = plan
            .plan_effects(
                true,
                &[
                    first.clone(),
                    second.clone(),
                    branch.clone(),
                    branch_patch.clone(),
                    branch_next,
                ],
            )
            .unwrap();
        let find = |key: &str| graph.iter().find(|effect| effect.key == key).unwrap();
        assert_eq!(find("branch-patch").resource_id, find("branch").task_id);
        assert_eq!(find("branch-patch").expected_resource_version, 1);
        assert_eq!(find("branch-next").expected_resource_version, 2);
        assert_eq!(find("branch-next").priority, TaskPriority::Low);
        assert_eq!(find("second").expected_resource_version, 2);
        assert_eq!(find("second").priority, TaskPriority::Urgent);
        for bad_target in ["missing", "first", "primary"] {
            let mut bad = branch_patch.clone();
            bad.target_action_key = Some(bad_target.into());
            assert!(
                plan.plan_effects(true, &[first.clone(), branch.clone(), bad])
                    .is_err()
            );
        }
        branch_patch.depends_on = vec!["primary".into()];
        assert!(plan.plan_effects(true, &[branch, branch_patch]).is_err());
        second.depends_on = vec!["primary".into()];
        assert!(plan.plan_effects(true, &[first, second]).is_err());
    }

    #[test]
    fn created_deal_uses_immutable_event_identity_and_original_account() {
        let rule = rule(AutomationTrigger::DealCreated);
        let first = rule
            .plan(
                AutomationSource::DealCreated {
                    deal_id: "deal-created-1",
                    account_id: "account-1",
                    source_version: 1,
                },
                20,
            )
            .unwrap()
            .unwrap();
        assert_eq!(first.source_id, "deal-created-1");
        assert_eq!(first.source_version, 1);
        assert_eq!(first.account_id, "account-1");
        assert_eq!(first.deal_id.as_deref(), Some("deal-created-1"));
        assert!(
            rule.plan(
                AutomationSource::DealCreated {
                    deal_id: "deal-created-1",
                    account_id: "account-1",
                    source_version: 1,
                },
                25,
            )
            .unwrap()
            .is_some_and(|next| next.task_id == first.task_id)
        );
        assert!(
            rule.plan(
                AutomationSource::DealCreated {
                    deal_id: "deal-created-1",
                    account_id: "account-1",
                    source_version: 0,
                },
                25,
            )
            .unwrap()
            .is_none()
        );
    }

    #[test]
    fn overdue_grace_is_relative_to_original_deadline() {
        let due = 100_000_000_000;
        assert!(!overdue_threshold_reached(Some(due), 15, due));
        assert!(!overdue_threshold_reached(
            Some(due),
            15,
            due + 14_999_999_999
        ));
        assert!(overdue_threshold_reached(
            Some(due),
            15,
            due + 15_000_000_000
        ));
        assert!(overdue_threshold_reached(Some(due), 0, due));
        assert!(!overdue_threshold_reached(None, 0, due));
        assert!(!overdue_threshold_reached(Some(due), -1, due));
        assert!(!overdue_threshold_reached(Some(i64::MAX), 1, i64::MAX));
    }

    #[test]
    fn overdue_requires_open_due_original_task_and_never_self_retriggers() {
        let rule = rule(AutomationTrigger::TaskOverdue);
        let mut source = task();
        assert!(
            rule.plan(
                AutomationSource::TaskOverdue {
                    task: &source,
                    generated_by_automation: false,
                },
                9,
            )
            .unwrap()
            .is_none()
        );
        let first = rule
            .plan(
                AutomationSource::TaskOverdue {
                    task: &source,
                    generated_by_automation: false,
                },
                10,
            )
            .unwrap()
            .unwrap();
        assert!(
            rule.plan(
                AutomationSource::TaskOverdue {
                    task: &source,
                    generated_by_automation: true,
                },
                11,
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(
            source
                .complete(CompleteTask {
                    expected_version: 1,
                    occurred_at_unix_nanos: 12,
                })
                .unwrap(),
            TaskMutation::Changed
        );
        assert!(
            rule.plan(
                AutomationSource::TaskOverdue {
                    task: &source,
                    generated_by_automation: false,
                },
                20,
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(first.source_id, "task-one");
        let patch: TaskActionNode = serde_json::from_str(
            r#"{"kind":"update_task","key":"resolve","depends_on":["primary"],"target_action_key":"source-task","subject":"","priority":"urgent","clear_due":true,"due_after_seconds":null,"approval_policy":null}"#,
        )
        .unwrap();
        let effects = first
            .plan_effects(true, std::slice::from_ref(&patch))
            .unwrap();
        let mut standalone = patch.clone();
        standalone.depends_on.clear();
        let standalone_effects = first
            .plan_effects(false, std::slice::from_ref(&standalone))
            .unwrap();
        assert_eq!(standalone_effects.len(), 1);
        assert_eq!(standalone_effects[0].kind, TaskActionKind::UpdateTask);
        assert_eq!(standalone_effects[0].resource_id, effects[1].resource_id);
        assert_eq!(
            standalone_effects[0].expected_resource_version,
            effects[1].expected_resource_version
        );
        assert!(standalone_effects[0].depends_on.is_empty());
        assert!(
            first
                .plan_effects(false, std::slice::from_ref(&patch))
                .is_err()
        );
        let original = first.source_task.as_ref().unwrap();
        assert_eq!(effects[1].resource_id, *original.task_id());
        assert_eq!(effects[1].expected_resource_version, original.version());
        assert_eq!(effects[1].subject, original.subject());
        assert_eq!(effects[1].target, *original.owner());
        assert_eq!(effects[1].priority, TaskPriority::Urgent);
        assert!(effects[1].clear_due);
        assert_ne!(effects[1].task_id, effects[1].resource_id);
        // An explicitly selected Task is bound to the original owner revision,
        // not to the trigger. Every next mutation consumes its predecessor.
        let mut selected = first.clone();
        selected.source_task = None;
        let target = ExistingTaskTarget {
            task_id: original.task_id().as_str().to_owned(),
            version: original.version(),
        };
        selected
            .existing_tasks
            .insert(target.task_id.clone(), original.clone());
        let mut edit = standalone.clone();
        edit.target_action_key = None;
        edit.existing_task = Some(target.clone());
        let mut complete = edit.clone();
        complete.key = "finish".into();
        complete.kind = TaskActionKind::CompleteTask;
        complete.depends_on = vec![edit.key.clone()];
        complete.priority = None;
        complete.clear_due = false;
        let planned = selected
            .plan_effects(false, &[complete.clone(), edit.clone()])
            .unwrap();
        assert_eq!(planned.len(), 2);
        assert_eq!(planned[0].resource_id, *original.task_id());
        assert_eq!(planned[1].resource_id, *original.task_id());
        assert_eq!(planned[0].expected_resource_version, original.version());
        assert_eq!(planned[1].expected_resource_version, original.version() + 1);
        assert_eq!(planned[1].depends_on, vec![planned[0].task_id.clone()]);
        assert_eq!(planned[1].priority, TaskPriority::Urgent);
        assert_ne!(planned[0].task_id, planned[1].task_id);
        let mut reminder = complete.clone();
        reminder.key = "remind".into();
        reminder.kind = TaskActionKind::ScheduleReminder;
        reminder.depends_on = vec![complete.key.clone()];
        reminder.reminder_after_seconds = Some(60);
        assert!(ordered_task_nodes(false, &[edit.clone(), complete.clone(), reminder]).is_err());
        let mut duplicate = complete.clone();
        duplicate.key = "finish-again".into();
        duplicate.depends_on = vec![complete.key.clone()];
        assert!(ordered_task_nodes(false, &[edit.clone(), complete.clone(), duplicate]).is_err());
        let mut after = edit.clone();
        after.key = "edit-after".into();
        after.depends_on = vec![complete.key.clone()];
        assert!(ordered_task_nodes(false, &[edit.clone(), complete.clone(), after]).is_ok());
        let mut unordered = complete.clone();
        unordered.depends_on.clear();
        assert!(
            selected
                .plan_effects(false, &[edit.clone(), unordered])
                .is_err()
        );
        let mut wrong_revision = edit.clone();
        wrong_revision.existing_task.as_mut().unwrap().version += 1;
        assert!(selected.plan_effects(false, &[wrong_revision]).is_err());
        selected.existing_tasks.clear();
        assert!(selected.plan_effects(false, &[edit.clone()]).is_err());
        selected.condition_outcome = ConditionOutcome::False;
        assert!(selected.plan_effects(false, &[edit]).unwrap().is_empty());

        let mut missing_source = first.clone();
        missing_source.source_task = None;
        assert!(
            missing_source
                .plan_effects(true, std::slice::from_ref(&patch))
                .is_err()
        );
        let mut early = patch.clone();
        early.depends_on.clear();
        assert!(first.plan_effects(true, &[early]).is_err());
        let mut successor = patch.clone();
        successor.key = "after".into();
        successor.depends_on = vec!["resolve".into()];
        successor.target_action_key = None;
        assert!(first.plan_effects(true, &[patch, successor]).is_err());
        let mut revised = rule.clone();
        revised.version = 3;
        let revised_plan = revised
            .plan(
                AutomationSource::TaskOverdue {
                    task: &task(),
                    generated_by_automation: false,
                },
                15,
            )
            .unwrap()
            .unwrap();
        assert_ne!(first.idempotency_key, revised_plan.idempotency_key);
        assert_ne!(first.task_id, revised_plan.task_id);
    }

    #[test]
    fn overdue_priority_and_current_owner_use_original_task_facts() {
        let mut rule = rule(AutomationTrigger::TaskOverdue);
        let source = task();
        let predicate = |field, value: &str| ConditionPredicate {
            field,
            operator: ConditionOperator::Equal,
            text_operand: Some(value.into()),
            integer_operand: None,
            negate: false,
        };
        let conditions = |predicates| RuleConditions {
            any_of: vec![ConditionGroup {
                all_of: predicates,
                source: None,
                task_action: None,
            }],
        };
        let evaluate = |rule: &AutomationRule| {
            rule.plan(
                AutomationSource::TaskOverdue {
                    task: &source,
                    generated_by_automation: false,
                },
                10,
            )
            .unwrap()
            .unwrap()
            .condition_outcome
        };
        rule.conditions = Some(conditions(vec![
            predicate(ConditionField::SourceTaskPriority, "normal"),
            predicate(ConditionField::CurrentOwnerKind, "actor"),
            predicate(ConditionField::CurrentAssigneeId, "alice"),
        ]));
        assert_eq!(evaluate(&rule), ConditionOutcome::Matched);
        rule.conditions = Some(conditions(vec![predicate(
            ConditionField::SourceTaskPriority,
            "urgent",
        )]));
        assert_eq!(evaluate(&rule), ConditionOutcome::False);
        rule.conditions = Some(conditions(vec![predicate(
            ConditionField::CurrentTeamId,
            "team-one",
        )]));
        assert_eq!(evaluate(&rule), ConditionOutcome::Unknown);
        rule.conditions = Some(conditions(vec![predicate(
            ConditionField::PreviousAssigneeId,
            "alice",
        )]));
        assert!(rule.validate().is_err());
        rule.conditions = Some(conditions(vec![predicate(
            ConditionField::SourceTaskPriority,
            "invented",
        )]));
        assert!(rule.validate().is_err());
    }

    #[test]
    fn import_derived_conditions_use_exact_integer_rates_and_checkpoint() {
        use ConditionField as Field;
        use ConditionOperator as Op;
        use ConditionOutcome as Outcome;
        assert_eq!(import_rate_bps(1, 21), Some(476));
        assert_eq!(import_rate_bps(20, 21), Some(9523));
        assert_eq!(import_rate_bps(0, 21), Some(0));
        assert_eq!(import_rate_bps(21, 21), Some(10_000));
        assert_eq!(import_rate_bps(0, 0), None);
        assert_eq!(import_rate_bps(22, 21), None);
        let facts = ImportResultFacts {
            outcome: "cancelled",
            total_rows: 21,
            succeeded_rows: 20,
            invalid_rows: 0,
            checkpoint: 20,
        };
        for (field, operand, expected) in [
            (Field::ImportUnprocessedRows, 1, Outcome::Matched),
            (Field::ImportSuccessRateBps, 9523, Outcome::Matched),
            (Field::ImportInvalidRateBps, 0, Outcome::Matched),
            (Field::ImportSuccessRateBps, 9524, Outcome::False),
        ] {
            let item = ConditionPredicate {
                field,
                operator: Op::Equal,
                text_operand: None,
                integer_operand: Some(operand),
                negate: false,
            };
            assert!(item.validate().is_ok());
            for _ in 0..2 {
                assert_eq!(
                    item.evaluate("account-1", None, 1, Some(SourceChangeFacts::Import(facts))),
                    expected
                );
            }
            assert_eq!(item.evaluate("account-1", None, 1, None), Outcome::Unknown);
        }
    }

    #[test]
    fn scheduled_conditions_use_immutable_utc_occurrence() {
        use ConditionField as Field;
        use ConditionOperator as Op;
        use ConditionOutcome as Outcome;
        // 1970-01-04 23:59:59.999 UTC (Sunday), followed by Monday midnight.
        for (millis, weekday, hour) in [(345_599_999, 7, 23), (345_600_000, 1, 0)] {
            for (field, operand) in [
                (Field::ScheduleUtcWeekday, weekday),
                (Field::ScheduleUtcHour, hour),
            ] {
                let predicate = ConditionPredicate {
                    field,
                    operator: Op::Equal,
                    text_operand: None,
                    integer_operand: Some(operand),
                    negate: false,
                };
                assert!(predicate.validate().is_ok());
                assert_eq!(
                    predicate.evaluate(
                        "account-1",
                        None,
                        1,
                        Some(SourceChangeFacts::Schedule(millis, None))
                    ),
                    Outcome::Matched
                );
                assert_eq!(
                    predicate.evaluate("account-1", None, 1, None),
                    Outcome::Unknown
                );
                let mut opposite = predicate.clone();
                opposite.operator = Op::NotEqual;
                assert_eq!(
                    opposite.evaluate(
                        "account-1",
                        None,
                        1,
                        Some(SourceChangeFacts::Schedule(millis, None))
                    ),
                    Outcome::False
                );
                let mut rule = rule(AutomationTrigger::ScheduleDue);
                rule.conditions = Some(RuleConditions {
                    any_of: vec![ConditionGroup {
                        all_of: vec![predicate],
                        source: None,
                        task_action: None,
                    }],
                });
                let plan = rule
                    .plan(
                        AutomationSource::ScheduleDue {
                            occurrence_id: "schedule-1",
                            account_id: "account-1",
                            occurrence_millis: millis,
                            local: None,
                        },
                        (millis + 86_400_000) * 1_000_000,
                    )
                    .unwrap()
                    .unwrap();
                assert_eq!(plan.condition_outcome, Outcome::Matched);
                rule.trigger = AutomationTrigger::DealCreated;
                assert!(rule.validate().is_err());
            }
        }
        for (field, operand) in [(Field::ScheduleUtcWeekday, 0), (Field::ScheduleUtcHour, 24)] {
            assert!(
                ConditionPredicate {
                    field,
                    operator: Op::Equal,
                    text_operand: None,
                    integer_operand: Some(operand),
                    negate: false,
                }
                .validate()
                .is_err()
            );
        }
    }

    #[test]
    fn local_schedule_conditions_distinguish_civil_and_utc_facts() {
        use ConditionField as Field;
        use ConditionOperator as Op;
        use ConditionOutcome as Outcome;
        // Sunday 23:00 UTC is already Monday 08:00 in Tokyo.
        let millis = 342_000_000;
        let local = ScheduleLocalFacts {
            weekday: 1,
            hour: 8,
        };
        for (field, operand) in [
            (Field::ScheduleLocalWeekday, 1),
            (Field::ScheduleLocalHour, 8),
            (Field::ScheduleUtcWeekday, 7),
            (Field::ScheduleUtcHour, 23),
        ] {
            let predicate = ConditionPredicate {
                field,
                operator: Op::Equal,
                text_operand: None,
                integer_operand: Some(operand),
                negate: false,
            };
            assert!(predicate.validate().is_ok());
            assert_eq!(
                predicate.evaluate(
                    "account-1",
                    None,
                    1,
                    Some(SourceChangeFacts::Schedule(millis, Some(local)))
                ),
                Outcome::Matched
            );
            if matches!(
                field,
                Field::ScheduleLocalWeekday | Field::ScheduleLocalHour
            ) {
                assert_eq!(
                    predicate.evaluate(
                        "account-1",
                        None,
                        1,
                        Some(SourceChangeFacts::Schedule(millis, None))
                    ),
                    Outcome::Unknown
                );
            }
        }
    }

    #[test]
    fn task_reminder_condition_preserves_known_false_and_unknown() {
        use ConditionOperator as Op;
        use ConditionOutcome as Outcome;
        let task = task();
        let mut snapshot = task.snapshot();
        snapshot.reminder_at_unix_nanos = Some(5);
        let with_reminder = Task::rehydrate(snapshot).unwrap();
        let mut predicate = ConditionPredicate {
            field: ConditionField::SourceTaskHasReminder,
            operator: Op::IsFalse,
            text_operand: None,
            integer_operand: None,
            negate: false,
        };
        assert!(predicate.validate().is_ok());
        let evaluate = |predicate: &ConditionPredicate, source| {
            predicate.evaluate("account-1", None, 1, source)
        };
        assert_eq!(
            evaluate(&predicate, Some(SourceChangeFacts::Overdue(&task))),
            Outcome::Matched
        );
        assert_eq!(evaluate(&predicate, None), Outcome::Unknown);
        assert_eq!(
            evaluate(&predicate, Some(SourceChangeFacts::Overdue(&with_reminder))),
            Outcome::False
        );
        predicate.operator = Op::IsTrue;
        assert_eq!(
            evaluate(&predicate, Some(SourceChangeFacts::Overdue(&with_reminder))),
            Outcome::Matched
        );
        predicate.negate = true;
        assert_eq!(evaluate(&predicate, None), Outcome::Unknown);
        predicate.integer_operand = Some(1);
        assert!(predicate.validate().is_err());
    }

    #[test]
    fn task_description_distinguishes_absence_empty_and_unicode() {
        use ConditionOperator as Op;
        use ConditionOutcome as Outcome;
        let absent = task();
        let mut snapshot = absent.snapshot();
        snapshot.description = Some(String::new());
        let empty = Task::rehydrate(snapshot.clone()).unwrap();
        snapshot.description = Some("ż😀".into());
        let text = Task::rehydrate(snapshot).unwrap();
        let evaluate = |source, operator, integer_operand, negate| {
            let predicate = ConditionPredicate {
                field: ConditionField::SourceTaskDescriptionLength,
                operator,
                text_operand: None,
                integer_operand,
                negate,
            };
            assert!(predicate.validate().is_ok());
            predicate.evaluate("account-1", None, 1, source)
        };
        let absent = Some(SourceChangeFacts::Overdue(&absent));
        let empty = Some(SourceChangeFacts::Overdue(&empty));
        let text = Some(SourceChangeFacts::Overdue(&text));
        assert_eq!(
            evaluate(absent, Op::Equal, Some(0), false),
            Outcome::Unknown
        );
        assert_eq!(evaluate(absent, Op::Equal, Some(0), true), Outcome::Unknown);
        assert_eq!(evaluate(empty, Op::Equal, Some(0), false), Outcome::Matched);
        assert_eq!(evaluate(text, Op::Equal, Some(2), false), Outcome::Matched);
        assert_eq!(evaluate(text, Op::Equal, Some(0), false), Outcome::False);
        assert_eq!(
            evaluate(absent, Op::IsMissing, None, false),
            Outcome::Matched
        );
        assert_eq!(evaluate(empty, Op::IsMissing, None, false), Outcome::False);
        assert_eq!(
            evaluate(empty, Op::IsPresent, None, false),
            Outcome::Matched
        );
        assert_eq!(evaluate(None, Op::IsMissing, None, false), Outcome::Unknown);
        for operand in [-1, 16_385] {
            let predicate = ConditionPredicate {
                field: ConditionField::SourceTaskDescriptionLength,
                operator: Op::Equal,
                text_operand: None,
                integer_operand: Some(operand),
                negate: false,
            };
            assert!(predicate.validate().is_err());
        }
    }

    #[test]
    fn health_score_delta_is_signed_bounded_and_reproducible() {
        let predicate = |value| ConditionPredicate {
            field: ConditionField::HealthScoreDelta,
            operator: ConditionOperator::AtMost,
            text_operand: None,
            integer_operand: Some(value),
            negate: false,
        };
        for value in [-100, 0, 100] {
            assert!(predicate(value).validate().is_ok());
        }
        for value in [-101, 101] {
            assert!(predicate(value).validate().is_err());
        }
        let item = predicate(-12);
        for (current_score, expected) in [
            (53, ConditionOutcome::Matched),
            (54, ConditionOutcome::False),
            (77, ConditionOutcome::False),
        ] {
            let facts = SourceChangeFacts::Health(HealthChangeFacts {
                previous_band: "watch",
                current_band: "at_risk",
                previous_score: 65,
                current_score,
            });
            for _ in 0..2 {
                assert_eq!(item.evaluate("account-1", None, 1, Some(facts)), expected);
            }
        }
        assert_eq!(
            item.evaluate("account-1", None, 1, None),
            ConditionOutcome::Unknown
        );
    }

    #[test]
    fn presence_conditions_require_known_absence_and_preserve_unknown() {
        use ConditionField as Field;
        use ConditionOperator as Op;
        use ConditionOutcome as Outcome;
        let predicate = |field, operator, negate| ConditionPredicate {
            field,
            operator,
            text_operand: None,
            integer_operand: None,
            negate,
        };
        let facts = AssignmentChangeFacts {
            previous: Some("actor"),
            current: Some("team"),
            previous_assignee: Some("alice"),
            current_assignee: None,
            previous_team: None,
            current_team: Some("team-one"),
        };
        let evaluate = |field, operator, negate, change| {
            let item = predicate(field, operator, negate);
            item.validate().unwrap();
            item.evaluate("account-1", None, 2, change)
        };
        let change = Some(SourceChangeFacts::TaskOwner(facts));
        assert_eq!(
            evaluate(Field::CurrentAssigneeId, Op::IsMissing, false, change),
            Outcome::Matched
        );
        assert_eq!(
            evaluate(Field::PreviousTeamId, Op::IsPresent, false, change),
            Outcome::False
        );
        assert_eq!(
            evaluate(Field::CurrentTeamId, Op::IsPresent, false, change),
            Outcome::Matched
        );
        let incomplete = Some(SourceChangeFacts::TaskOwner(AssignmentChangeFacts {
            current_team: None,
            ..facts
        }));
        assert_eq!(
            evaluate(Field::CurrentTeamId, Op::IsMissing, true, incomplete),
            Outcome::Unknown
        );
        let contradictory = Some(SourceChangeFacts::TaskOwner(AssignmentChangeFacts {
            current_assignee: Some("alice"),
            ..facts
        }));
        assert_eq!(
            evaluate(
                Field::CurrentAssigneeId,
                Op::IsPresent,
                false,
                contradictory
            ),
            Outcome::Unknown
        );
        let case = Some(SourceChangeFacts::CaseQueue(facts));
        assert_eq!(
            evaluate(Field::CurrentAssigneeId, Op::IsMissing, false, case),
            Outcome::Unknown
        );
        let call = interaction();
        assert_eq!(
            evaluate(
                Field::TelegramDirection,
                Op::IsMissing,
                false,
                Some(SourceChangeFacts::Interaction(&call))
            ),
            Outcome::Matched
        );
        let telegram = Interaction::telegram(
            "telegram-presence".into(),
            "account-1".into(),
            crate::interactions::TelegramInteractionSource {
                conversation_id: "conversation-1".into(),
                message_id: "message-1".into(),
                provider_sender_id: 42,
                inbound: true,
            },
            None,
            10,
            20,
        )
        .unwrap();
        assert_eq!(
            evaluate(
                Field::TelegramDirection,
                Op::IsPresent,
                false,
                Some(SourceChangeFacts::Interaction(&telegram))
            ),
            Outcome::Matched
        );
        let overdue = task();
        assert_eq!(
            evaluate(
                Field::CurrentTeamId,
                Op::IsMissing,
                false,
                Some(SourceChangeFacts::Overdue(&overdue))
            ),
            Outcome::Matched
        );
        assert!(
            ConditionPredicate {
                text_operand: Some("alice".into()),
                ..predicate(Field::CurrentAssigneeId, Op::IsMissing, false)
            }
            .validate()
            .is_err()
        );
    }

    #[test]
    fn linked_deal_condition_uses_only_resolved_owner_status() {
        let source = interaction();
        let mut rule = rule(AutomationTrigger::InteractionCreated);
        rule.conditions = Some(RuleConditions {
            any_of: vec![ConditionGroup {
                all_of: vec![ConditionPredicate {
                    field: ConditionField::RelatedDealStatus,
                    operator: ConditionOperator::NotEqual,
                    text_operand: Some("lost".into()),
                    integer_operand: None,
                    negate: false,
                }],
                source: None,
                task_action: None,
            }],
        });
        for (status, expected) in [
            (Some(RelatedDealStatus::Open), ConditionOutcome::Matched),
            (Some(RelatedDealStatus::Won), ConditionOutcome::Matched),
            (Some(RelatedDealStatus::Lost), ConditionOutcome::False),
            (None, ConditionOutcome::Unknown),
        ] {
            let plan = rule
                .plan_with_related_deal(AutomationSource::InteractionCreated(&source), 20, status)
                .unwrap()
                .unwrap();
            assert_eq!(plan.condition_outcome, expected);
            assert_eq!(plan.condition_evidence, vec![vec![expected]]);
        }
        let mut unlinked = source.clone();
        unlinked.deal_id = None;
        let plan = rule
            .plan_with_related_deal(
                AutomationSource::InteractionCreated(&unlinked),
                20,
                Some(RelatedDealStatus::Open),
            )
            .unwrap()
            .unwrap();
        assert_eq!(plan.condition_outcome, ConditionOutcome::Unknown);
    }

    #[test]
    fn disabled_wrong_trigger_and_invalid_rule_fail_closed() {
        let mut rule = rule(AutomationTrigger::InteractionCreated);
        let source = interaction();
        rule.enabled = false;
        assert!(
            rule.plan(AutomationSource::InteractionCreated(&source), 20)
                .unwrap()
                .is_none()
        );
        rule.enabled = true;
        rule.version = 0;
        assert_eq!(
            rule.plan(AutomationSource::InteractionCreated(&source), 20)
                .unwrap_err()
                .code,
            "ACTIVITIES_AUTOMATION_RULE_INVALID"
        );
        rule.version = 1;
        rule.due_after_seconds = Some(-1);
        assert!(rule.validate().is_err());
        rule.due_after_seconds = Some(0);
        assert!(
            rule.plan(
                AutomationSource::TaskOverdue {
                    task: &task(),
                    generated_by_automation: false,
                },
                20
            )
            .unwrap()
            .is_none()
        );
    }

    #[test]
    fn typed_conditions_distinguish_unknown_false_and_boolean_groups() {
        let text = |field, operator, value: &str, negate| ConditionPredicate {
            field,
            operator,
            text_operand: Some(value.into()),
            integer_operand: None,
            negate,
        };
        let account = text(
            ConditionField::AccountId,
            ConditionOperator::Equal,
            "account-1",
            false,
        );
        let missing_deal = text(
            ConditionField::DealId,
            ConditionOperator::Equal,
            "deal-1",
            true,
        );
        let version = ConditionPredicate {
            field: ConditionField::SourceVersion,
            operator: ConditionOperator::AtLeast,
            text_operand: None,
            integer_operand: Some(2),
            negate: false,
        };
        let mut conditions = RuleConditions {
            any_of: vec![ConditionGroup {
                source: None,
                task_action: None,
                all_of: vec![account.clone(), missing_deal.clone()],
            }],
        };
        assert!(conditions.validate().is_ok());
        assert_eq!(
            conditions.evaluate("account-1", None, 1, None).0,
            ConditionOutcome::Unknown
        );
        assert_eq!(
            conditions.evaluate("account-2", None, 1, None).0,
            ConditionOutcome::False
        );
        conditions.any_of.push(ConditionGroup {
            source: None,
            task_action: None,
            all_of: vec![account, version],
        });
        assert_eq!(
            conditions.evaluate("account-1", None, 2, None).0,
            ConditionOutcome::Matched
        );
        let invalid = ConditionPredicate {
            field: ConditionField::SourceVersion,
            ..missing_deal
        };
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn health_threshold_uses_typed_before_and_after_facts() {
        let mut rule = rule(AutomationTrigger::HealthThresholdCrossed);
        rule.conditions = Some(RuleConditions {
            any_of: vec![ConditionGroup {
                source: None,
                task_action: None,
                all_of: vec![
                    ConditionPredicate {
                        field: ConditionField::PreviousHealthScore,
                        operator: ConditionOperator::AtLeast,
                        integer_operand: Some(60),
                        text_operand: None,
                        negate: false,
                    },
                    ConditionPredicate {
                        field: ConditionField::CurrentHealthBand,
                        operator: ConditionOperator::Equal,
                        integer_operand: None,
                        text_operand: Some("at_risk".into()),
                        negate: false,
                    },
                ],
            }],
        });
        let source = AutomationSource::HealthThresholdCrossed {
            snapshot_id: "snapshot-2",
            account_id: "account-1",
            source_version: 1,
            facts: HealthChangeFacts {
                previous_band: "watch",
                current_band: "at_risk",
                previous_score: 67,
                current_score: 55,
            },
        };
        let planned = rule.plan(source, 100).unwrap().unwrap();
        assert_eq!(planned.condition_outcome, ConditionOutcome::Matched);
        assert_eq!(planned.source_id, "snapshot-2");
        assert_eq!(planned.deal_id, None);
        rule.trigger = AutomationTrigger::DealCreated;
        assert!(rule.validate().is_err());
    }

    #[test]
    fn health_threshold_rejects_unknown_or_non_crossing_facts() {
        let rule = rule(AutomationTrigger::HealthThresholdCrossed);
        for facts in [
            HealthChangeFacts {
                previous_band: "unknown",
                current_band: "at_risk",
                previous_score: 70,
                current_score: 55,
            },
            HealthChangeFacts {
                previous_band: "watch",
                current_band: "watch",
                previous_score: 63,
                current_score: 65,
            },
            HealthChangeFacts {
                previous_band: "watch",
                current_band: "healthy",
                previous_score: 63,
                current_score: 101,
            },
            HealthChangeFacts {
                previous_band: "watch",
                current_band: "at_risk",
                previous_score: 55,
                current_score: 55,
            },
        ] {
            assert!(
                rule.plan(
                    AutomationSource::HealthThresholdCrossed {
                        snapshot_id: "snapshot-invalid",
                        account_id: "account-1",
                        source_version: 1,
                        facts,
                    },
                    100,
                )
                .is_err()
            );
        }
    }

    #[test]
    fn task_assignment_identity_is_versioned_and_never_treated_as_overdue() {
        let rule = rule(AutomationTrigger::TaskAssignmentChanged);
        let plan = |source_version| {
            rule.plan(
                AutomationSource::TaskAssignmentChanged {
                    task_id: "task-1",
                    account_id: "account-1",
                    source_version,
                    facts: AssignmentChangeFacts {
                        previous: Some("actor"),
                        current: Some("team"),
                        previous_assignee: None,
                        current_assignee: None,
                        previous_team: None,
                        current_team: None,
                    },
                },
                100,
            )
            .unwrap()
        };
        assert!(plan(1).is_none());
        let first = plan(2).unwrap();
        assert_eq!(first, plan(2).unwrap());
        assert_ne!(first.task_id, plan(3).unwrap().task_id);
        assert!(first.source_id.starts_with("task-assignment-event-"));
        assert_eq!(first.account_id, "account-1");
    }

    #[test]
    fn case_assignment_identity_is_revision_scoped_and_account_bound() {
        let rule = rule(AutomationTrigger::CaseAssignmentChanged);
        let plan = |source_version| {
            rule.plan(
                AutomationSource::CaseAssignmentChanged {
                    case_id: "case-1",
                    account_id: "account-1",
                    source_version,
                    facts: AssignmentChangeFacts {
                        previous: Some("queue-1"),
                        current: Some("queue-2"),
                        previous_assignee: None,
                        current_assignee: None,
                        previous_team: None,
                        current_team: None,
                    },
                },
                100,
            )
            .unwrap()
        };
        assert!(plan(1).is_none());
        let first = plan(2).unwrap();
        assert_eq!(first, plan(2).unwrap());
        assert_ne!(first.task_id, plan(3).unwrap().task_id);
        assert_eq!(first.account_id, "account-1");
        assert_eq!(first.deal_id, None);
        assert!(first.source_id.starts_with("case-assignment-event-"));
    }

    #[test]
    fn queue_transition_requires_known_original_facts() {
        let mut rule = rule(AutomationTrigger::CaseAssignmentChanged);
        rule.conditions = Some(RuleConditions {
            any_of: vec![ConditionGroup {
                source: None,
                task_action: None,
                all_of: vec![ConditionPredicate {
                    field: ConditionField::PreviousQueueId,
                    operator: ConditionOperator::Equal,
                    text_operand: Some("queue-1".into()),
                    integer_operand: None,
                    negate: true,
                }],
            }],
        });
        let plan = rule
            .plan(
                AutomationSource::CaseAssignmentChanged {
                    case_id: "case-1",
                    account_id: "account-1",
                    source_version: 2,
                    facts: AssignmentChangeFacts {
                        previous: None,
                        current: Some("queue-2"),
                        previous_assignee: None,
                        current_assignee: None,
                        previous_team: None,
                        current_team: None,
                    },
                },
                100,
            )
            .unwrap()
            .unwrap();
        assert_eq!(plan.condition_outcome, ConditionOutcome::Unknown);
        rule.trigger = AutomationTrigger::TaskAssignmentChanged;
        assert!(rule.validate().is_err());
    }

    #[test]
    fn deal_change_uses_frozen_transition_and_distinct_event_identity() {
        let mut rule = rule(AutomationTrigger::DealChanged);
        rule.conditions = Some(RuleConditions {
            any_of: vec![ConditionGroup {
                source: None,
                task_action: None,
                all_of: vec![
                    ConditionPredicate {
                        field: ConditionField::PreviousStageId,
                        operator: ConditionOperator::Equal,
                        text_operand: Some("lead".into()),
                        integer_operand: None,
                        negate: false,
                    },
                    ConditionPredicate {
                        field: ConditionField::CurrentStageId,
                        operator: ConditionOperator::Equal,
                        text_operand: Some("qualified".into()),
                        integer_operand: None,
                        negate: false,
                    },
                ],
            }],
        });
        let plan = |source_version, previous_stage_id, stage_id| {
            rule.plan(
                AutomationSource::DealChanged {
                    deal_id: "deal-1",
                    account_id: "account-1",
                    source_version,
                    facts: DealChangeFacts {
                        action: "moved",
                        previous_stage_id,
                        stage_id,
                        previous_status: Some("open"),
                        status: "open",
                    },
                },
                100,
            )
            .unwrap()
            .unwrap()
        };
        let first = plan(2, Some("lead"), "qualified");
        assert_eq!(first.condition_outcome, ConditionOutcome::Matched);
        assert_eq!(first, plan(2, Some("lead"), "qualified"));
        assert_ne!(first.task_id, plan(4, Some("lead"), "qualified").task_id);
        assert_eq!(
            plan(3, Some("qualified"), "lead").condition_outcome,
            ConditionOutcome::False
        );
        assert_eq!(
            plan(5, None, "qualified").condition_outcome,
            ConditionOutcome::Unknown
        );
    }

    #[test]
    fn deadline_overflow_is_rejected_at_first_effect_attempt() {
        let rule = rule(AutomationTrigger::InteractionCreated);
        let plan = rule
            .plan(
                AutomationSource::InteractionCreated(&interaction()),
                i64::MAX,
            )
            .unwrap()
            .unwrap();
        let seconds = plan.due_after_seconds.unwrap();
        assert_eq!(seconds, 3_600);
        assert_eq!(
            deadline_from_attempt(i64::MAX, seconds).unwrap_err().code,
            "ACTIVITIES_AUTOMATION_TIME_OVERFLOW"
        );
        assert_eq!(
            deadline_from_attempt(i64::MAX / 1_000_000, seconds)
                .unwrap_err()
                .code,
            "ACTIVITIES_AUTOMATION_TIME_OVERFLOW"
        );
        assert_eq!(
            deadline_from_attempt(0, seconds).unwrap_err().code,
            "ACTIVITIES_AUTOMATION_TIME_INVALID"
        );
        assert_eq!(
            deadline_from_attempt(1_000, seconds).unwrap(),
            3_601_000_000_000
        );
    }
}
