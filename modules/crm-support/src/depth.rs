//! Support-owned validation for case depth and manual feedback.
use crate::{invalid, required_text};
use crm_module_sdk::SdkError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SurveyKind {
    Csat,
    Nps,
    Ces,
}

pub fn validate_score(kind: SurveyKind, score: i32) -> Result<(), SdkError> {
    let valid = match kind {
        SurveyKind::Csat => (1..=5).contains(&score),
        SurveyKind::Nps => (0..=10).contains(&score),
        SurveyKind::Ces => (1..=7).contains(&score),
    };
    if !valid {
        return Err(invalid("SUPPORT_FEEDBACK_SCORE_INVALID"));
    }
    Ok(())
}

pub fn validate_relationship(case_id: &str, related_case_id: &str) -> Result<(), SdkError> {
    let source = required_text(case_id, 200)?;
    let target = required_text(related_case_id, 200)?;
    if source == target {
        return Err(invalid("SUPPORT_RELATIONSHIP_SELF"));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SuggestionOutcome {
    Suggested,
    Opened,
    Helpful,
    Solved,
    CaseNeeded,
}

pub fn validate_outcome(from: SuggestionOutcome, to: SuggestionOutcome) -> Result<(), SdkError> {
    use SuggestionOutcome::{CaseNeeded, Helpful, Opened, Solved, Suggested};
    if matches!(
        (from, to),
        (Suggested, Opened | Helpful | Solved | CaseNeeded)
            | (Opened, Helpful | Solved | CaseNeeded)
            | (Helpful, Solved | CaseNeeded)
    ) {
        Ok(())
    } else {
        Err(invalid("SUPPORT_SUGGESTION_OUTCOME_INVALID"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn score_boundaries() {
        for (kind, min, max) in [
            (SurveyKind::Csat, 1, 5),
            (SurveyKind::Nps, 0, 10),
            (SurveyKind::Ces, 1, 7),
        ] {
            assert!(validate_score(kind, min).is_ok());
            assert!(validate_score(kind, max).is_ok());
            assert!(validate_score(kind, min - 1).is_err());
            assert!(validate_score(kind, max + 1).is_err());
        }
    }

    #[test]
    fn relationship_rejects_self() {
        assert!(validate_relationship("a", "a").is_err());
        assert!(validate_relationship("a", " a ").is_err());
        assert!(validate_relationship("a", "b").is_ok());
    }

    #[test]
    fn terminal_outcomes_cannot_be_rewritten() {
        use SuggestionOutcome::{CaseNeeded, Helpful, Opened, Solved, Suggested};
        for from in [Solved, CaseNeeded] {
            for to in [Suggested, Opened, Helpful, Solved, CaseNeeded] {
                assert!(validate_outcome(from, to).is_err());
            }
        }
        assert!(validate_outcome(Suggested, Opened).is_ok());
        assert!(validate_outcome(Opened, Helpful).is_ok());
        assert!(validate_outcome(Helpful, Solved).is_ok());
        assert!(validate_outcome(Opened, CaseNeeded).is_ok());
    }
}
