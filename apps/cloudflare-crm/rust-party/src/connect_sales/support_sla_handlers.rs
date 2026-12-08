//! Typed SLA RPC boundary, using the original Support owner and signed tenant.
use super::support_case_handlers::{case_wire, checked_id, page, page_info, parse_priority};
use super::*;
use crate::{diagnostics, support_cases, support_sla as owner};
use crm_support::{
    Priority,
    sla::{BusinessCalendar, SlaClock, SlaSnapshot, WorkingWindow},
};
use proto::crm::support::v2 as wire;
use std::collections::BTreeMap;

pub(super) struct SupportSlaV2Service(pub SalesV2Service);

impl OwnedService for SupportSlaV2Service {
    const OWNER: &'static str = crm_support::MODULE_ID;
}

type Checked<T> = std::result::Result<T, ConnectError>;

fn version(raw: Option<i64>) -> Checked<Option<i64>> {
    if raw.is_some_and(|v| v <= 0) {
        return Err(ConnectError::invalid_argument(
            "SUPPORT_SLA_VERSION_INVALID",
        ));
    }
    Ok(raw)
}

fn time(seconds: i64) -> Timestamp {
    Timestamp {
        seconds,
        ..Default::default()
    }
}

fn window(w: &wire::BusinessWorkingWindow) -> Checked<WorkingWindow> {
    let minute = |v| {
        u16::try_from(v)
            .map_err(|_| ConnectError::invalid_argument("SUPPORT_CALENDAR_WINDOW_INVALID"))
    };
    Ok(WorkingWindow {
        start_minute: minute(w.start_minute)?,
        end_minute: minute(w.end_minute)?,
    })
}

fn window_wire(w: WorkingWindow) -> wire::BusinessWorkingWindow {
    wire::BusinessWorkingWindow {
        start_minute: u32::from(w.start_minute),
        end_minute: u32::from(w.end_minute),
        ..Default::default()
    }
}

fn calendar_input(input: &wire::SaveBusinessCalendarRequest) -> Checked<BusinessCalendar> {
    checked_id(&input.calendar_id)?;
    let mut weekly = std::array::from_fn(|_| Vec::new());
    let mut seen = [false; 7];
    for day in &input.weekly {
        if !(1..=7).contains(&day.weekday) {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CALENDAR_WEEKDAY_INVALID",
            ));
        }
        let i = (day.weekday - 1) as usize;
        if seen[i] {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CALENDAR_WEEKDAY_DUPLICATE",
            ));
        }
        seen[i] = true;
        weekly[i] = day.windows.iter().map(window).collect::<Checked<_>>()?;
    }
    let mut exceptions = BTreeMap::new();
    for day in &input.exceptions {
        let windows = day.windows.iter().map(window).collect::<Checked<_>>()?;
        if exceptions.insert(day.local_date.clone(), windows).is_some() {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CALENDAR_EXCEPTION_DUPLICATE",
            ));
        }
    }
    Ok(BusinessCalendar {
        id: input.calendar_id.clone(),
        version: 0,
        active: input.active,
        timezone: input.timezone.clone(),
        weekly,
        exceptions,
    })
}

fn calendar_wire(c: owner::CalendarRevision) -> wire::BusinessCalendar {
    let calendar = c.calendar;
    wire::BusinessCalendar {
        calendar_id: calendar.id,
        version: calendar.version,
        active: calendar.active,
        timezone: calendar.timezone,
        calculation_version: c.calculation_version,
        weekly: calendar
            .weekly
            .into_iter()
            .enumerate()
            .map(|(i, windows)| wire::BusinessWorkingDay {
                weekday: (i + 1) as u32,
                windows: windows.into_iter().map(window_wire).collect(),
                ..Default::default()
            })
            .collect(),
        exceptions: calendar
            .exceptions
            .into_iter()
            .map(|(local_date, windows)| wire::BusinessDateException {
                local_date,
                windows: windows.into_iter().map(window_wire).collect(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    }
}

fn priority_wire(p: Priority) -> wire::CasePriority {
    match p {
        Priority::Low => wire::CasePriority::CASE_PRIORITY_LOW,
        Priority::Normal => wire::CasePriority::CASE_PRIORITY_NORMAL,
        Priority::High => wire::CasePriority::CASE_PRIORITY_HIGH,
        Priority::Urgent => wire::CasePriority::CASE_PRIORITY_URGENT,
    }
}

fn policy_wire(p: owner::PolicyRevision) -> wire::SlaPolicy {
    wire::SlaPolicy {
        policy_id: p.id,
        version: p.version,
        active: p.active,
        queue_id: p.queue_id,
        priority: priority_wire(p.priority).into(),
        calendar_id: p.calendar_id,
        calendar_version: p.calendar_version,
        first_response_seconds: p.first_response_seconds,
        resolution_seconds: p.resolution_seconds,
        contractual_only: p.contractual_only,
        ..Default::default()
    }
}

fn clock_wire(clock: &SlaClock, snapshot: &SlaSnapshot, at: i64) -> Checked<wire::SlaClock> {
    let remaining = owner::remaining(clock, snapshot, at)
        .map_err(|_| ConnectError::failed_precondition("SUPPORT_SLA_CALCULATION_UNAVAILABLE"))?;
    let consumed = clock
        .target_seconds
        .checked_sub(remaining)
        .ok_or_else(|| ConnectError::internal("SUPPORT_SLA_TIME_INVALID"))?;
    Ok(wire::SlaClock {
        target_seconds: clock.target_seconds,
        consumed_seconds: consumed,
        remaining_seconds: remaining,
        due_at: time(clock.deadline).into(),
        running_since: clock.running_since.map(time).into(),
        paused_at: clock.paused_at.map(time).into(),
        completed_at: clock.completed_at.map(time).into(),
        breached: clock.breached_deadline(remaining).is_some(),
        first_breached_deadline: clock.breached_deadline(remaining).map(time).into(),
        ..Default::default()
    })
}

fn snapshot_wire(record: owner::StoredSnapshot, at: i64) -> Checked<wire::CaseSlaSnapshot> {
    let s = record.snapshot;
    let at = at.max(record.evaluated_at);
    let first_response = clock_wire(&s.first_response, &s, at)?;
    let resolution = clock_wire(&s.resolution, &s, at)?;
    let policy = policy_wire(owner::PolicyRevision {
        id: s.policy.id,
        version: s.policy.version,
        active: true,
        queue_id: s.policy.queue_id,
        priority: s.policy.priority,
        calendar_id: s.policy.calendar.id.clone(),
        calendar_version: s.policy.calendar.version,
        first_response_seconds: s.policy.first_response_seconds,
        resolution_seconds: s.policy.resolution_seconds,
        contractual_only: s.policy.contractual_only,
    });
    let calendar = calendar_wire(owner::CalendarRevision {
        calendar: s.policy.calendar,
        calculation_version: s.calculation_version.clone(),
    });
    Ok(wire::CaseSlaSnapshot {
        case_id: record.case_id,
        version: record.version,
        case_version: record.case_version,
        calculation_version: s.calculation_version,
        policy: policy.into(),
        calendar: calendar.into(),
        first_response: first_response.into(),
        resolution: resolution.into(),
        evaluated_at: time(at).into(),
        ..Default::default()
    })
}

fn event_wire(e: owner::Event) -> Checked<wire::CaseSlaEvent> {
    let snapshot = serde_json::from_str::<owner::StoredSnapshot>(&e.snapshot)
        .map_err(|_| ConnectError::internal("SUPPORT_SLA_EVENT_DECODE_FAILED"))?;
    Ok(wire::CaseSlaEvent {
        kind: e.kind,
        reason: e.reason,
        actor: e.actor,
        request_id: e.request_id,
        occurred_at: time(e.occurred_at).into(),
        snapshot: snapshot_wire(snapshot, e.occurred_at)?.into(),
        ..Default::default()
    })
}

impl SupportSlaV2Service {
    fn writable(&self) -> Checked<()> {
        if !self.0.admin {
            return Err(ConnectError::permission_denied(
                "SUPPORT_SLA_WRITE_FORBIDDEN",
            ));
        }
        Ok(())
    }
    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> support_cases::Context<'a> {
        support_cases::Context {
            db,
            key,
            tenant: &self.0.tenant,
            actor: &self.0.actor,
            request_id: &self.0.request_id,
        }
    }
    fn read_error(&self, error: worker::Error) -> ConnectError {
        diagnostics::read_error(&self.0.request_id, &error)
    }
    fn receipt<T>(
        &self,
        operation: &'static str,
        saved: &support_cases::Saved<T>,
        version: i64,
    ) -> core_v2::MutationReceipt {
        diagnostics::receipt(
            operation,
            &self.0.request_id,
            Some(&saved.original_request_id),
            version,
            saved.replayed,
            None,
        )
    }
    fn write<T>(
        &self,
        operation: &'static str,
        result: Result<crate::d1_write::WriteResult<T>>,
    ) -> Checked<T> {
        result
            .map_err(|_| diagnostics::mutation_preparation_failure(operation, &self.0.request_id))?
            .map_err(|e| diagnostics::mutation_error(operation, &self.0.request_id, e))
    }
    async fn evidence(
        &self,
        db: &D1Database,
        raw: Option<&str>,
        kind: &str,
        id: &str,
    ) -> Checked<Option<core_v2::MutationCommitEvidence>> {
        let Some(key) = receipt_key(raw)? else {
            return Ok(None);
        };
        Ok(owner::evidence(db, &self.0.tenant, key, kind, id)
            .await
            .map_err(|e| self.read_error(e))?
            .map(
                |(version, original_request_id)| core_v2::MutationCommitEvidence {
                    request_id: self.0.request_id.clone(),
                    resource_version: version,
                    original_request_id,
                    ..Default::default()
                },
            ))
    }
    async fn check_case(&self, db: &D1Database, id: &str) -> Checked<()> {
        checked_id(id)?;
        if support_cases::get_case(db, &self.0.tenant, id)
            .await
            .map_err(|e| self.read_error(e))?
            .is_none()
        {
            return Err(ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"));
        }
        Ok(())
    }
    async fn mutate(
        &self,
        operation: &'static str,
        id: &str,
        pre: Option<&core_v2::MutationPrecondition>,
        expected_case: i64,
        command: owner::SlaCommand,
        reason: &str,
    ) -> Checked<(wire::CaseSlaSnapshot, core_v2::MutationReceipt)> {
        self.writable()?;
        checked_id(id)?;
        let (key, ver) = wire_precondition(pre, matches!(command, owner::SlaCommand::Attach))?;
        if expected_case <= 0 {
            return Err(ConnectError::invalid_argument(
                "SUPPORT_CASE_VERSION_INVALID",
            ));
        }
        let case_version = expected_case;
        let sla_version = ver.unwrap_or_default();
        let db = self.0.d1()?;
        let saved = self.write(
            operation,
            owner::mutate_case_sla(
                &self.context(&db, &key),
                id,
                case_version,
                sla_version,
                command,
                reason,
            )
            .await,
        )?;
        let receipt = self.receipt(operation, &saved, saved.record.version);
        let at = saved.record.evaluated_at;
        Ok((snapshot_wire(saved.record, at)?, receipt))
    }
}

impl wire::SlaService for SupportSlaV2Service {
    #[worker::send]
    async fn save_business_calendar(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveBusinessCalendarRequest>,
    ) -> ServiceResult<wire::SaveBusinessCalendarResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.is_some_and(|p| p.expected_version.is_none()))?;
        let calendar = calendar_input(&input)?;
        let db = self.0.d1()?;
        let operation = "SaveBusinessCalendar";
        let saved = self.write(
            operation,
            owner::save_calendar(
                &self.context(&db, &key),
                calendar,
                expected.unwrap_or_default(),
            )
            .await,
        )?;
        let receipt = self.receipt(operation, &saved, saved.record.calendar.version);
        RpcResponse::ok(wire::SaveBusinessCalendarResponse {
            calendar: calendar_wire(saved.record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_business_calendar(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetBusinessCalendarRequest>,
    ) -> ServiceResult<wire::GetBusinessCalendarResponse> {
        let input = req.to_owned_message();
        checked_id(&input.calendar_id)?;
        let db = self.0.d1()?;
        let record = owner::get_calendar(
            &db,
            &self.0.tenant,
            &input.calendar_id,
            version(input.version)?,
        )
        .await
        .map_err(|e| self.read_error(e))?
        .ok_or_else(|| ConnectError::not_found("SUPPORT_CALENDAR_NOT_FOUND"))?;
        let confirmed = self
            .evidence(
                &db,
                input.receipt_idempotency_key.as_deref(),
                "calendar",
                &input.calendar_id,
            )
            .await?;
        RpcResponse::ok(wire::GetBusinessCalendarResponse {
            calendar: calendar_wire(record).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_business_calendars(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListBusinessCalendarsRequest>,
    ) -> ServiceResult<wire::ListBusinessCalendarsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        let (rows, next) = owner::list_calendars(&self.0.d1()?, &self.0.tenant, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListBusinessCalendarsResponse {
            calendars: rows.into_iter().map(calendar_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn save_sla_policy(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveSlaPolicyRequest>,
    ) -> ServiceResult<wire::SaveSlaPolicyResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        checked_id(&input.policy_id)?;
        checked_id(&input.queue_id)?;
        checked_id(&input.calendar_id)?;
        version(Some(input.calendar_version))?;
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.is_some_and(|p| p.expected_version.is_none()))?;
        let policy = owner::PolicyRevision {
            id: input.policy_id,
            version: 0,
            active: input.active,
            queue_id: input.queue_id,
            priority: parse_priority(input.priority)?,
            calendar_id: input.calendar_id,
            calendar_version: input.calendar_version,
            first_response_seconds: input.first_response_seconds,
            resolution_seconds: input.resolution_seconds,
            contractual_only: input.contractual_only,
        };
        let db = self.0.d1()?;
        let operation = "SaveSlaPolicy";
        let saved = self.write(
            operation,
            owner::save_policy(
                &self.context(&db, &key),
                policy,
                expected.unwrap_or_default(),
            )
            .await,
        )?;
        let receipt = self.receipt(operation, &saved, saved.record.version);
        RpcResponse::ok(wire::SaveSlaPolicyResponse {
            policy: policy_wire(saved.record).into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_sla_policy(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetSlaPolicyRequest>,
    ) -> ServiceResult<wire::GetSlaPolicyResponse> {
        let input = req.to_owned_message();
        checked_id(&input.policy_id)?;
        let db = self.0.d1()?;
        let record = owner::get_policy(
            &db,
            &self.0.tenant,
            &input.policy_id,
            version(input.version)?,
        )
        .await
        .map_err(|e| self.read_error(e))?
        .ok_or_else(|| ConnectError::not_found("SUPPORT_SLA_POLICY_NOT_FOUND"))?;
        let confirmed = self
            .evidence(
                &db,
                input.receipt_idempotency_key.as_deref(),
                "policy",
                &input.policy_id,
            )
            .await?;
        RpcResponse::ok(wire::GetSlaPolicyResponse {
            policy: policy_wire(record).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_sla_policies(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSlaPoliciesRequest>,
    ) -> ServiceResult<wire::ListSlaPoliciesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        if !cursor.is_empty() {
            checked_id(cursor)?;
        }
        let (rows, next) = owner::list_policies(&self.0.d1()?, &self.0.tenant, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListSlaPoliciesResponse {
            policies: rows.into_iter().map(policy_wire).collect(),
            page_info: page_info(next).into(),
            can_write: self.0.admin,
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_case_sla(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCaseSlaRequest>,
    ) -> ServiceResult<wire::GetCaseSlaResponse> {
        let input = req.to_owned_message();
        let db = self.0.d1()?;
        checked_id(&input.case_id)?;
        let case = support_cases::get_case(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?
            .ok_or_else(|| ConnectError::not_found("SUPPORT_CASE_NOT_FOUND"))?;
        let at = crate::now_nanos() / 1_000_000_000;
        let stored = owner::get_case_sla(&db, &self.0.tenant, &input.case_id)
            .await
            .map_err(|e| self.read_error(e))?;
        let writable = self.0.admin && case.status != crm_support::CaseStatus::Resolved;
        let can_attach = writable && stored.is_none();
        let can_escalate = writable && stored.is_some();
        let can_pause = writable
            && stored
                .as_ref()
                .is_some_and(|s| s.snapshot.resolution.running_since.is_some());
        let can_resume = writable
            && stored
                .as_ref()
                .is_some_and(|s| s.snapshot.resolution.paused_at.is_some());
        let public_response = owner::read_public_response_clock(
            &db,
            &self.0.tenant,
            &input.case_id,
            stored.as_ref(),
            at,
        )
        .await
        .map_err(|e| self.read_error(e))?
        .map(|snapshot| clock_wire(&snapshot.first_response, &snapshot, at))
        .transpose()?;
        let record = stored.map(|s| snapshot_wire(s, at)).transpose()?;
        let confirmed = self
            .evidence(
                &db,
                input.receipt_idempotency_key.as_deref(),
                "case_sla",
                &input.case_id,
            )
            .await?;
        RpcResponse::ok(wire::GetCaseSlaResponse {
            snapshot: record.into(),
            confirmed_mutation: confirmed.into(),
            can_write: self.0.admin,
            can_attach,
            can_pause,
            can_resume,
            can_escalate,
            public_response: public_response.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_case_sla_events(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCaseSlaEventsRequest>,
    ) -> ServiceResult<wire::ListCaseSlaEventsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let cursor = if cursor.is_empty() {
            0
        } else {
            cursor
                .parse::<i64>()
                .ok()
                .filter(|v| *v > 0)
                .ok_or_else(|| ConnectError::invalid_argument("SUPPORT_EVENT_CURSOR_INVALID"))?
        };
        let db = self.0.d1()?;
        self.check_case(&db, &input.case_id).await?;
        let (rows, next) = owner::list_events(&db, &self.0.tenant, &input.case_id, cursor, size)
            .await
            .map_err(|e| self.read_error(e))?;
        RpcResponse::ok(wire::ListCaseSlaEventsResponse {
            events: rows.into_iter().map(event_wire).collect::<Checked<_>>()?,
            page_info: page_info(next).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn attach_case_sla(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AttachCaseSlaRequest>,
    ) -> ServiceResult<wire::AttachCaseSlaResponse> {
        let input = req.to_owned_message();
        let (snapshot, receipt) = self
            .mutate(
                "AttachCaseSla",
                &input.case_id,
                input.precondition.as_option(),
                input.expected_case_version,
                owner::SlaCommand::Attach,
                &input.reason,
            )
            .await?;
        RpcResponse::ok(wire::AttachCaseSlaResponse {
            snapshot: snapshot.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn pause_case_sla(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PauseCaseSlaRequest>,
    ) -> ServiceResult<wire::PauseCaseSlaResponse> {
        let input = req.to_owned_message();
        let (snapshot, receipt) = self
            .mutate(
                "PauseCaseSla",
                &input.case_id,
                input.precondition.as_option(),
                input.expected_case_version,
                owner::SlaCommand::Pause,
                &input.reason,
            )
            .await?;
        RpcResponse::ok(wire::PauseCaseSlaResponse {
            snapshot: snapshot.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn resume_case_sla(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ResumeCaseSlaRequest>,
    ) -> ServiceResult<wire::ResumeCaseSlaResponse> {
        let input = req.to_owned_message();
        let (snapshot, receipt) = self
            .mutate(
                "ResumeCaseSla",
                &input.case_id,
                input.precondition.as_option(),
                input.expected_case_version,
                owner::SlaCommand::Resume,
                &input.reason,
            )
            .await?;
        RpcResponse::ok(wire::ResumeCaseSlaResponse {
            snapshot: snapshot.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn escalate_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::EscalateCaseRequest>,
    ) -> ServiceResult<wire::EscalateCaseResponse> {
        self.writable()?;
        let input = req.to_owned_message();
        checked_id(&input.case_id)?;
        version(Some(input.expected_case_version))?;
        let target = match (input.priority, input.queue_id, input.assignee_identity) {
            (Some(p), None, None) => owner::Escalation::Priority(parse_priority(p)?),
            (None, Some(q), None) => {
                checked_id(&q)?;
                owner::Escalation::Queue(q)
            }
            (None, None, Some(a)) => owner::Escalation::Assignee(a),
            _ => {
                return Err(ConnectError::invalid_argument(
                    "SUPPORT_ESCALATION_TARGET_INVALID",
                ));
            }
        };
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.0.d1()?;
        let operation = "EscalateCase";
        let (case, saved) = self.write(
            operation,
            owner::escalate(
                &self.context(&db, &key),
                &input.case_id,
                input.expected_case_version,
                expected.unwrap_or_default(),
                target,
                &input.reason,
            )
            .await,
        )?;
        let receipt = self.receipt(operation, &saved, saved.record.version);
        let at = saved.record.evaluated_at;
        RpcResponse::ok(wire::EscalateCaseResponse {
            case: case_wire(case).into(),
            snapshot: snapshot_wire(saved.record, at)?.into(),
            receipt: receipt.into(),
            ..Default::default()
        })
    }
}
