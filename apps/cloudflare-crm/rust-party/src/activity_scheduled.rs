//! Activities-owned implementation of the sole native scheduled entrypoint.
//! Cron reads immutable Deal events and overdue Tasks, then uses the existing
//! Automation run ledger and original Task owner. No HTTP/RPC emulation.
#[cfg(feature = "native")]
use worker::*;

#[cfg(feature = "native")]
pub(super) async fn scheduled(event: ScheduledEvent, env: &Env, _ctx: ScheduleContext) {
    // Cloudflare exposes scheduledTime in milliseconds since Unix epoch.
    // Use the later of scheduled and actual time so delayed Cron invocations catch up.
    let scheduled_millis = event.schedule();
    let scheduled_nanos = if scheduled_millis.is_finite() && scheduled_millis >= 0.0 {
        (scheduled_millis as i64).checked_mul(1_000_000)
    } else {
        None
    };
    let result: worker::Result<_> = async {
        let db = env.d1("DB")?;
        let scheduled_nanos = scheduled_nanos.ok_or_else(|| {
            worker::Error::RustError("CRM_AUTOMATION_INVALID_SCHEDULED_TIME".to_owned())
        })?;
        // A delayed Cron invocation must catch up to the actual clock, while
        // tests can advance the scheduled event into the future deterministically.
        let now = scheduled_nanos.max(super::now_nanos());
        match super::cadence_enrollments::dispatch(&db, now).await {
            Ok((processed, failed)) => console_log!(
                "CRM_SALES_CADENCE_DISPATCH: processed={} failed={}",
                processed,
                failed
            ),
            Err(_) => console_error!("CRM_SALES_CADENCE_DISPATCH_FAILED"),
        }
        match super::purpose_contact::dispatch(&db, now).await {
            Ok((processed, failed)) => console_log!(
                "CRM_PURPOSE_CONTACT_DISPATCH: processed={} failed={}",
                processed,
                failed
            ),
            Err(_) => console_error!("CRM_PURPOSE_CONTACT_DISPATCH_FAILED"),
        }
        match super::support_cases::dispatch_communication_intake(&db).await {
            Ok((processed, failed)) => console_log!(
                "CRM_COMMUNICATION_INTAKE_RECOVERY: processed={} failed={}",
                processed,
                failed
            ),
            Err(_) => console_error!("CRM_COMMUNICATION_INTAKE_RECOVERY_STORAGE_FAILED"),
        }
        let automation = super::activity_automation::dispatch_scheduled(&db, env, now).await;
        let report_delivery = super::sales_report_delivery::dispatch(&db, now).await;
        Ok((automation, report_delivery))
    }
    .await;
    match result {
        Ok((Ok(summary), Ok(()))) => {
            console_log!("CRM_AUTOMATION_SCHEDULED_DISPATCH: {:?}", summary);
            console_log!("CRM_SALES_REPORT_DELIVERY_SCHEDULED_DISPATCH: ok");
        }
        Ok((Err(automation), Ok(()))) => {
            console_error!("CRM_AUTOMATION_SCHEDULED_DISPATCH_FAILED: {:?}", automation);
            console_log!("CRM_SALES_REPORT_DELIVERY_SCHEDULED_DISPATCH: ok");
        }
        Ok((Ok(summary), Err(delivery))) => {
            console_log!("CRM_AUTOMATION_SCHEDULED_DISPATCH: {:?}", summary);
            console_error!(
                "CRM_SALES_REPORT_DELIVERY_SCHEDULED_DISPATCH_FAILED: {:?}",
                delivery
            );
        }
        Ok((Err(automation), Err(delivery))) => {
            console_error!("CRM_AUTOMATION_SCHEDULED_DISPATCH_FAILED: {:?}", automation);
            console_error!(
                "CRM_SALES_REPORT_DELIVERY_SCHEDULED_DISPATCH_FAILED: {:?}",
                delivery
            );
        }
        Err(error) => console_error!("CRM_SCHEDULED_DISPATCH_FAILED: {:?}", error),
    }
}

#[cfg(not(feature = "native"))]
pub(super) async fn scheduled(
    _event: worker::ScheduledEvent,
    _env: &worker::Env,
    _ctx: worker::ScheduleContext,
) {
}
