//! Bounded approval configuration for the original Activities Deal follow-up.
//! No workflow interpreter, scheduler, permission grant or alternate Task owner.
use crm_module_sdk::{ErrorCategory, SdkError};

pub const MAX_APPROVAL_WINDOW_SECONDS: i64 = 2_592_000;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    #[default]
    None,
    Single,
    Serial,
    Parallel,
}

impl ApprovalMode {
    pub const fn code(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Single => "single",
            Self::Serial => "serial",
            Self::Parallel => "parallel",
        }
    }

    pub fn from_code(value: &str) -> Result<Self, SdkError> {
        match value {
            "none" => Ok(Self::None),
            "single" => Ok(Self::Single),
            "serial" => Ok(Self::Serial),
            "parallel" => Ok(Self::Parallel),
            _ => Err(invalid()),
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct ApprovalPolicy {
    pub mode: ApprovalMode,
    pub first_approver: String,
    pub second_approver: String,
    pub delay_seconds: i64,
    pub expiry_seconds: i64,
    pub join_any: bool,
}

/// An action uses the same approval policy and escalation invariants as a
/// whole run. Absence of this policy means no additional action gate.
#[derive(Clone, Debug, Eq, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct ActionApprovalPolicy {
    #[serde(flatten)]
    pub policy: ApprovalPolicy,
    pub escalation_slot: i64,
    pub escalation_approver: String,
    pub escalation_after_seconds: i64,
}

impl ActionApprovalPolicy {
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.policy.mode == ApprovalMode::None {
            return Err(invalid());
        }
        self.policy.validate(true)?;
        self.policy.validate_escalation(
            self.escalation_slot,
            &self.escalation_approver,
            self.escalation_after_seconds,
        )
    }

    pub fn approvers(&self) -> impl Iterator<Item = &str> {
        [
            self.policy.first_approver.as_str(),
            self.policy.second_approver.as_str(),
            self.escalation_approver.as_str(),
        ]
        .into_iter()
        .filter(|email| !email.is_empty())
    }
}

fn invalid() -> SdkError {
    SdkError::new(
        "ACTIVITIES_AUTOMATION_APPROVAL_POLICY_INVALID",
        ErrorCategory::InvalidArgument,
        false,
        "Invalid approval policy",
    )
}

fn human_identity(value: &str) -> bool {
    (3..=254).contains(&value.len())
        && value.trim() == value
        && !value.to_ascii_lowercase().starts_with("service:")
        && !value.chars().any(char::is_control)
}

impl ApprovalPolicy {
    /// A single explicit escalation target may take one undecided slot.
    /// The original expiry, join and required human vote remain unchanged.
    pub fn validate_escalation(
        &self,
        slot: i64,
        approver: &str,
        after_seconds: i64,
    ) -> Result<(), SdkError> {
        if slot == 0 && approver.is_empty() && after_seconds == 0 {
            return Ok(());
        }
        if self.mode == ApprovalMode::None
            || !(slot == 1 || (slot == 2 && self.mode != ApprovalMode::Single))
            || !human_identity(approver)
            || approver == self.first_approver
            || approver == self.second_approver
            || !(1..self.expiry_seconds).contains(&after_seconds)
        {
            return Err(invalid());
        }
        Ok(())
    }

    /// Membership and current Admin role are separately enforced by Access/D1.
    pub fn validate(&self, supports_approval: bool) -> Result<(), SdkError> {
        if self.mode == ApprovalMode::None {
            return if self.first_approver.is_empty()
                && self.second_approver.is_empty()
                && self.delay_seconds == 0
                && self.expiry_seconds == 0
                && !self.join_any
            {
                Ok(())
            } else {
                Err(invalid())
            };
        }
        let second_valid = match self.mode {
            ApprovalMode::Single => self.second_approver.is_empty(),
            ApprovalMode::Serial | ApprovalMode::Parallel => {
                human_identity(&self.second_approver) && self.second_approver != self.first_approver
            }
            ApprovalMode::None => false,
        };
        if !supports_approval
            || (self.join_any && self.mode != ApprovalMode::Parallel)
            || !human_identity(&self.first_approver)
            || !second_valid
            || self.delay_seconds < 0
            || !(1..=MAX_APPROVAL_WINDOW_SECONDS).contains(&self.expiry_seconds)
            || self.delay_seconds >= self.expiry_seconds
        {
            return Err(invalid());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(mode: ApprovalMode) -> ApprovalPolicy {
        ApprovalPolicy {
            mode,
            first_approver: "alice@example.test".into(),
            second_approver: if mode == ApprovalMode::Single {
                String::new()
            } else {
                "bob@example.test".into()
            },
            delay_seconds: 10,
            expiry_seconds: 60,
            join_any: false,
        }
    }

    #[test]
    fn legacy_rules_and_bounded_modes() {
        assert!(ApprovalPolicy::default().validate(false).is_ok());
        for mode in [
            ApprovalMode::Single,
            ApprovalMode::Serial,
            ApprovalMode::Parallel,
        ] {
            let value = policy(mode);
            assert!(value.validate(true).is_ok());
            assert!(value.validate(false).is_err());
            assert_eq!(ApprovalMode::from_code(mode.code()).unwrap(), mode);
        }
        assert!(ApprovalMode::from_code("unknown").is_err());
        let mut any = policy(ApprovalMode::Parallel);
        any.join_any = true;
        assert!(any.validate(true).is_ok());
        any.mode = ApprovalMode::Serial;
        assert!(any.validate(true).is_err());
    }

    #[test]
    fn escalation_requires_distinct_human_slot_and_deadline() {
        let value = policy(ApprovalMode::Single);
        assert!(value.validate_escalation(0, "", 0).is_ok());
        assert!(
            value
                .validate_escalation(1, "backup@example.test", 20)
                .is_ok()
        );
        assert!(
            value
                .validate_escalation(2, "backup@example.test", 20)
                .is_err()
        );
        assert!(
            value
                .validate_escalation(1, "alice@example.test", 20)
                .is_err()
        );
        assert!(value.validate_escalation(1, "service:fake", 20).is_err());
        assert!(
            value
                .validate_escalation(1, "backup@example.test", 60)
                .is_err()
        );
        assert!(
            policy(ApprovalMode::Serial)
                .validate_escalation(2, "backup@example.test", 20)
                .is_ok()
        );
    }

    #[test]
    fn rejects_invalid_join_authority_and_time_bounds() {
        let mut value = policy(ApprovalMode::Serial);
        value.second_approver = value.first_approver.clone();
        assert!(value.validate(true).is_err());
        value.second_approver = "SERVICE:fake".into();
        assert!(value.validate(true).is_err());
        value = policy(ApprovalMode::Single);
        value.delay_seconds = value.expiry_seconds;
        assert!(value.validate(true).is_err());
        value.delay_seconds = 0;
        value.expiry_seconds = MAX_APPROVAL_WINDOW_SECONDS + 1;
        assert!(value.validate(true).is_err());
        value = ApprovalPolicy {
            delay_seconds: 1,
            ..ApprovalPolicy::default()
        };
        assert!(value.validate(true).is_err());
    }
}
