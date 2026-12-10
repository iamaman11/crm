#![forbid(unsafe_code)]

pub const MODULE_ID: &str = "crm.sales";

pub mod cadence;
pub mod campaign;
pub mod commercial;
pub mod domain;
pub mod forecast_governance;
pub mod history;
pub mod lead;
pub mod marketing;
pub mod partner_registration;
pub mod performance;
pub mod persistence;
pub mod pipeline;
pub mod quotas;
pub mod quote_grants;
pub mod quotes;
pub mod routing;
pub mod scorecards;
pub mod territories;
pub mod views;

pub use commercial::*;
pub use domain::*;
pub use forecast_governance::*;
pub use history::*;
pub use performance::*;
pub use persistence::*;
pub use pipeline::*;
pub use quotas::*;
pub use routing::*;
pub use scorecards::*;
pub use territories::*;
pub use views::*;

use crm_module_sdk::{Clock, ModuleExecutionContext, SdkError};

/// Architecture marker for `crm-sales`.
pub const CRATE_NAME: &str = "crm-sales";

/// Host-bound proof that the module consumes governed SDK ports rather than
/// infrastructure clients. Domain behavior remains deterministic under an
/// injected clock.
pub fn observed_at(context: &ModuleExecutionContext, clock: &dyn Clock) -> Result<i64, SdkError> {
    context.validate()?;
    Ok(clock.now_unix_nanos())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crm_module_sdk::testing::FixedClock;
    use crm_module_sdk::{
        ActorId, BusinessTransactionId, CapabilityId, CapabilityVersion, CausationId,
        CorrelationId, ExecutionContext, IdempotencyKey, ModuleId, RequestId, SchemaVersion,
        TenantId, TraceId,
    };

    #[test]
    fn uses_injected_clock_with_governed_context() {
        let context = ModuleExecutionContext {
            module_id: ModuleId::try_new("crm.sales").unwrap(),
            execution: ExecutionContext {
                tenant_id: TenantId::try_new("tenant-a").unwrap(),
                actor_id: ActorId::try_new("actor-a").unwrap(),
                request_id: RequestId::try_new("request-a").unwrap(),
                correlation_id: CorrelationId::try_new("correlation-a").unwrap(),
                causation_id: CausationId::try_new("causation-a").unwrap(),
                trace_id: TraceId::try_new("trace-a").unwrap(),
                capability_id: CapabilityId::try_new("sales.observe").unwrap(),
                capability_version: CapabilityVersion::try_new("1.0.0").unwrap(),
                idempotency_key: IdempotencyKey::try_new("idempotency-a").unwrap(),
                business_transaction_id: BusinessTransactionId::try_new("transaction-a").unwrap(),
                schema_version: SchemaVersion::try_new("1.0.0").unwrap(),
                request_started_at_unix_nanos: 1,
            },
        };
        let clock = FixedClock::new(42);

        assert_eq!(observed_at(&context, &clock).unwrap(), 42);
    }
}
