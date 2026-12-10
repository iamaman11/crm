#![forbid(unsafe_code)]

//! Independent Order owner. Sales Quote history remains immutable and is
//! consumed as a typed, accepted-revision snapshot at conversion time.
pub const CRATE_NAME: &str = "crm-orders";
pub const MODULE_ID: &str = "crm.orders";

pub mod domain;
pub mod economics;
pub mod financial_reconciliation;
pub mod refund_intents;
pub mod settlement;

pub use domain::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_identity_is_explicit() {
        assert_eq!(CRATE_NAME, "crm-orders");
        assert_eq!(MODULE_ID, "crm.orders");
    }
}
