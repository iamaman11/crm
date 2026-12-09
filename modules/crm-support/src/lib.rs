#![forbid(unsafe_code)]

//! Original Support owner for the manual case lifecycle.
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};

pub mod depth;
pub mod feedback;
pub mod reporting;
pub mod routing;
pub mod sla;

pub const MODULE_ID: &str = "crm.support";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaseStatus {
    Open,
    InProgress,
    Resolved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Low,
    Normal,
    High,
    Urgent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LifecycleCommand {
    Start,
    Resolve,
    Reopen,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transition {
    pub from: CaseStatus,
    pub to: CaseStatus,
    pub reason: String,
    pub version: i64,
}

fn conflict(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::Conflict,
        false,
        "Case state has changed.",
    )
}

fn invalid(code: &'static str) -> SdkError {
    SdkError::new(
        code,
        ErrorCategory::InvalidArgument,
        false,
        "Invalid case input.",
    )
}

pub fn next_version(current: i64, expected: i64) -> Result<i64, SdkError> {
    if current <= 0 || current != expected {
        return Err(conflict("SUPPORT_CASE_VERSION_CONFLICT"));
    }
    current
        .checked_add(1)
        .ok_or_else(|| conflict("SUPPORT_CASE_VERSION_EXHAUSTED"))
}

pub fn required_text(value: &str, max: usize) -> Result<String, SdkError> {
    let value = value.trim();
    if value.is_empty() || value.len() > max {
        return Err(invalid("SUPPORT_TEXT_INVALID"));
    }
    Ok(value.to_owned())
}

pub fn transition(
    status: CaseStatus,
    current: i64,
    expected: i64,
    command: LifecycleCommand,
    reason: &str,
) -> Result<Transition, SdkError> {
    let version = next_version(current, expected)?;
    let to = match (status, command) {
        (CaseStatus::Open, LifecycleCommand::Start) => CaseStatus::InProgress,
        (CaseStatus::Open | CaseStatus::InProgress, LifecycleCommand::Resolve) => {
            CaseStatus::Resolved
        }
        (CaseStatus::Resolved, LifecycleCommand::Reopen) => CaseStatus::Open,
        _ => return Err(conflict("SUPPORT_CASE_TRANSITION_NOT_ALLOWED")),
    };
    let reason = reason.trim();
    if command == LifecycleCommand::Start && !reason.is_empty() {
        return Err(invalid("SUPPORT_CASE_REASON_INVALID"));
    }
    let reason = if command == LifecycleCommand::Start {
        String::new()
    } else {
        required_text(reason, 4000)?
    };
    Ok(Transition {
        from: status,
        to,
        reason,
        version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_status_command_pairs() {
        use CaseStatus::{InProgress, Open, Resolved};
        use LifecycleCommand::{Reopen, Resolve, Start};
        for status in [Open, InProgress, Resolved] {
            for command in [Start, Resolve, Reopen] {
                let expected = match (status, command) {
                    (Open, Start) => Some(InProgress),
                    (Open | InProgress, Resolve) => Some(Resolved),
                    (Resolved, Reopen) => Some(Open),
                    _ => None,
                };
                let reason = if command == Start { "" } else { " reason " };
                let result = transition(status, 7, 7, command, reason);
                assert_eq!(
                    result.ok().map(|t| (t.to, t.version)),
                    expected.map(|s| (s, 8))
                );
            }
        }
    }

    #[test]
    fn text_bounds_are_checked_before_persistence() {
        assert_eq!(required_text(" a ", 1).unwrap(), "a");
        assert!(required_text(" ", 1).is_err());
        assert!(required_text("ab", 1).is_err());
        assert!(next_version(0, 0).is_err());
    }

    #[test]
    fn reasons_and_cas() {
        use CaseStatus::{Open, Resolved};
        use LifecycleCommand::{Reopen, Resolve, Start};
        assert!(transition(Open, 1, 2, Start, "").is_err());
        assert!(transition(Open, 1, 1, Resolve, " ").is_err());
        assert!(transition(Resolved, 1, 1, Reopen, " ").is_err());
        assert!(transition(Open, 1, 1, Start, "reason").is_err());
        assert!(next_version(i64::MAX, i64::MAX).is_err());
        assert_eq!(
            transition(Open, 1, 1, Resolve, " done ").unwrap().reason,
            "done"
        );
    }
}

pub mod reply_templates {
    use super::*;
    use std::collections::BTreeSet;

    /// A bounded staff macro, not an arbitrary workflow interpreter.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum MacroAction {
        Start,
        Resolve,
    }

    impl MacroAction {
        pub fn as_str(self) -> &'static str {
            match self {
                Self::Start => "start",
                Self::Resolve => "resolve",
            }
        }

        pub fn lifecycle(self) -> LifecycleCommand {
            match self {
                Self::Start => LifecycleCommand::Start,
                Self::Resolve => LifecycleCommand::Resolve,
            }
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    pub struct Content {
        pub name: String,
        pub text: String,
        pub steps: Vec<String>,
        pub active: bool,
    }

    impl Content {
        pub fn validate(self) -> Result<Self, SdkError> {
            if self.steps.len() > 20 {
                return Err(invalid("SUPPORT_TEMPLATE_TOO_MANY_STEPS"));
            }
            let name = required_text(&self.name, 200)?;
            let text = required_text(&self.text, 16000)?;
            let steps = self
                .steps
                .iter()
                .map(|step| required_text(step, 500))
                .collect::<Result<Vec<_>, _>>()?;
            if steps.iter().collect::<BTreeSet<_>>().len() != steps.len() {
                return Err(invalid("SUPPORT_TEMPLATE_DUPLICATE_STEP"));
            }
            Ok(Self {
                name,
                text,
                steps,
                active: self.active,
            })
        }
    }

    pub fn confirm_steps(expected: &[String], completed: &[String]) -> Result<(), SdkError> {
        if expected != completed {
            return Err(invalid("SUPPORT_TEMPLATE_STEPS_INCOMPLETE"));
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn guide_requires_each_exact_step_and_rejects_duplicate_configuration() {
            let content = Content {
                name: " Follow-up ".into(),
                text: " Reply ".into(),
                steps: vec![" Check contract ".into(), "Confirm outcome".into()],
                active: true,
            }
            .validate()
            .unwrap();
            assert_eq!(content.name, "Follow-up");
            assert!(confirm_steps(&content.steps, &content.steps[..1]).is_err());
            assert!(confirm_steps(&content.steps, &content.steps).is_ok());
            assert!(
                Content {
                    steps: vec!["Same".into(), " Same ".into()],
                    ..content
                }
                .validate()
                .is_err()
            );
        }
    }
}
