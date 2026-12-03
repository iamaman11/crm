#![forbid(unsafe_code)]

//! Customer Success is an independent owner of success plans, onboarding
//! milestones and immutable, explainable health snapshots. Account, Sales,
//! Support and Activities remain owned by their original modules.

pub const CRATE_NAME: &str = "crm-customer-success";
pub const MODULE_ID: &str = "crm.customer-success";
pub const HEALTH_RUBRIC_V1: &str = "cs-health-v1";

pub mod domain;
pub mod persistence;
pub mod renewals;
pub mod reviews;

pub use domain::*;
pub use persistence::*;
pub use renewals::*;
pub use reviews::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_identity_is_explicit() {
        assert_eq!(CRATE_NAME, "crm-customer-success");
        assert_eq!(MODULE_ID, "crm.customer-success");
        assert_eq!(HEALTH_RUBRIC_V1, "cs-health-v1");
    }
}
