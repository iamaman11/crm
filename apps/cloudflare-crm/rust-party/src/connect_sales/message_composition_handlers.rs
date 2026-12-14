//! Generated Connect boundary of the original Communications composition catalog.
use super::*;
use crate::message_composition as owner;
use proto::crm::communications::v2 as wire;

pub(super) struct MessageCompositionV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for MessageCompositionV2Service {
    const OWNER: &'static str = crm_communications::MODULE_ID;
}
fn error(e: owner::Error) -> ConnectError {
    use owner::Error as E;
    match e {
        E::Invalid => ConnectError::invalid_argument("COMMUNICATIONS_COMPOSITION_INPUT_INVALID"),
        E::Forbidden => {
            ConnectError::permission_denied("COMMUNICATIONS_COMPOSITION_NOT_AUTHORIZED")
        }
        E::Conflict => ConnectError::new(
            connectrpc::ErrorCode::Aborted,
            "COMMUNICATIONS_COMPOSITION_CONFLICT",
        ),
        E::Unconfirmed => ConnectError::unavailable("COMMUNICATIONS_COMPOSITION_WRITE_UNCONFIRMED"),
        E::Storage => ConnectError::unavailable("COMMUNICATIONS_COMPOSITION_STORAGE_UNAVAILABLE"),
    }
}
fn channel(
    value: buffa::EnumValue<wire::CompositionChannel>,
) -> std::result::Result<owner::Channel, ConnectError> {
    use wire::CompositionChannel as W;
    if value == W::COMPOSITION_CHANNEL_TELEGRAM {
        Ok(owner::Channel::Telegram)
    } else if value == W::COMPOSITION_CHANNEL_EMAIL {
        Ok(owner::Channel::Email)
    } else if value == W::COMPOSITION_CHANNEL_WEB_CHAT {
        Ok(owner::Channel::WebChat)
    } else if value == W::COMPOSITION_CHANNEL_SMS {
        Ok(owner::Channel::Sms)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
impl MessageCompositionV2Service {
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
impl wire::MessageCompositionService for MessageCompositionV2Service {
    #[worker::send]
    async fn save_message_template(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveMessageTemplateRequest>,
    ) -> ServiceResult<wire::SaveMessageTemplateResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let saved = owner::save_template(
            &self.env,
            &self.op(&key),
            owner::TemplateInput {
                template_id: input.template_id,
                channel: channel(input.channel)?,
                locale: input.locale,
                title: input.title,
                subject: input.subject,
                body: input.body,
                enabled: input.enabled,
                expected,
            },
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::SaveMessageTemplateResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_message_template_version(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetMessageTemplateVersionRequest>,
    ) -> ServiceResult<wire::GetMessageTemplateVersionResponse> {
        let input = req.to_owned_message();
        let ch = channel(input.channel)?;
        let row = owner::get_template_revision(
            &self.env,
            &self.actor,
            &input.template_id,
            ch,
            input.version,
            input.preview_party_id.is_some(),
        )
        .await
        .map_err(error)?
        .ok_or_else(|| ConnectError::not_found("COMMUNICATIONS_TEMPLATE_VERSION_NOT_FOUND"))?;
        let version = row.version().map_err(error)?;
        let enabled = row.enabled();
        let preview = if let Some(party_id) = input.preview_party_id.as_deref() {
            let rendered = owner::preview_template(&self.env, &self.actor, ch, &row, party_id)
                .await
                .map_err(error)?;
            Some(wire::MessageTemplatePreview {
                subject: rendered.subject,
                body: rendered.body,
                recipient_name_used: rendered.recipient_name_used,
                ..Default::default()
            })
        } else {
            None
        };
        RpcResponse::ok(wire::GetMessageTemplateVersionResponse {
            template: Some(wire::MessageTemplate {
                template_id: row.template_id,
                channel: input.channel,
                locale: row.locale,
                title: row.title,
                subject: row.subject,
                body: row.body,
                enabled,
                version,
                ..Default::default()
            })
            .into(),
            preview: preview.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_message_templates(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListMessageTemplatesRequest>,
    ) -> ServiceResult<wire::ListMessageTemplatesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = input.page.as_option().map_or(("", 50), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 { 50 } else { p.page_size },
            )
        });
        let result = owner::list_templates(
            &self.env,
            &self.actor,
            channel(input.channel)?,
            &input.locale,
            input.include_disabled,
            cursor,
            size,
        )
        .await
        .map_err(error)?;
        let templates = result
            .items
            .into_iter()
            .map(|row| {
                let version = row.version().map_err(error)?;
                let enabled = row.enabled();
                Ok(wire::MessageTemplate {
                    template_id: row.template_id,
                    channel: input.channel,
                    locale: row.locale,
                    title: row.title,
                    subject: row.subject,
                    body: row.body,
                    enabled,
                    version,
                    ..Default::default()
                })
            })
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListMessageTemplatesResponse {
            templates,
            page_info: Some(core_v2::PageInfo {
                next_page_token: result.next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn set_my_signature(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetMySignatureRequest>,
    ) -> ServiceResult<wire::SetMySignatureResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let saved = owner::set_signature(
            &self.env,
            &self.op(&key),
            channel(input.channel)?,
            &input.locale,
            &input.body,
            input.enabled,
            expected,
        )
        .await
        .map_err(error)?;
        RpcResponse::ok(wire::SetMySignatureResponse {
            signature_id: saved.resource_id.clone(),
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_my_signature(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetMySignatureRequest>,
    ) -> ServiceResult<wire::GetMySignatureResponse> {
        let input = req.to_owned_message();
        let ch = channel(input.channel)?;
        let row = owner::get_signature(&self.env, &self.actor, ch, &input.locale)
            .await
            .map_err(error)?;
        let signature = row
            .map(|value| {
                let version = value.version().map_err(error)?;
                let enabled = value.enabled();
                Ok::<_, ConnectError>(wire::EmployeeSignature {
                    channel: input.channel,
                    locale: input.locale.clone(),
                    body: value.body,
                    enabled,
                    version,
                    ..Default::default()
                })
            })
            .transpose()?;
        RpcResponse::ok(wire::GetMySignatureResponse {
            signature: signature.into(),
            signature_id: owner::signature_id(&self.actor, ch, &input.locale),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_composition_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetCompositionReceiptRequest>,
    ) -> ServiceResult<wire::GetCompositionReceiptResponse> {
        let input = req.to_owned_message();
        let Some(saved) = owner::recover(&self.env, &self.actor, &input.idempotency_key)
            .await
            .map_err(error)?
        else {
            return RpcResponse::ok(wire::GetCompositionReceiptResponse::default());
        };
        let version = saved.version().map_err(error)?;
        RpcResponse::ok(wire::GetCompositionReceiptResponse {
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
