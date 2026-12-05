#![forbid(unsafe_code)]

pub mod configuration;
pub mod domain;
pub mod service_terms;

pub use configuration::*;
pub use domain::*;

pub const CRATE_NAME: &str = "crm-catalog";
pub const MODULE_ID: &str = "crm.catalog";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_identity_is_explicit() {
        assert_eq!(CRATE_NAME, "crm-catalog");
        assert_eq!(MODULE_ID, "crm.catalog");
    }
}
