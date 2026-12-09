//! Typed Connect boundary for contact preferences.
use super::*;
use crate::communication_preferences as owner;
use crm_communications::ChannelPreference;
use proto::crm::communications::v2 as wire;

pub(super) struct CommunicationPreferencesV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for CommunicationPreferencesV2Service {
    const OWNER: &'static str = crm_communications::MODULE_ID;
}
fn error(e: owner::Error) -> ConnectError {
    use owner::Error as E;
    match e {
        E::Invalid => ConnectError::invalid_argument("COMMUNICATIONS_PREFERENCE_INPUT_INVALID"),
        E::Forbidden => ConnectError::permission_denied("COMMUNICATIONS_PREFERENCE_NOT_AUTHORIZED"),
        E::Conflict => ConnectError::new(
            connectrpc::ErrorCode::Aborted,
            "COMMUNICATIONS_PREFERENCE_CONFLICT",
        ),
        E::Unconfirmed => ConnectError::unavailable("COMMUNICATIONS_PREFERENCE_WRITE_UNCONFIRMED"),
        E::Storage => ConnectError::unavailable("COMMUNICATIONS_PREFERENCE_STORAGE_UNAVAILABLE"),
    }
}
fn channel(
    value: buffa::EnumValue<wire::PreferenceChannel>,
) -> std::result::Result<owner::Channel, ConnectError> {
    use wire::PreferenceChannel as W;
    if value == W::PREFERENCE_CHANNEL_TELEGRAM {
        Ok(owner::Channel::Telegram)
    } else if value == W::PREFERENCE_CHANNEL_EMAIL {
        Ok(owner::Channel::Email)
    } else if value == W::PREFERENCE_CHANNEL_WEB_CHAT {
        Ok(owner::Channel::WebChat)
    } else if value == W::PREFERENCE_CHANNEL_SMS {
        Ok(owner::Channel::Sms)
    } else if value == W::PREFERENCE_CHANNEL_TELEPHONY {
        Ok(owner::Channel::Telephony)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn mode(
    value: buffa::EnumValue<wire::PreferenceMode>,
) -> std::result::Result<ChannelPreference, ConnectError> {
    use wire::PreferenceMode as W;
    if value == W::PREFERENCE_MODE_NO_PREFERENCE {
        Ok(ChannelPreference::NoPreference)
    } else if value == W::PREFERENCE_MODE_PREFERRED {
        Ok(ChannelPreference::Preferred)
    } else if value == W::PREFERENCE_MODE_AVOID {
        Ok(ChannelPreference::Avoid)
    } else {
        Err(error(owner::Error::Invalid))
    }
}
fn wire_mode(value: ChannelPreference) -> wire::PreferenceMode {
    match value {
        ChannelPreference::NoPreference => wire::PreferenceMode::PREFERENCE_MODE_NO_PREFERENCE,
        ChannelPreference::Preferred => wire::PreferenceMode::PREFERENCE_MODE_PREFERRED,
        ChannelPreference::Avoid => wire::PreferenceMode::PREFERENCE_MODE_AVOID,
    }
}
impl wire::CommunicationPreferencesService for CommunicationPreferencesV2Service {
    #[worker::send]
    async fn save_contact_preferences(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SaveContactPreferencesRequest>,
    ) -> ServiceResult<wire::SaveContactPreferencesResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let quiet = input.quiet_hours.as_option().map(|q| owner::QuietInput {
            timezone: q.timezone.clone(),
            start: q.start_minute,
            end: q.end_minute,
        });
        let saved = owner::save(
            &self.env,
            &self.actor,
            &key,
            &self.request_id,
            owner::SaveInput {
                party: input.party_id,
                channel: channel(input.channel)?,
                mode: mode(input.mode)?,
                include_support: input.include_support_replies,
                quiet,
                daily_limit: input.daily_limit,
                expected,
            },
        )
        .await
        .map_err(error)?;
        let version = saved.version().map_err(error)?;
        RpcResponse::ok(wire::SaveContactPreferencesResponse {
            preference_id: saved.resource_id,
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: version,
                replayed: saved.original_request_id != self.request_id,
                original_request_id: Some(saved.original_request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_contact_preferences(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetContactPreferencesRequest>,
    ) -> ServiceResult<wire::GetContactPreferencesResponse> {
        let input = req.to_owned_message();
        let ch = channel(input.channel)?;
        let row = owner::get(&self.env, &self.actor, &input.party_id, ch)
            .await
            .map_err(error)?;
        let settings = row
            .map(|value| {
                let quiet_hours = value.quiet().map_err(error)?.map(|q| wire::QuietHoursRule {
                    timezone: q.timezone,
                    start_minute: q.start,
                    end_minute: q.end,
                    ..Default::default()
                });
                Ok::<_, ConnectError>(wire::ContactPreferenceSettings {
                    party_id: input.party_id.clone(),
                    channel: input.channel,
                    mode: wire_mode(value.mode().map_err(error)?).into(),
                    include_support_replies: value.include_support().map_err(error)?,
                    quiet_hours: quiet_hours.into(),
                    daily_limit: value.daily_limit().map_err(error)?,
                    version: value.version().map_err(error)?,
                    ..Default::default()
                })
            })
            .transpose()?;
        RpcResponse::ok(wire::GetContactPreferencesResponse {
            preference_id: owner::preference_id(&self.actor, &input.party_id, ch),
            settings: settings.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_preference_receipt(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPreferenceReceiptRequest>,
    ) -> ServiceResult<wire::GetPreferenceReceiptResponse> {
        let input = req.to_owned_message();
        let Some(saved) = owner::recover(&self.env, &self.actor, &input.idempotency_key)
            .await
            .map_err(error)?
        else {
            return RpcResponse::ok(wire::GetPreferenceReceiptResponse::default());
        };
        let version = saved.version().map_err(error)?;
        RpcResponse::ok(wire::GetPreferenceReceiptResponse {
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
