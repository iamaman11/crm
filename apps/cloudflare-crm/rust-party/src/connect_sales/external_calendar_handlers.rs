//! Generated Connect boundary for external calendar exchange.
use super::*;
use crate::external_calendar as owner;
use proto::crm::communications::v2 as wire;

pub(super) struct ExternalCalendarV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for ExternalCalendarV2Service {
    const OWNER: &'static str = crm_communications::MODULE_ID;
}

fn error(e: owner::Error) -> ConnectError {
    use owner::Error as E;
    match e {
        E::Invalid => ConnectError::invalid_argument("COMMUNICATIONS_CALENDAR_INPUT_INVALID"),
        E::Forbidden => ConnectError::permission_denied("COMMUNICATIONS_CALENDAR_NOT_AUTHORIZED"),
        E::Conflict => ConnectError::new(
            connectrpc::ErrorCode::Aborted,
            "COMMUNICATIONS_CALENDAR_CONFLICT",
        ),
        E::NotFound => ConnectError::not_found("COMMUNICATIONS_CALENDAR_NOT_FOUND"),
        E::Unconfirmed => ConnectError::unavailable("COMMUNICATIONS_CALENDAR_WRITE_UNCONFIRMED"),
        E::Storage => ConnectError::unavailable("COMMUNICATIONS_CALENDAR_STORAGE_UNAVAILABLE"),
    }
}

fn disposition(raw: Option<&str>) -> std::result::Result<wire::ExternalCalendarObservationDisposition, ConnectError> {
    use wire::ExternalCalendarObservationDisposition as D;
    match raw {
        None => Ok(D::EXTERNAL_CALENDAR_OBSERVATION_DISPOSITION_UNSPECIFIED),
        Some("advance") => Ok(D::EXTERNAL_CALENDAR_OBSERVATION_DISPOSITION_ADVANCE),
        Some("replay") => Ok(D::EXTERNAL_CALENDAR_OBSERVATION_DISPOSITION_REPLAY),
        Some("older") => Ok(D::EXTERNAL_CALENDAR_OBSERVATION_DISPOSITION_OLDER),
        Some("conflict") => Ok(D::EXTERNAL_CALENDAR_OBSERVATION_DISPOSITION_CONFLICT),
        _ => Err(error(owner::Error::Storage)),
    }
}

fn read_time(t: &wire::ExternalCalendarTime) -> owner::Time {
    owner::Time {
        utc_seconds: t.utc_seconds,
        offset_minutes: t.offset_minutes,
        timezone: t.timezone.clone(),
    }
}

fn read_snapshot(input: Option<&wire::ExternalCalendarSnapshot>) -> std::result::Result<owner::Snapshot, ConnectError> {
    use wire::external_calendar_snapshot::Value;
    match input.and_then(|s| s.value.as_ref()) {
        Some(Value::Cancellation(_)) => Ok(owner::Snapshot::Cancellation),
        Some(Value::Schedule(s)) => Ok(owner::Snapshot::Schedule {
            start: read_time(s.start.as_option().ok_or_else(|| error(owner::Error::Invalid))?),
            end: read_time(s.end.as_option().ok_or_else(|| error(owner::Error::Invalid))?),
            participants: s.participant_source_ids.clone(),
        }),
        None => Err(error(owner::Error::Invalid)),
    }
}

fn write_time(t: owner::Time) -> wire::ExternalCalendarTime {
    wire::ExternalCalendarTime {
        utc_seconds: t.utc_seconds,
        offset_minutes: t.offset_minutes,
        timezone: t.timezone,
        ..Default::default()
    }
}

fn write_snapshot(input: owner::Snapshot) -> wire::ExternalCalendarSnapshot {
    use wire::external_calendar_snapshot::Value;
    let value = match input {
        owner::Snapshot::Cancellation => {
            Value::Cancellation(wire::ExternalCalendarCancellation::default().into())
        }
        owner::Snapshot::Schedule {
            start,
            end,
            participants,
        } => Value::Schedule(
            wire::ExternalCalendarSchedule {
                start: Some(write_time(start)).into(),
                end: Some(write_time(end)).into(),
                participant_source_ids: participants,
                ..Default::default()
            }
            .into(),
        ),
    };
    wire::ExternalCalendarSnapshot {
        value: Some(value),
        ..Default::default()
    }
}

fn write_event(row: owner::Event) -> std::result::Result<wire::ExternalCalendarEvent, ConnectError> {
    let provider_revision = row.revision().map_err(error)?;
    let observed_at_unix_nanos = row.observed_at().map_err(error)?;
    let snapshot = write_snapshot(row.value().map_err(error)?);
    Ok(wire::ExternalCalendarEvent {
        source_id: row.source_id,
        external_event_id: row.external_event_id,
        observation_id: row.observation_id,
        provider_revision,
        observed_at_unix_nanos,
        snapshot: Some(snapshot).into(),
        ..Default::default()
    })
}

fn write_source(row: owner::Source) -> std::result::Result<wire::ExternalCalendarSource, ConnectError> {
    let enabled = row.enabled();
    let version = row.version().map_err(error)?;
    Ok(wire::ExternalCalendarSource {
        source_id: row.source_id,
        label: row.label,
        adapter_identity: row.adapter_identity,
        enabled,
        version,
        ..Default::default()
    })
}

fn page(input: Option<&core_v2::PageRequest>) -> (&str, u32) {
    input.map_or(("", 50), |p| (p.page_token.as_str(), p.page_size))
}
fn page_info(next: String) -> core_v2::PageInfo {
    core_v2::PageInfo { next_page_token: next, ..Default::default() }
}

impl ExternalCalendarV2Service {
    fn op<'a>(&'a self, key: &'a str) -> owner::Mutation<'a> {
        owner::Mutation {
            actor: &self.actor,
            request_id: &self.request_id,
            key,
        }
    }
    fn receipt(&self, saved: &owner::Receipt) -> std::result::Result<core_v2::MutationReceipt, ConnectError> {
        Ok(core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.version().map_err(error)?,
            replayed: saved.original_request_id != self.request_id,
            original_request_id: Some(saved.original_request_id.clone()),
            ..Default::default()
        })
    }
}

impl wire::ExternalCalendarService for ExternalCalendarV2Service {
    #[worker::send]
    async fn register_external_calendar_source(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RegisterExternalCalendarSourceRequest>,
    ) -> ServiceResult<wire::RegisterExternalCalendarSourceResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = owner::register_source(
            &self.env, &self.op(&key), &input.source_id, &input.label, &input.adapter_identity,
        ).await.map_err(error)?;
        RpcResponse::ok(wire::RegisterExternalCalendarSourceResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn set_external_calendar_source_enabled(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetExternalCalendarSourceEnabledRequest>,
    ) -> ServiceResult<wire::SetExternalCalendarSourceEnabledResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::set_enabled(
            &self.env, &self.op(&key), &input.source_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?, input.enabled,
        ).await.map_err(error)?;
        RpcResponse::ok(wire::SetExternalCalendarSourceEnabledResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_external_calendar_sources(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListExternalCalendarSourcesRequest>,
    ) -> ServiceResult<wire::ListExternalCalendarSourcesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_sources(&self.env, &self.actor, cursor, size).await.map_err(error)?;
        RpcResponse::ok(wire::ListExternalCalendarSourcesResponse {
            sources: result.items.into_iter().map(write_source).collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn observe_external_calendar_event(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ObserveExternalCalendarEventRequest>,
    ) -> ServiceResult<wire::ObserveExternalCalendarEventResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) = wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let snapshot = read_snapshot(input.snapshot.as_option())?;
        let saved = owner::observe(&self.env, &self.op(&key), owner::Observe {
            source_id: input.source_id,
            source_version: input.source_version,
            event_id: input.external_event_id,
            observation_id: input.observation_id,
            revision: input.provider_revision,
            expected,
            snapshot,
        }).await.map_err(error)?;
        RpcResponse::ok(wire::ObserveExternalCalendarEventResponse {
            disposition: disposition(saved.disposition.as_deref())?.into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_external_calendar_events(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListExternalCalendarEventsRequest>,
    ) -> ServiceResult<wire::ListExternalCalendarEventsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_events(&self.env, &self.actor, &input.source_id, None, cursor, size)
            .await.map_err(error)?;
        RpcResponse::ok(wire::ListExternalCalendarEventsResponse {
            events: result.items.into_iter().map(write_event).collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_external_calendar_event(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetExternalCalendarEventRequest>,
    ) -> ServiceResult<wire::GetExternalCalendarEventResponse> {
        let input = req.to_owned_message();
        let row = owner::get_event(&self.env, &self.actor, &input.source_id, &input.external_event_id)
            .await.map_err(error)?;
        RpcResponse::ok(wire::GetExternalCalendarEventResponse {
            event: Some(write_event(row)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_external_calendar_observations(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListExternalCalendarObservationsRequest>,
    ) -> ServiceResult<wire::ListExternalCalendarObservationsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_events(&self.env, &self.actor, &input.source_id,
            Some(&input.external_event_id), cursor, size).await.map_err(error)?;
        let observations = result.items.into_iter().map(|row| {
            let state = disposition(Some(&row.disposition))?;
            Ok(wire::ExternalCalendarObservationRecord {
                disposition: state.into(),
                event: Some(write_event(row)?).into(),
                ..Default::default()
            })
        }).collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListExternalCalendarObservationsResponse {
            observations,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_external_calendar_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetExternalCalendarMutationReceiptRequest>,
    ) -> ServiceResult<wire::GetExternalCalendarMutationReceiptResponse> {
        let input = req.to_owned_message();
        let saved = owner::recover(&self.env, &self.actor, &input.idempotency_key).await.map_err(error)?;
        let Some(saved) = saved else {
            return RpcResponse::ok(wire::GetExternalCalendarMutationReceiptResponse::default());
        };
        RpcResponse::ok(wire::GetExternalCalendarMutationReceiptResponse {
            source_id: saved.source_id.clone(),
            disposition: disposition(saved.disposition.as_deref())?.into(),
            confirmed_mutation: Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: saved.version().map_err(error)?,
                original_request_id: saved.original_request_id,
                ..Default::default()
            }).into(),
            ..Default::default()
        })
    }
}
