//! Sales-owned sequence state. The Worker supplies authoritative source facts
//! and invokes the original effect owner; this module never sends a message.
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::SalesOwnerScope;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid sales cadence.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Sales cadence state has changed.",
    )
}

fn label(value: &str, max: usize) -> Result<(), SdkError> {
    if value.is_empty()
        || value != value.trim()
        || value.chars().count() > max
        || value.chars().any(char::is_control)
    {
        return Err(invalid("SALES_CADENCE_TEXT_INVALID"));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceAction {
    Task {
        subject: String,
    },
    Call {
        subject: String,
    },
    Meeting {
        subject: String,
    },
    EmailIntent {
        template_id: String,
        template_version: i64,
    },
    Manual {
        subject: String,
    },
    Wait,
}

impl CadenceAction {
    fn validate(&self) -> Result<(), SdkError> {
        match self {
            Self::Task { subject }
            | Self::Call { subject }
            | Self::Meeting { subject }
            | Self::Manual { subject } => label(subject, 240),
            Self::EmailIntent {
                template_id,
                template_version,
            } => {
                crate::territories::check_id(template_id)?;
                if *template_version <= 0 {
                    return Err(invalid("SALES_CADENCE_TEMPLATE_VERSION_INVALID"));
                }
                Ok(())
            }
            Self::Wait => Ok(()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceCondition {
    Always,
    ActivityCompleted,
    StageEquals { stage_id: String },
    ScoreAtLeast { score: i32 },
    DealProbabilityAtLeast { basis_points: u32 },
}

impl CadenceCondition {
    fn matches(&self, facts: &CadenceFacts) -> Option<bool> {
        match self {
            Self::Always => Some(true),
            Self::ActivityCompleted => facts.activity_completed,
            Self::StageEquals { stage_id } => {
                facts.stage_id.as_ref().map(|value| value == stage_id)
            }
            Self::ScoreAtLeast { score } => facts.score.map(|value| value >= *score),
            Self::DealProbabilityAtLeast { basis_points } => facts
                .deal_probability_basis_points
                .map(|value| value >= *basis_points),
        }
    }
}

/// A false condition skips to a strictly later zero-based step. None means
/// the sequence is complete. Unknown facts wait; they never select a branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CadenceStep {
    pub delay_seconds: u32,
    pub condition: CadenceCondition,
    pub otherwise: Option<u32>,
    pub action: CadenceAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CadenceDefinition {
    pub cadence_id: String,
    pub version: i64,
    pub name: String,
    pub purpose: String,
    pub steps: Vec<CadenceStep>,
}

impl CadenceDefinition {
    pub fn validate(&self) -> Result<(), SdkError> {
        crate::territories::check_id(&self.cadence_id)?;
        label(&self.name, 240)?;
        label(&self.purpose, 128)?;
        if self.version <= 0 || self.steps.is_empty() || self.steps.len() > 100 {
            return Err(invalid("SALES_CADENCE_DEFINITION_INVALID"));
        }
        for (index, step) in self.steps.iter().enumerate() {
            step.action.validate()?;
            if step.delay_seconds > 366 * 86_400
                || step.otherwise.is_some_and(|target| {
                    let target = target as usize;
                    target <= index || target >= self.steps.len()
                })
            {
                return Err(invalid("SALES_CADENCE_STEP_INVALID"));
            }
            if let CadenceCondition::StageEquals { stage_id } = &step.condition {
                crate::territories::check_id(stage_id)?;
            }
            if let CadenceCondition::ScoreAtLeast { score } = &step.condition
                && !(0..=100).contains(score)
            {
                return Err(invalid("SALES_CADENCE_SCORE_INVALID"));
            }
            if let CadenceCondition::DealProbabilityAtLeast { basis_points } = &step.condition
                && *basis_points > 10_000
            {
                return Err(invalid("SALES_CADENCE_PROBABILITY_INVALID"));
            }
        }
        Ok(())
    }

    /// The caller appends the returned revision and retains all old revisions.
    pub fn revise(
        mut self,
        previous: Option<&Self>,
        expected: Option<i64>,
    ) -> Result<Self, SdkError> {
        if previous.is_some_and(|old| old.cadence_id != self.cadence_id) {
            return Err(invalid("SALES_CADENCE_ID_INVALID"));
        }
        self.version = crate::territories::next_version(previous.map(|old| old.version), expected)?;
        self.validate()?;
        Ok(self)
    }
}

/// Supplied by original Consent and Communications owners at the time of use,
/// never derived from enrollment or a UI checkbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CadenceEligibility {
    Granted,
    Denied,
    Deferred,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CadenceFacts {
    pub eligibility: CadenceEligibility,
    pub replied: bool,
    pub converted: bool,
    pub disqualified: bool,
    pub critical_service: bool,
    pub activity_completed: Option<bool>,
    pub stage_id: Option<String>,
    pub score: Option<i32>,
    pub deal_probability_basis_points: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceStopReason {
    ConsentDenied,
    Replied,
    Converted,
    Disqualified,
    CriticalService,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceState {
    Active,
    Paused,
    Claimed { operation_key: String },
    Unknown { operation_key: String },
    Completed,
    Stopped { reason: CadenceStopReason },
}

/// Lifecycle operations supported by the original enrollment owner.
/// An automation caller must still prove its admission and the same CAS.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceLifecycleCommand {
    Pause,
    Resume,
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CadenceDecision {
    Idle,
    Wait,
    Stop(CadenceStopReason),
    Advance(Option<u32>),
    Claim {
        operation_key: String,
        action: CadenceAction,
    },
    Reconcile {
        operation_key: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CadenceEnrollment {
    pub enrollment_id: String,
    pub definition: CadenceDefinition,
    pub party_id: String,
    pub contact_point_id: String,
    pub owner: SalesOwnerScope,
    pub version: i64,
    pub step: u32,
    pub entered_at: i64,
    pub state: CadenceState,
    #[serde(default)]
    pub assessment: Option<CadenceAssessment>,
}

/// Explicit human assessment, not an inferred or automated lead score.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CadenceAssessment {
    pub score: i32,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CadenceEnrollmentInput {
    pub enrollment_id: String,
    pub party_id: String,
    pub contact_point_id: String,
    pub owner: SalesOwnerScope,
}

impl CadenceEnrollment {
    pub fn enroll(
        definition: CadenceDefinition,
        input: CadenceEnrollmentInput,
        now: i64,
    ) -> Result<Self, SdkError> {
        definition.validate()?;
        crate::territories::check_id(&input.enrollment_id)?;
        crate::territories::check_id(&input.party_id)?;
        crate::territories::check_id(&input.contact_point_id)?;
        input.owner.validate()?;
        if now <= 0 {
            return Err(invalid("SALES_CADENCE_TIME_INVALID"));
        }
        Ok(Self {
            enrollment_id: input.enrollment_id,
            definition,
            party_id: input.party_id,
            contact_point_id: input.contact_point_id,
            owner: input.owner,
            version: 1,
            step: 0,
            entered_at: now,
            state: CadenceState::Active,
            assessment: None,
        })
    }

    /// Stable within the tenant, independent of worker invocation and retry.
    pub fn operation_key(&self) -> String {
        let mut digest = Sha256::new();
        for part in [
            self.enrollment_id.as_str(),
            self.definition.cadence_id.as_str(),
        ] {
            digest.update((part.len() as u64).to_be_bytes());
            digest.update(part.as_bytes());
        }
        digest.update(self.definition.version.to_be_bytes());
        digest.update(self.step.to_be_bytes());
        format!("cadence-{:x}", digest.finalize())
    }

    fn current_step(&self) -> Result<&CadenceStep, SdkError> {
        self.definition
            .steps
            .get(self.step as usize)
            .ok_or_else(|| conflict("SALES_CADENCE_STEP_MISSING"))
    }

    fn next_step(&self) -> Option<u32> {
        self.step
            .checked_add(1)
            .filter(|next| (*next as usize) < self.definition.steps.len())
    }

    pub fn due_at(&self) -> Result<i64, SdkError> {
        self.entered_at
            .checked_add(i64::from(self.current_step()?.delay_seconds) * 1_000_000_000)
            .ok_or_else(|| invalid("SALES_CADENCE_TIME_INVALID"))
    }

    /// Read-only planning; a claim is not an effect or permission to send.
    /// The runtime must use the current authorization again at the actual
    /// atomic effect boundary. An unknown prior effect is never retried here.
    pub fn decide(&self, now: i64, facts: &CadenceFacts) -> Result<CadenceDecision, SdkError> {
        match &self.state {
            CadenceState::Claimed { operation_key } | CadenceState::Unknown { operation_key } => {
                return Ok(CadenceDecision::Reconcile {
                    operation_key: operation_key.clone(),
                });
            }
            CadenceState::Active | CadenceState::Paused => {}
            CadenceState::Completed | CadenceState::Stopped { .. } => {
                return Ok(CadenceDecision::Idle);
            }
        }
        // A live critical service case is the operational handoff reason
        // even when proactive consent is also absent. Both outcomes stop
        // contact; this precedence never grants permission to contact.
        let reason = if facts.critical_service {
            Some(CadenceStopReason::CriticalService)
        } else if facts.eligibility == CadenceEligibility::Denied {
            Some(CadenceStopReason::ConsentDenied)
        } else if facts.replied {
            Some(CadenceStopReason::Replied)
        } else if facts.converted {
            Some(CadenceStopReason::Converted)
        } else if facts.disqualified {
            Some(CadenceStopReason::Disqualified)
        } else {
            None
        };
        if let Some(reason) = reason {
            return Ok(CadenceDecision::Stop(reason));
        }
        if self.state == CadenceState::Paused
            || facts.eligibility != CadenceEligibility::Granted
            || now < self.due_at()?
        {
            return Ok(CadenceDecision::Wait);
        }
        let step = self.current_step()?;
        match step.condition.matches(facts) {
            None => Ok(CadenceDecision::Wait),
            Some(false) => Ok(CadenceDecision::Advance(step.otherwise)),
            Some(true) if step.action == CadenceAction::Wait => {
                Ok(CadenceDecision::Advance(self.next_step()))
            }
            Some(true) => Ok(CadenceDecision::Claim {
                operation_key: self.operation_key(),
                action: step.action.clone(),
            }),
        }
    }

    fn revision(&self, expected: i64) -> Result<Self, SdkError> {
        let mut revised = self.clone();
        revised.version = crate::territories::next_version(Some(self.version), Some(expected))?;
        Ok(revised)
    }

    fn move_to(&mut self, step: Option<u32>, now: i64) {
        self.entered_at = now;
        if let Some(step) = step {
            self.step = step;
            self.state = CadenceState::Active;
        } else {
            self.state = CadenceState::Completed;
        }
    }

    /// Claim/advance/stop are recomputed from authoritative facts, rather
    /// than accepting a client-supplied plan.
    pub fn apply_due(
        &self,
        expected: i64,
        now: i64,
        facts: &CadenceFacts,
    ) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        match self.decide(now, facts)? {
            CadenceDecision::Stop(reason) => revised.state = CadenceState::Stopped { reason },
            CadenceDecision::Advance(step) => revised.move_to(step, now),
            CadenceDecision::Claim { operation_key, .. } => {
                revised.state = CadenceState::Claimed { operation_key };
            }
            _ => return Err(conflict("SALES_CADENCE_NOT_DUE")),
        }
        Ok(revised)
    }

    pub fn assess(&self, expected: i64, score: i32, reason: &str) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        if !matches!(self.state, CadenceState::Active | CadenceState::Paused) {
            return Err(conflict("SALES_CADENCE_ASSESS_NOT_ALLOWED"));
        }
        if !(0..=100).contains(&score) {
            return Err(invalid("SALES_CADENCE_SCORE_INVALID"));
        }
        label(reason, 240)?;
        revised.assessment = Some(CadenceAssessment {
            score,
            reason: reason.to_owned(),
        });
        Ok(revised)
    }

    /// Plan only the original lifecycle transition. For cancellation of a
    /// claimed effect, the storage adapter must atomically prove absence of
    /// the original effect; a successful plan alone never proves cancellation.
    pub fn change_lifecycle(
        &self,
        expected: i64,
        command: CadenceLifecycleCommand,
    ) -> Result<Self, SdkError> {
        match command {
            CadenceLifecycleCommand::Pause => self.pause(expected),
            CadenceLifecycleCommand::Resume => self.resume(expected),
            CadenceLifecycleCommand::Cancel => match &self.state {
                CadenceState::Claimed { operation_key }
                | CadenceState::Unknown { operation_key } => {
                    self.cancel_unexecuted(expected, operation_key)
                }
                _ => self.cancel(expected),
            },
        }
    }

    pub fn pause(&self, expected: i64) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        if self.state != CadenceState::Active {
            return Err(conflict("SALES_CADENCE_PAUSE_NOT_ALLOWED"));
        }
        revised.state = CadenceState::Paused;
        Ok(revised)
    }

    pub fn resume(&self, expected: i64) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        if self.state != CadenceState::Paused {
            return Err(conflict("SALES_CADENCE_RESUME_NOT_ALLOWED"));
        }
        revised.state = CadenceState::Active;
        Ok(revised)
    }

    pub fn cancel(&self, expected: i64) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        if !matches!(self.state, CadenceState::Active | CadenceState::Paused) {
            return Err(conflict("SALES_CADENCE_CANCEL_NOT_ALLOWED"));
        }
        revised.state = CadenceState::Stopped {
            reason: CadenceStopReason::Cancelled,
        };
        Ok(revised)
    }

    /// The adapter must prove that the claimed original effect is absent
    /// atomically with the stop, so a late worker cannot create it.
    pub fn cancel_unexecuted(&self, expected: i64, key: &str) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        self.check_claim(key)?;
        revised.state = CadenceState::Stopped {
            reason: CadenceStopReason::Cancelled,
        };
        Ok(revised)
    }

    pub fn reassign(&self, expected: i64, owner: SalesOwnerScope) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        if !matches!(self.state, CadenceState::Active | CadenceState::Paused) {
            return Err(conflict("SALES_CADENCE_ASSIGN_NOT_ALLOWED"));
        }
        owner.validate()?;
        revised.owner = owner;
        Ok(revised)
    }

    fn check_claim(&self, key: &str) -> Result<(), SdkError> {
        match &self.state {
            CadenceState::Claimed { operation_key } | CadenceState::Unknown { operation_key }
                if operation_key == key && key == self.operation_key() =>
            {
                Ok(())
            }
            _ => Err(conflict("SALES_CADENCE_OPERATION_MISMATCH")),
        }
    }

    pub fn mark_unknown(&self, expected: i64, key: &str) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        self.check_claim(key)?;
        if !matches!(self.state, CadenceState::Claimed { .. }) {
            return Err(conflict("SALES_CADENCE_OPERATION_ALREADY_UNKNOWN"));
        }
        revised.state = CadenceState::Unknown {
            operation_key: key.to_owned(),
        };
        Ok(revised)
    }

    /// Only call after the original owner confirms its persisted receipt.
    /// The adapter retains that receipt with this transition in its history.
    pub fn confirm_effect(&self, expected: i64, key: &str, now: i64) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        self.check_claim(key)?;
        if now < self.entered_at {
            return Err(invalid("SALES_CADENCE_TIME_INVALID"));
        }
        revised.move_to(self.next_step(), now);
        Ok(revised)
    }

    /// Only call after proving that the claimed action did not occur and
    /// that the original effect boundary denied it.
    pub fn deny_effect(&self, expected: i64, key: &str) -> Result<Self, SdkError> {
        self.stop_denied_effect(expected, key, CadenceStopReason::ConsentDenied)
    }

    /// The original effect owner denied admission because of urgent service.
    /// The adapter must prove that denial (or a live urgent Case before
    /// queueing) and the absence of an effect at the commit boundary.
    pub fn deny_critical_service(&self, expected: i64, key: &str) -> Result<Self, SdkError> {
        self.stop_denied_effect(expected, key, CadenceStopReason::CriticalService)
    }

    fn stop_denied_effect(
        &self,
        expected: i64,
        key: &str,
        reason: CadenceStopReason,
    ) -> Result<Self, SdkError> {
        let mut revised = self.revision(expected)?;
        self.check_claim(key)?;
        revised.state = CadenceState::Stopped { reason };
        Ok(revised)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn definition() -> CadenceDefinition {
        CadenceDefinition {
            cadence_id: "sequence".into(),
            version: 1,
            name: "First contact".into(),
            purpose: "sales.followup".into(),
            steps: vec![
                CadenceStep {
                    delay_seconds: 10,
                    condition: CadenceCondition::Always,
                    otherwise: None,
                    action: CadenceAction::EmailIntent {
                        template_id: "intro".into(),
                        template_version: 2,
                    },
                },
                CadenceStep {
                    delay_seconds: 0,
                    condition: CadenceCondition::ActivityCompleted,
                    otherwise: None,
                    action: CadenceAction::Task {
                        subject: "Review result".into(),
                    },
                },
            ],
        }
    }

    fn facts() -> CadenceFacts {
        CadenceFacts {
            eligibility: CadenceEligibility::Granted,
            replied: false,
            converted: false,
            disqualified: false,
            critical_service: false,
            activity_completed: Some(true),
            stage_id: None,
            score: None,
            deal_probability_basis_points: None,
        }
    }

    fn enrollment() -> CadenceEnrollment {
        CadenceEnrollment::enroll(
            definition(),
            CadenceEnrollmentInput {
                enrollment_id: "enrollment".into(),
                party_id: "party".into(),
                contact_point_id: "contact".into(),
                owner: SalesOwnerScope::Team("team".into()),
            },
            1,
        )
        .unwrap()
    }

    #[test]
    fn versioned_definition_and_timing() {
        let first = enrollment();
        let mut edited = definition();
        edited.steps[0].delay_seconds = 20;
        let edited = edited.revise(Some(&first.definition), Some(1)).unwrap();
        assert_eq!(edited.version, 2);
        assert_eq!(first.definition.version, 1);
        assert_eq!(first.due_at().unwrap(), 10_000_000_001);
        assert_eq!(
            first.decide(10_000_000_000, &facts()).unwrap(),
            CadenceDecision::Wait
        );
        let mut invalid = edited;
        invalid.steps[1].otherwise = Some(0);
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn typed_lifecycle_preserves_step_and_never_restarts_cancelled_enrollment() {
        use CadenceLifecycleCommand as Command;
        let first = enrollment();
        let due = first.due_at().unwrap();
        let key = first.operation_key();
        let paused = first.change_lifecycle(1, Command::Pause).unwrap();
        assert_eq!(paused.version, 2);
        assert_eq!(paused.step, first.step);
        assert_eq!(paused.due_at().unwrap(), due);
        assert_eq!(paused.operation_key(), key);
        assert_eq!(
            paused.decide(due + 1, &facts()).unwrap(),
            CadenceDecision::Wait
        );
        assert!(paused.change_lifecycle(1, Command::Resume).is_err());
        let resumed = paused.change_lifecycle(2, Command::Resume).unwrap();
        assert_eq!(resumed.version, 3);
        assert_eq!(resumed.operation_key(), key);
        assert!(matches!(
            resumed.decide(due + 1, &facts()).unwrap(),
            CadenceDecision::Claim { operation_key, .. } if operation_key == key
        ));
        let stopped = paused.change_lifecycle(2, Command::Cancel).unwrap();
        assert_eq!(
            stopped.decide(due + 1, &facts()).unwrap(),
            CadenceDecision::Idle
        );
        assert!(stopped.change_lifecycle(3, Command::Resume).is_err());
        assert!(stopped.change_lifecycle(3, Command::Cancel).is_err());
        let claimed = resumed.apply_due(3, due + 1, &facts()).unwrap();
        assert!(claimed.change_lifecycle(4, Command::Pause).is_err());
        let planned_cancel = claimed.change_lifecycle(4, Command::Cancel).unwrap();
        assert_eq!(
            planned_cancel.state,
            CadenceState::Stopped {
                reason: CadenceStopReason::Cancelled,
            }
        );
    }

    #[test]
    fn revoked_grant_stops_before_claim_even_when_paused() {
        let first = enrollment();
        let paused = first.pause(1).unwrap();
        let mut revoked = facts();
        revoked.eligibility = CadenceEligibility::Denied;
        let stopped = paused.apply_due(2, 10_000_000_001, &revoked).unwrap();
        assert_eq!(
            stopped.state,
            CadenceState::Stopped {
                reason: CadenceStopReason::ConsentDenied,
            }
        );
        assert!(stopped.resume(3).is_err());
        assert_eq!(
            stopped.decide(20_000_000_001, &facts()).unwrap(),
            CadenceDecision::Idle
        );
    }

    #[test]
    fn critical_service_and_withdrawal_stop_without_claim_and_preserve_handoff_reason() {
        let first = enrollment();
        let due = first.due_at().unwrap();
        let mut both = facts();
        both.eligibility = CadenceEligibility::Denied;
        both.critical_service = true;
        for value in [first.clone(), first.pause(1).unwrap()] {
            assert_eq!(
                value.decide(due, &both).unwrap(),
                CadenceDecision::Stop(CadenceStopReason::CriticalService)
            );
            let stopped = value.apply_due(value.version, due, &both).unwrap();
            assert_eq!(
                stopped.state,
                CadenceState::Stopped {
                    reason: CadenceStopReason::CriticalService,
                }
            );
            assert_eq!(
                stopped.decide(due + 1, &facts()).unwrap(),
                CadenceDecision::Idle
            );
        }
        let claimed = first.apply_due(1, due, &facts()).unwrap();
        assert_eq!(
            claimed.decide(due, &both).unwrap(),
            CadenceDecision::Reconcile {
                operation_key: first.operation_key(),
            }
        );
    }

    #[test]
    fn unknown_effect_never_claims_again_and_only_exact_key_confirms() {
        let first = enrollment();
        let due = first.due_at().unwrap();
        let claimed = first.apply_due(1, due, &facts()).unwrap();
        let key = first.operation_key();
        let unknown = claimed.mark_unknown(2, &key).unwrap();
        assert_eq!(
            unknown.decide(due, &facts()).unwrap(),
            CadenceDecision::Reconcile {
                operation_key: key.clone(),
            }
        );
        assert!(unknown.apply_due(3, due, &facts()).is_err());
        assert!(unknown.confirm_effect(2, &key, due).is_err());
        assert!(unknown.confirm_effect(3, "other", due).is_err());
        assert!(unknown.cancel(3).is_err());
        assert!(unknown.cancel_unexecuted(3, "other").is_err());
        assert_eq!(
            unknown.cancel_unexecuted(3, &key).unwrap().state,
            CadenceState::Stopped {
                reason: CadenceStopReason::Cancelled,
            }
        );
        let next = unknown.confirm_effect(3, &key, due).unwrap();
        assert_eq!(next.step, 1);
        assert_ne!(next.operation_key(), key);
        assert!(next.confirm_effect(4, &key, due).is_err());
        let mut unknown_facts = facts();
        unknown_facts.activity_completed = None;
        assert_eq!(
            next.decide(due, &unknown_facts).unwrap(),
            CadenceDecision::Wait
        );
        unknown_facts.activity_completed = Some(false);
        assert_eq!(
            next.apply_due(4, due, &unknown_facts).unwrap().state,
            CadenceState::Completed
        );
    }

    #[test]
    fn deal_probability_is_a_separate_exact_source_fact() {
        let mut first = enrollment();
        first.definition.steps[0].condition = CadenceCondition::DealProbabilityAtLeast {
            basis_points: 7_500,
        };
        let due = first.due_at().unwrap();
        let mut f = facts();
        f.score = Some(100);
        assert_eq!(first.decide(due, &f).unwrap(), CadenceDecision::Wait);
        f.deal_probability_basis_points = Some(7_499);
        assert_eq!(
            first.decide(due, &f).unwrap(),
            CadenceDecision::Advance(None)
        );
        f.deal_probability_basis_points = Some(7_500);
        assert!(matches!(
            first.decide(due, &f).unwrap(),
            CadenceDecision::Claim { .. }
        ));
        first.definition.steps[0].condition = CadenceCondition::DealProbabilityAtLeast {
            basis_points: 10_001,
        };
        assert!(first.definition.validate().is_err());
    }

    #[test]
    fn assessment_is_explicit_versioned_and_bounded() {
        let first = enrollment();
        assert!(first.assessment.is_none());
        assert!(first.assess(1, 101, "Invalid").is_err());
        assert!(first.assess(2, 70, "Stale").is_err());
        let next = first.assess(1, 70, "Qualified by employee").unwrap();
        assert_eq!(next.assessment.as_ref().unwrap().score, 70);
        assert!(first.assessment.is_none());
        assert_eq!(next.version, 2);
    }

    #[test]
    fn claim_denial_and_reassignment_are_version_fenced() {
        let first = enrollment();
        assert!(
            first
                .reassign(2, SalesOwnerScope::Team("other".into()))
                .is_err()
        );
        let moved = first
            .reassign(1, SalesOwnerScope::Team("other".into()))
            .unwrap();
        assert_eq!(first.operation_key(), moved.operation_key());
        let due = moved.due_at().unwrap();
        let claimed = moved.apply_due(2, due, &facts()).unwrap();
        let stopped = claimed.deny_effect(3, &claimed.operation_key()).unwrap();
        assert_eq!(
            stopped.state,
            CadenceState::Stopped {
                reason: CadenceStopReason::ConsentDenied,
            }
        );
        assert!(stopped.apply_due(4, due, &facts()).is_err());
        let urgent = claimed
            .deny_critical_service(3, &claimed.operation_key())
            .unwrap();
        assert_eq!(
            urgent.state,
            CadenceState::Stopped {
                reason: CadenceStopReason::CriticalService,
            }
        );
        assert_eq!(urgent.version, 4);
        assert!(urgent.apply_due(4, due, &facts()).is_err());
        assert!(
            claimed
                .deny_critical_service(3, "different-operation")
                .is_err()
        );
    }
}
