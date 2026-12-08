//! Customer Success owns relationship roles, reviews and explicit risk decisions.
use crate::{HealthFactor, HealthSnapshot, HealthSnapshotStatus};
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid Customer Success review input.",
    )
}

fn id(value: &str) -> Result<(), SdkError> {
    if value.trim() != value || value.contains('/') || RecordId::try_new(value).is_err() {
        return Err(invalid("CUSTOMER_SUCCESS_REVIEW_ID_INVALID"));
    }
    Ok(())
}

fn required(value: &str, max: usize) -> Result<(), SdkError> {
    if value.trim().is_empty() || value.len() > max {
        return Err(invalid("CUSTOMER_SUCCESS_REVIEW_TEXT_INVALID"));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StakeholderRole {
    ExecutiveSponsor,
    DecisionMaker,
    Champion,
    TechnicalOwner,
    FinanceContact,
}

pub const REQUIRED_STAKEHOLDER_ROLES: [StakeholderRole; 5] = [
    StakeholderRole::ExecutiveSponsor,
    StakeholderRole::DecisionMaker,
    StakeholderRole::Champion,
    StakeholderRole::TechnicalOwner,
    StakeholderRole::FinanceContact,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Stakeholder {
    pub party_id: String,
    pub contact_point_id: Option<String>,
    pub role: StakeholderRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StakeholderMap {
    pub account_id: String,
    pub account_version: i64,
    pub version: i64,
    pub stakeholders: Vec<Stakeholder>,
}

impl StakeholderMap {
    pub fn validate(&self) -> Result<(), SdkError> {
        id(&self.account_id)?;
        if self.account_version <= 0 || self.version <= 0 || self.stakeholders.len() > 100 {
            return Err(invalid("CUSTOMER_SUCCESS_STAKEHOLDER_MAP_INVALID"));
        }
        let mut keys = BTreeSet::new();
        for stakeholder in &self.stakeholders {
            id(&stakeholder.party_id)?;
            if let Some(contact) = &stakeholder.contact_point_id {
                id(contact)?;
            }
            if !keys.insert((&stakeholder.party_id, stakeholder.role)) {
                return Err(invalid("CUSTOMER_SUCCESS_STAKEHOLDER_DUPLICATE"));
            }
        }
        Ok(())
    }

    pub fn missing_roles(&self) -> Vec<StakeholderRole> {
        REQUIRED_STAKEHOLDER_ROLES
            .into_iter()
            .filter(|role| !self.stakeholders.iter().any(|entry| entry.role == *role))
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CustomerReviewKind {
    TouchPlan,
    BusinessReview,
}

/// The adapter verifies all Party and task references using typed capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CustomerReview {
    pub review_id: String,
    pub account_id: String,
    pub account_version: i64,
    pub version: i64,
    pub kind: CustomerReviewKind,
    pub scheduled_at_unix_nanos: i64,
    pub participant_party_ids: Vec<String>,
    pub agenda: String,
    pub outcomes: String,
    pub decisions: String,
    pub risks: String,
    pub next_action: String,
    pub follow_up_task_ids: Vec<String>,
}

impl CustomerReview {
    pub fn validate(&self) -> Result<(), SdkError> {
        id(&self.review_id)?;
        id(&self.account_id)?;
        if self.account_version <= 0
            || self.version <= 0
            || self.scheduled_at_unix_nanos < 0
            || self.participant_party_ids.is_empty()
        {
            return Err(invalid("CUSTOMER_SUCCESS_REVIEW_INVALID"));
        }
        required(&self.agenda, 4000)?;
        required(&self.next_action, 2000)?;
        for value in [&self.outcomes, &self.decisions, &self.risks] {
            if value.len() > 4000 {
                return Err(invalid("CUSTOMER_SUCCESS_REVIEW_TEXT_INVALID"));
            }
        }
        for references in [&self.participant_party_ids, &self.follow_up_task_ids] {
            let mut seen = BTreeSet::new();
            if references.len() > 100 {
                return Err(invalid("CUSTOMER_SUCCESS_REVIEW_REFERENCE_LIMIT"));
            }
            for reference in references {
                id(reference)?;
                if !seen.insert(reference) {
                    return Err(invalid("CUSTOMER_SUCCESS_REVIEW_REFERENCE_DUPLICATE"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RiskPlaybook {
    pub playbook_id: String,
    pub account_id: String,
    pub account_version: i64,
    pub version: i64,
    pub title: String,
    pub score_at_or_below: u8,
    pub action_subject: String,
    pub action_description: String,
    pub approved_by: String,
}

impl RiskPlaybook {
    pub fn validate(&self) -> Result<(), SdkError> {
        id(&self.playbook_id)?;
        id(&self.account_id)?;
        if self.account_version <= 0 || self.version <= 0 || self.score_at_or_below > 100 {
            return Err(invalid("CUSTOMER_SUCCESS_PLAYBOOK_INVALID"));
        }
        required(&self.title, 200)?;
        required(&self.action_subject, 200)?;
        required(&self.action_description, 4000)?;
        required(&self.approved_by, 320)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RiskDecision {
    InsufficientData,
    BelowThreshold,
    AlreadyAtRisk,
    ThresholdCrossed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RiskEvaluation {
    pub account_id: String,
    pub playbook_id: String,
    pub playbook_version: i64,
    pub snapshot_id: String,
    pub previous_snapshot_id: Option<String>,
    pub snapshot_score: Option<u8>,
    pub score_at_or_below: u8,
    pub decision: RiskDecision,
    pub factors: Vec<HealthFactor>,
    pub reason_codes: Vec<String>,
    pub task_id: Option<String>,
}

/// The previous snapshot is the immediately preceding complete snapshot of
/// this Account. The adapter resolves it from immutable owner history.
pub fn evaluate_risk(
    tenant: &str,
    playbook: &RiskPlaybook,
    snapshot: &HealthSnapshot,
    previous: Option<&HealthSnapshot>,
) -> Result<RiskEvaluation, SdkError> {
    playbook.validate()?;
    id(tenant)?;
    if snapshot.account_id != playbook.account_id
        || previous.is_some_and(|prior| {
            prior.account_id != snapshot.account_id
                || prior.status != HealthSnapshotStatus::Complete
                || prior.score.is_none()
                || (prior.created_at_unix_nanos, &prior.snapshot_id)
                    >= (snapshot.created_at_unix_nanos, &snapshot.snapshot_id)
        })
    {
        return Err(invalid("CUSTOMER_SUCCESS_RISK_SNAPSHOT_CONTEXT_INVALID"));
    }
    let decision = match (snapshot.status, snapshot.score) {
        (HealthSnapshotStatus::Complete, Some(score)) if score > playbook.score_at_or_below => {
            RiskDecision::BelowThreshold
        }
        (HealthSnapshotStatus::Complete, Some(_))
            if previous
                .and_then(|prior| prior.score)
                .is_some_and(|score| score <= playbook.score_at_or_below) =>
        {
            RiskDecision::AlreadyAtRisk
        }
        (HealthSnapshotStatus::Complete, Some(_)) => RiskDecision::ThresholdCrossed,
        _ => RiskDecision::InsufficientData,
    };
    let task_id = if decision == RiskDecision::ThresholdCrossed {
        let bytes = serde_json::to_vec(&(
            tenant,
            &playbook.account_id,
            &playbook.playbook_id,
            playbook.version,
            &snapshot.snapshot_id,
        ))
        .map_err(|_| invalid("CUSTOMER_SUCCESS_RISK_ID_ENCODE_FAILED"))?;
        Some(format!("cs-risk-{:x}", Sha256::digest(bytes)))
    } else {
        None
    };
    Ok(RiskEvaluation {
        account_id: snapshot.account_id.clone(),
        playbook_id: playbook.playbook_id.clone(),
        playbook_version: playbook.version,
        snapshot_id: snapshot.snapshot_id.clone(),
        previous_snapshot_id: previous.map(|prior| prior.snapshot_id.clone()),
        snapshot_score: snapshot.score,
        score_at_or_below: playbook.score_at_or_below,
        decision,
        factors: snapshot.factors.clone(),
        reason_codes: snapshot.reason_codes.clone(),
        task_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coverage_reports_missing_roles_and_rejects_duplicate_assignments() {
        let stakeholder = Stakeholder {
            party_id: "party-1".into(),
            contact_point_id: Some("contact-1".into()),
            role: StakeholderRole::Champion,
        };
        let mut map = StakeholderMap {
            account_id: "account-1".into(),
            account_version: 1,
            version: 1,
            stakeholders: vec![stakeholder.clone()],
        };
        assert!(map.validate().is_ok());
        assert_eq!(map.missing_roles().len(), 4);
        assert!(!map.missing_roles().contains(&StakeholderRole::Champion));
        map.stakeholders.push(stakeholder);
        assert!(map.validate().is_err());
    }

    #[test]
    fn review_requires_participants_agenda_and_next_action() {
        let mut review = CustomerReview {
            review_id: "review-1".into(),
            account_id: "account-1".into(),
            account_version: 1,
            version: 1,
            kind: CustomerReviewKind::BusinessReview,
            scheduled_at_unix_nanos: 100,
            participant_party_ids: vec!["party-1".into()],
            agenda: "Renewal".into(),
            outcomes: String::new(),
            decisions: String::new(),
            risks: String::new(),
            next_action: "Confirm milestones".into(),
            follow_up_task_ids: vec!["task-1".into()],
        };
        assert!(review.validate().is_ok());
        review.participant_party_ids.clear();
        assert!(review.validate().is_err());
    }

    fn health(id: &str, score: Option<u8>, at: i64) -> HealthSnapshot {
        HealthSnapshot {
            snapshot_id: id.into(),
            account_id: "account-1".into(),
            plan_id: None,
            rubric_version: crate::HEALTH_RUBRIC_V1.into(),
            status: if score.is_some() {
                HealthSnapshotStatus::Complete
            } else {
                HealthSnapshotStatus::InsufficientData
            },
            score,
            band: crate::HealthBand::Unknown,
            healthy_threshold: 75,
            watch_threshold: 50,
            factors: vec![],
            reason_codes: vec!["health-source".into()],
            sources: vec![],
            inputs: crate::HealthInputs {
                captured_at_unix_nanos: at,
                account: None,
                customer360: None,
                support_cases: None,
                support_events: None,
                sales_deals: None,
                support_complete: false,
                support_events_complete: false,
                sales_complete: false,
                adoption: None,
            },
            version: 1,
            created_at_unix_nanos: at,
        }
    }

    #[test]
    fn risk_crossing_is_deterministic_and_recovers_before_next_alert() {
        let mut playbook = RiskPlaybook {
            playbook_id: "playbook-1".into(),
            account_id: "account-1".into(),
            account_version: 1,
            version: 1,
            title: "Risk recovery".into(),
            score_at_or_below: 40,
            action_subject: "Review risk".into(),
            action_description: "Discuss remediation".into(),
            approved_by: "owner@example.test".into(),
        };
        let good = health("good", Some(80), 1);
        let low = health("low", Some(30), 2);
        let still_low = health("still-low", Some(20), 3);
        let unknown = health("unknown", None, 4);
        let recovered = health("recovered", Some(80), 5);
        let again = health("again", Some(30), 6);
        let crossing = evaluate_risk("tenant-1", &playbook, &low, Some(&good)).unwrap();
        assert_eq!(crossing.decision, RiskDecision::ThresholdCrossed);
        assert!(crossing.task_id.is_some());
        assert_eq!(
            crossing,
            evaluate_risk("tenant-1", &playbook, &low, Some(&good)).unwrap()
        );
        let repeat = evaluate_risk("tenant-1", &playbook, &still_low, Some(&low)).unwrap();
        assert_eq!(repeat.decision, RiskDecision::AlreadyAtRisk);
        assert!(repeat.task_id.is_none());
        let insufficient =
            evaluate_risk("tenant-1", &playbook, &unknown, Some(&still_low)).unwrap();
        assert_eq!(insufficient.decision, RiskDecision::InsufficientData);
        assert!(insufficient.task_id.is_none());
        let reset = evaluate_risk("tenant-1", &playbook, &recovered, Some(&still_low)).unwrap();
        assert_eq!(reset.decision, RiskDecision::BelowThreshold);
        let next = evaluate_risk("tenant-1", &playbook, &again, Some(&recovered)).unwrap();
        assert_ne!(crossing.task_id, next.task_id);
        assert!(evaluate_risk("tenant-1", &playbook, &low, Some(&again)).is_err());
        assert_ne!(
            crossing.task_id,
            evaluate_risk("tenant-2", &playbook, &low, Some(&good))
                .unwrap()
                .task_id
        );
        playbook.version = 2;
        assert_ne!(
            crossing.task_id,
            evaluate_risk("tenant-1", &playbook, &low, Some(&good))
                .unwrap()
                .task_id
        );
    }

    #[test]
    fn playbook_requires_approved_action_and_bounded_threshold() {
        let mut playbook = RiskPlaybook {
            playbook_id: "playbook-1".into(),
            account_id: "account-1".into(),
            account_version: 1,
            version: 1,
            title: "Risk recovery".into(),
            score_at_or_below: 40,
            action_subject: "Review risk".into(),
            action_description: "Discuss remediation".into(),
            approved_by: "owner@example.test".into(),
        };
        assert!(playbook.validate().is_ok());
        playbook.score_at_or_below = 101;
        assert!(playbook.validate().is_err());
        playbook.score_at_or_below = 40;
        playbook.approved_by.clear();
        assert!(playbook.validate().is_err());
    }
}
