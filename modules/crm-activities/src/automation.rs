//! Activities-owned typed planning for the first bounded automation use cases.
//! This pure domain module never executes a Task or grants authority: the
//! existing Access policy, Task owner and D1 receipt must authorize/commit it.
//! No UI/client rule interpreter, generic JSON workflow or second Task owner.
use crate::domain::{Task, TaskOwner, TaskPriority, TaskStatus};
use crate::interactions::Interaction;
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AutomationTrigger {
    InteractionCreated,
    TaskOverdue,
    DealCreated,
}

impl AutomationTrigger {
    const fn code(self) -> &'static str {
        match self {
            Self::InteractionCreated => "interaction_created",
            Self::TaskOverdue => "task_overdue",
            Self::DealCreated => "deal_created",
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
}

/// OR of AND groups, with explicit NOT on each predicate. No executable
/// expressions, SQL, external facts or arbitrary action identifiers.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RuleConditions {
    pub any_of: Vec<ConditionGroup>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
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

impl ConditionPredicate {
    fn validate(&self) -> Result<(), SdkError> {
        use ConditionField as Field;
        use ConditionOperator as Op;
        let compatible = match (self.field, self.operator) {
            (Field::AccountId | Field::DealId, Op::Equal | Op::NotEqual) => {
                self.integer_operand.is_none()
                    && self.text_operand.as_ref().is_some_and(|value| {
                        value.trim() == value && RecordId::try_new(value.clone()).is_ok()
                    })
            }
            (Field::DealId, Op::IsMissing | Op::IsPresent) => {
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

    fn evaluate(&self, account_id: &str, deal_id: Option<&str>, version: i64) -> ConditionOutcome {
        use ConditionField as Field;
        use ConditionOperator as Op;
        let result = match (self.field, self.operator) {
            (Field::DealId, Op::IsMissing) => Some(deal_id.is_none()),
            (Field::DealId, Op::IsPresent) => Some(deal_id.is_some()),
            (Field::AccountId | Field::DealId, operator) => {
                let fact = if self.field == Field::AccountId {
                    Some(account_id)
                } else {
                    deal_id
                };
                fact.zip(self.text_operand.as_deref())
                    .and_then(|(actual, expected)| match operator {
                        Op::Equal => Some(actual == expected),
                        Op::NotEqual => Some(actual != expected),
                        _ => None,
                    })
            }
            (Field::SourceVersion, operator) => {
                self.integer_operand.and_then(|expected| match operator {
                    Op::Equal => Some(version == expected),
                    Op::NotEqual => Some(version != expected),
                    Op::AtLeast => Some(version >= expected),
                    Op::AtMost => Some(version <= expected),
                    _ => None,
                })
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
            for predicate in &group.all_of {
                predicate.validate()?;
            }
        }
        Ok(())
    }

    fn evaluate(&self, account: &str, deal: Option<&str>, version: i64) -> ConditionOutcome {
        let mut unknown = false;
        for group in &self.any_of {
            let mut group_unknown = false;
            let mut group_false = false;
            for predicate in &group.all_of {
                match predicate.evaluate(account, deal, version) {
                    ConditionOutcome::Matched => {}
                    ConditionOutcome::False => {
                        group_false = true;
                        break;
                    }
                    ConditionOutcome::Unknown => group_unknown = true,
                }
            }
            if !group_false {
                if !group_unknown {
                    return ConditionOutcome::Matched;
                }
                unknown = true;
            }
        }
        if unknown {
            ConditionOutcome::Unknown
        } else {
            ConditionOutcome::False
        }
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
    TaskOverdue {
        task: &'a Task,
        generated_by_automation: bool,
    },
    DealCreated {
        deal_id: &'a str,
        account_id: &'a str,
        source_version: i64,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlannedAutomationTask {
    pub task_id: RecordId,
    pub idempotency_key: String,
    pub source_id: String,
    pub source_version: i64,
    pub account_id: String,
    pub deal_id: Option<String>,
    pub subject: String,
    pub target: TaskOwner,
    pub priority: TaskPriority,
    pub due_at_unix_nanos: Option<i64>,
    pub condition_outcome: ConditionOutcome,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Activities automation",
    )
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
        }
        Ok(())
    }

    /// Pure planning, not permission evaluation or execution.
    /// A Task is never eligible when its trusted persisted run provenance
    /// says it was created by automation, so timer rules cannot self-loop.
    pub fn plan(
        &self,
        source: AutomationSource<'_>,
        now_nanos: i64,
    ) -> Result<Option<PlannedAutomationTask>, SdkError> {
        self.validate()?;
        if now_nanos < 0 {
            return Err(invalid("ACTIVITIES_AUTOMATION_TIME_INVALID"));
        }
        if !self.enabled {
            return Ok(None);
        }
        let (kind, source_id, source_version, account_id, deal_id) = match source {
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
                )
            }
        };
        // Length-delimited serialization prevents ambiguous concatenated IDs.
        // A published rule version is part of source identity: each revision
        // can consume a source once, while retries of that exact revision stay idempotent.
        let identity =
            serde_json::to_vec(&(self.rule_id.as_str(), self.version, kind.code(), source_id))
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?;
        let digest = format!("{:x}", Sha256::digest(identity));
        let due_at_unix_nanos = self
            .due_after_seconds
            .map(|seconds| {
                seconds
                    .checked_mul(1_000_000_000)
                    .and_then(|delta| now_nanos.checked_add(delta))
                    .ok_or_else(|| invalid("ACTIVITIES_AUTOMATION_TIME_OVERFLOW"))
            })
            .transpose()?;
        let condition_outcome = self
            .conditions
            .as_ref()
            .map_or(ConditionOutcome::Matched, |conditions| {
                conditions.evaluate(&account_id, deal_id.as_deref(), source_version)
            });
        Ok(Some(PlannedAutomationTask {
            task_id: RecordId::try_new(format!("automation-{digest}"))
                .map_err(|_| invalid("ACTIVITIES_AUTOMATION_IDENTITY_INVALID"))?,
            idempotency_key: format!("automation-{digest}"),
            source_id: source_id.to_owned(),
            source_version,
            account_id,
            deal_id,
            subject: self.task_subject.clone(),
            target: self.target.clone(),
            priority: self.priority,
            due_at_unix_nanos,
            condition_outcome,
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
        assert_eq!(plan.due_at_unix_nanos, Some(3_600_000_000_020));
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
                all_of: vec![account.clone(), missing_deal.clone()],
            }],
        };
        assert!(conditions.validate().is_ok());
        assert_eq!(
            conditions.evaluate("account-1", None, 1),
            ConditionOutcome::Unknown
        );
        assert_eq!(
            conditions.evaluate("account-2", None, 1),
            ConditionOutcome::False
        );
        conditions.any_of.push(ConditionGroup {
            all_of: vec![account, version],
        });
        assert_eq!(
            conditions.evaluate("account-1", None, 2),
            ConditionOutcome::Matched
        );
        let invalid = ConditionPredicate {
            field: ConditionField::SourceVersion,
            ..missing_deal
        };
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn deadline_overflow_is_rejected_without_partial_intent() {
        let rule = rule(AutomationTrigger::InteractionCreated);
        assert_eq!(
            rule.plan(
                AutomationSource::InteractionCreated(&interaction()),
                i64::MAX
            )
            .unwrap_err()
            .code,
            "ACTIVITIES_AUTOMATION_TIME_OVERFLOW"
        );
    }
}
