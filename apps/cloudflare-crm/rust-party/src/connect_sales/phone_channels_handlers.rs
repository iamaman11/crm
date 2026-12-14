//! Generated typed boundary of the original Communications phone-channel owner.
use super::*;
use crate::phone_channels as owner;
use crm_communications::{ProviderCallState as C, ProviderMessageState as M};
use proto::crm::communications::v2 as wire;

pub(super) struct PhoneChannelsV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for PhoneChannelsV2Service {
    const OWNER: &'static str = crm_communications::MODULE_ID;
}
fn error(e: owner::Error) -> ConnectError {
    use owner::Error as E;
    match e {
        E::Invalid => ConnectError::invalid_argument("COMMUNICATIONS_PHONE_INPUT_INVALID"),
        E::PreferenceRestricted(code) => ConnectError::permission_denied(code),
        E::Forbidden => ConnectError::permission_denied("COMMUNICATIONS_PHONE_NOT_AUTHORIZED"),
        E::Conflict => ConnectError::new(
            connectrpc::ErrorCode::Aborted,
            "COMMUNICATIONS_PHONE_CONFLICT",
        ),
        E::NotFound => ConnectError::not_found("COMMUNICATIONS_PHONE_NOT_FOUND"),
        E::Unconfirmed => ConnectError::unavailable("COMMUNICATIONS_PHONE_WRITE_UNCONFIRMED"),
        E::Storage => ConnectError::unavailable("COMMUNICATIONS_PHONE_STORAGE_UNAVAILABLE"),
    }
}
fn page(input: Option<&core_v2::PageRequest>) -> (&str, u32) {
    input.map_or(("", 50), |p| {
        (
            p.page_token.as_str(),
            if p.page_size == 0 { 50 } else { p.page_size },
        )
    })
}
fn page_info(next: String) -> core_v2::PageInfo {
    core_v2::PageInfo {
        next_page_token: next,
        ..Default::default()
    }
}
fn read_channel(
    channel: buffa::EnumValue<wire::PhoneChannel>,
) -> std::result::Result<owner::Channel, ConnectError> {
    use wire::PhoneChannel as W;
    if channel == W::PHONE_CHANNEL_SMS {
        Ok(owner::Channel::Sms)
    } else if channel == W::PHONE_CHANNEL_TELEPHONY {
        Ok(owner::Channel::Telephony)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn write_channel(channel: owner::Channel) -> wire::PhoneChannel {
    use wire::PhoneChannel as W;
    match channel {
        owner::Channel::Sms => W::PHONE_CHANNEL_SMS,
        owner::Channel::Telephony => W::PHONE_CHANNEL_TELEPHONY,
    }
}
fn read_direction(
    direction: buffa::EnumValue<wire::PhoneDirection>,
) -> std::result::Result<owner::Direction, ConnectError> {
    use wire::PhoneDirection as W;
    if direction == W::PHONE_DIRECTION_INBOUND {
        Ok(owner::Direction::Inbound)
    } else if direction == W::PHONE_DIRECTION_OUTBOUND {
        Ok(owner::Direction::Outbound)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn write_direction(direction: owner::Direction) -> wire::PhoneDirection {
    use wire::PhoneDirection as W;
    match direction {
        owner::Direction::Inbound => W::PHONE_DIRECTION_INBOUND,
        owner::Direction::Outbound => W::PHONE_DIRECTION_OUTBOUND,
    }
}
fn read_sms(
    status: buffa::EnumValue<wire::SmsProviderStatus>,
) -> std::result::Result<M, ConnectError> {
    use wire::SmsProviderStatus as W;
    if status == W::SMS_PROVIDER_STATUS_ACCEPTED {
        Ok(M::Accepted)
    } else if status == W::SMS_PROVIDER_STATUS_DELIVERED {
        Ok(M::Delivered)
    } else if status == W::SMS_PROVIDER_STATUS_READ {
        Ok(M::Read)
    } else if status == W::SMS_PROVIDER_STATUS_BOUNCED {
        Ok(M::Bounced)
    } else if status == W::SMS_PROVIDER_STATUS_FAILED {
        Ok(M::Failed)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn write_sms(status: M) -> wire::SmsProviderStatus {
    use wire::SmsProviderStatus as W;
    match status {
        M::Accepted => W::SMS_PROVIDER_STATUS_ACCEPTED,
        M::Delivered => W::SMS_PROVIDER_STATUS_DELIVERED,
        M::Read => W::SMS_PROVIDER_STATUS_READ,
        M::Bounced => W::SMS_PROVIDER_STATUS_BOUNCED,
        M::Failed => W::SMS_PROVIDER_STATUS_FAILED,
    }
}
fn read_call(
    status: buffa::EnumValue<wire::CallProviderStatus>,
) -> std::result::Result<C, ConnectError> {
    use wire::CallProviderStatus as W;
    if status == W::CALL_PROVIDER_STATUS_RINGING {
        Ok(C::Ringing)
    } else if status == W::CALL_PROVIDER_STATUS_ANSWERED {
        Ok(C::Answered)
    } else if status == W::CALL_PROVIDER_STATUS_ENDED {
        Ok(C::Ended)
    } else if status == W::CALL_PROVIDER_STATUS_NO_ANSWER {
        Ok(C::NoAnswer)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn write_call(status: C) -> wire::CallProviderStatus {
    use wire::CallProviderStatus as W;
    match status {
        C::Ringing => W::CALL_PROVIDER_STATUS_RINGING,
        C::Answered => W::CALL_PROVIDER_STATUS_ANSWERED,
        C::Ended => W::CALL_PROVIDER_STATUS_ENDED,
        C::NoAnswer => W::CALL_PROVIDER_STATUS_NO_ANSWER,
    }
}
fn disposition(raw: &str) -> std::result::Result<wire::PhoneObservationDisposition, ConnectError> {
    use wire::PhoneObservationDisposition as W;
    match raw {
        "advance" => Ok(W::PHONE_OBSERVATION_DISPOSITION_ADVANCE),
        "replay" => Ok(W::PHONE_OBSERVATION_DISPOSITION_REPLAY),
        "older" => Ok(W::PHONE_OBSERVATION_DISPOSITION_OLDER),
        "conflict" => Ok(W::PHONE_OBSERVATION_DISPOSITION_CONFLICT),
        _ => Err(error(owner::Error::Storage)),
    }
}
fn write_source(row: owner::Source) -> std::result::Result<wire::PhoneSource, ConnectError> {
    let channel = write_channel(row.channel().map_err(error)?);
    let version = row.version().map_err(error)?;
    let enabled = row.enabled();
    Ok(wire::PhoneSource {
        source_id: row.source_id,
        label: row.label,
        adapter_identity: row.adapter_identity,
        auto_case_queue_id: row.auto_case_queue_id,
        channel: channel.into(),
        version,
        enabled,
        ..Default::default()
    })
}
fn write_thread(
    row: owner::Thread,
    can_queue_sms_reply: bool,
) -> std::result::Result<wire::PhoneThread, ConnectError> {
    let channel = write_channel(row.channel().map_err(error)?);
    let version = row.version().map_err(error)?;
    let last_activity_unix_nanos = row.last_activity().map_err(error)?;
    let source_enabled = row.source_enabled();
    let unread = row.unread();
    let group_conversation = row.group_conversation();
    Ok(wire::PhoneThread {
        thread_id: row.thread_id,
        source_id: row.source_id,
        provider_thread_id: row.provider_thread_id,
        participant_source_id: row.participant_source_id,
        channel: channel.into(),
        version,
        last_activity_unix_nanos,
        source_enabled,
        party_id: row.party_id,
        contact_point_id: row.contact_point_id,
        assigned_identity: row.assigned_identity,
        can_queue_sms_reply,
        case_id: row.case_id,
        unread,
        group_conversation,
        ..Default::default()
    })
}
fn write_record(row: owner::Record) -> wire::PhoneRecord {
    use wire::phone_record::Value;
    let value = match row.status {
        owner::Status::Sms(status) => Value::Sms(
            wire::SmsObservation {
                provider_message_id: row.provider_record_id,
                status: write_sms(status).into(),
                body: row.body.map(|b| b.to_string()),
                ..Default::default()
            }
            .into(),
        ),
        owner::Status::Call(status) => Value::Call(
            wire::CallObservation {
                provider_call_id: row.provider_record_id,
                status: write_call(status).into(),
                ..Default::default()
            }
            .into(),
        ),
    };
    wire::PhoneRecord {
        record_id: row.record_id,
        thread_id: row.thread_id,
        direction: write_direction(row.direction).into(),
        provider_revision: row.revision,
        occurred_at_unix_nanos: row.occurred_at,
        value: Some(value),
        has_conflict: row.has_conflict,
        observed_participant_source_id: row.observed_participant_source_id,
        linked_party_id: row.linked_party_id,
        linked_contact_point_id: row.linked_contact_point_id,
        linked_case_id: row.linked_case_id,
        auto_case_id: row.auto_case_id,
        can_queue_addressed_reply: row.can_queue_addressed_reply,
        ..Default::default()
    }
}
fn write_evidence(
    row: owner::Evidence,
) -> std::result::Result<wire::PhoneEventEvidence, ConnectError> {
    use wire::phone_event_evidence::Status;
    let status = match row.status().map_err(error)? {
        owner::Status::Sms(s) => Status::Sms(write_sms(s).into()),
        owner::Status::Call(s) => Status::Call(write_call(s).into()),
    };
    let provider_revision = row.revision().map_err(error)?;
    let occurred_at_unix_nanos = row.occurred_at().map_err(error)?;
    let disposition = disposition(&row.disposition)?.into();
    Ok(wire::PhoneEventEvidence {
        provider_event_id: row.provider_event_id,
        observed_participant_source_id: row.observed_participant_source_id,
        provider_revision,
        occurred_at_unix_nanos,
        disposition,
        status: Some(status),
        ..Default::default()
    })
}
impl PhoneChannelsV2Service {
    fn op<'a>(&'a self, key: &'a str) -> owner::Mutation<'a> {
        owner::Mutation {
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }
    fn receipt(
        &self,
        saved: &owner::Receipt,
    ) -> std::result::Result<core_v2::MutationReceipt, ConnectError> {
        Ok(core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.version().map_err(error)?,
            replayed: saved.original_request_id != self.request_id,
            original_request_id: Some(saved.original_request_id.clone()),
            ..Default::default()
        })
    }
}
fn write_reply(row: owner::Reply) -> std::result::Result<wire::SmsReply, ConnectError> {
    use wire::SmsReplyState as S;
    let state = match row.state.as_str() {
        "queued" => S::SMS_REPLY_STATE_QUEUED,
        "started" => S::SMS_REPLY_STATE_STARTED,
        "unknown" => S::SMS_REPLY_STATE_UNKNOWN,
        "confirmed" => S::SMS_REPLY_STATE_CONFIRMED,
        "rejected" => S::SMS_REPLY_STATE_REJECTED,
        "cancelled" => S::SMS_REPLY_STATE_CANCELLED,
        _ => return Err(error(owner::Error::Storage)),
    };
    Ok(wire::SmsReply {
        reply_id: row.reply_id,
        participant_source_id: row.participant_source_id,
        thread_id: row.thread_id,
        employee_identity: row.employee_identity,
        body: row.body.map(|b| b.to_string()),
        state: state.into(),
        version: row.version,
        queued_at_unix_nanos: row.queued_at,
        provider_receipt_id: row.provider_receipt_id,
        provider_message_id: row.provider_message_id,
        ..Default::default()
    })
}
fn write_timeline(
    row: owner::Timeline,
) -> std::result::Result<wire::PhoneTimelineEntry, ConnectError> {
    use wire::phone_timeline_entry::Value;
    let value = match row.value {
        owner::TimelineValue::Observation(record) => {
            Value::Observation(write_record(record).into())
        }
        owner::TimelineValue::Reply { reply, observation } => Value::SmsReply(
            wire::SmsReplyHistory {
                reply: Some(write_reply(reply)?).into(),
                provider_observation: observation.map(write_record).into(),
                ..Default::default()
            }
            .into(),
        ),
    };
    Ok(wire::PhoneTimelineEntry {
        entry_id: row.entry_id,
        occurred_at_unix_nanos: row.occurred_at,
        value: Some(value),
        ..Default::default()
    })
}
fn read_media_kind(
    value: buffa::EnumValue<wire::CallMediaKind>,
) -> std::result::Result<owner::MediaKind, ConnectError> {
    use wire::CallMediaKind as W;
    if value == W::CALL_MEDIA_KIND_RECORDING {
        Ok(owner::MediaKind::Recording)
    } else if value == W::CALL_MEDIA_KIND_TRANSCRIPT {
        Ok(owner::MediaKind::Transcript)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn write_media(row: owner::MediaReference) -> wire::CallMediaReference {
    use wire::{CallMediaKind as K, CallMediaState as S};
    let kind = match row.kind {
        owner::MediaKind::Recording => K::CALL_MEDIA_KIND_RECORDING,
        owner::MediaKind::Transcript => K::CALL_MEDIA_KIND_TRANSCRIPT,
    };
    let state = match row.state {
        owner::MediaState::Awaiting => S::CALL_MEDIA_STATE_AWAITING_SOURCE,
        owner::MediaState::Observed => S::CALL_MEDIA_STATE_OBSERVED,
        owner::MediaState::Revoked => S::CALL_MEDIA_STATE_REVOKED,
        owner::MediaState::Expired => S::CALL_MEDIA_STATE_EXPIRED,
        owner::MediaState::Restricted => S::CALL_MEDIA_STATE_RESTRICTED,
    };
    wire::CallMediaReference {
        authorization_id: row.authorization_id,
        record_id: row.record_id,
        kind: kind.into(),
        reader_identity: row.reader_identity,
        access_until_unix_nanos: row.access_until,
        version: row.version,
        state: state.into(),
        provider_artifact_id: row.provider_artifact_id,
        media_type: row.media_type,
        size_bytes: row.size_bytes,
        ..Default::default()
    }
}
impl wire::PhoneChannelsService for PhoneChannelsV2Service {
    #[worker::send]
    async fn authorize_call_media(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AuthorizeCallMediaRequest>,
    ) -> ServiceResult<wire::AuthorizeCallMediaResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = owner::authorize_media(
            &self.env,
            &self.op(&key),
            owner::MediaAuthorization {
                authorization_id: input.authorization_id,
                thread_id: input.thread_id,
                record_id: input.record_id,
                kind: read_media_kind(input.kind)?,
                reader_identity: input.reader_identity,
                authority_reference: input.authority_reference,
                access_until: input.access_until_unix_nanos,
            },
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::AuthorizeCallMediaResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn revoke_call_media(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RevokeCallMediaRequest>,
    ) -> ServiceResult<wire::RevokeCallMediaResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::revoke_media(
            &self.env,
            &self.op(&key),
            &input.authorization_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::RevokeCallMediaResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn observe_call_media(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ObserveCallMediaRequest>,
    ) -> ServiceResult<wire::ObserveCallMediaResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::observe_media(
            &self.env,
            &self.op(&key),
            owner::MediaObservation {
                authorization_id: input.authorization_id,
                source_id: input.source_id,
                source_version: input.source_version,
                provider_event_id: input.provider_event_id,
                provider_artifact_id: input.provider_artifact_id,
                media_type: input.media_type,
                size_bytes: input.size_bytes,
                expected: expected.ok_or_else(|| error(owner::Error::Invalid))?,
            },
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::ObserveCallMediaResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_call_media(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListCallMediaRequest>,
    ) -> ServiceResult<wire::ListCallMediaResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_media(
            &self.env,
            &self.actor,
            &input.thread_id,
            &input.record_id,
            cursor,
            size,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::ListCallMediaResponse {
            references: result.items.into_iter().map(write_media).collect(),
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_phone_case_link(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetPhoneCaseLinkRequest>,
    ) -> ServiceResult<wire::SetPhoneCaseLinkResponse> {
        use wire::set_phone_case_link_request::Target;
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let case_id = match input.target.as_ref() {
            Some(Target::CaseId(value)) => Some(value.as_str()),
            Some(Target::Clear(_)) => None,
            None => return Err(error(owner::Error::Invalid)),
        };
        let saved = owner::set_case_link(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            case_id,
            input.participant_source_id.as_deref(),
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::SetPhoneCaseLinkResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn mark_phone_thread_read(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::MarkPhoneThreadReadRequest>,
    ) -> ServiceResult<wire::MarkPhoneThreadReadResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::mark_read(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::MarkPhoneThreadReadResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_phone_timeline(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPhoneTimelineRequest>,
    ) -> ServiceResult<wire::ListPhoneTimelineResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::timeline(
            &self.env,
            &self.actor,
            &input.thread_id,
            cursor,
            size,
            input.entry_id.as_deref(),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::ListPhoneTimelineResponse {
            entries: result
                .items
                .into_iter()
                .map(write_timeline)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_sms_reply_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetSmsReplyGrantRequest>,
    ) -> ServiceResult<wire::SetSmsReplyGrantResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let saved = owner::set_grant(
            &self.env,
            &self.op(&key),
            &input.source_id,
            &input.employee_identity,
            input.enabled,
            expected,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::SetSmsReplyGrantResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_sms_reply_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSmsReplyGrantsRequest>,
    ) -> ServiceResult<wire::ListSmsReplyGrantsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_grants(&self.env, &self.actor, &input.source_id, cursor, size)
            .await
            .map_err(error)?;
        let grants = result
            .items
            .into_iter()
            .map(|row| {
                let version = row.version().map_err(error)?;
                let enabled = row.enabled();
                Ok(wire::SmsReplyGrant {
                    employee_identity: row.employee_identity,
                    enabled,
                    version,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListSmsReplyGrantsResponse {
            grants,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn link_phone_participant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::LinkPhoneParticipantRequest>,
    ) -> ServiceResult<wire::LinkPhoneParticipantResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::link_participant(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            &input.party_id,
            &input.contact_point_id,
            input.participant_source_id.as_deref(),
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::LinkPhoneParticipantResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn assign_phone_thread(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AssignPhoneThreadRequest>,
    ) -> ServiceResult<wire::AssignPhoneThreadResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::assign_thread(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            &input.employee_identity,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::AssignPhoneThreadResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn queue_sms_reply(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::QueueSmsReplyRequest>,
    ) -> ServiceResult<wire::QueueSmsReplyResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = owner::queue_reply(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            &input.reply_id,
            input.thread_version,
            zeroize::Zeroizing::new(input.body),
            input.participant_source_id.as_deref(),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::QueueSmsReplyResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn transition_sms_reply(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::TransitionSmsReplyRequest>,
    ) -> ServiceResult<wire::TransitionSmsReplyResponse> {
        use wire::transition_sms_reply_request::Transition as W;
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let transition = match input.transition.as_ref() {
            Some(W::Begin(_)) => owner::Transition::Begin,
            Some(W::MarkUnknown(_)) => owner::Transition::Unknown,
            Some(W::Cancel(_)) => owner::Transition::Cancel,
            Some(W::Confirm(value)) => owner::Transition::Confirm {
                receipt_id: value.provider_receipt_id.clone(),
                message_id: value.provider_message_id.clone(),
            },
            Some(W::Reject(value)) => owner::Transition::Reject {
                receipt_id: value.provider_receipt_id.clone(),
            },
            None => return Err(error(owner::Error::Invalid)),
        };
        let saved = owner::transition_reply(
            &self.env,
            &self.op(&key),
            &input.reply_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
            transition,
        )
        .await
        .map_err(error)?;
        let permit = saved.permit.map(|value| wire::SmsReplyPermit {
            reply_id: value.reply_id,
            recipient_e164: value.recipient,
            body: value.body.to_string(),
            ..Default::default()
        });
        RpcResponse::ok(wire::TransitionSmsReplyResponse {
            receipt: Some(self.receipt(&saved.receipt)?).into(),
            permit: permit.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_sms_replies(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListSmsRepliesRequest>,
    ) -> ServiceResult<wire::ListSmsRepliesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_replies(&self.env, &self.actor, &input.thread_id, cursor, size)
            .await
            .map_err(error)?;
        RpcResponse::ok(wire::ListSmsRepliesResponse {
            replies: result
                .items
                .into_iter()
                .map(write_reply)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn register_phone_source(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RegisterPhoneSourceRequest>,
    ) -> ServiceResult<wire::RegisterPhoneSourceResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = owner::register_source(
            &self.env,
            &self.op(&key),
            &input.source_id,
            read_channel(input.channel)?,
            &input.label,
            &input.adapter_identity,
            input.auto_case_queue_id.as_deref(),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::RegisterPhoneSourceResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_phone_source_enabled(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetPhoneSourceEnabledRequest>,
    ) -> ServiceResult<wire::SetPhoneSourceEnabledResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::set_enabled(
            &self.env,
            &self.op(&key),
            &input.source_id,
            input.enabled,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
            input
                .auto_case_queue_id
                .as_deref()
                .map(|queue| if queue.is_empty() { None } else { Some(queue) }),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::SetPhoneSourceEnabledResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_phone_sources(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPhoneSourcesRequest>,
    ) -> ServiceResult<wire::ListPhoneSourcesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_sources(
            &self.env,
            &self.actor,
            cursor,
            size,
            input.source_id.as_deref(),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::ListPhoneSourcesResponse {
            sources: result
                .items
                .into_iter()
                .map(write_source)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn observe_phone_event(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ObservePhoneEventRequest>,
    ) -> ServiceResult<wire::ObservePhoneEventResponse> {
        use wire::observe_phone_event_request::Observation;
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let (provider_record_id, status, body) = match input.observation.as_ref() {
            Some(Observation::Sms(s)) => (
                s.provider_message_id.clone(),
                owner::Status::Sms(read_sms(s.status)?),
                s.body.clone().map(zeroize::Zeroizing::new),
            ),
            Some(Observation::Call(s)) => (
                s.provider_call_id.clone(),
                owner::Status::Call(read_call(s.status)?),
                None,
            ),
            None => return Err(error(owner::Error::Invalid)),
        };
        let intake_source = input.source_id.clone();
        let intake_channel = status.channel();
        let saved = owner::observe(
            &self.env,
            &self.op(&key),
            owner::Observation {
                source_id: input.source_id,
                source_version: input.source_version,
                provider_thread_id: input.provider_thread_id,
                participant_source_id: input.participant_source_id,
                group_conversation: input.group_conversation,
                provider_event_id: input.provider_event_id,
                provider_record_id,
                revision: input.provider_revision,
                direction: read_direction(input.direction)?,
                occurred_at: input.occurred_at_unix_nanos,
                status,
                body,
                expected,
            },
        )
        .await
        .map_err(error)?;
        let intake = owner::intake_case(
            &self.env,
            &self.op(&key),
            &intake_source,
            &saved.resource_id,
            intake_channel,
        )
        .await
        .map_err(error)?;
        let (auto_case_id, auto_case_original_request_id) = intake
            .map(|(case_id, request_id)| (Some(case_id), Some(request_id)))
            .unwrap_or_default();
        RpcResponse::ok(wire::ObservePhoneEventResponse {
            auto_case_id,
            auto_case_original_request_id,
            thread_id: saved
                .thread_id
                .clone()
                .ok_or_else(|| error(owner::Error::Storage))?,
            record_id: saved.resource_id.clone(),
            disposition: disposition(
                saved
                    .disposition
                    .as_deref()
                    .ok_or_else(|| error(owner::Error::Storage))?,
            )?
            .into(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_phone_thread(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPhoneThreadRequest>,
    ) -> ServiceResult<wire::GetPhoneThreadResponse> {
        let input = req.to_owned_message();
        let row = owner::get_thread(&self.env, &self.actor, &input.thread_id)
            .await
            .map_err(error)?;
        let can_queue = owner::can_queue(&self.env, &self.actor, &row)
            .await
            .map_err(error)?;
        RpcResponse::ok(wire::GetPhoneThreadResponse {
            thread: Some(write_thread(row, can_queue)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_phone_threads(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPhoneThreadsRequest>,
    ) -> ServiceResult<wire::ListPhoneThreadsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_threads(&self.env, &self.actor, &input.source_id, cursor, size)
            .await
            .map_err(error)?;
        RpcResponse::ok(wire::ListPhoneThreadsResponse {
            threads: result
                .items
                .into_iter()
                .map(|row| write_thread(row, false))
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_phone_records(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPhoneRecordsRequest>,
    ) -> ServiceResult<wire::ListPhoneRecordsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_records(
            &self.env,
            &self.actor,
            &input.thread_id,
            cursor,
            size,
            input.record_id.as_deref(),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::ListPhoneRecordsResponse {
            records: result.items.into_iter().map(write_record).collect(),
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_phone_event_evidence(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPhoneEventEvidenceRequest>,
    ) -> ServiceResult<wire::ListPhoneEventEvidenceResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_evidence(
            &self.env,
            &self.actor,
            &input.thread_id,
            &input.record_id,
            cursor,
            size,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::ListPhoneEventEvidenceResponse {
            events: result
                .items
                .into_iter()
                .map(write_evidence)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_phone_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPhoneMutationReceiptRequest>,
    ) -> ServiceResult<wire::GetPhoneMutationReceiptResponse> {
        let input = req.to_owned_message();
        let saved = owner::recover(&self.env, &self.actor, &input.idempotency_key)
            .await
            .map_err(error)?;
        let Some(saved) = saved else {
            return RpcResponse::ok(wire::GetPhoneMutationReceiptResponse::default());
        };
        let version = saved.version().map_err(error)?;
        RpcResponse::ok(wire::GetPhoneMutationReceiptResponse {
            resource_id: saved.resource_id,
            confirmed_mutation: Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: version,
                original_request_id: saved.original_request_id,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
