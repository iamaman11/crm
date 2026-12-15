//! Generated Connect boundary for the original Communications Web Chat owner.
use super::*;
use crate::web_chat as owner;
use proto::crm::communications::v2 as wire;

pub(super) struct WebChatV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for WebChatV2Service {
    const OWNER: &'static str = crm_communications::MODULE_ID;
}
fn error(e: owner::Error) -> ConnectError {
    use owner::Error as E;
    match e {
        E::Invalid => ConnectError::invalid_argument("COMMUNICATIONS_WEB_CHAT_INPUT_INVALID"),
        E::PreferenceRestricted(code) => ConnectError::permission_denied(code),
        E::Forbidden => ConnectError::permission_denied("COMMUNICATIONS_WEB_CHAT_NOT_AUTHORIZED"),
        E::Conflict => ConnectError::new(
            connectrpc::ErrorCode::Aborted,
            "COMMUNICATIONS_WEB_CHAT_CONFLICT",
        ),
        E::NotFound => ConnectError::not_found("COMMUNICATIONS_WEB_CHAT_NOT_FOUND"),
        E::Unconfirmed => ConnectError::unavailable("COMMUNICATIONS_WEB_CHAT_WRITE_UNCONFIRMED"),
        E::Storage => ConnectError::unavailable("COMMUNICATIONS_WEB_CHAT_STORAGE_UNAVAILABLE"),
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
fn source(row: owner::Source) -> std::result::Result<wire::WebChatSource, ConnectError> {
    let enabled = row.enabled();
    let version = row.version().map_err(error)?;
    Ok(wire::WebChatSource {
        source_id: row.source_id,
        site_origin: row.site_origin,
        label: row.label,
        adapter_identity: row.adapter_identity,
        auto_case_queue_id: row.auto_case_queue_id,
        enabled,
        version,
        ..Default::default()
    })
}
fn thread(
    row: owner::Thread,
    can_queue_reply: bool,
) -> std::result::Result<wire::WebChatThread, ConnectError> {
    use wire::WebChatHandling as H;
    let handling = match row.handling.as_str() {
        "bot" => H::WEB_CHAT_HANDLING_BOT,
        "waiting" => H::WEB_CHAT_HANDLING_WAITING_FOR_HUMAN,
        "human" => H::WEB_CHAT_HANDLING_HUMAN,
        _ => return Err(error(owner::Error::Storage)),
    };
    let version = row.version().map_err(error)?;
    let latest_provider_sequence = row.sequence().map_err(error)?;
    let last_activity_unix_nanos = row.last_activity().map_err(error)?;
    let source_enabled = row.source_enabled();
    let unread = row.unread();
    let group_conversation = row.group_conversation();
    Ok(wire::WebChatThread {
        thread_id: row.thread_id,
        source_id: row.source_id,
        site_origin: row.site_origin,
        provider_thread_id: row.provider_thread_id,
        participant_source_id: row.participant_source_id,
        assigned_identity: row.assigned_identity,
        handling: handling.into(),
        version,
        latest_provider_sequence,
        last_activity_unix_nanos,
        source_enabled,
        unread,
        party_id: row.party_id,
        contact_point_id: row.contact_point_id,
        case_id: row.case_id,
        can_queue_reply,
        group_conversation,
        ..Default::default()
    })
}
fn read_message(
    message: &wire::WebChatObservedMessage,
) -> std::result::Result<owner::EventKind, ConnectError> {
    use wire::WebChatMessageOrigin as O;
    let body = zeroize::Zeroizing::new(message.body.clone());
    let message_id = message.provider_message_id.clone();
    if message.origin == O::WEB_CHAT_MESSAGE_ORIGIN_VISITOR {
        Ok(owner::EventKind::Visitor { message_id, body })
    } else if message.origin == O::WEB_CHAT_MESSAGE_ORIGIN_BOT {
        Ok(owner::EventKind::Bot { message_id, body })
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn write_reply(row: owner::Reply) -> std::result::Result<wire::WebChatReply, ConnectError> {
    use wire::WebChatReplyState as S;
    let state = match row.state.as_str() {
        "queued" => S::WEB_CHAT_REPLY_STATE_QUEUED,
        "started" => S::WEB_CHAT_REPLY_STATE_STARTED,
        "unknown" => S::WEB_CHAT_REPLY_STATE_UNKNOWN,
        "confirmed" => S::WEB_CHAT_REPLY_STATE_CONFIRMED,
        "rejected" => S::WEB_CHAT_REPLY_STATE_REJECTED,
        "cancelled" => S::WEB_CHAT_REPLY_STATE_CANCELLED,
        _ => return Err(error(owner::Error::Storage)),
    };
    Ok(wire::WebChatReply {
        reply_id: row.reply_id,
        participant_source_id: row.participant_source_id,
        thread_id: row.thread_id,
        employee_identity: row.employee_identity,
        body: row.body.to_string(),
        state: state.into(),
        version: row.version,
        queued_at_unix_nanos: row.queued_at,
        provider_receipt_id: row.provider_receipt_id,
        provider_message_id: row.provider_message_id,
        ..Default::default()
    })
}

fn timeline(row: owner::Timeline) -> std::result::Result<wire::WebChatTimelineEntry, ConnectError> {
    use wire::{WebChatMessageOrigin as O, web_chat_timeline_entry::Entry};
    let entry = match row.value {
        owner::TimelineValue::Observation(owner::EventKind::Visitor { message_id, body }) => {
            Entry::Message(
                wire::WebChatObservedMessage {
                    provider_message_id: message_id,
                    origin: O::WEB_CHAT_MESSAGE_ORIGIN_VISITOR.into(),
                    body: body.to_string(),
                    ..Default::default()
                }
                .into(),
            )
        }
        owner::TimelineValue::Observation(owner::EventKind::Bot { message_id, body }) => {
            Entry::Message(
                wire::WebChatObservedMessage {
                    provider_message_id: message_id,
                    origin: O::WEB_CHAT_MESSAGE_ORIGIN_BOT.into(),
                    body: body.to_string(),
                    ..Default::default()
                }
                .into(),
            )
        }
        owner::TimelineValue::Observation(owner::EventKind::Handoff) => {
            Entry::Handoff(wire::WebChatObservedHandoff::default().into())
        }
        owner::TimelineValue::Reply(reply) => Entry::Reply(write_reply(reply)?.into()),
    };
    let attachment_metadata_observed = row.attachments.is_some();
    let attachments = row
        .attachments
        .unwrap_or_default()
        .into_iter()
        .map(|value| {
            let size_bytes = value
                .size_bytes
                .as_deref()
                .map(str::parse::<u64>)
                .transpose()
                .map_err(|_| error(owner::Error::Storage))?;
            let attachment_id = crate::telegram_messages::stable_id(
                "web-chat-attachment",
                &[&row.entry_id, &value.provider_attachment_id],
            );
            Ok(wire::WebChatAttachmentMetadata {
                attachment_id,
                source_entry_id: row.entry_id.clone(),
                provider_attachment_id: value.provider_attachment_id,
                media_type: value.media_type,
                size_bytes,
                availability: wire::AttachmentAvailability::ATTACHMENT_AVAILABILITY_METADATA_ONLY
                    .into(),
                ..Default::default()
            })
        })
        .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
    Ok(wire::WebChatTimelineEntry {
        entry_id: row.entry_id,
        provider_event_id: row.provider_event_id,
        observed_participant_source_id: row.observed_participant_source_id,
        linked_party_id: row.linked_party_id,
        linked_contact_point_id: row.linked_contact_point_id,
        linked_case_id: row.linked_case_id,
        auto_case_id: row.auto_case_id,
        can_queue_addressed_reply: row.can_queue_addressed_reply,
        provider_sequence: row.sequence,
        occurred_at_unix_nanos: row.occurred_at,
        entry: Some(entry),
        attachments,
        attachment_metadata_observed,
        ..Default::default()
    })
}
impl WebChatV2Service {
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
impl wire::WebChatService for WebChatV2Service {
    #[worker::send]
    async fn set_web_chat_case_link(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetWebChatCaseLinkRequest>,
    ) -> ServiceResult<wire::SetWebChatCaseLinkResponse> {
        use wire::set_web_chat_case_link_request::Target;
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
        RpcResponse::ok(wire::SetWebChatCaseLinkResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_web_chat_reply_grant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetWebChatReplyGrantRequest>,
    ) -> ServiceResult<wire::SetWebChatReplyGrantResponse> {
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
        RpcResponse::ok(wire::SetWebChatReplyGrantResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_web_chat_reply_grants(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWebChatReplyGrantsRequest>,
    ) -> ServiceResult<wire::ListWebChatReplyGrantsResponse> {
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
                Ok(wire::WebChatReplyGrant {
                    employee_identity: row.employee_identity,
                    enabled,
                    version,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListWebChatReplyGrantsResponse {
            grants,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn queue_web_chat_reply(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::QueueWebChatReplyRequest>,
    ) -> ServiceResult<wire::QueueWebChatReplyResponse> {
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
        RpcResponse::ok(wire::QueueWebChatReplyResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn transition_web_chat_reply(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::TransitionWebChatReplyRequest>,
    ) -> ServiceResult<wire::TransitionWebChatReplyResponse> {
        use wire::transition_web_chat_reply_request::Transition as W;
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
        let participant = match input.transition.as_ref() {
            Some(W::Begin(value)) => value.participant_source_id.as_deref(),
            Some(W::Confirm(value)) => value.participant_source_id.as_deref(),
            _ => None,
        };
        let saved = owner::transition_reply(
            &self.env,
            &self.op(&key),
            &input.reply_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
            transition,
            participant,
        )
        .await
        .map_err(error)?;
        let permit = saved.permit.map(|value| wire::WebChatReplyPermit {
            reply_id: value.reply_id,
            source_id: value.source_id,
            provider_thread_id: value.provider_thread_id,
            participant_source_id: value.participant_source_id,
            body: value.body.to_string(),
            ..Default::default()
        });
        RpcResponse::ok(wire::TransitionWebChatReplyResponse {
            receipt: Some(self.receipt(&saved.receipt)?).into(),
            may_invoke_provider: permit.is_some(),
            participant_source_id: saved.participant_source_id,
            permit: permit.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_web_chat_replies(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWebChatRepliesRequest>,
    ) -> ServiceResult<wire::ListWebChatRepliesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_replies(&self.env, &self.actor, &input.thread_id, cursor, size)
            .await
            .map_err(error)?;
        let replies = result
            .items
            .into_iter()
            .map(write_reply)
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListWebChatRepliesResponse {
            replies,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn link_web_chat_participant(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::LinkWebChatParticipantRequest>,
    ) -> ServiceResult<wire::LinkWebChatParticipantResponse> {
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
        RpcResponse::ok(wire::LinkWebChatParticipantResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn register_web_chat_source(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RegisterWebChatSourceRequest>,
    ) -> ServiceResult<wire::RegisterWebChatSourceResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = owner::register_source(
            &self.env,
            &self.op(&key),
            &input.source_id,
            &input.site_origin,
            &input.label,
            &input.adapter_identity,
            input.auto_case_queue_id.as_deref(),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::RegisterWebChatSourceResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_web_chat_source_enabled(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetWebChatSourceEnabledRequest>,
    ) -> ServiceResult<wire::SetWebChatSourceEnabledResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::set_enabled(
            &self.env,
            &self.op(&key),
            &input.source_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
            input.enabled,
            input
                .auto_case_queue_id
                .as_deref()
                .map(|queue| if queue.is_empty() { None } else { Some(queue) }),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::SetWebChatSourceEnabledResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_web_chat_sources(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWebChatSourcesRequest>,
    ) -> ServiceResult<wire::ListWebChatSourcesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_sources(&self.env, &self.actor, cursor, size)
            .await
            .map_err(error)?;
        RpcResponse::ok(wire::ListWebChatSourcesResponse {
            sources: result
                .items
                .into_iter()
                .map(source)
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn observe_web_chat_event(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ObserveWebChatEventRequest>,
    ) -> ServiceResult<wire::ObserveWebChatEventResponse> {
        use wire::observe_web_chat_event_request::Event;
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let (event, attachments) = match input.event.as_ref() {
            Some(Event::Message(message)) => {
                let attachments = message.attachment_observations.as_option().map(|set| {
                    set.attachments
                        .iter()
                        .map(|value| owner::Attachment {
                            provider_attachment_id: value.provider_attachment_id.clone(),
                            media_type: value.media_type.clone(),
                            size_bytes: value.size_bytes.map(|n| n.to_string()),
                        })
                        .collect()
                });
                (read_message(message)?, attachments)
            }
            Some(Event::Handoff(_)) => (owner::EventKind::Handoff, None),
            None => return Err(error(owner::Error::Invalid)),
        };
        let intake_source = input.source_id.clone();
        let intake_event = input.provider_event_id.clone();
        let saved = owner::observe(
            &self.env,
            &self.op(&key),
            owner::Observation {
                source_id: input.source_id,
                source_version: input.source_version,
                site_origin: input.site_origin,
                provider_thread_id: input.provider_thread_id,
                participant_source_id: input.participant_source_id,
                group_conversation: input.group_conversation,
                provider_event_id: input.provider_event_id,
                sequence: input.provider_sequence,
                occurred_at: input.occurred_at_unix_nanos,
                event,
                attachments,
                expected,
            },
        )
        .await
        .map_err(error)?;
        let intake = owner::intake_case(&self.env, &self.op(&key), &intake_source, &intake_event)
            .await
            .map_err(error)?;
        let (auto_case_id, auto_case_original_request_id) = intake
            .map(|(case_id, request_id)| (Some(case_id), Some(request_id)))
            .unwrap_or_default();
        RpcResponse::ok(wire::ObserveWebChatEventResponse {
            thread_id: saved.resource_id.clone(),
            auto_case_id,
            auto_case_original_request_id,
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_web_chat_thread(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetWebChatThreadRequest>,
    ) -> ServiceResult<wire::GetWebChatThreadResponse> {
        let input = req.to_owned_message();
        let row = owner::get_thread(&self.env, &self.actor, &input.thread_id)
            .await
            .map_err(error)?;
        let can_queue = owner::can_queue(&self.env, &self.actor, &row)
            .await
            .map_err(error)?;
        RpcResponse::ok(wire::GetWebChatThreadResponse {
            thread: Some(thread(row, can_queue)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_web_chat_threads(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWebChatThreadsRequest>,
    ) -> ServiceResult<wire::ListWebChatThreadsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option());
        let result = owner::list_threads(&self.env, &self.actor, &input.source_id, cursor, size)
            .await
            .map_err(error)?;
        RpcResponse::ok(wire::ListWebChatThreadsResponse {
            threads: result
                .items
                .into_iter()
                .map(|row| thread(row, false))
                .collect::<std::result::Result<Vec<_>, _>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_web_chat_timeline(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListWebChatTimelineRequest>,
    ) -> ServiceResult<wire::ListWebChatTimelineResponse> {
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
        RpcResponse::ok(wire::ListWebChatTimelineResponse {
            entries: result
                .items
                .into_iter()
                .map(timeline)
                .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            page_info: Some(page_info(result.next)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn assign_web_chat_thread(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AssignWebChatThreadRequest>,
    ) -> ServiceResult<wire::AssignWebChatThreadResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::operator_event(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
            Some(&input.employee_identity),
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::AssignWebChatThreadResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn mark_web_chat_thread_read(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::MarkWebChatThreadReadRequest>,
    ) -> ServiceResult<wire::MarkWebChatThreadReadResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::operator_event(
            &self.env,
            &self.op(&key),
            &input.thread_id,
            expected.ok_or_else(|| error(owner::Error::Invalid))?,
            None,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::MarkWebChatThreadReadResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_web_chat_mutation_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetWebChatMutationReceiptRequest>,
    ) -> ServiceResult<wire::GetWebChatMutationReceiptResponse> {
        let input = req.to_owned_message();
        let saved = owner::recover(&self.env, &self.actor, &input.idempotency_key)
            .await
            .map_err(error)?;
        let Some(saved) = saved else {
            return RpcResponse::ok(wire::GetWebChatMutationReceiptResponse::default());
        };
        let version = saved.version().map_err(error)?;
        RpcResponse::ok(wire::GetWebChatMutationReceiptResponse {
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
