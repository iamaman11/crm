//! Tenant-independent decisions for the pre-Deal inbound interest lifecycle.
use crm_module_sdk::{ErrorCategory, RecordId, SdkError};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeadStatus {
    New,
    Qualified,
    Rejected,
    Converted,
}

impl LeadStatus {
    pub const fn can_decide(self) -> bool {
        matches!(self, Self::New)
    }

    pub const fn can_convert(self) -> bool {
        matches!(self, Self::Qualified)
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LeadDecision {
    Qualify,
    Reject,
}

impl LeadDecision {
    pub const fn status(self) -> LeadStatus {
        match self {
            Self::Qualify => LeadStatus::Qualified,
            Self::Reject => LeadStatus::Rejected,
        }
    }

    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::Qualify => "qualified",
            Self::Reject => "rejected",
        }
    }
}

/// Revision 1 is an explicit, deterministic staff assessment, not an inferred
/// customer fact or permission to perform a commercial action.
pub const LEAD_ASSESSMENT_MODEL_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssessmentFact {
    Unknown,
    No,
    Yes,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssessmentRecommendation {
    Review,
    NotRecommended,
    Qualify,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssessmentInput {
    pub model_version: u32,
    pub need: AssessmentFact,
    pub fit: AssessmentFact,
    pub budget: AssessmentFact,
    pub timing: AssessmentFact,
    pub source_note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeadAssessment {
    pub input: AssessmentInput,
    pub score: Option<u32>,
    pub recommendation: AssessmentRecommendation,
}

impl LeadAssessment {
    pub fn evaluate(mut input: AssessmentInput) -> Result<Self, SdkError> {
        if input.model_version != LEAD_ASSESSMENT_MODEL_VERSION {
            return Err(invalid("SALES_LEAD_ASSESSMENT_MODEL_UNKNOWN"));
        }
        input.source_note = text(
            &input.source_note,
            500,
            "SALES_LEAD_ASSESSMENT_SOURCE_REQUIRED",
        )?;
        let facts = [input.need, input.fit, input.budget, input.timing];
        let (score, recommendation) = if facts.contains(&AssessmentFact::Unknown) {
            (None, AssessmentRecommendation::Review)
        } else {
            let score = facts
                .iter()
                .filter(|fact| **fact == AssessmentFact::Yes)
                .count() as u32
                * 25;
            let recommendation = if score >= 75
                && input.need == AssessmentFact::Yes
                && input.fit == AssessmentFact::Yes
            {
                AssessmentRecommendation::Qualify
            } else {
                AssessmentRecommendation::NotRecommended
            };
            (Some(score), recommendation)
        };
        Ok(Self {
            input,
            score,
            recommendation,
        })
    }

    pub fn validate(&self) -> Result<(), SdkError> {
        if Self::evaluate(self.input.clone())? != *self {
            return Err(invalid("SALES_LEAD_ASSESSMENT_EVIDENCE_INVALID"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct Lead {
    pub id: RecordId,
    pub original_party_id: RecordId,
    pub name: String,
    pub status: LeadStatus,
    pub reason: String,
    pub deal_id: Option<RecordId>,
    pub version: i64,
    pub assessment: Option<LeadAssessment>,
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid lead input.",
    )
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Lead state has changed.",
    )
}

fn text(value: &str, max: usize, code: &'static str) -> Result<String, SdkError> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.chars().count() > max || trimmed.chars().any(char::is_control)
    {
        return Err(invalid(code));
    }
    Ok(trimmed.to_owned())
}

impl Lead {
    pub fn create(id: RecordId, original_party_id: RecordId, name: &str) -> Result<Self, SdkError> {
        Ok(Self {
            id,
            original_party_id,
            name: text(name, 200, "SALES_LEAD_NAME_INVALID")?,
            status: LeadStatus::New,
            reason: String::new(),
            deal_id: None,
            version: 1,
            assessment: None,
        })
    }

    pub fn decide(
        &self,
        expected: i64,
        decision: LeadDecision,
        reason: &str,
    ) -> Result<Self, SdkError> {
        self.check_version(expected)?;
        if !self.status.can_decide() {
            return Err(conflict("SALES_LEAD_DECISION_NOT_ALLOWED"));
        }
        Ok(Self {
            status: decision.status(),
            reason: text(reason, 500, "SALES_LEAD_REASON_REQUIRED")?,
            version: 2,
            ..self.clone()
        })
    }

    pub fn decide_with_assessment(
        &self,
        expected: i64,
        decision: LeadDecision,
        reason: &str,
        assessment: LeadAssessment,
    ) -> Result<Self, SdkError> {
        assessment.validate()?;
        if matches!(decision, LeadDecision::Qualify)
            && assessment.recommendation != AssessmentRecommendation::Qualify
        {
            return Err(invalid("SALES_LEAD_ASSESSMENT_NOT_QUALIFIED"));
        }
        let mut lead = self.decide(expected, decision, reason)?;
        lead.assessment = Some(assessment);
        Ok(lead)
    }

    pub fn check_conversion(&self, expected: i64) -> Result<(), SdkError> {
        self.check_version(expected)?;
        if !self.status.can_convert() {
            return Err(conflict("SALES_LEAD_CONVERSION_NOT_ALLOWED"));
        }
        Ok(())
    }

    fn check_version(&self, expected: i64) -> Result<(), SdkError> {
        if self.version != expected {
            return Err(conflict("SALES_LEAD_VERSION_CONFLICT"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qualification_assessment_is_versioned_explainable_and_fails_closed() {
        use AssessmentFact::{No, Unknown, Yes};
        use AssessmentRecommendation::{NotRecommended, Qualify, Review};
        let input = AssessmentInput {
            model_version: LEAD_ASSESSMENT_MODEL_VERSION,
            need: Yes,
            fit: Yes,
            budget: Yes,
            timing: No,
            source_note: "  Discovery meeting  ".into(),
        };
        let assessment = LeadAssessment::evaluate(input.clone()).unwrap();
        assert_eq!(assessment.score, Some(75));
        assert_eq!(assessment.recommendation, Qualify);
        assert_eq!(assessment.input.source_note, "Discovery meeting");
        assert!(assessment.validate().is_ok());
        for (need, fit, budget, timing, score, recommendation) in [
            (Yes, Yes, Yes, Yes, Some(100), Qualify),
            (Yes, Yes, No, No, Some(50), NotRecommended),
            (No, Yes, Yes, Yes, Some(75), NotRecommended),
            (Yes, No, Yes, Yes, Some(75), NotRecommended),
            (Yes, Yes, Unknown, Yes, None, Review),
            (Unknown, Yes, Yes, Yes, None, Review),
        ] {
            let value = LeadAssessment::evaluate(AssessmentInput {
                need,
                fit,
                budget,
                timing,
                ..input.clone()
            })
            .unwrap();
            assert_eq!((value.score, value.recommendation), (score, recommendation));
        }
        assert!(
            LeadAssessment::evaluate(AssessmentInput {
                model_version: 2,
                ..input.clone()
            })
            .is_err()
        );
        assert!(
            LeadAssessment::evaluate(AssessmentInput {
                source_note: " ".into(),
                ..input.clone()
            })
            .is_err()
        );
        let lead = Lead::create(
            RecordId::try_new("lead").unwrap(),
            RecordId::try_new("party").unwrap(),
            "Referral",
        )
        .unwrap();
        let qualified = lead
            .decide_with_assessment(1, LeadDecision::Qualify, "Reviewed", assessment.clone())
            .unwrap();
        assert_eq!(qualified.assessment, Some(assessment.clone()));
        let mut forged = assessment.clone();
        forged.score = Some(100);
        assert!(
            lead.decide_with_assessment(1, LeadDecision::Qualify, "Reviewed", forged)
                .is_err()
        );
        let incomplete = LeadAssessment::evaluate(AssessmentInput {
            timing: Unknown,
            ..input
        })
        .unwrap();
        assert!(
            lead.decide_with_assessment(1, LeadDecision::Qualify, "Reviewed", incomplete)
                .is_err()
        );
        assert!(lead.assessment.is_none());
    }

    #[test]
    fn decisions_require_reasons_and_a_current_new_lead() {
        let id = |value: &str| RecordId::try_new(value).unwrap();
        let new = Lead::create(id("lead"), id("party"), "  Referral ").unwrap();
        assert_eq!(new.name, "Referral");
        assert!(new.check_conversion(1).is_err());
        assert!(new.decide(1, LeadDecision::Qualify, " ").is_err());
        assert!(new.decide(2, LeadDecision::Qualify, "Budget").is_err());

        let qualified = new.decide(1, LeadDecision::Qualify, " Budget ").unwrap();
        assert_eq!(qualified.reason, "Budget");
        assert!(qualified.check_conversion(2).is_ok());
        assert!(qualified.check_conversion(1).is_err());
        assert!(
            qualified
                .decide(2, LeadDecision::Reject, "Changed")
                .is_err()
        );
        let rejected = new.decide(1, LeadDecision::Reject, "No fit").unwrap();
        assert!(rejected.check_conversion(2).is_err());
    }
}
