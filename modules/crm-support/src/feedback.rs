//! Documented internal feedback; no outbound delivery or respondent identity.
use crate::{
    depth::{SurveyKind, validate_score},
    required_text,
};
use crm_module_sdk::SdkError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    ContactNote,
    DocumentReference,
    StaffAttestation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Answer(i32),
    NoResponse,
}

pub fn validate(
    kind: SurveyKind,
    outcome: Outcome,
    reference: &str,
    evidence: &str,
    correction: &str,
    version: i64,
) -> Result<(), SdkError> {
    if required_text(reference, 200)? != reference {
        return Err(crate::invalid("SUPPORT_FEEDBACK_REFERENCE_INVALID"));
    }
    required_text(evidence, 4000)?;
    if version <= 0 || (version == 1 && !correction.is_empty()) {
        return Err(crate::invalid("SUPPORT_FEEDBACK_CORRECTION_INVALID"));
    }
    if version > 1 {
        required_text(correction, 4000)?;
    }
    if let Outcome::Answer(score) = outcome {
        validate_score(kind, score)?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Sample {
    pub responses: u32,
    pub no_response: u32,
    pub total_score: i64,
    pub positive: u32,
    pub promoters: u32,
    pub detractors: u32,
}

impl Sample {
    fn record(&mut self, kind: SurveyKind, outcome: Outcome) -> Result<(), SdkError> {
        match outcome {
            Outcome::NoResponse => self.no_response += 1,
            Outcome::Answer(score) => {
                validate_score(kind, score)?;
                self.responses += 1;
                self.total_score += i64::from(score);
                match kind {
                    SurveyKind::Csat => self.positive += u32::from(score >= 4),
                    SurveyKind::Nps => {
                        self.promoters += u32::from(score >= 9);
                        self.detractors += u32::from(score <= 6);
                    }
                    SurveyKind::Ces => (),
                }
            }
        }
        Ok(())
    }

    pub fn attempts(self) -> u32 {
        self.responses + self.no_response
    }

    /// Thousandths of percent (CSAT), percentage points (NPS), or score (CES).
    /// The signed integer quotient truncates toward zero.
    pub fn metric_milli(self, kind: SurveyKind) -> Option<i64> {
        if self.responses == 0 {
            return None;
        }
        let denominator = i64::from(self.responses);
        Some(match kind {
            SurveyKind::Csat => 100_000 * i64::from(self.positive) / denominator,
            SurveyKind::Nps => {
                100_000 * (i64::from(self.promoters) - i64::from(self.detractors)) / denominator
            }
            SurveyKind::Ces => 1000 * self.total_score / denominator,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Summary {
    pub csat: Sample,
    pub nps: Sample,
    pub ces: Sample,
}

impl Summary {
    pub fn record(&mut self, kind: SurveyKind, outcome: Outcome) -> Result<(), SdkError> {
        match kind {
            SurveyKind::Csat => self.csat.record(kind, outcome),
            SurveyKind::Nps => self.nps.record(kind, outcome),
            SurveyKind::Ces => self.ces.record(kind, outcome),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn response_and_no_response_are_not_interchangeable() {
        let mut summary = Summary::default();
        for outcome in [Outcome::Answer(5), Outcome::Answer(2), Outcome::NoResponse] {
            summary.record(SurveyKind::Csat, outcome).unwrap();
        }
        for outcome in [Outcome::Answer(10), Outcome::Answer(9), Outcome::Answer(3)] {
            summary.record(SurveyKind::Nps, outcome).unwrap();
        }
        for outcome in [Outcome::Answer(3), Outcome::Answer(5)] {
            summary.record(SurveyKind::Ces, outcome).unwrap();
        }
        assert_eq!(summary.csat.responses, 2);
        assert_eq!(summary.csat.attempts(), 3);
        assert_eq!(summary.csat.metric_milli(SurveyKind::Csat), Some(50_000));
        assert_eq!(summary.nps.metric_milli(SurveyKind::Nps), Some(33_333));
        assert_eq!(summary.ces.metric_milli(SurveyKind::Ces), Some(4_000));
        assert_eq!(Sample::default().metric_milli(SurveyKind::Ces), None);
    }

    #[test]
    fn provenance_and_correction_are_required() {
        assert!(validate(SurveyKind::Csat, Outcome::Answer(0), "ref", "note", "", 1).is_err());
        assert!(validate(SurveyKind::Nps, Outcome::Answer(0), "ref", "note", "", 1).is_ok());
        assert!(validate(SurveyKind::Ces, Outcome::NoResponse, "ref", "note", "", 1).is_ok());
        assert!(validate(SurveyKind::Ces, Outcome::NoResponse, "ref", "", "", 1).is_err());
        assert!(validate(SurveyKind::Ces, Outcome::NoResponse, "ref", "note", "", 2).is_err());
        assert!(
            validate(
                SurveyKind::Ces,
                Outcome::NoResponse,
                "ref",
                "note",
                "correction",
                2
            )
            .is_ok()
        );
        assert!(validate(SurveyKind::Ces, Outcome::NoResponse, " ref", "note", "", 1).is_err());
    }
}
