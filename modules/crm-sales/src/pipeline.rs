//! Canonical sales pipeline aggregate. No HTML/SQL-specific rules live here.
use crate::{Deal, PipelineId, ReasonCode, StageId, StageTransitionPolicy};
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PipelineStage {
    pub stage_id: String,
    pub name: String,
    pub ordinal: u16,
    pub probability_basis_points: u16,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<StageRules>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SalesPipeline {
    pub pipeline_id: String,
    pub name: String,
    pub version: i64,
    pub archived: bool,
    pub stages: Vec<PipelineStage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloned_from: Option<PipelineRevision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PipelineRevision {
    pub pipeline_id: String,
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageMigrationMapping {
    pub source_stage_id: String,
    pub target_stage_id: String,
    pub reason_code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PipelineStageInput {
    pub stage_id: String,
    pub name: String,
    pub probability_basis_points: u16,
    pub archived: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<StageRules>,
}

/// Typed criteria on existing Deal facts. Absence of a rule imposes no new condition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageCriteria {
    pub require_amount: bool,
    pub require_primary_contact: bool,
    pub require_expected_close_date: bool,
    pub admin_only: bool,
}

impl StageCriteria {
    pub fn check(&self, deal: &Deal, admin: bool) -> Result<(), SdkError> {
        if self.admin_only && !admin {
            return Err(SdkError::new(
                "SALES_STAGE_ADMIN_REQUIRED",
                ErrorCategory::Authorization,
                false,
                "This stage requires an administrator.",
            ));
        }
        let missing = if self.require_amount && deal.amount().is_none() {
            Some("SALES_STAGE_AMOUNT_REQUIRED")
        } else if self.require_primary_contact && deal.primary_contact().is_none() {
            Some("SALES_STAGE_CONTACT_REQUIRED")
        } else if self.require_expected_close_date && deal.expected_close_date().is_none() {
            Some("SALES_STAGE_CLOSE_DATE_REQUIRED")
        } else {
            None
        };
        match missing {
            Some(code) => Err(SdkError::new(
                code,
                ErrorCategory::Conflict,
                false,
                "Complete the required deal field before changing stage.",
            )),
            None => Ok(()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageRules {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<StageCriteria>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit: Option<StageCriteria>,
    /// Unset preserves the original permission to skip forward.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_skip: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_regression: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_skip_reason: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_duration_seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sla_duration_seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exit_checklist: Vec<StageChecklistItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageChecklistItem {
    pub item_id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageChecklistCompletion {
    pub catalog_version: i64,
    pub completed_item_ids: Vec<String>,
}

/// The server snapshots the exact labels/IDs; callers attest only the IDs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageChecklistEvidence {
    pub catalog_version: i64,
    pub items: Vec<StageChecklistItem>,
}

/// Derived read evidence, not a second mutable timer. The entry instant is
/// supplied by the existing immutable Sales lifecycle event stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageTiming {
    pub elapsed_seconds: Option<u64>,
    pub target_due_at: Option<i64>,
    pub sla_due_at: Option<i64>,
    pub target_exceeded: bool,
    pub sla_breached: bool,
}

/// Bounded, read-only recommendation from the original stage clock.
/// It is not a transition permission or a new risk score.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StageRecommendation {
    ReviewTargetDelay,
    ReviewSlaBreach,
}

impl StageTiming {
    pub fn recommendation(&self) -> Option<StageRecommendation> {
        if self.elapsed_seconds.is_none() {
            return None;
        }
        if self.sla_breached {
            Some(StageRecommendation::ReviewSlaBreach)
        } else if self.target_exceeded {
            Some(StageRecommendation::ReviewTargetDelay)
        } else {
            None
        }
    }
}

impl StageRules {
    fn validate_checklist(&self) -> Result<(), SdkError> {
        let mut ids = BTreeSet::new();
        if self.exit_checklist.iter().any(|item| {
            !identifier(&item.item_id) || !title(&item.label) || !ids.insert(&item.item_id)
        }) {
            return Err(invalid("SALES_STAGE_CHECKLIST_INVALID"));
        }
        Ok(())
    }

    fn validate_timing(&self) -> Result<(), SdkError> {
        if self.target_duration_seconds == Some(0)
            || self.sla_duration_seconds == Some(0)
            || matches!(
                (self.target_duration_seconds, self.sla_duration_seconds),
                (Some(target), Some(sla)) if target > sla
            )
        {
            return Err(invalid("SALES_STAGE_DURATION_INVALID"));
        }
        Ok(())
    }

    pub fn timing(&self, entered: Option<i64>, as_of: i64) -> Result<StageTiming, SdkError> {
        self.validate_timing()?;
        let mut result = StageTiming {
            elapsed_seconds: None,
            target_due_at: None,
            sla_due_at: None,
            target_exceeded: false,
            sla_breached: false,
        };
        let Some(entered) = entered else {
            return Ok(result);
        };
        let elapsed = as_of
            .checked_sub(entered)
            .filter(|elapsed| *elapsed >= 0)
            .ok_or_else(|| invalid("SALES_STAGE_CLOCK_INVALID"))?;
        let deadline = |duration: Option<u32>| {
            duration
                .map(|seconds| {
                    entered
                        .checked_add(i64::from(seconds) * 1_000_000_000)
                        .ok_or_else(|| invalid("SALES_STAGE_DEADLINE_OVERFLOW"))
                })
                .transpose()
        };
        result.elapsed_seconds = Some((elapsed / 1_000_000_000) as u64);
        result.target_due_at = deadline(self.target_duration_seconds)?;
        result.sla_due_at = deadline(self.sla_duration_seconds)?;
        result.target_exceeded = result.target_due_at.is_some_and(|due| as_of > due);
        result.sla_breached = result.sla_due_at.is_some_and(|due| as_of > due);
        Ok(result)
    }
}

impl PipelineStage {
    pub fn check_exit_checklist(
        &self,
        catalog_version: i64,
        completion: Option<&StageChecklistCompletion>,
    ) -> Result<Option<StageChecklistEvidence>, SdkError> {
        let items = self
            .rules
            .as_ref()
            .map_or(&[][..], |rules| rules.exit_checklist.as_slice());
        if items.is_empty() {
            if completion.is_some() {
                return Err(invalid("SALES_STAGE_CHECKLIST_NOT_CONFIGURED"));
            }
            return Ok(None);
        }
        let completion = completion.ok_or_else(|| conflict("SALES_STAGE_CHECKLIST_INCOMPLETE"))?;
        if completion.catalog_version != catalog_version {
            return Err(conflict("SALES_STAGE_CHECKLIST_CATALOG_STALE"));
        }
        let expected: BTreeSet<&str> = items.iter().map(|item| item.item_id.as_str()).collect();
        let actual: BTreeSet<&str> = completion
            .completed_item_ids
            .iter()
            .map(String::as_str)
            .collect();
        if actual.len() != completion.completed_item_ids.len() || !actual.is_subset(&expected) {
            return Err(invalid("SALES_STAGE_CHECKLIST_ITEM_INVALID"));
        }
        if actual != expected {
            return Err(conflict("SALES_STAGE_CHECKLIST_INCOMPLETE"));
        }
        Ok(Some(StageChecklistEvidence {
            catalog_version,
            items: items.to_vec(),
        }))
    }

    pub fn check_entry(&self, deal: &Deal, admin: bool) -> Result<(), SdkError> {
        self.rules
            .as_ref()
            .and_then(|rules| rules.entry.as_ref())
            .map_or(Ok(()), |criteria| criteria.check(deal, admin))
    }

    pub fn check_exit(&self, deal: &Deal, admin: bool) -> Result<(), SdkError> {
        self.rules
            .as_ref()
            .and_then(|rules| rules.exit.as_ref())
            .map_or(Ok(()), |criteria| criteria.check(deal, admin))
    }
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid sales pipeline.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Sales pipeline version conflict.",
    )
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 180
        && value == value.trim()
        && !value.contains('/')
        && !value.chars().any(char::is_control)
}

fn title(value: &str) -> bool {
    !value.trim().is_empty() && value == value.trim() && value.len() <= 240
}

impl SalesPipeline {
    pub fn create(
        pipeline_id: String,
        name: String,
        stages: Vec<PipelineStageInput>,
    ) -> Result<Self, SdkError> {
        if !identifier(&pipeline_id) || PipelineId::try_new(pipeline_id.clone()).is_err() {
            return Err(invalid("SALES_PIPELINE_ID_INVALID"));
        }
        let stages = Self::validate_stages(stages)?;
        if !title(&name) {
            return Err(invalid("SALES_PIPELINE_NAME_INVALID"));
        }
        Ok(Self {
            pipeline_id,
            name,
            version: 1,
            archived: false,
            stages,
            cloned_from: None,
        })
    }

    /// Copy the exact owner-validated configuration, never the source deals,
    /// permissions, routing assignments, audit or mutation receipts.
    pub fn clone_as(
        &self,
        expected_version: i64,
        pipeline_id: String,
        name: String,
    ) -> Result<Self, SdkError> {
        if expected_version != self.version {
            return Err(conflict("SALES_PIPELINE_CLONE_SOURCE_STALE"));
        }
        if pipeline_id == self.pipeline_id {
            return Err(invalid("SALES_PIPELINE_CLONE_SELF"));
        }
        let mut copy = Self::create(pipeline_id, name, self.stage_inputs())?;
        copy.cloned_from = Some(PipelineRevision {
            pipeline_id: self.pipeline_id.clone(),
            version: self.version,
        });
        Ok(copy)
    }

    fn stage_inputs(&self) -> Vec<PipelineStageInput> {
        self.stages
            .iter()
            .map(|s| PipelineStageInput {
                stage_id: s.stage_id.clone(),
                name: s.name.clone(),
                probability_basis_points: s.probability_basis_points,
                archived: s.archived,
                rules: s.rules.clone(),
            })
            .collect()
    }

    pub fn reconfigure(
        &self,
        expected_version: i64,
        name: String,
        archived: bool,
        stages: Vec<PipelineStageInput>,
    ) -> Result<Self, SdkError> {
        if expected_version != self.version {
            return Err(conflict("SALES_PIPELINE_VERSION_CONFLICT"));
        }
        if !title(&name) {
            return Err(invalid("SALES_PIPELINE_NAME_INVALID"));
        }
        let stages = Self::validate_stages(stages)?;
        Ok(Self {
            pipeline_id: self.pipeline_id.clone(),
            name,
            archived,
            stages,
            cloned_from: self.cloned_from.clone(),
            version: self
                .version
                .checked_add(1)
                .ok_or_else(|| conflict("SALES_PIPELINE_VERSION_OVERFLOW"))?,
        })
    }

    /// Only stages leaving the active catalog can be remapped. Migrations
    /// cannot be used to circumvent ordinary stage-transition rules.
    pub fn validate_migration(
        &self,
        next: &Self,
        mappings: &[StageMigrationMapping],
    ) -> Result<(), SdkError> {
        let mut sources = BTreeSet::new();
        for mapping in mappings {
            if self.pipeline_id != next.pipeline_id
                || next.archived
                || !sources.insert(&mapping.source_stage_id)
                || !self
                    .stage(&mapping.source_stage_id)
                    .is_some_and(|stage| !stage.archived)
                || next
                    .stage(&mapping.source_stage_id)
                    .is_some_and(|stage| !stage.archived)
                || !next
                    .stage(&mapping.target_stage_id)
                    .is_some_and(|stage| !stage.archived)
                || ReasonCode::try_new(mapping.reason_code.clone()).is_err()
            {
                return Err(invalid("SALES_PIPELINE_MIGRATION_MAPPING_INVALID"));
            }
        }
        Ok(())
    }

    fn validate_stages(input: Vec<PipelineStageInput>) -> Result<Vec<PipelineStage>, SdkError> {
        if input.is_empty() || input.len() > 24 {
            return Err(invalid("SALES_PIPELINE_STAGES_COUNT_INVALID"));
        }
        let mut ids = BTreeSet::new();
        input
            .into_iter()
            .enumerate()
            .map(|(index, stage)| {
                if !identifier(&stage.stage_id)
                    || StageId::try_new(stage.stage_id.clone()).is_err()
                    || !title(&stage.name)
                {
                    return Err(invalid("SALES_PIPELINE_STAGE_INVALID"));
                }
                if !ids.insert(stage.stage_id.clone()) {
                    return Err(invalid("SALES_PIPELINE_STAGE_DUPLICATE"));
                }
                if stage.probability_basis_points > 10_000 {
                    return Err(invalid("SALES_PIPELINE_PROBABILITY_INVALID"));
                }
                if let Some(rules) = &stage.rules {
                    rules.validate_timing()?;
                    rules.validate_checklist()?;
                }
                Ok(PipelineStage {
                    stage_id: stage.stage_id,
                    name: stage.name,
                    ordinal: (index + 1) as u16,
                    probability_basis_points: stage.probability_basis_points,
                    archived: stage.archived,
                    rules: stage.rules,
                })
            })
            .collect()
    }

    pub fn stage(&self, id: &str) -> Option<&PipelineStage> {
        self.stages.iter().find(|stage| stage.stage_id == id)
    }

    /// With a skip restriction the next *active* stage remains reachable even
    /// if archived stages occupy intervening ordinals.
    pub fn transition_policy(
        &self,
        source: &PipelineStage,
        target: &PipelineStage,
    ) -> StageTransitionPolicy {
        let next_active = self
            .stages
            .iter()
            .find(|stage| !stage.archived && stage.ordinal > source.ordinal);
        StageTransitionPolicy {
            allow_regression: source
                .rules
                .as_ref()
                .and_then(|rules| rules.allow_regression)
                .unwrap_or(false),
            allow_skip: source
                .rules
                .as_ref()
                .and_then(|rules| rules.allow_skip)
                .unwrap_or(true)
                || next_active.is_some_and(|stage| stage.stage_id == target.stage_id),
        }
    }

    /// Every regression and configured skip over active stages needs a reason.
    /// Archived slots are not skipped business steps.
    pub fn check_transition_reason(
        &self,
        source: &PipelineStage,
        target: &PipelineStage,
        reason: Option<&ReasonCode>,
    ) -> Result<(), SdkError> {
        let regression = target.ordinal < source.ordinal;
        let skip = self.stages.iter().any(|stage| {
            !stage.archived && stage.ordinal > source.ordinal && stage.ordinal < target.ordinal
        });
        let requires_skip_reason = source
            .rules
            .as_ref()
            .and_then(|rules| rules.require_skip_reason)
            .unwrap_or(false);
        if reason.is_none() && (regression || (skip && requires_skip_reason)) {
            return Err(conflict("SALES_STAGE_TRANSITION_REASON_REQUIRED"));
        }
        Ok(())
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, SdkError> {
        let value: Self =
            serde_json::from_slice(bytes).map_err(|_| invalid("SALES_PIPELINE_STATE_INVALID"))?;
        if value.version < 1
            || !identifier(&value.pipeline_id)
            || PipelineId::try_new(value.pipeline_id.clone()).is_err()
            || !title(&value.name)
        {
            return Err(invalid("SALES_PIPELINE_STATE_INVALID"));
        }
        if value.cloned_from.as_ref().is_some_and(|origin| {
            origin.version < 1
                || origin.pipeline_id == value.pipeline_id
                || !identifier(&origin.pipeline_id)
                || PipelineId::try_new(origin.pipeline_id.clone()).is_err()
        }) {
            return Err(invalid("SALES_PIPELINE_CLONE_SOURCE_INVALID"));
        }
        let checked = Self::validate_stages(value.stage_inputs())?;
        if checked != value.stages {
            return Err(invalid("SALES_PIPELINE_STAGE_ORDER_INVALID"));
        }
        Ok(value)
    }

    pub fn encode(&self) -> Result<String, SdkError> {
        serde_json::to_string(self).map_err(|_| invalid("SALES_PIPELINE_ENCODE_FAILED"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft() -> Vec<PipelineStageInput> {
        vec![
            PipelineStageInput {
                stage_id: "lead".into(),
                name: "Новый контакт".into(),
                probability_basis_points: 1000,
                archived: false,
                rules: None,
            },
            PipelineStageInput {
                stage_id: "qualified".into(),
                name: "Квалификация".into(),
                probability_basis_points: 4500,
                archived: false,
                rules: None,
            },
        ]
    }

    #[test]
    fn stages_use_owner_ordinals_and_stable_ids() {
        let mut pipeline = SalesPipeline::create("p-1".into(), "Основная".into(), draft()).unwrap();
        assert_eq!(pipeline.stage("qualified").unwrap().ordinal, 2);
        assert_eq!(
            SalesPipeline::decode(pipeline.encode().unwrap().as_bytes()).unwrap(),
            pipeline
        );
        let original = pipeline.clone();
        let mut reordered = draft();
        reordered.reverse();
        pipeline = pipeline
            .reconfigure(1, "Обновлённая".into(), false, reordered)
            .unwrap();
        assert_eq!(original.stage("lead").unwrap().ordinal, 1);
        assert_eq!(pipeline.stage("lead").unwrap().ordinal, 2);
        assert_eq!(pipeline.version, 2);
        assert_eq!(
            pipeline
                .reconfigure(1, "Нет".into(), false, draft())
                .unwrap_err()
                .code,
            "SALES_PIPELINE_VERSION_CONFLICT"
        );
    }

    #[test]
    fn stage_rules_round_trip_and_skip_archived_slots() {
        let mut stages = draft();
        stages[0].rules = Some(StageRules {
            entry: None,
            exit: Some(StageCriteria {
                require_amount: true,
                require_primary_contact: false,
                require_expected_close_date: false,
                admin_only: false,
            }),
            allow_skip: Some(false),
            allow_regression: None,
            require_skip_reason: None,
            target_duration_seconds: None,
            sla_duration_seconds: None,
            exit_checklist: Vec::new(),
        });
        stages[1].archived = true;
        stages.push(PipelineStageInput {
            stage_id: "proposal".into(),
            name: "Proposal".into(),
            probability_basis_points: 7000,
            archived: false,
            rules: None,
        });
        stages.push(PipelineStageInput {
            stage_id: "review".into(),
            name: "Review".into(),
            probability_basis_points: 9000,
            archived: false,
            rules: None,
        });
        let value = SalesPipeline::create("rules".into(), "Rules".into(), stages).unwrap();
        let decoded = SalesPipeline::decode(value.encode().unwrap().as_bytes()).unwrap();
        assert_eq!(decoded, value);
        let source = decoded.stage("lead").unwrap();
        assert!(
            decoded
                .transition_policy(source, decoded.stage("proposal").unwrap())
                .allow_skip
        );
        assert!(
            !decoded
                .transition_policy(source, decoded.stage("review").unwrap())
                .allow_skip
        );
    }

    #[test]
    fn regression_and_configured_skip_require_explicit_reason() {
        let mut stages = draft();
        stages[0].rules = Some(StageRules {
            entry: None,
            exit: None,
            allow_skip: Some(true),
            allow_regression: None,
            require_skip_reason: Some(true),
            target_duration_seconds: None,
            sla_duration_seconds: None,
            exit_checklist: Vec::new(),
        });
        stages[1].rules = Some(StageRules {
            entry: None,
            exit: None,
            allow_skip: None,
            allow_regression: Some(true),
            require_skip_reason: None,
            target_duration_seconds: None,
            sla_duration_seconds: None,
            exit_checklist: Vec::new(),
        });
        stages.push(PipelineStageInput {
            stage_id: "proposal".into(),
            name: "Proposal".into(),
            probability_basis_points: 7000,
            archived: false,
            rules: None,
        });
        let pipeline = SalesPipeline::create("rules".into(), "Rules".into(), stages).unwrap();
        let initial = pipeline.stage("lead").unwrap();
        let qualified = pipeline.stage("qualified").unwrap();
        let proposal = pipeline.stage("proposal").unwrap();
        let reason = ReasonCode::try_new("customer.reconsidered").unwrap();
        assert!(
            pipeline
                .transition_policy(qualified, initial)
                .allow_regression
        );
        assert!(
            pipeline
                .check_transition_reason(qualified, initial, None)
                .is_err()
        );
        assert!(
            pipeline
                .check_transition_reason(qualified, initial, Some(&reason))
                .is_ok()
        );
        assert!(
            pipeline
                .check_transition_reason(initial, qualified, None)
                .is_ok()
        );
        assert!(
            pipeline
                .check_transition_reason(initial, proposal, None)
                .is_err()
        );
        assert!(
            pipeline
                .check_transition_reason(initial, proposal, Some(&reason))
                .is_ok()
        );
    }

    #[test]
    fn stage_deadlines_use_original_entry_and_exact_utc_elapsed_time() {
        let mut stages = draft();
        let rules = StageRules {
            entry: None,
            exit: None,
            allow_skip: None,
            allow_regression: None,
            require_skip_reason: None,
            target_duration_seconds: Some(60),
            sla_duration_seconds: Some(120),
            exit_checklist: Vec::new(),
        };
        let entered = 1_000_000_000;
        let equal = rules.timing(Some(entered), 61_000_000_000).unwrap();
        assert_eq!(equal.elapsed_seconds, Some(60));
        assert_eq!(equal.target_due_at, Some(61_000_000_000));
        assert_eq!(equal.sla_due_at, Some(121_000_000_000));
        assert!(!equal.target_exceeded);
        assert_eq!(equal.recommendation(), None);
        let target_delay = rules.timing(Some(entered), 61_000_000_001).unwrap();
        assert_eq!(
            target_delay.recommendation(),
            Some(StageRecommendation::ReviewTargetDelay)
        );
        let at_sla = rules.timing(Some(entered), 121_000_000_000).unwrap();
        assert_eq!(
            at_sla.recommendation(),
            Some(StageRecommendation::ReviewTargetDelay)
        );
        let late = rules.timing(Some(entered), 121_000_000_001).unwrap();
        assert!(late.target_exceeded && late.sla_breached);
        assert_eq!(
            late.recommendation(),
            Some(StageRecommendation::ReviewSlaBreach)
        );
        let unknown = rules.timing(None, 121_000_000_001).unwrap();
        assert_eq!(unknown.elapsed_seconds, None);
        assert_eq!(unknown.sla_due_at, None);
        assert!(!unknown.sla_breached);
        assert_eq!(unknown.recommendation(), None);
        assert!(rules.timing(Some(entered), 0).is_err());
        assert!(rules.timing(Some(i64::MAX - 1), i64::MAX).is_err());
        stages[0].rules = Some(rules.clone());
        let pipeline =
            SalesPipeline::create("timed".into(), "Timed".into(), stages.clone()).unwrap();
        assert_eq!(
            SalesPipeline::decode(pipeline.encode().unwrap().as_bytes()).unwrap(),
            pipeline
        );
        stages[0].rules.as_mut().unwrap().sla_duration_seconds = Some(30);
        assert!(SalesPipeline::create("bad".into(), "Bad".into(), stages).is_err());
    }

    #[test]
    fn checklist_requires_exact_current_catalog_and_all_unique_items() {
        let mut stages = draft();
        let items = vec![
            StageChecklistItem {
                item_id: "budget".into(),
                label: "Budget confirmed".into(),
            },
            StageChecklistItem {
                item_id: "decision".into(),
                label: "Decision maker confirmed".into(),
            },
        ];
        stages[0].rules = Some(StageRules {
            entry: None,
            exit: None,
            allow_skip: None,
            allow_regression: None,
            require_skip_reason: None,
            target_duration_seconds: None,
            sla_duration_seconds: None,
            exit_checklist: items.clone(),
        });
        let value = SalesPipeline::create("checklist".into(), "Checklist".into(), stages).unwrap();
        let stage = value.stage("lead").unwrap();
        let completion = |version, ids: &[&str]| StageChecklistCompletion {
            catalog_version: version,
            completed_item_ids: ids.iter().map(|id| (*id).into()).collect(),
        };
        assert!(stage.check_exit_checklist(1, None).is_err());
        assert!(
            stage
                .check_exit_checklist(1, Some(&completion(1, &["budget"])))
                .is_err()
        );
        assert!(
            stage
                .check_exit_checklist(1, Some(&completion(1, &["budget", "budget"])))
                .is_err()
        );
        assert!(
            stage
                .check_exit_checklist(1, Some(&completion(1, &["budget", "other"])))
                .is_err()
        );
        assert!(
            stage
                .check_exit_checklist(1, Some(&completion(2, &["budget", "decision"])))
                .is_err()
        );
        let evidence = stage
            .check_exit_checklist(1, Some(&completion(1, &["decision", "budget"])))
            .unwrap()
            .unwrap();
        assert_eq!(evidence.items, items);
        assert_eq!(evidence.catalog_version, 1);
    }

    #[test]
    fn clone_preserves_source_revision_and_independent_configuration() {
        let source = SalesPipeline::create("source".into(), "Source".into(), draft()).unwrap();
        let copy = source.clone_as(1, "copy".into(), "Copy".into()).unwrap();
        assert_eq!(copy.stages, source.stages);
        assert_eq!(copy.version, 1);
        assert_eq!(copy.cloned_from.as_ref().unwrap().pipeline_id, "source");
        assert_eq!(copy.cloned_from.as_ref().unwrap().version, 1);
        let mut changes = copy.stage_inputs();
        changes[0].name = "Edited".into();
        let edited = copy
            .reconfigure(1, "Copy 2".into(), false, changes)
            .unwrap();
        assert_eq!(edited.cloned_from, copy.cloned_from);
        assert_ne!(edited.stages, source.stages);
        assert_eq!(source.version, 1);
        assert_eq!(
            SalesPipeline::decode(edited.encode().unwrap().as_bytes()).unwrap(),
            edited
        );
        assert_eq!(
            source
                .clone_as(2, "stale".into(), "Stale".into())
                .unwrap_err()
                .code,
            "SALES_PIPELINE_CLONE_SOURCE_STALE"
        );
        assert_eq!(
            source
                .clone_as(1, "source".into(), "Self".into())
                .unwrap_err()
                .code,
            "SALES_PIPELINE_CLONE_SELF"
        );
    }

    #[test]
    fn validation_is_fail_closed() {
        let mut duplicated = draft();
        duplicated[1].stage_id = "lead".into();
        assert_eq!(
            SalesPipeline::create("p-1".into(), "Основная".into(), duplicated)
                .unwrap_err()
                .code,
            "SALES_PIPELINE_STAGE_DUPLICATE"
        );
        let mut bad = draft();
        bad[0].probability_basis_points = 10_001;
        assert_eq!(
            SalesPipeline::create("p-1".into(), "Основная".into(), bad)
                .unwrap_err()
                .code,
            "SALES_PIPELINE_PROBABILITY_INVALID"
        );
        let mut pipeline = SalesPipeline::create("p-1".into(), "Основная".into(), draft()).unwrap();
        pipeline.stages[0].ordinal = 99;
        assert_eq!(
            SalesPipeline::decode(pipeline.encode().unwrap().as_bytes())
                .unwrap_err()
                .code,
            "SALES_PIPELINE_STAGE_ORDER_INVALID"
        );
    }
}
