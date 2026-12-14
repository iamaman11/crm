//! Versioned local synchronization contract. No generic adapter or provider grant.
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::{Deserialize, Serialize};

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncContractState {
    Active,
    Suspended,
}

impl SyncContractState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Suspended => "suspended",
        }
    }
}

fn rejected(code: &'static str, category: ErrorCategory) -> SdkError {
    SdkError::new(code, category, false, "Local sync contract rejected.")
}

pub fn compatible(schema: Option<u32>, revision: Option<i64>) -> Result<i64, SdkError> {
    match (schema, revision) {
        (None, None) => Ok(0),
        (Some(SCHEMA_VERSION), Some(value)) if value >= 0 => Ok(value),
        _ => Err(rejected(
            "CUSTOMER_DATA_SYNC_CONTRACT_INCOMPATIBLE",
            ErrorCategory::InvalidArgument,
        )),
    }
}

pub fn next_revision(
    revision: i64,
    current: SyncContractState,
    desired: SyncContractState,
    schema: u32,
    reason: &str,
) -> Result<i64, SdkError> {
    compatible(Some(schema), Some(revision))?;
    if reason.is_empty()
        || reason.trim() != reason
        || reason.len() > 500
        || reason.chars().any(char::is_control)
        || (revision > 0 && current == desired)
    {
        return Err(rejected(
            "CUSTOMER_DATA_SYNC_CONTRACT_TRANSITION_INVALID",
            ErrorCategory::InvalidArgument,
        ));
    }
    revision.checked_add(1).ok_or_else(|| {
        rejected(
            "CUSTOMER_DATA_SYNC_CONTRACT_REVISION_EXHAUSTED",
            ErrorCategory::Conflict,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_version_and_transitions() {
        assert_eq!(compatible(None, None).unwrap(), 0);
        assert!(compatible(Some(2), Some(1)).is_err());
        assert!(compatible(Some(1), None).is_err());
        assert_eq!(
            next_revision(
                0,
                SyncContractState::Active,
                SyncContractState::Active,
                1,
                "Pin"
            )
            .unwrap(),
            1
        );
        assert!(
            next_revision(
                1,
                SyncContractState::Active,
                SyncContractState::Active,
                1,
                "Again"
            )
            .is_err()
        );
    }
}
